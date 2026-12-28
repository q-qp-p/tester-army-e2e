import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

interface ImportBinding {
  readonly spec: string;
  readonly imported: string;
}

interface ReExportBinding {
  readonly spec: string;
  readonly imported: string;
  readonly exported: string;
  readonly typeOnly: boolean;
}

interface LocalExportBinding {
  readonly local: string;
  readonly typeOnly: boolean;
}

interface ParsedDts {
  readonly imports: Map<string, ImportBinding>;
  readonly reExports: Map<string, ReExportBinding>;
  readonly starReExports: { readonly spec: string; readonly typeOnly: boolean }[];
  readonly localExports: Map<string, LocalExportBinding>;
  readonly exportedNames: Set<string>;
  readonly declarations: Map<string, string[]>;
}

interface Manifest {
  readonly name?: string;
  readonly private?: boolean;
  readonly exports?: Record<string, string | { readonly types?: string }>;
}

const IDENTIFIER = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/gu;
const INLINE_IMPORT = /import\(\s*['"]([^'"]+)['"]\s*\)\.([A-Za-z_$][A-Za-z0-9_$]*)/gu;
const BLOCK_DECL = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:interface|class|enum|namespace|module)\b/u;
const PRIVATE_MEMBER = /^[ \t]*private\s+(?!constructor\b)(?:static\s+)?(?:readonly\s+)?(?:get\s+|set\s+)?[^;]+;\s*$/gmu;

function isQuote(ch: string): boolean {
  return ch === "'" || ch === '"' || ch === '`';
}

function quoteEnd(source: string, start: number): number {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === quote) return i;
  }
  return source.length;
}

export function stripComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (isQuote(ch)) {
      const end = quoteEnd(source, i);
      out += source.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function splitTopLevelStatements(source: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;

  const push = (end: number): void => {
    const stmt = source.slice(start, end).trim();
    if (stmt.length > 0 && stmt !== ';') statements.push(stmt);
    start = end;
    angle = 0;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (isQuote(ch)) {
      i = quoteEnd(source, i);
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '<') angle++;
    else if (ch === '>' && source[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') {
      brace = Math.max(0, brace - 1);
      if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
        const prefix = source.slice(start, i + 1).trimStart();
        if (BLOCK_DECL.test(prefix)) {
          let end = i + 1;
          while (end < source.length && (source[end] === ' ' || source[end] === '\t' || source[end] === ';')) end++;
          push(end);
          i = end - 1;
        }
      }
    } else if (ch === ';' && brace === 0 && paren === 0 && bracket === 0) {
      push(i + 1);
    }
  }
  push(source.length);
  return statements;
}

function collapseOutsideStrings(text: string): string {
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/u.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length > 0) out += ' ';
    pendingSpace = false;
    if (isQuote(ch)) {
      const end = quoteEnd(text, i);
      out += text.slice(i, end + 1);
      i = end;
    } else {
      out += ch;
    }
  }
  return out;
}

function blankStringLiterals(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    out += ch;
    if (isQuote(ch)) {
      const end = quoteEnd(text, i);
      out += ' '.repeat(end - i - 1);
      if (end < text.length) out += ch;
      i = end;
    }
  }
  return out;
}

function normalizeDeclaration(stmt: string): string {
  return collapseOutsideStrings(stmt.replace(PRIVATE_MEMBER, ''));
}

function parseSpecifiers(body: string, statementTypeOnly = false): [imported: string, local: string, typeOnly: boolean][] {
  const tuples: [string, string, boolean][] = [];
  for (const raw of body.split(',')) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const itemTypeOnly = statementTypeOnly || /^type\s+/u.test(trimmed);
    const item = trimmed.replace(/^type\s+/u, '');
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/u.exec(item);
    if (match !== null) tuples.push([match[1]!, match[2] ?? match[1]!, itemTypeOnly]);
  }
  return tuples;
}

function patternEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (isQuote(ch)) i = quoteEnd(text, i);
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth === 0) return i;
  }
  return text.length - 1;
}

