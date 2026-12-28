import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { manifestContract, needsDeclarationDiff } from './detect.ts';
import { diffPublicSurfaces, extractPublicSurface, parseDts, stripComments } from './dts.ts';

function writeWorkspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'e2e-dts-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

void test('stripComments removes line and block comments while keeping string literals intact', () => {
  const input = [
    '/** JSDoc comment */',
    "export type Url = 'https://example.com/*not-a-comment*/'; // trailing",
    'export type Note = "keep // inside";',
  ].join('\n');
  const stripped = stripComments(input);
  assert.ok(!stripped.includes('JSDoc'));
  assert.ok(!stripped.includes('trailing'));
  assert.ok(stripped.includes("'https://example.com/*not-a-comment*/'"));
  assert.ok(stripped.includes('"keep // inside"'));
});

void test('parseDts handles overloads, multi-declarator consts, strips private fields, and keeps private constructors', () => {
  const parsed = parseDts(`
    export declare function run(a: string): void;
    export declare function run(a: number): void;
    export declare const describe: (name: string) => void, beforeEach: (fn: () => void) => void;
    export declare const { afterEach, hooks: { afterAll } }: { afterEach: () => void; hooks: { afterAll: () => void } };
    export declare class Runner {
      private constructor();
      private secretState;
      private readonly queue;
      start(): Promise<void>;
    }
  `);
  assert.equal(parsed.declarations.get('run')?.length, 2);
  assert.ok(parsed.declarations.has('describe'));
  assert.ok(parsed.declarations.has('beforeEach'));
  assert.ok(parsed.declarations.has('afterEach'));
  assert.ok(parsed.declarations.has('afterAll'));
  assert.ok(!parsed.declarations.has('hooks'));
  const runner = parsed.declarations.get('Runner')?.[0] ?? '';
  assert.ok(runner.includes('private constructor();'));
  assert.ok(runner.includes('start(): Promise<void>;'));
  assert.ok(!runner.includes('secretState'));
  assert.ok(!runner.includes('queue'));
});

void test('parseDts keeps a block declaration whole when a type parameter defaults to an empty object type', () => {
  const parsed = parseDts(`
    export interface Context<Needs = {}> {
      readonly port: number;
    }
    export interface Options<Run extends (value: string) => void = () => void, Needs = {}> {
      context?: Context<Needs>;
    }
  `);
  assert.ok(parsed.declarations.get('Context')?.[0]?.includes('readonly port: number;'));
  assert.ok(parsed.declarations.get('Options')?.[0]?.includes('context?: Context<Needs>;'));
});

void test('extractPublicSurface ignores comments, private members, and unexported internal symbols in shared files', () => {
  const baseFiles: Record<string, string> = {
    'packages/mobile/package.json': JSON.stringify({
      name: '@e2e-dev/mobile',
      exports: { '.': { types: './dist/index.d.ts' } },
    }),
    'packages/mobile/dist/index.d.ts': `
      export { mobile } from './engine.ts';
      export type { FoldPose } from './surface.ts';
    `,
    'packages/mobile/dist/engine.d.ts': `
      import type { MobileOptions } from './options.ts';
      export declare function mobile(options: MobileOptions): void;
      export declare function internalBuildEngine(x: string): void;
    `,
    'packages/mobile/dist/options.d.ts': `
      export interface MobileOptions { readonly platform: 'ios' | 'android'; }
    `,
    'packages/mobile/dist/surface.d.ts': `
      export type FoldPose = 'closed' | 'open';
      export declare class AgentDeviceSurface {
        private helper;
        internalStep(): void;
      }
    `,
  };

  const headFiles = {
    ...baseFiles,
    'packages/mobile/dist/engine.d.ts': `
      /** Updated JSDoc only */
      import type { MobileOptions } from './options.ts';
      export declare function mobile(options: MobileOptions): void;
      export declare function internalBuildEngine(x: number, y: boolean): Promise<void>;
    `,
    'packages/mobile/dist/surface.d.ts': `
      /** Updated comment */
      export type FoldPose = 'closed' | 'open';
      export declare class AgentDeviceSurface {
        private helper;
        private newPrivateField;
        internalStep(extra: number): void;
        brandNewInternalMethod(): void;
      }
    `,
  };

  const baseRoot = writeWorkspace(baseFiles);
  const headRoot = writeWorkspace(headFiles);
  try {
    const baseSurface = extractPublicSurface(baseRoot);
    const headSurface = extractPublicSurface(headRoot);
    assert.deepEqual(diffPublicSurfaces(baseSurface, headSurface), []);
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
    rmSync(headRoot, { recursive: true, force: true });
  }
});

