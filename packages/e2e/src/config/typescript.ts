import type { default as remapping, EncodedSourceMap } from '@jridgewell/remapping';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type * as OxcParser from 'oxc-parser';
import type { JsxOptions, OxcError, TransformOptions } from 'oxc-transform';
import type * as OxcTransform from 'oxc-transform';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { obj } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { HOOKED_REQUIRE_KEY, type CompiledExtension } from './compiled-files.ts';
import type { CompilerOptions } from './tsconfig.ts';

const ownRequire = createRequire(import.meta.url);

let transform: typeof OxcTransform | undefined;
let parser: typeof OxcParser | undefined;

function findWindowsDllError(cause: unknown, seen = new Set<unknown>()): string | undefined {
  if (typeof cause !== 'object' || cause === null || seen.has(cause)) return undefined;
  seen.add(cause);
  const message = cause instanceof Error ? cause.message : '';
  const code = (cause as { code?: unknown }).code;
  if (code === 'ERR_DLOPEN_FAILED' || /The specified module could not be found/i.test(message)) {
    return message.split('\n')[0] || 'ERR_DLOPEN_FAILED';
  }
  if (cause instanceof AggregateError) {
    for (const entry of cause.errors) {
      const found = findWindowsDllError(entry, seen);
      if (found !== undefined) return found;
    }
  }
  return findWindowsDllError((cause as { cause?: unknown }).cause, seen);
}

function oxcLoadFix(name: 'oxc-transform' | 'oxc-parser', cause: unknown): string {
  const full = cause instanceof Error ? cause.message : String(cause);
  const reason = full.split('\n')[0];
  const platform = `${process.platform}-${process.arch}`;
  const dllReason = process.platform === 'win32' ? findWindowsDllError(cause) : undefined;
  if (dllReason !== undefined) {
    return `its native binding could not load on Windows (${dllReason}). Install the Microsoft Visual C++ Redistributable (${process.arch}) and reinstall dependencies without --omit=optional`;
  }
  if (/Cannot find native binding/.test(full)) {
    return `its native binding for ${platform} (@${name}/binding-${platform}*) is not installed. npm skips it with --omit=optional, or when package-lock.json was written on another platform (npm/cli#4828): install again without --omit=optional, or delete package-lock.json and node_modules and run npm install`;
  }
  return `it could not be loaded (${reason})`;
}

function loadOxc(name: 'oxc-transform' | 'oxc-parser'): unknown {
  try {
    return ownRequire(name);
  } catch (cause) {
    throw new InfrastructureError('TYPESCRIPT_COMPILER_UNAVAILABLE', `e2e compiles TypeScript with oxc, and ${oxcLoadFix(name, cause)}`, { cause });
  }
}

export function oxcParser(): typeof OxcParser {
  return parser ??= loadOxc('oxc-parser') as typeof OxcParser;
}

export function oxcTransform(): typeof OxcTransform {
  return transform ??= loadOxc('oxc-transform') as typeof OxcTransform;
}

const DEFINED_FIELDS_SINCE = 2022;

function jsxOptions(options: CompilerOptions): JsxOptions {
  if (options.jsx === 'react-jsx' || options.jsx === 'react-jsxdev') {
    return { runtime: 'automatic', importSource: options.jsxImportSource ?? 'react', development: options.jsx === 'react-jsxdev' };
  }
  return {
    runtime: 'classic',
    pragma: options.jsxFactory ?? 'React.createElement',
    pragmaFrag: options.jsxFragmentFactory ?? 'React.Fragment',
  };
}

function targetYear(target: string | undefined): number | undefined {
  const edition = /^es(\d+)$/i.exec(target ?? '')?.[1];
  if (edition === undefined) return undefined;
  const number = Number(edition);
  if (number === 6) return 2015;
  return number < 2015 ? 2009 : number;
}

function definesClassFields(options: CompilerOptions): boolean {
  if (options.useDefineForClassFields !== undefined) return options.useDefineForClassFields;
  const year = targetYear(options.target);
  return year === undefined || year >= DEFINED_FIELDS_SINCE;
}

