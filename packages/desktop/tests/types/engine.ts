import { launch, type WindowScreen } from '@e2e-dev/core';
import { createTest, defineConfig, expect, test as e2eTest, type E2EConfig } from 'e2e';
import { desktop, test, type DesktopFixtures, type DesktopMouse, type DesktopScreen } from '../../src/index.ts';

// @ts-expect-error the app needs an installed bundle or a build
desktop({ app: {} });
desktop({ app: { bundleId: 'shop', appPath: 'Shop.app' } });
(desktop({ app: { bundleId: 'com.example.app' } }).platform satisfies 'macos' | 'windows' | undefined);

declare const fixtures: DesktopFixtures;
void (fixtures.context.screens() satisfies Promise<readonly DesktopScreen[]>);
void (fixtures.context.screens() satisfies Promise<readonly WindowScreen[]>);
void (fixtures.context.waitForScreen({ title: 'Settings' }) satisfies Promise<DesktopScreen>);
(fixtures.screen.mouse satisfies DesktopMouse);
void (fixtures.app.open({ timeout: 30_000 }) satisfies Promise<void>);
void (fixtures.app.open({ restart: true }) satisfies Promise<void>);
void (fixtures.context.app.close() satisfies Promise<void>);
// @ts-expect-error `app.open()` replaces it
void fixtures.context.launch();
// @ts-expect-error `app.close()` replaces it
void fixtures.context.closeApp();
fixtures.context.platform satisfies 'macos' | 'windows';
fixtures.context.metadata.driverVersion satisfies string;
// @ts-expect-error the members are flat: there is no `context.desktop`
  fixtures.context.desktop satisfies unknown;
// @ts-expect-error Windows are screens.
void fixtures.context.windows();
// @ts-expect-error the platform is `context.platform`, not metadata
fixtures.context.metadata.platform satisfies unknown;
// @ts-expect-error a desktop worker cannot launch a second client on its own target
void fixtures.launch({ name: 'second' });
// @ts-expect-error Desktop has no engine-specific fixture alias
fixtures.desktop satisfies unknown;
test('a desktop test can launch a client on another target', async ({ context, screen, launch: launchClient }) => {
  await screen.keyboard.press('Enter');
  await screen.mouse.move(10, 20, { steps: 3 });
  await screen.mouse.down({ button: 'left' });
  await screen.mouse.up();
  await expect(screen).toHaveTitle('Notes');
  await expect(screen).not.toHaveTitle('Settings');
  // @ts-expect-error desktop windows have no URL
  await expect(screen).toHaveURL('/');
  // @ts-expect-error the keyboard is `screen.keyboard`
  context.keyboard satisfies unknown;
  const buyer = await launchClient({ name: 'buyer', target: 'ios' });
  buyer.target satisfies string;
});
const launched = await launch(desktop({ app: { bundleId: 'com.example.app' } }));
((await launched.screens()) satisfies readonly WindowScreen[]);
((await launched.waitForScreen({ title: 'Settings' })) satisfies WindowScreen);
(launched.screen satisfies WindowScreen);
// @ts-expect-error the app opens its windows: a desktop context opens none of its own
void launched.newScreen();
const config = { targets: [{ engine: desktop({ app: { bundleId: 'com.apple.TextEdit' } }) }] } satisfies E2EConfig;
e2eTest.extend<{}, {}, typeof config>()('reads the windows', async ({ context, screen }) => {
  await context.screens() satisfies readonly WindowScreen[];
  screen satisfies WindowScreen;
});

// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => { context satisfies unknown; });
// @ts-expect-error context is a test fixture: a suite hook does not get it
e2eTest.extend<{}, {}, typeof config>().beforeAll(({ context }) => { context satisfies unknown; });

const createdDesktopTest = createTest(defineConfig({ targets: [{ engine: desktop({ app: { bundleId: 'com.apple.TextEdit' } }) }] }));
createdDesktopTest('requires an explicit launch target on desktop', async ({ context, launch: launchClient }) => {
  await context.app.close();
  // @ts-expect-error desktop requires a target
  await launchClient({ name: 'second' });
});
