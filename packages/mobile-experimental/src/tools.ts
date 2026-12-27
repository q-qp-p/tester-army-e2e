import type { Tool } from 'ai';
import { z } from 'zod';
import { defineTool, type DefinedTool, type ToolAnnotations } from '@e2e-dev/core/agent';
import { EngineError, TestError, type Engine } from '@e2e-dev/core/engine';
import { rawSession, type DeviceSession } from './device.ts';
import { runtimeOf } from './engine.ts';
import { isAppNotInstalled } from './errors.ts';
import { REMOTE_KEYS } from './remote.ts';
import type { Operation } from './support.ts';
import type { NativeMobileSurface } from './surface.ts';
import type { FoldPose } from './wire.ts';
import type { MobileRuntime } from './worker.ts';

function deviceTool<INPUT>(definition: Tool<INPUT, string>): Tool<INPUT, string> {
  return definition;
}

function requireRuntime(engine: Engine): MobileRuntime {
  const runtime = runtimeOf(engine);
  if (runtime === undefined) {
    throw new EngineError('INVALID_STATE', 'device tools of @e2e-dev/mobile-experimental need the engines its own mobile() returns; import mobile() from @e2e-dev/mobile-experimental and the tools from @e2e-dev/mobile-experimental/tools', {
      retryable: false,
    });
  }
  return runtime;
}

function runningSurface(runtimes: readonly MobileRuntime[]): NativeMobileSurface {
  const running = [...new Set(runtimes.flatMap((runtime) => [...runtime.open]))];
  const [surface] = running;
  if (surface === undefined || running.length > 1) {
    throw new EngineError(
      'INVALID_STATE',
      running.length === 0
        ? 'no mobile test is running; device tools act inside a test only'
        : 'several mobile devices are open in one worker; tools cannot pick a device',
      { retryable: false },
    );
  }
  return surface;
}

/**
 * The open handle's raw driver session, for a custom tool that needs
 * capabilities e2e does not wrap yet: the object a test reads from `context.unstable_raw`,
 * with the open driver of its device. Pass every
 * device engine the config declares. With no handle open it throws
 * `INVALID_STATE`. Driver calls are not steps, and like `unstable_raw` this
 * can change in any release.
 */
export function unstable_deviceSession(...engines: readonly [Engine, ...Engine[]]): DeviceSession {
  return rawSession(runningSurface(engines.map(requireRuntime)));
}

function appUnderTest(surface: NativeMobileSurface): string {
  const app = surface.pinnedApp;
  if (app === undefined) {
    throw new EngineError(
      'INVALID_STATE',
      "this target pins no app under test (no app.bundleId or app.appPath), so open_app needs the app's bundle id, package, or display name",
      { retryable: false },
    );
  }
  return app;
}

const TOOL_TIMEOUT_MS = 60_000;

function toolCall({ abortSignal }: { abortSignal?: AbortSignal }): Operation {
  return { timeoutMs: TOOL_TIMEOUT_MS, signal: abortSignal ?? new AbortController().signal };
}

function pack(engines: readonly Engine[]): { active: () => NativeMobileSurface; annotate: (mutates: boolean) => ToolAnnotations } {
  const runtimes = engines.map(requireRuntime);
  const platforms = [...new Set(runtimes.map((runtime) => runtime.options.platform))];
  return {
    active: () => runningSurface(runtimes),
    annotate: (mutates) => ({ mutates, platforms }),
  };
}

/**
 * Builds the tool pack for one or more mobile engines, keyed the way
 * an agents entry's `tools` expects. Pass every device engine a config
 * declares: tool names are fixed, so two packs cannot be merged, and each
 * tool is offered only on the platforms those engines drive. At execution
 * the pack dispatches to the one surface with a handle open in this worker.
 *
 * Mutating tools are recorded as replay gaps by the trace cache; a step that
 * stays within the grammar verbs replays zero-turn, so prefer the engine's
 * `app.bundleId` over `open_app` when a test always starts in the same app.
 */
