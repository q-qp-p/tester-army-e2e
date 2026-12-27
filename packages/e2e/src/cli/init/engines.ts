import os from 'node:os';
import { siblingDependency } from './versions.ts';

export interface EnginePreset {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly alternatives?: Readonly<Record<string, string>>;
  readonly imports: readonly string[];
  readonly targetComment?: string;
  readonly target: string;
  readonly settings: readonly string[];
  readonly file: string;
  readonly example: (options: string) => string;
  readonly aiExample: (options: string) => string;
  readonly needsAppUrl: boolean;
  readonly host?: NodeJS.Platform;
  readonly pointAtApp?: string;
  readonly platform: 'web' | 'ios' | 'android' | 'electron' | 'macos';
}

export function getEnginePresets() {
  const ios = os.platform() === 'darwin';
  return [
    {
      id: 'web',
      label: 'Web',
      hint: 'Chromium, Firefox, WebKit',
      dependencies: siblingDependency('@e2e-dev/web'),
      imports: ["import { web } from '@e2e-dev/web';"],
      target: `{
  engine: web({ app: { url: process.env.APP_URL ?? 'http://localhost:3000' } }),
  // Or let the runner start the dev server: declare
  // services: { app: server({ executable: 'npm', args: ['run', 'dev'], port: 3000 }) }
  // and open it with web({ app: { service: 'app' } }).
}`,
      settings: [],
      file: 'web',
      example: (options: string) => `test('app opens', ${options}async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.locator('body')).toBeVisible();
});
`,
      aiExample: (options: string) => `
// test('the agent opens settings', ${options}async ({ agent, screen }) => {
//   await screen.navigate('/');
//   await agent.act('open the settings page');
//   await expect(screen.getByRole('heading', 'Settings')).toBeVisible();
// });
`,
      needsAppUrl: true,
      platform: 'web',
    },
    {
      id: 'mobile',
      label: 'Mobile',
      hint: 'iOS, Android',
      dependencies: siblingDependency('@e2e-dev/mobile'),
      alternatives: siblingDependency('@e2e-dev/mobile-experimental'),
      imports: ["import { mobile } from '@e2e-dev/mobile';"],
      targetComment: ios ? "Replace Settings with your app's bundle id." : "Replace com.android.settings with your app's package name.",
      target: ios
        ? "{ name: 'ios', engine: mobile({ platform: 'ios', app: { bundleId: 'Settings' } }) }"
        : "{ name: 'android', engine: mobile({ platform: 'android', app: { bundleId: 'com.android.settings' } }) }",
      settings: ['  workers: 1,'],
      file: 'mobile',
      example: (options: string) => `test('Settings opens', ${options}async ({ app, screen }) => {
  await app.open();
  await expect(${ios ? "screen.getByRole('button', 'General')" : "screen.getByText('Network & internet')"}).toBeVisible();
});
`,
      aiExample: (options: string) => ios
        ? `
// test('the agent opens General', ${options}async ({ agent, app, screen }) => {
//   await app.open();
//   await agent.act('open General settings');
//   await expect(screen.locator('role=NavigationBar id=General')).toBeVisible();
// });
`
        : `
// test('the agent opens Network settings', ${options}async ({ agent, app, screen }) => {
//   await app.open();
//   await agent.act('open Network & internet settings');
//   await expect(screen.locator('id=com.android.settings:id/collapsing_toolbar')).toHaveText('Network & internet');
// });
`,
      needsAppUrl: false,
      pointAtApp: 'point the mobile target in e2e.config.ts at your app',
      platform: ios ? 'ios' : 'android',
    },
    {
      id: 'electron',
      label: 'Electron',
      hint: 'macOS, Windows, Linux',
      dependencies: siblingDependency('@e2e-dev/electron'),
      imports: ["import { electron } from '@e2e-dev/electron';"],
      targetComment: "appPath is your app's directory or main script.",
      target: "{ name: 'electron', engine: electron({ app: { appPath: '.' } }) }",
      settings: [],
      file: 'electron',
      example: (options: string) => `test('app opens', ${options}async ({ app, context }) => {
  await app.open();
  expect((await context.screens()).length).toBeGreaterThan(0);
});
`,
      aiExample: (options: string) => `
// test('the agent opens settings', ${options}async ({ agent, app, screen }) => {
//   await app.open();
//   await agent.act('open the settings page');
//   await expect(screen.getByRole('heading', 'Settings')).toBeVisible();
// });
`,
      needsAppUrl: false,
      pointAtApp: 'point the electron engine\'s app.appPath in e2e.config.ts at your Electron app',
      platform: 'electron',
    },
    {
      id: 'desktop',
      label: 'Desktop',
      hint: 'macOS',
      host: 'darwin',
      dependencies: siblingDependency('@e2e-dev/desktop'),
      imports: ["import { desktop } from '@e2e-dev/desktop';"],
      targetComment: "Replace com.apple.calculator with your app's bundle id, or set appPath to a built .app.",
      target: "{ name: 'macos', engine: desktop({ app: { bundleId: 'com.apple.calculator' } }) }",
      settings: [],
      file: 'desktop',
      example: (options: string) => `test('Calculator opens', ${options}async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('button', '7')).toBeVisible();
});
`,
      aiExample: (options: string) => `
// test('the agent adds two numbers', ${options}async ({ agent, app }) => {
//   await app.open();
//   await agent.act('add 2 and 3');
//   await agent.assert('the display shows 5');
// });
`,
      needsAppUrl: false,
      pointAtApp: 'point the macos target in e2e.config.ts at your app',
      platform: 'macos',
    },
  ] as const satisfies readonly EnginePreset[];
}

export type EngineId = ReturnType<typeof getEnginePresets>[number]['id'];
export const DEFAULT_ENGINE_IDS: readonly EngineId[] = ['web'];

export function getEnginePreset(id: EngineId): EnginePreset {
  const preset = getEnginePresets().find((entry) => entry.id === id);
  if (preset === undefined) throw new Error(`unknown engine: ${id}`);
  return preset;
}

export function getEnginePackages(accepts: (preset: EnginePreset) => boolean = () => true): Readonly<Record<string, string>> {
  const presets: readonly EnginePreset[] = getEnginePresets();
  return Object.fromEntries(presets.filter(accepts).flatMap(({ dependencies, alternatives }) => Object.entries({ ...dependencies, ...alternatives })));
}