function transformOptions(options: CompilerOptions): TransformOptions {
  const assignsFields = !definesClassFields(options);
  return {
    jsx: jsxOptions(options),
    typescript: {
      onlyRemoveTypeImports: options.verbatimModuleSyntax === true,
      removeClassFieldsWithoutInitializer: assignsFields,
    },
    assumptions: { setPublicClassFields: assignsFields },
    ...(options.experimentalDecorators === true
      ? {
          decorator: {
            legacy: true,
            emitDecoratorMetadata: options.emitDecoratorMetadata === true,
            strictNullChecks: options.strictNullChecks ?? options.strict ?? true,
          },
        }
      : {}),
  };
}

function describeError(file: string, source: Buffer, error: OxcError): string {
  const start = error.labels[0]?.start;
  if (start === undefined) return `${file}: ${error.message}`;
  return `${file}:${position(source.subarray(0, start).toString('utf8'))}: ${error.message}`;
}

function position(text: string): string {
  const lines = text.split('\n');
  return `${lines.length}:${lines.at(-1)!.length + 1}`;
}

const CANDIDATE_DECORATOR =
  /(?:^|[\s(,;{}[\]=?:!&|+\-/*%^~<>]|\.\.\.|\b(?:export|default|extends|return|yield|await|static|async|readonly|public|private|protected|abstract|override|declare|new|case|throw|else|do|in|of|typeof|void|delete|instanceof))@\s*[\p{ID_Start}$_(/\\]/u;

let syntaxVisitor: InstanceType<typeof OxcParser.Visitor> | undefined;
let activeProblems: { start: number; message: string }[] = [];
let checkStandardDecorators = false;

function unsupportedSyntaxVisitor(): InstanceType<typeof OxcParser.Visitor> {
  if (syntaxVisitor !== undefined) return syntaxVisitor;
  const { Visitor } = oxcParser();
  syntaxVisitor = new Visitor({
    AccessorProperty(node) {
      activeProblems.push({
        start: node.start,
        message: '`accessor` class fields (auto-accessors) are not supported: oxc, which compiles e2e\'s TypeScript, does not lower them yet; write a getter and setter over a private field',
      });
    },
    Decorator(node) {
      if (checkStandardDecorators) {
        activeProblems.push({
          start: node.start,
          message: 'decorators need `"experimentalDecorators": true` in tsconfig.json: e2e compiles TypeScript\'s legacy decorators, and Node.js does not run standard decorators yet',
        });
      }
    },
  });
  return syntaxVisitor;
}

function rejectUnsupportedSyntax(file: string, source: string, kind: CompiledExtension, options: CompilerOptions): void {
  const legacyDecorators = options.experimentalDecorators === true;
  const commonJs = kind.format === 'commonjs';
  const hasClass = /\bclass\b/.test(source);
  const mayHoldCjsModule = commonJs && /\b(?:import|export)\b/.test(source);
  const mayHoldAccessor = hasClass && /\baccessor\b/.test(source);
  const mayHoldDecorator = !legacyDecorators && hasClass && CANDIDATE_DECORATOR.test(source);
  if (!mayHoldCjsModule && !mayHoldAccessor && !mayHoldDecorator) return;
  const parsed = oxcParser().parseSync(file, source, { lang: kind.lang, sourceType: kind.format });
  const problems: { start: number; message: string }[] = [];
  if (mayHoldCjsModule) {
    for (const declaration of parsed.module.staticImports) {
      if (declaration.entries.length === 0 || declaration.entries.some((entry) => !entry.isType)) {
        problems.push({ start: declaration.start, message: 'a .cts file is CommonJS, and e2e does not turn an import declaration into require(): write `import name = require(...)`, or `import type` for types' });
      }
    }
    for (const declaration of parsed.module.staticExports) {
      if (declaration.entries.every((entry) => entry.isType)) continue;
      problems.push({ start: declaration.start, message: 'a .cts file is CommonJS, and e2e does not turn an export declaration into module.exports: write `export = ...`' });
    }
    if (parsed.module.hasModuleSyntax) {
      for (const statement of parsed.program.body) {
        if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
        if (statement.declaration === null && statement.specifiers.length === 0 && statement.source !== null) {
          problems.push({ start: statement.start, message: 'a .cts file is CommonJS, and e2e does not turn an export declaration into module.exports: write `export = ...`' });
        }
      }
    }
  }
  if (mayHoldAccessor || mayHoldDecorator) {
    activeProblems = problems;
    checkStandardDecorators = !legacyDecorators;
    try {
      unsupportedSyntaxVisitor().visit(parsed.program);
    } finally {
      activeProblems = [];
      checkStandardDecorators = false;
    }
  }
  if (problems.length > 0) {
    throw new SyntaxError(problems.map(({ start, message }) => `${file}:${position(source.slice(0, start))}: ${message}`).join('\n'));
  }
}

const HOOKED_REQUIRE = `require = globalThis[Symbol.for(${JSON.stringify(HOOKED_REQUIRE_KEY)})](__filename);`;

const helperFiles = new Map<string, string>();

function resolveHelperFile(specifier: string): string {
  let file = helperFiles.get(specifier);
  if (file === undefined) {
    file = ownRequire.resolve(specifier);
    helperFiles.set(specifier, file);
  }
  return file;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applyEdits(code: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return code;
  const sorted = edits.toSorted((a, b) => b.start - a.start || b.end - a.end);
  let out = code;
  for (const edit of sorted) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return out;
}

function lineIndexAt(code: string, offset: number): number {
  let line = 0;
  for (let index = code.indexOf('\n'); index !== -1 && index < offset; index = code.indexOf('\n', index + 1)) {
    line += 1;
  }
  return line;
}

function isDirective(statement: OxcParser.Program['body'][number]): boolean {
  return statement.type === 'ExpressionStatement' && typeof statement.directive === 'string';
}

function withOwnEsmHelpers(file: string, code: string, mappings: string, helpers: Readonly<Record<string, string>>): string {
  const needed = new Set(Object.values(helpers));
  if (needed.size === 0) return code;
  const { program } = oxcParser().parseSync(file, code, { lang: 'js', sourceType: 'module' });
  const mappedLines = mappings.split(';');
  const edits: TextEdit[] = [];
  for (const statement of program.body) {
    if (needed.size === 0) break;
    if (statement.type !== 'ImportDeclaration' || !needed.has(statement.source.value)) continue;
    if (
      statement.specifiers.length === 1 &&
      statement.specifiers[0]?.type === 'ImportDefaultSpecifier' &&
      (mappedLines[lineIndexAt(code, statement.start)] ?? '') === ''
    ) {
      needed.delete(statement.source.value);
      edits.push({
        start: statement.source.start,
        end: statement.source.end,
        text: JSON.stringify(pathToFileURL(resolveHelperFile(statement.source.value)).href),
      });
    }
  }
  return applyEdits(code, edits);
}

function runnableCommonJs(
  file: string,
  code: string,
  mappings: string,
  helpers: Readonly<Record<string, string>>,
): { code: string; mappings: string } {
  const { program } = oxcParser().parseSync(file, code, { lang: 'js', sourceType: 'commonjs' });
  const needed = new Set(Object.values(helpers));
  const mappedLines = mappings.split(';');
  const edits: TextEdit[] = [];
  let lastDirectiveEnd: number | undefined;
  for (const statement of program.body) {
    if (isDirective(statement)) {
      lastDirectiveEnd = statement.end;
      continue;
    }
    if (needed.size > 0) {
      const declarator =
        statement.type === 'VariableDeclaration' && statement.kind === 'var' && statement.declarations.length === 1
          ? statement.declarations[0]
          : undefined;
      const init = declarator?.id.type === 'Identifier' ? declarator.init : undefined;
      const arg =
        init?.type === 'CallExpression' &&
        init.callee.type === 'Identifier' &&
        init.callee.name === 'require' &&
        init.arguments.length === 1
          ? init.arguments[0]
          : undefined;
      if (
        arg?.type === 'Literal' &&
        typeof arg.value === 'string' &&
        needed.has(arg.value) &&
        (mappedLines[lineIndexAt(code, statement.start)] ?? '') === ''
      ) {
        needed.delete(arg.value);
        edits.push({ start: arg.start, end: arg.end, text: JSON.stringify(resolveHelperFile(arg.value)) });
        continue;
      }
    }
    if (statement.type === 'ExportNamedDeclaration' && statement.declaration === null && statement.source === null && statement.specifiers.length === 0) {
      edits.push({ start: statement.start, end: statement.end, text: ' '.repeat(statement.end - statement.start) });
    }
  }
  if (lastDirectiveEnd !== undefined) {
    edits.push({ start: lastDirectiveEnd, end: lastDirectiveEnd, text: ` ${HOOKED_REQUIRE}` });
    return { code: applyEdits(code, edits), mappings };
  }
  const runnable = applyEdits(code, edits);
  const line = program.hashbang === null ? 0 : 1;
  const lines = runnable.split('\n');
  lines.splice(line, 0, HOOKED_REQUIRE);
  mappedLines.splice(line, 0, '');
  return { code: lines.join('\n'), mappings: mappedLines.join(';') };
}

const INLINE_MAP = /\n\/\/# sourceMappingURL=data:application\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/=]+)\s*$/;

function isArrayOf<T>(value: unknown, is: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.every(is);
}

function isString(entry: unknown): entry is string {
  return typeof entry === 'string';
}

function isStringOrNull(entry: unknown): entry is string | null {
  return entry === null || typeof entry === 'string';
}

function isInteger(entry: unknown): entry is number {
  return Number.isInteger(entry);
}

function inlineSourceMap(base64: string): EncodedSourceMap | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const { mappings, sources } = parsed;
  const names = parsed['names'] ?? [];
  const sourceRoot = parsed['sourceRoot'] ?? undefined;
  const sourcesContent = parsed['sourcesContent'] ?? undefined;
  const ignoreList = parsed['ignoreList'] ?? parsed['x_google_ignoreList'] ?? undefined;
  if (typeof mappings !== 'string' || !isArrayOf(sources, isStringOrNull) || !isArrayOf(names, isString)) return undefined;
  if (sourceRoot !== undefined && typeof sourceRoot !== 'string') return undefined;
  if (sourcesContent !== undefined && !isArrayOf(sourcesContent, isStringOrNull)) return undefined;
  if (ignoreList !== undefined && !isArrayOf(ignoreList, isInteger)) return undefined;
  return { version: 3, mappings, sources, names, ...obj({ sourceRoot, sourcesContent, ignoreList }) };
}

export function compileTypeScript(file: string, source: string, kind: CompiledExtension, compilerOptions: CompilerOptions): string {
  const result = oxcTransform().transformSync(file, source, {
    ...transformOptions(compilerOptions),
    lang: kind.lang,
    sourceType: kind.format,
    target: `node${process.versions.node}`,
    sourcemap: true,
  });
  const errors = result.errors.filter((error: { readonly severity: string }) => error.severity === 'Error');
  if (errors.length > 0) {
    const bytes = Buffer.from(source, 'utf8');
    throw new SyntaxError(errors.map((error) => describeError(file, bytes, error)).join('\n'));
  }
  rejectUnsupportedSyntax(file, source, kind, compilerOptions);
  let code = result.code;
  let mappings = result.map?.mappings ?? '';
  if (kind.format === 'commonjs') {
    ({ code, mappings } = runnableCommonJs(file, code, mappings, result.helpersUsed));
  } else {
    code = withOwnEsmHelpers(file, code, mappings, result.helpersUsed);
  }
  const own = { version: 3 as const, mappings, names: result.map?.names ?? [], sources: [pathToFileURL(file).href] };
  const encoded = INLINE_MAP.exec(source)?.[1];
  const incoming = encoded === undefined ? undefined : inlineSourceMap(encoded);
  const map = incoming === undefined
    ? own
    : (ownRequire('@jridgewell/remapping') as typeof remapping)([own, incoming], () => null);
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`;
}
