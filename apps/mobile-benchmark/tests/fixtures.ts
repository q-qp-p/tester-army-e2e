import type { MobileContext, MobileScreen } from '@e2e-dev/mobile';
import { test as base } from '@e2e-dev/mobile';
import type { Locator } from 'e2e';
import { expect } from 'e2e';

export { expect } from 'e2e';

export const BUILDS: Readonly<Record<string, string | undefined>> = {
  ios: process.env.E2E_MOBILE_BENCHMARK_IOS_APP,
  android: process.env.E2E_MOBILE_BENCHMARK_ANDROID_APP,
};

export const QUICK = { tags: ['quick'] } as const;

const installed = new Set<string>();

export const test = base.extend<{ build: undefined }>({
  build: [
    async ({ context, platform }, use) => {
      const build = BUILDS[platform];
      const { deviceId } = context.unstable_raw;
      if (build !== undefined && !installed.has(deviceId)) {
        await context.app.install(build);
        installed.add(deviceId);
      }
      await use(undefined);
    },
    { auto: true },
  ],
});

export interface GapReasons {
  readonly ios?: string;
  readonly android?: string;
  readonly iosDevice?: string;
  readonly androidDevice?: string;
  readonly iosSimulator?: string;
  readonly androidEmulator?: string;
}

function physical(context: MobileContext): boolean {
  const { deviceId } = context.metadata;
  return context.platform === 'ios' ? !/^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/i.test(deviceId) : !deviceId.startsWith('emulator-');
}

function reasonHere(context: MobileContext, reasons: GapReasons): string | undefined {
  const ios = context.platform === 'ios';
  const onDevice = ios ? reasons.iosDevice : reasons.androidDevice;
  const onVirtual = ios ? reasons.iosSimulator : reasons.androidEmulator;
  return (ios ? reasons.ios : reasons.android) ?? (physical(context) ? onDevice : onVirtual);
}

function gapReason(context: MobileContext, reasons: GapReasons): string | undefined {
  return process.env.E2E_MOBILE_BENCHMARK_ENGINE === 'experimental' ? undefined : reasonHere(context, reasons);
}

export function knownGap(context: MobileContext, reasons: GapReasons): void {
  const reason = gapReason(context, reasons);
  if (reason !== undefined) base.fail(true, reason);
}

export function flakyGap(context: MobileContext, reasons: GapReasons): void {
  const reason = gapReason(context, reasons);
  if (reason !== undefined) base.skip(true, `flaky gap: ${reason}`);
}

export const SYSTEM_PROMPT_GAP: GapReasons = {
  iosSimulator:
    'the driver gives a system prompt two seconds to be pressed and confirmed, and on a busy host it runs out after pressing the button; passed 0 of 20 runs at a load average of 15',
  androidDevice: 'the driver presses where the button was read while the permission sheet is still sliding in, so the prompt stays up; passed 1 of 10 runs',
};

export const KEYBOARD_STAYS_UP: GapReasons = {
  iosDevice: 'on a physical iPhone the driver reports the keyboard dismissed while it is still up',
};

export function unsupported(context: MobileContext, reasons: GapReasons): void {
  const reason = reasonHere(context, reasons);
  if (reason !== undefined) base.skip(true, `unsupported: ${reason}`);
}

export async function outcome(action: Promise<unknown>): Promise<string> {
  return action.then(
    () => 'done',
    (error: unknown) => (error instanceof Error ? error.message.split('\n', 1)[0]! : String(error)),
  );
}

const REFUSAL_CODES: ReadonlySet<unknown> = new Set(['ACTION_FAILED', 'LOCATOR_NOT_FOUND']);

export async function attempt(action: Promise<unknown>): Promise<'done' | 'refused'> {
  return action.then(
    () => 'done',
    (error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && REFUSAL_CODES.has(error.code)) return 'refused';
      throw error;
    },
  );
}

export async function softKeyboardShown(screen: MobileScreen): Promise<boolean> {
  const until = Date.now() + 3_000;
  for (;;) {
    if (await screen.keyboard.isShown()) return true;
    if (Date.now() >= until) return false;
  }
}

export async function openScenario(
  context: MobileContext,
  name: string,
  launch: () => Promise<void> = async () => {
    await context.app.close();
    await context.app.open();
  },
): Promise<void> {
  const { screen } = context;
  await launch();
  const row = screen.getByLabel(`${name}. `, { exact: false });
  await expect(screen.getByLabel('Login Form. ', { exact: false })).toBeVisible();
  if (!(await row.isVisible())) await screen.scrollUntilVisible(row);
  await expect(row).toBeVisible();
  const shown = name === 'Bottom Tabs' ? screen.getByTestId('home-tab-content') : screen.getByText(name);
  const opened = async (): Promise<boolean> => (await row.isHidden()) && (await shown.isVisible());
  await row.tap();
  try {
    await expect.poll(opened, { timeout: 10_000 }).toBe(true);
  } catch {
    if (await row.isHidden()) {
      await screen.back();
      await expect.poll(async () => (await row.isVisible()) || (await opened()), { timeout: 5_000 }).toBe(true);
      if (await opened()) return;
    }
    await row.tap();
    await expect.poll(opened, { timeout: 10_000 }).toBe(true);
  }
}

const MOTION_PROOF = { timeout: 10_000, intervals: [200] };

export async function expectMoving(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  const first = await locator.boundingBox();
  expect(first).not.toBeNull();
  await expect.poll(async () => (await locator.boundingBox()) ?? first, MOTION_PROOF).not.toEqual(first);
}

export async function expectChanging(locator: Locator): Promise<void> {
  const first = await locator.textContent();
  await expect.poll(() => locator.textContent(), MOTION_PROOF).not.toBe(first);
}
