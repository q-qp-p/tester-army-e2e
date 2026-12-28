import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { explainModuleError, RUNTIME_EXPORTS } from '../../src/config/diagnose.ts';

let dir: string;
let importer: string;

function nodeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-diagnose-'));
  importer = path.join(dir, 'e2e.config.ts');
  writeFileSync(importer, '');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('explainModuleError', () => {
  it('lists the runtime exports of e2e exactly', async () => {
    const module = await import('../../src/index.ts');
    expect([...RUNTIME_EXPORTS].toSorted()).toEqual(Object.keys(module).toSorted());
  });

  it('tells a declared-but-uninstalled package apart from a missing one, naming the manager', () => {
    const cause = nodeError('ERR_MODULE_NOT_FOUND', `Cannot find package 'e2e' imported from ${importer}`);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { 'e2e': '^0.5.0' } }));
    writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
    expect(explainModuleError(cause, importer)).toBe(
      `Cannot find package 'e2e' imported from ${importer}; e2e is declared in ${path.join(dir, 'package.json')} but is not installed: run pnpm install`,
    );

    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: 'bun@1.0.0' }));
    const subpath = nodeError('ERR_MODULE_NOT_FOUND', `Cannot find package '@e2e-dev/web/extra' imported from ${importer}`);
    expect(explainModuleError(subpath, importer)).toContain('; add it to the project: bun add -d @e2e-dev/web');
  });

  it('leaves relative and absolute module paths to the loader message, and explains path aliases instead of suggesting npm install', () => {
    const cause = nodeError('ERR_MODULE_NOT_FOUND', `Cannot find module '${path.join(dir, 'helpers.js')}' imported from ${importer}`);
    expect(explainModuleError(cause, importer)).toBe(cause.message);
    for (const alias of ['~', '@/lib']) {
      const missing = nodeError('ERR_MODULE_NOT_FOUND', `Cannot find package '${alias}' imported from ${importer}`);
      const explained = explainModuleError(missing, importer);
      expect(explained).toContain('"compilerOptions.paths" to TypeScript/JSX files only');
      expect(explained).not.toContain('npm install');
    }
  });

  it.each([
    [new ReferenceError('module is not defined in ES module scope'), 'export default'],
    [new ReferenceError('require is not defined in ES module scope'), 'import ... from'],
    [new ReferenceError('__dirname is not defined in ES module scope'), 'import.meta.dirname'],
    [new SyntaxError('Cannot use import statement outside a module'), '"type": "module"'],
    [nodeError('ERR_UNSUPPORTED_DIR_IMPORT', "Directory import './helpers' is not supported"), './dir/index.ts'],
    [nodeError('ERR_UNSUPPORTED_ESM_URL_SCHEME', "Only URLs with a scheme in: file, data, and node are supported. Received protocol 'c:'"), 'pathToFileURL'],
  ])('adds an actionable ESM fix for %s', (cause, expected) => {
    expect(explainModuleError(cause, importer)).toContain(expected);
  });

  it('omits Windows pathToFileURL advice for non-drive URL schemes', () => {
    const httpsImport = nodeError('ERR_UNSUPPORTED_ESM_URL_SCHEME', "Only URLs with a scheme in: file, data, and node are supported. Received protocol 'https:'");
    expect(explainModuleError(httpsImport, importer)).toBe(httpsImport.message);
  });

  it('lists the subpaths a package exports and suggests the closest one', () => {
    const manifestDir = path.join(dir, 'node_modules', 'e2e');
    mkdirSync(manifestDir, { recursive: true });
    const manifestPath = path.join(manifestDir, 'package.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({ name: 'e2e', exports: { '.': './dist/index.js', './agent': './dist/agent.js', './engine': './dist/engine.js' } }),
    );
    const cause = nodeError(
      'ERR_PACKAGE_PATH_NOT_EXPORTED',
      `Package subpath './agnet' is not defined by "exports" in ${manifestPath} imported from ${importer}`,
    );
    expect(explainModuleError(cause, importer)).toBe(
      `${cause.message}; e2e exports e2e, e2e/agent, e2e/engine; did you mean "e2e/agent"?`,
    );
  });

  it('names the importing line and the import type fix for a type imported as a value', () => {
    const cause = new SyntaxError("The requested module './types' does not provide an export named 'Options'");
    cause.stack = `${path.join(dir, 'svc.ts')}:1\nimport { Options } from './types';\n         ^\nSyntaxError: ${cause.message}`;
    expect(explainModuleError(cause, importer)).toBe(
      `The requested module './types' does not provide an export named 'Options' (${path.join(dir, 'svc.ts')}:1); if Options is a type (an interface or a type alias), import it with import type { Options }: e2e compiles each file on its own, without type information, so an import of a type has to say so, as under TypeScript's isolatedModules; with emitDecoratorMetadata, the same holds for a type a decorated member's annotation names`,
    );
  });

  it('explains removed, misspelled, and type-only exports, and passes an unknown name through', () => {
    const missing = (specifier: string, name: string) =>
      new SyntaxError(`The requested module '${specifier}' does not provide an export named '${name}'`);
    const removed = explainModuleError(missing('e2e/agent', 'createAgent'), importer);
    expect(removed).toContain('createAgent was removed from e2e/agent:');
    expect(removed).toContain('agents: { default: { model, system, tools } }');
    const removedFromRoot = explainModuleError(missing('e2e', 'BLOCKABLE_CODES'), importer);
    expect(removedFromRoot).toContain('BLOCKABLE_CODES was removed from e2e:');
    expect(removedFromRoot).not.toContain('import type');
    expect(explainModuleError(missing('e2e', 'expct'), importer)).toContain('did you mean "expect"?');
    expect(explainModuleError(missing('e2e', 'E2EConfig'), importer)).toContain("import type { E2EConfig } from 'e2e'");
    expect(explainModuleError(missing('e2e', 'somethingElse'), importer)).toContain('e2e exports test, describe, beforeEach');
    const unknown = missing('e2e/agent', 'somethingElse');
    expect(explainModuleError(unknown, importer)).toBe(unknown.message);
    const other = missing('lodash', 'nope');
    expect(explainModuleError(other, importer)).toBe(other.message);
  });

  describe('a package that imports a name this e2e does not export', () => {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

    function missingExport(name: string, specifier: string, exportName: string): Error {
      const root = path.join(dir, 'node_modules', '.pnpm', `${name.replace('/', '+')}@0.17.2`, 'node_modules', name);
      const file = path.join(root, 'dist', 'provider.js');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '0.17.2' }));
      const cause = new SyntaxError(`The requested module '${specifier}' does not provide an export named '${exportName}'`);
      cause.stack = `${pathToFileURL(file).href}:12\nimport { ${exportName} } from '${specifier}';\n         ^\nSyntaxError: ${cause.message}`;
      return cause;
    }

    it.each([
      ['@e2e-dev/core/engine', 'isProviderRecording'],
      ['@e2e-dev/core/engine', 'ProviderRecording'],
      ['e2e/engine', 'obj'],
      ['e2e', 'expct'],
      ['e2e/agent', 'createAgent'],
      ['@e2e-dev/mobile', 'mobile'],
    ])('tells an @e2e-dev/* package importing %s %s to match the installed e2e', (specifier, exportName) => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { 'e2e': '*', '@e2e-dev/web': '^0.17.2' } }));
      writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
      const explained = explainModuleError(missingExport('@e2e-dev/web', specifier, exportName), importer);
      expect(explained.slice(explained.indexOf('; ') + 2)).toBe(
        `@e2e-dev/web 0.17.2 does not match e2e ${version}; update them together: in the folder whose package.json lists both versions, run pnpm exec e2e upgrade ${version}; if a catalog or another package.json sets one, edit it there`,
      );
    });

    it('names the workspace package manager for a test file inside a member', () => {
      const app = path.join(dir, 'apps', 'web');
      mkdirSync(path.join(app, 'tests'), { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ workspaces: ['apps/*'] }));
      writeFileSync(path.join(dir, 'bun.lock'), '');
      writeFileSync(path.join(app, 'package.json'), '{}');
      const cause = missingExport('@e2e-dev/web', '@e2e-dev/core/engine', 'obj');
      expect(explainModuleError(cause, path.join(app, 'tests', 'cart.e2e.ts'))).toContain(`, run bunx e2e upgrade ${version};`);
    });

    it('keeps the typo hint for a project file whose package name starts with @e2e-dev/', () => {
      const member = path.join(dir, 'packages', 'shared');
      mkdirSync(member, { recursive: true });
      writeFileSync(path.join(member, 'package.json'), JSON.stringify({ name: '@e2e-dev/shared', version: '1.0.0' }));
      const file = path.join(member, 'index.ts');
      const cause = new SyntaxError("The requested module 'e2e' does not provide an export named 'expct'");
      cause.stack = `${pathToFileURL(file).href}:1\nimport { expct } from 'e2e';\n         ^\nSyntaxError: ${cause.message}`;
      expect(explainModuleError(cause, importer)).toBe(`${cause.message} (${file}:1); did you mean "expect"?`);
    });

    it.each([
      ['@testingbot/e2e', 'e2e/engine'],
      ['@e2e-dev/web', 'ws'],
      ['@e2e-dev/web', './links.js'],
    ])('keeps the plain error when %s imports a missing name from %s', (name, specifier) => {
      const cause = missingExport(name, specifier, 'nope');
      expect(explainModuleError(cause, importer)).toBe(`${cause.message} (${fileURLToPath(/^(.+?):12\n/.exec(cause.stack!)![1]!)}:12)`);
    });
  });

  it('passes any other failure through unchanged', () => {
    expect(explainModuleError(new Error('boom'), importer)).toBe('boom');
    expect(explainModuleError('text', importer)).toBe('text');
  });
});