void test('extractPublicSurface detects transitive public type changes and ignores wildcard internal subpaths', () => {
  const baseFiles: Record<string, string> = {
    'packages/core/package.json': JSON.stringify({
      name: '@e2e-dev/core',
      exports: {
        '.': { types: './dist/index.d.ts' },
        './lib/*': { types: './dist/*.d.ts' },
      },
    }),
    'packages/core/dist/index.d.ts': `
      export { launch } from './launch.ts';
    `,
    'packages/core/dist/launch.d.ts': `
      import type { LaunchOptions } from './options.ts';
      export declare function launch(options?: LaunchOptions): Promise<void>;
    `,
    'packages/core/dist/options.d.ts': `
      export interface LaunchOptions { readonly timeout?: number; }
    `,
    'packages/core/dist/internal-only.d.ts': `
      export declare function internalHelper(): string;
    `,
  };

  const internalOnlyHead = {
    ...baseFiles,
    'packages/core/dist/internal-only.d.ts': `
      export declare function internalHelper(changed: number): boolean;
    `,
  };

  const publicChangeHead = {
    ...baseFiles,
    'packages/core/dist/options.d.ts': `
      export interface LaunchOptions { readonly timeout?: number; readonly retries?: number; }
    `,
  };

  const baseRoot = writeWorkspace(baseFiles);
  const internalRoot = writeWorkspace(internalOnlyHead);
  const publicRoot = writeWorkspace(publicChangeHead);
  try {
    const baseSurface = extractPublicSurface(baseRoot);
    assert.deepEqual(diffPublicSurfaces(baseSurface, extractPublicSurface(internalRoot)), []);
    assert.deepEqual(diffPublicSurfaces(baseSurface, extractPublicSurface(publicRoot)), ['core']);
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
    rmSync(internalRoot, { recursive: true, force: true });
    rmSync(publicRoot, { recursive: true, force: true });
  }
});

void test('manifestContract and needsDeclarationDiff classify manifests and build inputs', () => {
  assert.equal(manifestContract(undefined), undefined);
  assert.equal(manifestContract({ name: 'priv', private: true, exports: { '.': './dist/index.js' } }), undefined);
  assert.notEqual(
    manifestContract({ name: 'e2e', exports: { '.': './dist/index.js' } }),
    manifestContract({ name: 'e2e', exports: { '.': './dist/index.js', './video': './dist/video.js' } }),
  );
  assert.equal(
    manifestContract({ name: 'e2e', version: '0.1.0', exports: { '.': './dist/index.js' } }),
    manifestContract({ name: 'e2e', version: '0.2.0', exports: { '.': './dist/index.js' } }),
  );

  assert.equal(needsDeclarationDiff(['docs/guide.mdx', 'packages/web/tests/unit/a.test.ts']), false);
  assert.equal(needsDeclarationDiff(['packages/web/src/options.ts']), true);
  assert.equal(needsDeclarationDiff(['packages/web/src/locator.test.ts']), false);
  assert.equal(needsDeclarationDiff(['tsconfig.base.json']), true);
});