function bindingNames(pattern: string): string[] {
  return [...blankStringLiterals(pattern).matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*(:)?/gu)].filter((match) => match[2] === undefined).map((match) => match[1]!);
}

function parseVarNames(rest: string): string[] {
  const names: string[] = [];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let expectingName = true;

  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (isQuote(ch)) {
      i = quoteEnd(rest, i);
      continue;
    }
    if (expectingName && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      if (ch === '{' || ch === '[') {
        const end = patternEnd(rest, i);
        names.push(...bindingNames(rest.slice(i, end + 1)));
        i = end;
        expectingName = false;
        continue;
      }
      const match = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(rest.slice(i));
      if (match !== null) {
        names.push(match[1]!);
        i += match[0].length - 1;
        expectingName = false;
        continue;
      }
    }
    if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '<') angle++;
    else if (ch === '>' && rest[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (ch === ',' && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      expectingName = true;
    }
  }
  return names;
}

export function parseDts(source: string): ParsedDts {
  const imports = new Map<string, ImportBinding>();
  const reExports = new Map<string, ReExportBinding>();
  const starReExports: { readonly spec: string; readonly typeOnly: boolean }[] = [];
  const localExports = new Map<string, LocalExportBinding>();
  const exportedNames = new Set<string>();
  const declarations = new Map<string, string[]>();

  const addDeclaration = (name: string, text: string, exported: boolean): void => {
    const list = declarations.get(name) ?? [];
    list.push(text);
    declarations.set(name, list);
    if (exported) exportedNames.add(name);
  };

  for (const stmt of splitTopLevelStatements(stripComments(source))) {
    const importMatch = /^import\s+(?:type\s+)?([\s\S]+?)\s+from\s+['"]([^'"]+)['"]\s*;?$/u.exec(stmt);
    if (importMatch !== null) {
      const clause = importMatch[1]!.trim();
      const spec = importMatch[2]!;
      const nsMatch = /^(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(clause);
      if (nsMatch !== null) {
        if (nsMatch[1] !== undefined) imports.set(nsMatch[1], { spec, imported: 'default' });
        imports.set(nsMatch[2]!, { spec, imported: '*' });
        continue;
      }
      const braceStart = clause.indexOf('{');
      const braceEnd = clause.lastIndexOf('}');
      if (braceStart !== -1 && braceEnd > braceStart) {
        const before = clause.slice(0, braceStart).replace(/,\s*$/u, '').trim();
        if (before !== '') imports.set(before, { spec, imported: 'default' });
        for (const [imported, local] of parseSpecifiers(clause.slice(braceStart + 1, braceEnd))) {
          imports.set(local, { spec, imported });
        }
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(clause)) {
        imports.set(clause, { spec, imported: 'default' });
      }
      continue;
    }

    const starMatch = /^export\s+(type\s+)?\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s+['"]([^'"]+)['"]\s*;?$/u.exec(stmt);
    if (starMatch !== null) {
      const typeOnly = starMatch[1] !== undefined;
      const alias = starMatch[2];
      const spec = starMatch[3]!;
      if (alias !== undefined) {
        reExports.set(alias, { spec, imported: '*', exported: alias, typeOnly });
        exportedNames.add(alias);
      } else {
        starReExports.push({ spec, typeOnly });
      }
      continue;
    }

    const reExportMatch = /^export\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"]\s*;?$/u.exec(stmt);
    if (reExportMatch !== null) {
      const stmtTypeOnly = reExportMatch[1] !== undefined;
      const spec = reExportMatch[3]!;
      for (const [imported, exported, typeOnly] of parseSpecifiers(reExportMatch[2]!, stmtTypeOnly)) {
        reExports.set(exported, { spec, imported, exported, typeOnly });
        exportedNames.add(exported);
      }
      continue;
    }

    const localExportMatch = /^export\s+(type\s+)?\{([\s\S]*?)\}\s*;?$/u.exec(stmt);
    if (localExportMatch !== null) {
      const stmtTypeOnly = localExportMatch[1] !== undefined;
      for (const [local, exported, typeOnly] of parseSpecifiers(localExportMatch[2]!, stmtTypeOnly)) {
        localExports.set(exported, { local, typeOnly });
        exportedNames.add(exported);
      }
      continue;
    }

    const defaultAlias = /^export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?$/u.exec(stmt);
    if (defaultAlias !== null) {
      localExports.set('default', { local: defaultAlias[1]!, typeOnly: false });
      exportedNames.add('default');
      continue;
    }

    const normalized = normalizeDeclaration(stmt);

    const varMatch = /^(export\s+)?(?:declare\s+)?(?:const|let|var)\s+([\s\S]+?);?$/u.exec(stmt);
    if (varMatch !== null) {
      const exported = varMatch[1] !== undefined;
      for (const name of parseVarNames(varMatch[2]!)) {
        addDeclaration(name, normalized, exported);
      }
      continue;
    }

    const declMatch = /^(export\s+)?(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:type|interface|class|function|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(stmt);
    if (declMatch !== null) {
      const exported = declMatch[1] !== undefined;
      const isDefault = declMatch[2] !== undefined;
      const name = declMatch[3]!;
      addDeclaration(name, normalized, exported);
      if (exported && isDefault) {
        localExports.set('default', { local: name, typeOnly: false });
        exportedNames.add('default');
      }
      continue;
    }

    if (/^export\s+default\b/u.test(stmt)) {
      addDeclaration('default', normalized, true);
    }
  }

  return { imports, reExports, starReExports, localExports, exportedNames, declarations };
}

function resolveDtsSpecifier(rootDir: string, fromFile: string, spec: string): string | undefined {
  const toRel = (abs: string): string => relative(rootDir, abs).split('\\').join('/');
  const tryCandidates = (base: string): string | undefined => {
    const stripped = base.replace(/\.(?:[cm]?[jt]s)$/u, '');
    const candidates = [`${stripped}.d.ts`, join(base, 'index.d.ts')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return toRel(candidate);
    }
    return undefined;
  };

  if (spec.startsWith('.')) {
    return tryCandidates(normalize(join(dirname(join(rootDir, fromFile)), spec)));
  }
  if (spec.startsWith('@e2e-dev/core/lib/')) {
    const rest = spec.slice('@e2e-dev/core/lib/'.length);
    return tryCandidates(join(rootDir, 'packages', 'core', 'dist', rest));
  }
  return undefined;
}

interface PublicPackageInfo {
  readonly dir: string;
  readonly name: string;
  readonly manifest: Manifest;
}

function publicWorkspacePackages(rootDir: string): PublicPackageInfo[] {
  const packagesDir = join(rootDir, 'packages');
  if (!existsSync(packagesDir)) return [];
  const result: PublicPackageInfo[] = [];
  for (const dir of readdirSync(packagesDir).toSorted()) {
    const manifestPath = join(packagesDir, dir, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
    if (manifest.private === true || manifest.name === undefined) continue;
    result.push({ dir, name: manifest.name, manifest });
  }
  return result;
}

export function extractPublicSurface(rootDir: string): Map<string, string> {
  const surface = new Map<string, string>();
  const cache = new Map<string, ParsedDts>();
  const visited = new Set<string>();
  const queue: { file: string; symbol: string }[] = [];

  const getParsed = (relFile: string): ParsedDts | undefined => {
    const existing = cache.get(relFile);
    if (existing !== undefined) return existing;
    const full = join(rootDir, relFile);
    if (!existsSync(full)) return undefined;
    const parsed = parseDts(readFileSync(full, 'utf8'));
    cache.set(relFile, parsed);
    return parsed;
  };

  const enqueue = (file: string, symbol: string): void => {
    const key = `${file}::${symbol}`;
    if (visited.has(key)) return;
    visited.add(key);
    queue.push({ file, symbol });
  };

  const packages = publicWorkspacePackages(rootDir);

  const inWorkspace = (spec: string): boolean => packages.some(({ name }) => spec === name || spec.startsWith(`${name}/`));

  const followImport = (file: string, local: string, binding: ImportBinding): void => {
    const target = resolveDtsSpecifier(rootDir, file, binding.spec);
    if (target !== undefined) enqueue(target, binding.imported);
    else if (!inWorkspace(binding.spec)) surface.set(`${file}::import ${local}`, `${binding.imported} from ${binding.spec}`);
  };

  for (const pkg of packages) {
    for (const [subpath, target] of Object.entries(pkg.manifest.exports ?? {})) {
      if (subpath.includes('*')) continue;
      const types = typeof target === 'string' ? target : target.types;
      if (types === undefined) continue;
      const rel = normalize(join('packages', pkg.dir, types)).split('\\').join('/');
      if (existsSync(join(rootDir, rel))) enqueue(rel, '*');
    }
  }

  while (queue.length > 0) {
    const { file, symbol } = queue.shift()!;
    const parsed = getParsed(file);
    if (parsed === undefined) continue;

    if (symbol === '*') {
      const summary = [
        ...[...parsed.exportedNames].toSorted(),
        ...parsed.starReExports.map(({ spec, typeOnly }) => `${typeOnly ? 'type*' : '*'}:${spec}`).toSorted(),
      ].join(',');
      surface.set(`${file}::__exports__`, summary);
      for (const name of parsed.exportedNames) enqueue(file, name);
      for (const { spec } of parsed.starReExports) {
        const target = resolveDtsSpecifier(rootDir, file, spec);
        if (target !== undefined) enqueue(target, '*');
      }
      continue;
    }

    const reExport = parsed.reExports.get(symbol);
    if (reExport !== undefined) {
      const kind = reExport.typeOnly ? 'type-reexport' : 'reexport';
      surface.set(`${file}::${symbol}`, `${kind} ${reExport.imported} as ${reExport.exported} from ${reExport.spec}`);
      const target = resolveDtsSpecifier(rootDir, file, reExport.spec);
      if (target !== undefined) enqueue(target, reExport.imported);
      continue;
    }

    const localExport = parsed.localExports.get(symbol);
    if (localExport !== undefined && (localExport.local !== symbol || localExport.typeOnly)) {
      const kind = localExport.typeOnly ? 'type-alias' : 'alias';
      surface.set(`${file}::${symbol}`, `${kind} ${localExport.local} as ${symbol}`);
      if (localExport.local !== symbol) {
        enqueue(file, localExport.local);
        continue;
      }
    }

    const decls = parsed.declarations.get(symbol);
    if (decls !== undefined) {
      const combined = decls.join('\n');
      const existing = surface.get(`${file}::${symbol}`);
      surface.set(`${file}::${symbol}`, existing === undefined ? combined : `${existing}\n${combined}`);
      for (const match of blankStringLiterals(combined).matchAll(IDENTIFIER)) {
        const id = match[0];
        if (id === symbol) continue;
        if (parsed.declarations.has(id)) {
          enqueue(file, id);
          continue;
        }
        const imp = parsed.imports.get(id);
        if (imp !== undefined) followImport(file, id, imp);
      }
      for (const match of combined.matchAll(INLINE_IMPORT)) {
        const target = resolveDtsSpecifier(rootDir, file, match[1]!);
        if (target !== undefined) enqueue(target, match[2]!);
      }
      continue;
    }

    const imp = parsed.imports.get(symbol);
    if (imp !== undefined) {
      followImport(file, symbol, imp);
      continue;
    }

    for (const { spec } of parsed.starReExports) {
      const target = resolveDtsSpecifier(rootDir, file, spec);
      if (target !== undefined) enqueue(target, symbol);
    }
  }

  return surface;
}

export function diffPublicSurfaces(base: ReadonlyMap<string, string>, head: ReadonlyMap<string, string>): string[] {
  const changedPackages = new Set<string>();
  const record = (key: string): void => {
    const file = key.split('::')[0] ?? '';
    const parts = file.split('/');
    if (parts[0] === 'packages' && parts[1] !== undefined) changedPackages.add(parts[1]);
  };
  for (const [key, value] of base) {
    if (head.get(key) !== value) record(key);
  }
  for (const [key, value] of head) {
    if (base.get(key) !== value) record(key);
  }
  return [...changedPackages].toSorted();
}