describe('explainModuleError on Bun', () => {
  function buildMessage(message: string, line: number, column: number): Error {
    return Object.assign(new Error(message), { name: 'BuildMessage', position: { file: importer, line, column, lineText: '' } });
  }

  it('names the file, line, and column of each syntax error', () => {
    expect(explainModuleError(buildMessage('Unexpected =', 1, 15), importer)).toBe(`${importer}:1:15: Unexpected =`);
    const several = new AggregateError([buildMessage('Unexpected =', 1, 9), buildMessage('Unexpected =', 2, 9)], `2 errors building "${importer}"`);
    expect(explainModuleError(several, importer)).toBe(`${importer}:1:9: Unexpected =\n${importer}:2:9: Unexpected =`);
  });

  it('points an unresolved # import at the package.json imports instead of an install', () => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ imports: { '#lib/*': './lib/*' } }));
    const cause = Object.assign(nodeError('ERR_MODULE_NOT_FOUND', `Cannot find package '#lib' imported from ${importer}`), { specifier: '#lib/enums' });
    expect(explainModuleError(cause, importer)).toBe(
      `${cause.message}; #lib/enums is a package import: map it to a file under "imports" in ${path.join(dir, 'package.json')}`,
    );
  });

  it('explains a missing export of e2e, which Bun names by its file', () => {
    const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    const missing = new SyntaxError(`Export named 'expct' not found in module '${entry}'.`);
    expect(explainModuleError(missing, importer)).toContain('did you mean "expect"?');
    const removed = new SyntaxError(`Export named 'createAgent' not found in module '${entry.replace('index.js', 'agent/public.js')}'.`);
    expect(explainModuleError(removed, importer)).toContain('createAgent was removed from e2e/agent:');
    const other = new SyntaxError(`Export named 'nope' not found in module '${path.join(dir, 'lib.ts')}'.`);
    expect(explainModuleError(other, importer)).toBe(other.message);
  });
});