export function mobileTools(
  ...engines: readonly [Engine, ...Engine[]]
): Readonly<Record<string, DefinedTool>> {
  const { active, annotate } = pack(engines);

  return {
    open_app: defineTool(
      deviceTool({
        description:
          'Bring an app to the foreground. Omit app to return to the app under test, e.g. after a system sheet or another app took over the screen; pass a bundle id, package, or display name (e.g. "Settings") only for another app. Set relaunch to restart it fresh. Takes an app, not a URL: a link is refused.',
        inputSchema: z.object({ app: z.string().min(1).optional(), relaunch: z.boolean().optional() }),
        execute: async ({ app, relaunch }, options) => {
          const surface = active();
          const target = app ?? appUnderTest(surface);
          try {
            await surface.openApp(target, { relaunch: relaunch === true }, toolCall(options));
          } catch (error) {
            if (app === undefined || !isAppNotInstalled(error)) throw error;
            throw new TestError(
              'INVALID_ARGUMENT',
              `open ${target} failed: no installed app matches that name. Omit app to return to the app under test, or pass an installed app's exact bundle id or package.`,
              { retryable: false, cause: error },
            );
          }
          return app === undefined ? `Opened the app under test (${target}).` : `Opened ${app}.`;
        },
      }),
      annotate(true),
    ),
    alert: defineTool(
      deviceTool({
        description:
          'Accept or dismiss a visible system alert or permission prompt. Use it when the alert\'s buttons are not listed on screen; a listed button tapped by id is the same tap and replays from the trace cache, this tool does not.',
        inputSchema: z.object({ action: z.enum(['accept', 'dismiss']) }),
        execute: async ({ action }, options) => {
          await active().screenCommand('alert', (driver, call) => driver.alert(action, call), toolCall(options));
          return `Alert ${action}ed.`;
        },
      }),
      annotate(true),
    ),
  };
}

/**
 * The TV remote as an agent tool, for engines that drive an Android TV or an
 * Apple TV: spread it beside `mobileTools`. It is a pack of its own, so a
 * config with no TV offers no remote. Tools are offered by platform: when a
 * phone target shares the TV's platform, put the pack on a named agent that
 * the TV tests select.
 */
export function tvTools(
  ...engines: readonly [Engine, ...Engine[]]
): Readonly<Record<string, DefinedTool>> {
  const { active, annotate } = pack(engines);
  return {
    tv_remote: defineTool(
      deviceTool({
        description:
          "Press a button on the TV's remote, up to 20 times in one call. A TV has no touch screen: the D-pad (up, down, left, right) moves the focus and select activates what is focused. back and menu leave a screen, home opens the launcher, and the media keys control playback (an Apple TV has none).",
        inputSchema: z.object({ key: z.enum(REMOTE_KEYS), times: z.number().int().min(1).max(20).optional() }),
        execute: async ({ key, times = 1 }, options) => {
          const surface = active();
          const operation = toolCall(options);
          for (let pressed = 0; pressed < times; pressed += 1) {
            await surface.screenCommand('tv_remote', (driver, call) => driver.pressRemote(key, call), operation);
          }
          return times === 1 ? `Pressed ${key} on the remote.` : `Pressed ${key} on the remote ${String(times)} times.`;
        },
      }),
      annotate(true),
    ),
  };
}

const FOLD_POSES = ['closed', 'half-open', 'open'] as const satisfies readonly FoldPose[];

const FOLDED: Readonly<Record<FoldPose, string>> = {
  closed: 'Folded the device closed; the app is on the outer display.',
  'half-open': 'Folded the device half-open; the app is on the inner display.',
  open: 'Unfolded the device flat; the app is on the inner display.',
};

/**
 * The hinge as an agent tool, for engines that drive a foldable: the iPhone
 * Duo simulator or a foldable Android emulator. Spread it beside
 * `mobileTools`. It is a pack of its own, so a config with no foldable offers
 * no hinge. Tools are offered by platform: when a device without a hinge
 * shares the foldable's platform, put the pack on a named agent that the
 * foldable tests select, since that device answers `UNSUPPORTED_CAPABILITY`.
 */
export function foldTools(
  ...engines: readonly [Engine, ...Engine[]]
): Readonly<Record<string, DefinedTool>> {
  const { active, annotate } = pack(engines);
  return {
    fold: defineTool(
      deviceTool({
        description:
          'Fold or unfold a foldable device. closed puts the app on the outer (cover) display, open lays the inner display flat, and half-open bends it like a book. The app moves to the other display and can change its layout, so read the screen again before the next action. On the iPhone Duo simulator a fold takes 10 to 16 seconds.',
        inputSchema: z.object({ pose: z.enum(FOLD_POSES) }),
        execute: async ({ pose }, options) => {
          await active().screenCommand('fold', (driver, call) => driver.fold(pose, call), toolCall(options));
          return FOLDED[pose];
        },
      }),
      annotate(true),
    ),
  };
}