void test('extractPublicSurface distinguishes type-only vs value exports, preserves literal whitespace, and skips string-literal names', () => {
  const baseFiles: Record<string, string> = {
    'packages/e2e/package.json': JSON.stringify({
      name: 'e2e',
      exports: { '.': { types: './dist/index.d.ts' } },
    }),
    'packages/e2e/dist/index.d.ts': `
      export { AgentError } from './err.ts';
      export type { Mode } from './mode.ts';
    `,
    'packages/e2e/dist/err.d.ts': `
      export declare class AgentError extends Error {}
    `,
    'packages/e2e/dist/mode.d.ts': `
      export type Mode = 'InternalOptions' | 'a b';
      interface InternalOptions { readonly x: number; }
    `,
  };

  const typeOnlyReExport = {
    ...baseFiles,
    'packages/e2e/dist/index.d.ts': `
      export { type AgentError } from './err.ts';
      export type { Mode } from './mode.ts';
    `,
  };
  const stmtTypeOnlyReExport = {
    ...baseFiles,
    'packages/e2e/dist/index.d.ts': `
      export type { AgentError } from './err.ts';
      export type { Mode } from './mode.ts';
    `,
  };
  const literalWhitespace = {
    ...baseFiles,
    'packages/e2e/dist/mode.d.ts': `
      export type Mode = 'InternalOptions' | 'a  b';
      interface InternalOptions { readonly x: number; }
    `,
  };
  const internalNameCollision = {
    ...baseFiles,
    'packages/e2e/dist/mode.d.ts': `
      export type Mode = 'InternalOptions' | 'a b';
      interface InternalOptions { readonly x: string; readonly y: boolean; }
    `,
  };

  const roots = [baseFiles, typeOnlyReExport, stmtTypeOnlyReExport, literalWhitespace, internalNameCollision].map(writeWorkspace);
  try {
    const [base, typeOnly, stmtTypeOnly, ws, collision] = roots.map(extractPublicSurface);
    assert.deepEqual(diffPublicSurfaces(base!, typeOnly!), ['e2e']);
    assert.deepEqual(diffPublicSurfaces(typeOnly!, stmtTypeOnly!), []);
    assert.deepEqual(diffPublicSurfaces(base!, ws!), ['e2e']);
    assert.deepEqual(diffPublicSurfaces(base!, collision!), []);
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

function changedBetween(base: string, head: string, shared: Record<string, string> = {}): string[] {
  const manifest = JSON.stringify({ name: '@e2e-dev/mobile', exports: { '.': { types: './dist/index.d.ts' } } });
  const roots = [base, head].map((index) =>
    writeWorkspace({ ...shared, 'packages/mobile/package.json': manifest, 'packages/mobile/dist/index.d.ts': index }),
  );
  try {
    const [before, after] = roots.map(extractPublicSurface);
    return diffPublicSurfaces(before!, after!);
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
}

const SESSION = 'export interface Session { readonly client: DeviceSessionClient; }';

for (const [title, base, head] of [
  [
    'another type is imported under the same local name',
    `import type { AgentDeviceClient as DeviceSessionClient } from 'agent-device';\n${SESSION}`,
    `import type { DeviceBootOptions as DeviceSessionClient } from 'agent-device';\n${SESSION}`,
  ],
  [
    'the same name is imported from another module',
    `import type { DeviceSessionClient } from 'agent-device';\n${SESSION}`,
    `import type { DeviceSessionClient } from 'agent-device/next';\n${SESSION}`,
  ],
  [
    'a default import moves to another module',
    `import DeviceSessionClient from 'agent-device';\n${SESSION}`,
    `import DeviceSessionClient from 'other-device';\n${SESSION}`,
  ],
  [
    'a namespace import moves to another module',
    `import type * as device from 'agent-device';\nexport interface Session { readonly client: device.Client; }`,
    `import type * as device from 'other-device';\nexport interface Session { readonly client: device.Client; }`,
  ],
  [
    'a combined default and namespace import moves to another module',
    `import DefaultClient, * as device from 'agent-device';\nexport interface Session { readonly a: DefaultClient; readonly b: device.Client; }`,
    `import DefaultClient, * as device from 'other-device';\nexport interface Session { readonly a: DefaultClient; readonly b: device.Client; }`,
  ],
  [
    'an import exported under its local name stands for another value',
    `import { ensureDaemon as DeviceSession } from 'agent-device';\nexport { DeviceSession };`,
    `import { stopDaemon as DeviceSession } from 'agent-device';\nexport { DeviceSession };`,
  ],
  [
    'an import exported as a type stands for another type',
    `import type { AgentDeviceClient as DeviceSessionClient } from 'agent-device';\nexport type { DeviceSessionClient };`,
    `import type { DeviceBootOptions as DeviceSessionClient } from 'agent-device';\nexport type { DeviceSessionClient };`,
  ],
  [
    'a dependency named like a workspace package with a suffix stands for another type',
    `import type { AgentDeviceClient as DeviceSessionClient } from '@e2e-dev/mobile-kit';\n${SESSION}`,
    `import type { DeviceBootOptions as DeviceSessionClient } from '@e2e-dev/mobile-kit';\n${SESSION}`,
  ],
  [
    'the first of two imports stands for another type',
    `import type { AgentDeviceClient as First, DeviceInfo as Second } from 'agent-device';\nexport interface Session { readonly a: First; readonly b: Second; }`,
    `import type { DeviceBootOptions as First, DeviceInfo as Second } from 'agent-device';\nexport interface Session { readonly a: First; readonly b: Second; }`,
  ],
] as const) {
  void test(`extractPublicSurface reports a change when ${title}`, () => {
    assert.deepEqual(changedBetween(base, head), ['mobile']);
  });
}

const INTERNAL = {
  'packages/mobile/dist/barrel.d.ts': `export type { Client } from './types.ts';`,
  'packages/mobile/dist/types.d.ts': 'export interface Client { readonly id: string; }',
  'packages/core/package.json': JSON.stringify({
    name: '@e2e-dev/core',
    exports: { '.': { types: './dist/index.d.ts' }, './engine': { types: './dist/engine.d.ts' }, './lib/*': { types: './dist/*.d.ts' } },
  }),
  'packages/core/dist/index.d.ts': `export type { DeviceSessionClient } from './types.ts';`,
  'packages/core/dist/engine.d.ts': `export type { DeviceSessionClient } from './types.ts';`,
  'packages/core/dist/types.d.ts': 'export interface DeviceSessionClient { readonly id: string; }',
};

for (const [title, expected, base, head] of [
  [
    'reports no change when an import moves between entry points of another workspace package',
    [],
    `import type { DeviceSessionClient } from '@e2e-dev/core';\n${SESSION}`,
    `import type { DeviceSessionClient } from '@e2e-dev/core/engine';\n${SESSION}`,
  ],
  [
    'reports no change when an import moves from a workspace lib path to an entry point',
    [],
    `import type { DeviceSessionClient } from '@e2e-dev/core/lib/types';\n${SESSION}`,
    `import type { DeviceSessionClient } from '@e2e-dev/core/engine';\n${SESSION}`,
  ],
  [
    'reports no change when an import is re-pointed from a barrel to the declaring file and the barrel stays reachable',
    [],
    `import type { Client } from './barrel.ts';\nexport type { Client as PublicClient } from './barrel.ts';\nexport interface Session { readonly client: Client; }`,
    `import type { Client } from './types.ts';\nexport type { Client as PublicClient } from './barrel.ts';\nexport interface Session { readonly client: Client; }`,
  ],
  [
    'reports no change when no public declaration reaches the changed import',
    [],
    `import type { AgentDeviceClient as Internal } from 'agent-device';\ninterface Hidden { readonly client: Internal; }\nexport type Mode = 'Internal';`,
    `import type { DeviceBootOptions as Internal } from 'agent-device';\ninterface Hidden { readonly client: Internal; }\nexport type Mode = 'Internal';`,
  ],
  [
    'reports no change when separate default and namespace imports are combined',
    [],
    `import DefaultClient from 'agent-device';\nimport * as device from 'agent-device';\nexport interface Session { readonly a: DefaultClient; readonly b: device.Client; }`,
    `import DefaultClient, * as device from 'agent-device';\nexport interface Session { readonly a: DefaultClient; readonly b: device.Client; }`,
  ],
  [
    'reports no change when only the type modifier of an import statement changes',
    [],
    `import type { DeviceSessionClient } from 'agent-device';\n${SESSION}`,
    `import { DeviceSessionClient } from 'agent-device';\n${SESSION}`,
  ],
  [
    'still reports a type-only export of an import that becomes a value export',
    ['mobile'],
    `import { DeviceSessionClient } from 'agent-device';\nexport type { DeviceSessionClient };`,
    `import { DeviceSessionClient } from 'agent-device';\nexport { DeviceSessionClient };`,
  ],
] as const) {
  void test(`extractPublicSurface ${title} (guard)`, () => {
    assert.deepEqual(changedBetween(base, head, INTERNAL), [...expected]);
  });
}
