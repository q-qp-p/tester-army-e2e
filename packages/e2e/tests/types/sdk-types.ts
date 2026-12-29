import { createReadStream } from 'node:fs';
import { z } from 'zod';
import { ctrf, json, junit, line, list as listReporter, markdown } from '../../src/reporters.ts';
import {
  credentials,
  createTest,
  defineConfig,
  defineService,
  expect,
  secrets,
  server,
  unique,
  test,
  type ActionDetails,
  type ActionOptions,
  type ActionEvent,
  type ActionName,
  type Agent,
  type APIRequest,
  type APIRequestError,
  type WebResponse,
  type App,
  type ArtifactStore,
  type AsyncExpectation,
  type Context as TestContext,
  type E2EConfig,
  type ServerContext,
  type ServerOptions,
  type ServerValue,
  type ExecutorVerb,
  type FinishedRun,
  type KeyModifier,
  type Locator,
  type ModelInstance,
  type NoticeLevel,
  type NoticeSource,
  type PointDragResult,
  type PointHit,
  type PointTapResult,
  type PollExpectation,
  type RecordingMode,
  type Reporter,
  type Role,
  type RoleAlias,
  type RunEvent,
  type RunEventOf,
  type RunExitCode,
  type RunStatus,
  type Screen,
  type ScreenshotScale,
  type Secret,
  type Service,
  type SetupOptions,
  type StepExecutor,
  type StepExecutorContext,
  type StepVerdict,
  type ReplayCheck,
  type StepTurn,
  type StoredArtifact,
  type StoredArtifactLink,
  type Target,
  type TestFilter,
  type TestFilterCandidate,
  type TestFilterContext,
  type TestAPI,
  type TestOptions,
  type TestRegistrar,
  type EachRegistrar,
  type Unique,
  type CacheStore,
  type ExecutorObservation,
  type ValueExpectation,
  type StandardSchemaV1,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  foldLastRun,
} from '../../src/index.ts';
import type {
  ContextBase,
  WindowScreens,
  EngineExtensionOf,
  Engine,
  EngineCall,
  EngineDisposeOptions,
  EngineEvent,
  EngineExtension,
  EngineObserveOptions,
  EngineLaunchOptions,
  EngineSessionHandle,
  EngineSnapshot,
  EngineStepFactory,
  EngineRuntime,
} from '../../src/engine/index.ts';
import {
  BASE_RULES,
  createGrammarTools,
  createToolLoopExecutor,
  createVerdictTool,
  defineTool,
  getToolContext,
  isRuntimeHardStop,
  redactSecrets,
  redactStepText,
  registerProviderKey,
  registerProviderKeys,
  VERDICT_RULES,
  type ScreenOutput,
} from '../../src/agent/public.ts';
import type { AgentToolFactory, Report, ServiceMap, ServiceNeeds, ServiceValues, TestFixtures, WorkerFixtures } from '../../src/index.ts';
import type { VideoAssertionOptions, VideoWindow } from '../../src/experimental/video-review.ts';
import type { ToolSet } from 'ai';
import type { LanguageModelV2, LanguageModelV3, LanguageModelV4 } from '@ai-sdk/provider';
import { chatgpt } from '../../src/oauth/chatgpt.ts';
import { copilot } from '../../src/oauth/copilot.ts';
import { grok } from '../../src/oauth/grok.ts';
import { opencodeConsole } from '../../src/oauth/opencode-console.ts';
import {
  builtInAgent, defineExecutor, type CacheStore as CoreCacheStore, type StepExecutor as CoreStepExecutor,
} from '@e2e-dev/core/agent';
import { launch, prepare, secrets as coreSecrets, type Context, type WindowContext, type Secrets as CoreSecrets } from '@e2e-dev/core';
import { mobile } from '../../../mobile/dist/engine-entry.js';
import { electron } from '../../../electron/dist/engine-entry.js';
import { web as webEngine, type FrameScreen, type WebEngine, type WebFixtures, type WebScreen } from '@e2e-dev/web';
import type { WindowScreen } from '@e2e-dev/core';
import { locatorBrand, secretBrand } from '@e2e-dev/core/lib/internal/brands';
import { callAborted, CallBudget, defineEngine, portableAppPath, raceAbort, translateCallFailure, waitDeadline, type CallFailureTranslation, type EngineService } from '../../src/engine/index.ts';
// @ts-expect-error isDefinedTool left e2e/agent: config loading checks each tools entry itself
import { isDefinedTool } from '../../src/agent/public.ts';
// @ts-expect-error createAgent left e2e/agent: an agents entry is the plain object it took
import { createAgent } from '../../src/agent/public.ts';
// @ts-expect-error BLOCKABLE_CODES left e2e: a blocked verdict carries any code the errors reference marks blocked
import { BLOCKABLE_CODES } from '../../src/index.ts';
// @ts-expect-error list is e2e/runner: importing e2e does not load the runner
import { list as listFromE2E } from '../../src/index.ts';
// @ts-expect-error suite execution belongs to e2e/runner, not the test SDK
import { run as runFromE2E } from '../../src/index.ts';
// @ts-expect-error exploration belongs to e2e/runner, not the test SDK
import { explore as exploreFromE2E } from '../../src/index.ts';
// @ts-expect-error openHost was removed from e2e/runner: use launch() from @e2e-dev/core
import { openHost as removedOpenHost } from '../../src/runner.ts';
import {
  ConfigurationError,
  explore,
  type ExploreOptions,
  type ExploreResult,
  isE2EError,
  list,
  type ListedPair,
  type ListOptions,
  run,
  type RunEventSink,
  type RunOptions,
  type RunResult,
  type SerializedError,
  type StepProgress,
} from '../../src/runner.ts';

isDefinedTool;
createAgent;
BLOCKABLE_CODES;
listFromE2E;
runFromE2E;
exploreFromE2E;
removedOpenHost;

declare const agent: Agent;
declare const appFixture: TestFixtures['app'];
declare const coreApp: App;
// @ts-expect-error restart is an open option on the fixture too
void appFixture.restart();
// @ts-expect-error generic fixtures take the same options as context.app
void appFixture.open('/cart');
// @ts-expect-error a plain app has no screenshot: screen.screenshot() replaces it
void coreApp.screenshot();
void (coreApp.open({ restart: true, timeout: 1_000 }) satisfies Promise<void>);
// @ts-expect-error app.open() takes options, not a path: screen.navigate() opens one
void coreApp.open('/cart');
void (coreApp.close({ timeout: 1_000 }) satisfies Promise<void>);
declare const remoteStore: CacheStore;
// @ts-expect-error TraceCacheStore is CacheStore: the store serves the replay cache
declare const renamedStore: import('../../src/index.ts').TraceCacheStore;
renamedStore;
declare const artifactStore: ArtifactStore;
const checkType = (_value: unknown): void => {};

const toolContext = getToolContext({});
void toolContext.observe({ tree: true });
// @ts-expect-error project tools have no computed-style reader
toolContext.read;
declare const asyncExpectation: AsyncExpectation;
declare const screen: Screen;
declare const engine: Engine;
declare const targets: readonly Target[];
declare const toyWorker: EngineRuntime;
const toyStart = async (): Promise<EngineRuntime> => toyWorker;
type ToyEngine = Engine<undefined>;
declare function startExtending<const Extension extends EngineExtension>(extend: (step: EngineStepFactory, screen: Screen) => Extension): () => Promise<EngineRuntime<Extension>>;

void (async () => {
  await screen.startRecording({ name: 'dialog' });
  const videos = await screen.stopRecording();
  const [video] = videos;
  const reference: VideoWindow = { videos, start: 0 };
  const native = { prompt: 'Check rotation', model: 'gpt-6.3-astra', provider: (await import('@ai-sdk/openai')).openai };
  const review: VideoAssertionOptions = { reference, duration: 800, native: { ...native, allowUnredactedUpload: true } };
  await (expect(reference, 'playback').toPassVideoReview(review) satisfies Promise<void>);
  await expect(reference).not.toPassVideoReview(review);
  await expect.soft(reference).toPassVideoReview(review);
  await expect.soft(reference).not.toPassVideoReview(review);
  expect(reference).toEqual(reference);
  // @ts-expect-error a recording alone has no start offset
  void expect(videos).toPassVideoReview(review);
  // @ts-expect-error no repeated, billable video reads from polling
  void expect.poll(() => reference).toPassVideoReview(review);
  // @ts-expect-error uploading requires affirmative consent
  void expect(reference).toPassVideoReview({ reference, duration: 800, native });
  // @ts-expect-error no implicit model or provider
  void expect(reference).toPassVideoReview({ reference, duration: 800 });
  if ('path' in video) video.path satisfies string;
  else video.url satisfies string;
  // @ts-expect-error a video is a file or a link; narrow before reading the path
  video.path;
})();

void (screen.tree() satisfies Promise<string>);
void (screen.debug({ timeout: 1000 }) satisfies Promise<void>);
// @ts-expect-error tree reads the whole screen; a locator does not scope it
void screen.getByRole('list').tree();
void (screen.pause() satisfies Promise<void>);
// @ts-expect-error pause stops the whole test, so a locator doesn't scope it
void screen.getByRole('list').pause();
// @ts-expect-error pause doesn't take options
void screen.pause({ timeout: 1000 });
void (screen.tapAt({ x: 1, y: 1 }) satisfies Promise<void>);
void (screen.getByRole('list').tap({ position: { x: 1, y: 1 } }) satisfies Promise<void>);
// @ts-expect-error tapAt taps the viewport, not a point of the locator
void screen.getByRole('list').tapAt({ x: 1, y: 1 });
// @ts-expect-error doubleTapAt taps the viewport, not a point of the locator
void screen.getByRole('list').doubleTapAt({ x: 1, y: 1 });
// @ts-expect-error debug prints the whole screen
void screen.getByRole('list').debug();
// @ts-expect-error keys go to whatever holds focus, so a locator has no keyboard
screen.getByRole('list').keyboard;
// @ts-expect-error a locator swipes in a direction; a path between viewport points is the screen's
void screen.getByRole('list').swipe({ from: { x: 1, y: 1 }, to: { x: 1, y: 9 } });
void (screen.getByRole('list').swipe({ direction: 'down', timeout: 1000 }) satisfies Promise<void>);
void (screen.getByRole('list').scrollTo('bottom') satisfies Promise<void>);
void (screen.getByRole('list').scrollUntilVisible(screen.getByText('Last')) satisfies Promise<void>);

declare const disposeOptions: EngineDisposeOptions;
disposeOptions.reuseSignal satisfies AbortSignal | undefined;
({ signal: disposeOptions.signal, reuseSignal: new AbortController().signal }) satisfies EngineDisposeOptions;
// @ts-expect-error reuse is a revocable permission, not a yes or no: a parent gone mid-dispose revokes it.
({ signal: disposeOptions.signal, reuseSignal: true }) satisfies EngineDisposeOptions;
// @ts-expect-error reuse permission cannot be reassigned by an engine.
disposeOptions.reuseSignal = new AbortController().signal;
disposeOptions.timeoutMs satisfies number | undefined;
({ signal: disposeOptions.signal, timeoutMs: 100 }) satisfies EngineDisposeOptions;
({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy', start: toyStart }) satisfies ToyEngine;
({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy' }) satisfies ToyEngine;
// @ts-expect-error there is no attempt lifecycle: open begins a handle and its dispose ends it
({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy', start: toyStart, async endAttempt() {} }) satisfies ToyEngine;
({ back: async (call: EngineCall) => { call.timeoutMs; }, dispose: async () => {} }) satisfies EngineSessionHandle;
// @ts-expect-error CSS inspection is outside the engine contract
'readStyle' satisfies keyof EngineSessionHandle;
// @ts-expect-error an operation is the handle's, never the engine's
({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy', start: toyStart, back: async (call: EngineCall) => { call.timeoutMs; } }) satisfies ToyEngine;
({
  // @ts-expect-error a handle's operation takes no handle: the call is its only parameter
  back: async (handle: EngineSessionHandle, call: EngineCall) => { [handle, call.timeoutMs]; },
  dispose: async () => {},
}) satisfies EngineSessionHandle;

({ pixels: false, pixelFallback: true, scale: 'device' }) satisfies EngineObserveOptions;
interface CustomSnapshot extends EngineSnapshot { readonly projectMetadata?: string }
interface CustomExecutorObservation extends ExecutorObservation { readonly projectMetadata?: string }
declare const customSnapshot: CustomSnapshot;
declare const customExecutorObservation: CustomExecutorObservation;
customSnapshot satisfies EngineSnapshot;
customExecutorObservation satisfies ExecutorObservation;
declare const engineSnapshot: EngineSnapshot;
engineSnapshot.treeUnavailable satisfies true | undefined;
// @ts-expect-error unavailable semantics are explicitly true or absent, never a separate false state.
({ ...engineSnapshot, treeUnavailable: false }) satisfies EngineSnapshot;
// @ts-expect-error an engine returns the screen as drawn and counts no masks
({ ...engineSnapshot, maskedRegionCount: 1 }) satisfies EngineSnapshot;
engineSnapshot.keyboardVisible satisfies boolean | undefined;
customExecutorObservation.keyboardVisible satisfies boolean | undefined;
// @ts-expect-error the keyboard state carries no band or reason, only whether one is showing.
({ ...engineSnapshot, keyboardVisible: { kind: 'visible' } }) satisfies EngineSnapshot;

// @ts-expect-error targets is required
({ cache: 'read-write' }) satisfies E2EConfig;
({ targets, cache: 'read-write' }) satisfies E2EConfig;
({ targets, failOnSkippedFailure: true }) satisfies E2EConfig;
({ targets, maxDuration: 900_000 }) satisfies E2EConfig;
({ targets, telemetry: false }) satisfies E2EConfig;
// @ts-expect-error telemetry is a boolean
({ targets, telemetry: 'off' }) satisfies E2EConfig;
({ targets: [{ engine, fullyParallel: false }], fullyParallel: true }) satisfies E2EConfig;
({ targets: [{ engine, tests: 'tests/api/**/*.e2e.ts' }, { engine, name: 'ui', tests: ['tests/**/*.e2e.ts', '!tests/api/**'] }] }) satisfies E2EConfig;
// @ts-expect-error a target's tests are globs, not a number
({ targets: [{ engine, tests: 5 }] }) satisfies E2EConfig;
({ targets: [{ engine, grep: /smoke/, grepInvert: [/slow/, /flaky/] }] }) satisfies E2EConfig;
// @ts-expect-error a target's grep is a RegExp, not a string
({ targets: [{ engine, grep: 'smoke' }] }) satisfies E2EConfig;
// @ts-expect-error a target's grepInvert is a RegExp, not a string
({ targets: [{ engine, grepInvert: 'slow' }] }) satisfies E2EConfig;
({ targets: [{ engine, failOnAppError: false }], failOnAppError: true }) satisfies E2EConfig;
// @ts-expect-error failOnAppError is a boolean
({ targets, failOnAppError: 'on' }) satisfies E2EConfig;
// @ts-expect-error a target's failOnAppError is a boolean
({ targets: [{ engine, failOnAppError: 1 }] }) satisfies E2EConfig;
({ targets, snapshotPathTemplate: '__screenshots__/{testFilePath}/{arg}{ext}' }) satisfies E2EConfig;
({ targets, toPass: { timeout: 200, intervals: [10, 20] } }) satisfies E2EConfig;
// @ts-expect-error Only timeout and intervals are valid in toPass config.
({ targets, toPass: { timeout: 200, interval: 10 } }) satisfies E2EConfig;
({ targets, expect: { timeout: 250, toPass: { timeout: 200, intervals: [10, 20] } } }) satisfies E2EConfig;
({ targets, expect: { poll: { intervals: [100] } } }) satisfies E2EConfig;
// @ts-expect-error Only intervals is valid in expect.poll config.
({ targets, expect: { poll: { interval: 100 } } }) satisfies E2EConfig;
// @ts-expect-error The deadline under expect is timeout.
({ targets, expect: { assertionTimeout: 250 } }) satisfies E2EConfig;
({ targets, expect: { toHaveScreenshot: { threshold: 0.1, maxDiffPixels: 10, maxDiffPixelRatio: 0.01, scale: 'device' } } }) satisfies E2EConfig;
'css' satisfies ScreenshotScale;
'device' satisfies ScreenshotScale;
// @ts-expect-error scale is a closed union of css and device.
({ targets, expect: { toHaveScreenshot: { scale: 'native' } } }) satisfies E2EConfig;
// @ts-expect-error Only the tolerance and scale options are valid in expect.toHaveScreenshot config.
({ targets, expect: { toHaveScreenshot: { mask: [] } } }) satisfies E2EConfig;
({ targets, cache: { mode: 'read-only', store: remoteStore, dir: 'shared-cache' } }) satisfies E2EConfig;
// @ts-expect-error ignoreSnapshots is a boolean.
({ targets, ignoreSnapshots: 'linux' }) satisfies E2EConfig;
({ targets, ignoreSnapshots: process.platform !== 'linux' }) satisfies E2EConfig;
// @ts-expect-error every target names the engine that drives it
({ targets: [{ name: 'api' }] }) satisfies E2EConfig;
// @ts-expect-error a target's platform is its engine's; the target declares none
({ targets: [{ engine, platform: 'ios' }] }) satisfies E2EConfig;
// @ts-expect-error specVersion is gone; the runner version is the format version
({ targets, specVersion: '0.1' }) satisfies E2EConfig;
({ targets: [{ engine }] }) satisfies E2EConfig;
const sdkAppServer = server({ executable: 'pnpm', args: ['dev'], port: 3000, readyPath: '/health' });
({
  services: { app: sdkAppServer },
  targets: [{ engine, needs: { app: sdkAppServer } }],
}) satisfies E2EConfig;
// @ts-expect-error a target starts no command: a server() service does
({ targets: [{ engine, command: { executable: 'pnpm', args: ['dev'] } }] }) satisfies E2EConfig;
// @ts-expect-error a target polls no readyUrl: a server() polls its own
({ targets: [{ engine, readyUrl: 'http://localhost:3000' }] }) satisfies E2EConfig;
({ targets: [{ engine, appIdentity: 'shop', environment: 'staging' }] }) satisfies E2EConfig;
// @ts-expect-error an environment is test, staging, or production
({ targets: [{ engine, environment: 'prod' }] }) satisfies E2EConfig;
// @ts-expect-error a target declares no app: the engine factory takes it
({ targets: [{ engine, app: { url: 'http://localhost:3000' } }] }) satisfies E2EConfig;
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', appPath: './build/Shop.app', launchArguments: ['-e2e'], permissions: { camera: 'grant' } } });
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', permissions: 'all' } });
// @ts-expect-error a permission is granted, denied, or reset; there is no `allow`
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', permissions: { camera: 'allow' } } });
// @ts-expect-error `'all'` is the one shorthand; anything else names each permission
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', permissions: 'every' } });
// @ts-expect-error launch arguments are the strings the launch command takes
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', launchArguments: [1] } });
declare const tokenFromEnv: string | undefined;
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', launchArguments: { AppleLanguages: ['fr'], AppleLocale: 'fr_FR', e2e: true, retries: 3, token: tokenFromEnv } } });
// @ts-expect-error an object value is flat: no nested object
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', launchArguments: { locale: { language: 'fr' } } } });
// @ts-expect-error a list value holds strings only
mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app', launchArguments: { languages: [1] } } });
// @ts-expect-error a device engine needs the app it opens
mobile({ platform: 'ios' });
// @ts-expect-error there is no validate: the engine factory checks the app it takes
({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy', start: toyStart, validate: () => undefined }) satisfies ToyEngine;
// @ts-expect-error there is no fileApps declaration
({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy', start: toyStart, fileApps: true }) satisfies ToyEngine;

// @ts-expect-error the app URL is the web engine's app.url, not a key of the target itself
({ targets: [{ engine, url: 'http://localhost:3000' }] }) satisfies E2EConfig;
// @ts-expect-error validateApp is gone
({ name: 'toy', version: '1.0.0', platform: 'ios', appIdentity: () => 'toy', start: toyStart, validateApp: () => {} }) satisfies ToyEngine;
// @ts-expect-error there is no grantsAllPermissions: the engine reads app.permissions as declared, 'all' included
({ name: 'toy', version: '1.0.0', platform: 'ios', appIdentity: () => 'toy', start: toyStart, grantsAllPermissions: true }) satisfies ToyEngine;
const leasedEngine = defineEngine({
  name: 'leased', version: '1.0.0', platform: 'ios', appIdentity: () => 'leased',
  provision: async ({ demand }) => ({ resources: Array.from({ length: demand }, (_, slot) => ({ slot })) }),
  start: async ({ resource }) => {
    resource satisfies { readonly slot: number } | undefined;
    return toyWorker;
  },
});
leasedEngine satisfies Engine<{ slot: number }, 'ios', {}>;
defineEngine({
  name: 'local', version: '1.0.0', platform: 'ios', appIdentity: () => 'local',
  provision: async () => ({ resources: [{ connect: () => undefined }] }),
  start: async ({ resource }) => {
    resource?.connect();
    return toyWorker;
  },
});
interface DeviceEntry {
  readonly device: string;
  readonly lock?: string | undefined;
  readonly ports: readonly number[];
}
defineEngine({
  name: 'leased', version: '1.0.0', platform: 'ios', appIdentity: () => 'leased', start: async () => toyWorker,
  provision: async (): Promise<{ resources: DeviceEntry[] }> => ({ resources: [{ device: 'A', ports: [4723] }] }),
});
// @ts-expect-error there is no selectsDevice: `e2e run --device` sets E2E_DEVICE, which an engine reads itself
({ name: 'toy', version: '1.0.0', platform: 'ios', appIdentity: () => 'toy', start: toyStart, selectsDevice: true }) satisfies ToyEngine;
// @ts-expect-error there is no services list on a target
({ targets: [{ engine, services: [] }] }) satisfies E2EConfig;
declare const model: ModelInstance;
declare const modelV2: LanguageModelV2;
declare const modelV3: LanguageModelV3;
declare const modelV4: LanguageModelV4;
declare const subscriptionModel: ReturnType<typeof chatgpt>;
modelV2 satisfies ModelInstance;
modelV3 satisfies ModelInstance;
modelV4 satisfies ModelInstance;
subscriptionModel satisfies ModelInstance;
// @ts-expect-error the three id strings alone are not a model; the loader rejects an object without doGenerate
({ specificationVersion: 'v4', provider: 'openai', modelId: 'gpt-5.6-luna' }) satisfies ModelInstance;

({ targets, secrets: { key: 'sk_test', totp: () => '123456' } }) satisfies E2EConfig;
({ targets, secrets: { key: process.env['STRIPE_KEY'] } }) satisfies E2EConfig;
// @ts-expect-error a secret is a string or a provider
({ targets, secrets: { key: 42 } }) satisfies E2EConfig;
secrets.get('key') satisfies Secret;
// @ts-expect-error an engine declares no secrets
({ name: 'gated', version: '1.0.0', platform: 'web', appIdentity: () => 'gated', start: toyStart, secrets: [secrets.get('key')] }) satisfies ToyEngine;
declare const openOptions: EngineLaunchOptions;
// @ts-expect-error launch carries no basicAuth: the web engine's app declares it
openOptions.basicAuth;
openOptions.onEvent?.({ type: 'network', method: 'GET', url: '/api/todos', status: 500, statusText: 'Internal Server Error' });
openOptions.onEvent?.({
  type: 'network',
  method: 'POST',
  url: '/api/orders',
  status: 422,
  statusText: 'Unprocessable Entity',
  resourceType: 'fetch',
  startedAt: '2026-12-10T12:00:00.000Z',
  durationMs: 47,
  contentType: 'application/json',
  responseBytes: 82,
  responseBody: '{"error":"coupon expired"}',
});
// @ts-expect-error network responseBytes is a number, not a string.
openOptions.onEvent?.({ type: 'network', method: 'GET', url: '/api/todos', status: 200, responseBytes: '82' });
openOptions.onEvent?.({ type: 'console', level: 'error', text: 'boom' });
openOptions.onEvent?.({ type: 'console', level: 'debug', text: 'boom', screenId: 'tab-1', firstScreen: true });
// @ts-expect-error a console level is a closed union.
openOptions.onEvent?.({ type: 'console', level: 'verbose', text: 'boom' });
// @ts-expect-error a system line has no debug level: debug reaches app.logs only.
openOptions.onEvent?.({ type: 'system', level: 'debug', text: 'boom' });
// @ts-expect-error where the app went is a navigation event, not a console line.
openOptions.onEvent?.({ type: 'console', level: 'info', line: 'navigated to /login' });
openOptions.onEvent?.({ type: 'navigation', line: 'navigated to /login' });
openOptions.onEvent?.({ type: 'error', error: new Error('a route handler threw') });
// @ts-expect-error a failure no step awaited is an error event, not a callback of its own.
openOptions.onError?.(new Error('a route handler threw'));
declare const actCache: NonNullable<Awaited<ReturnType<Agent['act']>>['cache']>;
actCache.entry satisfies string | undefined;
actCache.recordedBy satisfies { readonly provider: string; readonly model: string } | undefined;
// @ts-expect-error a recording model id must be a string.
({ provider: 'test', model: 1 }) satisfies NonNullable<typeof actCache.recordedBy>;
// @ts-expect-error what became of the recording is known once the attempt ends, so only the report has it.
actCache.write;
credentials.user('admin').password satisfies Secret;
({ targets, credentials: { admin: { username: 'admin', password: () => 'admin-pass' } } }) satisfies E2EConfig;
// @ts-expect-error only password may be a provider function; username is a plain string.
({ targets, credentials: { admin: { username: () => 'admin', password: 'admin-pass' } } }) satisfies E2EConfig;
// @ts-expect-error a Secret has no plaintext accessor.
secrets.get('key').value;
void screen.getByLabel('Key').fill(secrets.get('key'));
// @ts-expect-error a Secret is never typed as keystrokes; fill it.
void screen.getByLabel('Key').pressSequentially(secrets.get('key'));
void screen.getByLabel('City').pressSequentially('War', { delay: 50 });
void agent.act('use the key', { params: { apiKey: secrets.get('key') } });
unique('E2E Company') satisfies Unique;
void agent.act('create {name}', { params: { name: unique(`E2E ${Date.now()}`), owner: { email: unique('a@b.test') } } });
// @ts-expect-error unique() marks a string.
unique(7);
({ targets, agents: { default: { model }, ux: { context: 'Review the UX.' } } }) satisfies E2EConfig;
// @ts-expect-error a model is an AI SDK instance the config constructs; the runner implies no gateway for a string
({ targets, agents: { default: { model: 'openai/gpt-5.6-luna-fast' } } }) satisfies E2EConfig;
// @ts-expect-error agents are named: agents.default is what agent held
({ targets, agent: { model } }) satisfies E2EConfig;
({ targets: [{ name: 'phone', engine }] }) satisfies E2EConfig;
// @ts-expect-error cache mode is a closed union
({ targets, cache: 'sometimes' }) satisfies E2EConfig;
({ targets, artifacts: { store: artifactStore } }) satisfies E2EConfig;
// @ts-expect-error artifacts no longer lists kinds; trace and video choose the recordings
({ targets, artifacts: ['screenshot', 'trace'] }) satisfies E2EConfig;
// @ts-expect-error artifacts.kinds was removed
({ targets, artifacts: { kinds: ['trace'], store: artifactStore } }) satisfies E2EConfig;
// @ts-expect-error artifacts.trace was removed; trace is a mode at the config root
({ targets, artifacts: { trace: { record: 'retries' } } }) satisfies E2EConfig;
// @ts-expect-error video retention moved to the video mode
({ targets, artifacts: { video: { retain: 'on-failure' } } }) satisfies E2EConfig;
({ targets, trace: 'on-all-retries', video: 'retain-on-failure' }) satisfies E2EConfig;
({ targets: [{ name: 'phone', engine, trace: 'off', video: 'on-first-retry' }], trace: 'on', video: 'off' }) satisfies E2EConfig;
'on-all-retries' satisfies RecordingMode;
// @ts-expect-error trace is a closed set of modes; record: 'retries' is on-all-retries
({ targets, trace: 'retries' }) satisfies E2EConfig;
// @ts-expect-error video is a closed set of modes
({ targets, video: 'sometimes' }) satisfies E2EConfig;
// @ts-expect-error video is a mode, not a boolean
({ targets, video: true }) satisfies E2EConfig;
// @ts-expect-error trace is a mode, not a boolean
({ targets: [{ name: 'phone', engine, trace: true }] }) satisfies E2EConfig;
({ put: async (artifact) => ({ ref: artifact.startedAt ?? artifact.sha256 }) }) satisfies ArtifactStore;
({ put: async (artifact, { signal }) => ({ ref: `${artifact.file}:${String(signal.aborted)}:${artifact.bytes.byteLength}` }) }) satisfies ArtifactStore;
// @ts-expect-error the file path is read-only
((artifact: StoredArtifact) => { artifact.file = '/tmp/x'; });
({
  put: async (artifact) => ({ ref: artifact.sha256 }),
  putLink: async (link: StoredArtifactLink) => ({ ref: `${link.url}#${link.attemptId}@${link.startedAt}` }),
}) satisfies ArtifactStore;
({ kind: 'video', url: 'https://r.example/a.mp4', mediaType: 'video/mp4', redaction: 'incomplete', runId: 'r', testId: 't', attemptId: 'a', startedAt: '2026-01-01T00:00:00.000Z' }) satisfies StoredArtifactLink;
// @ts-expect-error a link has no bytes, and only video links exist
({ kind: 'trace', url: 'https://r.example/a.zip', mediaType: 'application/zip', redaction: 'incomplete', runId: 'r', testId: 't', attemptId: 'a', startedAt: '2026-01-01T00:00:00.000Z' }) satisfies StoredArtifactLink;
({ targets, output: 'results/e2e' }) satisfies E2EConfig;
// @ts-expect-error output is one directory
({ targets, output: ['a', 'b'] }) satisfies E2EConfig;
declare const reporter: Reporter;
({ targets, reporters: ['list', reporter] }) satisfies E2EConfig;
({ targets, reporters: ['dot'] }) satisfies E2EConfig;
({ targets, reporters: ['line'] }) satisfies E2EConfig;
({ targets, reporters: [line({ stream: 'stderr' })] }) satisfies E2EConfig;
({ targets, reporters: [reporter] }) satisfies E2EConfig;
({
  name: 'upload',
  onEvent: (event: RunEvent) => { event.seq; },
  onRunFinished: async (finished) => [{ label: 'Results', text: finished.report.run.id }],
}) satisfies Reporter;
declare const runEvent: RunEvent;
'jenkins' satisfies NonNullable<NonNullable<Extract<RunEvent, { type: 'run-started' }>['ci']>['provider']>;
if (runEvent.type === 'step') {
  runEvent.progress.identity?.attemptId satisfies string | undefined;
  runEvent.progress.identity?.attemptIndex satisfies number | undefined;
  runEvent.progress.identity?.stepId satisfies string | undefined;
  runEvent.progress.identity?.stepIndex satisfies number | undefined;
  if (runEvent.progress.phase === 'end') {
    runEvent.progress.error?.code satisfies string | undefined;
    runEvent.progress.explanation satisfies string | undefined;
  }
  // @ts-expect-error only the end phase carries the step error
  runEvent.progress.error;
}
// @ts-expect-error a reporter has a name
({ onRunFinished: async () => undefined }) satisfies Reporter;
// @ts-expect-error reporter ids are a closed union
({ targets, reporters: ['xunit'] }) satisfies E2EConfig;
({ targets, reporters: [listReporter(), json(), junit({ outputFile: 'reports/junit.xml' }), markdown(), 'junit', reporter] }) satisfies E2EConfig;
// @ts-expect-error the junit reporter takes an outputFile, nothing else
junit({ output: 'reports' });
({ targets, reporters: ['ctrf', ctrf(), ctrf({ outputFile: 'reports/ctrf.json' })] }) satisfies E2EConfig;
// @ts-expect-error the ctrf reporter takes an outputFile, nothing else
ctrf({ output: 'reports' });
({
  name: 'dots',
  interactive: true,
  onEvent: (event) => {
    if (event.type === 'output') {
      void process[event.stream].write(`${event.target ?? 'runner'} ${event.pair?.testId ?? ''} ${event.text}`);
      if (event.target === undefined) event.pair satisfies undefined;
    }
    if (event.type === 'collected') {
      event.repeatEach satisfies number;
      event.tests[0]?.titlePath satisfies readonly string[] | undefined;
      event.tests[0]?.source?.line satisfies number | undefined;
      event.tests[0]?.disposition satisfies 'run' | 'skip' | 'filtered' | undefined;
      event.tests[0]?.kind satisfies 'test' | 'setup' | undefined;
    }
    if (event.type === 'step' && event.progress.phase === 'start') {
      event.progress.source?.file satisfies string | undefined;
    }
    if (event.type === 'paused') {
      event.reason satisfies 'step' | 'pause';
      event.steps[0].label satisfies string;
      event.steps[0].source?.line satisfies number | undefined;
      event.attachId satisfies string;
      event.titlePath satisfies readonly string[];
      event.keys[0]?.does satisfies string | undefined;
      // @ts-expect-error reporters only observe a pause: the event has no way to answer it
      event.attach;
    }
    if (event.type === 'resumed') event.testId satisfies string;
  },
  onSummary: (rows, finished) => void process.stdout.write(`${rows.length} ${finished.report.run.status}\n`),
}) satisfies Reporter;
// @ts-expect-error output is an event, not a hook of its own
({ name: 'logs', onOutput: () => undefined }) satisfies Reporter;
({
  name: 'pages',
  reportFiles: async (finished) => [{ path: 'reports/run.txt', content: finished.report.run.status, label: 'Run' }],
}) satisfies Reporter;
// @ts-expect-error interactive is a flag
({ name: 'logs', interactive: 'stdout', onEvent: () => undefined }) satisfies Reporter;
// @ts-expect-error a report file holds text
({ name: 'pages', reportFiles: () => [{ path: 'run.bin', content: new Uint8Array() }] }) satisfies Reporter;

const areas = {
  name: 'areas',
  filter: (tests) => ({
    exclude: Object.fromEntries(tests.filter((candidate) => !candidate.tags.includes('auth')).map((candidate) => [candidate.id, 'the diff reaches none of its tags'])),
  }),
} satisfies TestFilter;
const jev = {
  name: 'jev',
  async filter(tests, { projectRoot, changes, signal, log, redact }) {
    log(`asking about ${tests.length} tests in ${projectRoot}, ${changes.root} against ${changes.base}`);
    signal satisfies AbortSignal;
    const exclude: Record<string, string> = {};
    for (const candidate of tests) exclude[candidate.id] = redact(`${candidate.file}: ${candidate.titlePath.join(' > ')}`);
    return { exclude, note: 'one call' };
  },
} satisfies TestFilter;
({ targets, filters: [areas, jev] }) satisfies E2EConfig;
// @ts-expect-error filters is a list, not a record of entries
({ targets, filters: { affected: areas } }) satisfies E2EConfig;
// @ts-expect-error a filter is an object with a name, not a bare function
({ targets, filters: [() => ({ exclude: {} })] }) satisfies E2EConfig;
// @ts-expect-error a filter has a name
({ targets, filters: [{ filter: () => ({ exclude: {} }) }] }) satisfies E2EConfig;
// @ts-expect-error a filter leaves tests out by id with a reason; it never lists the ones to keep
({ name: 'jev', filter: () => ({ keep: [] }) }) satisfies TestFilter;
({ name: 'jev', filter: (tests) => ({ exclude: {}, relevance: Object.fromEntries(tests.map((candidate) => [candidate.id, 0.8])), note: 'one call' }) }) satisfies TestFilter;
// @ts-expect-error a score is a number, not a label
({ name: 'jev', filter: () => ({ exclude: {}, relevance: { 'tests/a.e2e.ts::a': 'high' } }) }) satisfies TestFilter;
// @ts-expect-error relevance is a record of scores by test id, not a list of ids
({ name: 'jev', filter: () => ({ exclude: {}, relevance: ['tests/a.e2e.ts::a'] }) }) satisfies TestFilter;
declare const filterCandidate: TestFilterCandidate;
// @ts-expect-error a candidate names a test, never its body
filterCandidate.fn;
// @ts-expect-error a candidate is read-only
filterCandidate.tags.push('smoke');
filterCandidate.setupFile satisfies string | undefined;
filterCandidate.setupFiles satisfies readonly string[] | undefined;
declare const filterContext: TestFilterContext;
// @ts-expect-error the change is read-only
filterContext.changes.files.push('src/a.ts');
filterContext.configFile satisfies string | undefined;
// @ts-expect-error a filter takes its tests read-only: the runner freezes them
({ name: 'sorts', filter: (tests: TestFilterCandidate[]) => ({ exclude: {}, note: `${tests.push(filterCandidate)}` }) }) satisfies TestFilter;
declare const finishedRun: FinishedRun;
finishedRun.status satisfies RunStatus;
finishedRun.exitCode satisfies RunExitCode;
finishedRun.lastRun satisfies FinishedRun['report'] | undefined;
foldLastRun(finishedRun.report, finishedRun.lastRun ?? finishedRun.report) satisfies Report;
finishedRun.report.run.shard?.index satisfies number | undefined;
finishedRun.report.run.merge?.shardDurationMs satisfies number | undefined;
finishedRun.report.run.merge?.shards[0]?.projectDigest satisfies string | undefined;
finishedRun.report.run.merge?.shards[0]?.exitCode satisfies RunExitCode | undefined;
finishedRun.report.run.systemLoad?.workers satisfies number | undefined;
finishedRun.report.run.systemLoad?.peakCgroupThrottledPercent satisfies number | undefined;
finishedRun.report.run.systemLoad?.warning satisfies string | undefined;
finishedRun.report.run.merge?.shards[0]?.systemLoad?.warning satisfies string | undefined;
declare const runNotice: RunEventOf<'notice'>;
runNotice.target satisfies string;
runNotice.message satisfies string;
runNotice.level satisfies NoticeLevel;
runNotice.source satisfies NoticeSource;
if (runNotice.source.kind === 'service') runNotice.source.name satisfies string;
if (runNotice.source.kind === 'filter') runNotice.source.name satisfies string | undefined;
if (runNotice.source.kind === 'prepare' || runNotice.source.kind === 'worker') runNotice.source.target satisfies string;
// @ts-expect-error a notice is info or a warning, never an error
'error' satisfies NoticeLevel;
// @ts-expect-error a service notice names its service
({ kind: 'service' }) satisfies NoticeSource;
declare const runFinished: RunEventOf<'run-finished'>;
runFinished.systemLoad satisfies Report['run']['systemLoad'];
// @ts-expect-error a load reading is a number, never a label
'high' satisfies NonNullable<Report['run']['systemLoad']>['peakCpuPercent'];
// @ts-expect-error the shard marker is set or absent, never false
({ cause: 'filtered', reason: 'outside the shard', otherShard: false }) satisfies NonNullable<Report['run']['results'][number]['skip']>;
// @ts-expect-error the run status is a closed union
'skipped' satisfies RunStatus;
// @ts-expect-error the exit codes are the closed set a run ends with
5 satisfies RunExitCode;
declare const executorContext: StepExecutorContext;
// @ts-expect-error executors have no computed-style reader
executorContext.read;
executorContext.target.verbs satisfies ReadonlySet<ExecutorVerb>;
executorContext.attempt.titlePath satisfies readonly string[];
'tapAt' satisfies ExecutorVerb;
'hover' satisfies ExecutorVerb;
'drag' satisfies ExecutorVerb;
'dragAt' satisfies ExecutorVerb;
'swipeAt' satisfies ExecutorVerb;
'upload' satisfies ExecutorVerb;
'back' satisfies ExecutorVerb;
// @ts-expect-error a verb is one of the action grammar's names
'fly' satisfies ExecutorVerb;
executorContext.step.inputParams satisfies readonly string[] | undefined;
void (executorContext.actions.type({ id: 'n1' }, 'Daily') satisfies Promise<void>);
void (executorContext.actions.typeParam({ id: 'n1' }, '/name') satisfies Promise<'filled' | 'keyboard'>);
void (executorContext.actions.hoverAt(point) satisfies Promise<PointTapResult>);
void (executorContext.actions.check({ id: 'n1' }, true) satisfies Promise<void>);
void (executorContext.actions.drag({ id: 'n1' }, { id: 'n2' }) satisfies Promise<void>);
void (executorContext.actions.upload({ id: 'n1' }, ['fixtures/a.txt']) satisfies Promise<void>);
// @ts-expect-error a drag names two nodes
void executorContext.actions.drag({ id: 'n1' });
executorContext.attachTurns([{ index: 1, calls: ['tap({"target":"n19"})'], outcome: 'the form opened' } satisfies StepTurn]);
// @ts-expect-error attribute values must be text matches
void asyncExpectation.toHaveAttribute('x', 42);
void (screen.getByTestId(/^total-/) satisfies Locator);
// @ts-expect-error a test id is a text match
screen.getByTestId(42);
void (screen.getByTestId('todo').all() satisfies Promise<Locator[]>);
void (screen.getByTestId('todo').allTextContents() satisfies Promise<string[]>);
void (screen.getByTestId('todo').isHidden() satisfies Promise<boolean>);
void (screen.getByTestId('todo').isDisabled() satisfies Promise<boolean>);
void asyncExpectation.toBeAttached({ timeout: 1000 });
void asyncExpectation.not.toBeEmpty({ timeout: 1000 });
// @ts-expect-error toBeEmpty compares nothing, so it has no case to ignore
void asyncExpectation.toBeEmpty({ ignoreCase: true });
void asyncExpectation.toHaveText(['a', /b/], { timeout: 1000 });
void asyncExpectation.toContainText(['a', /b/]);
// @ts-expect-error a text list holds strings and RegExps only
void asyncExpectation.toHaveText(['a', 1]);
// @ts-expect-error only toHaveText and toContainText take a list; a value is one string
void asyncExpectation.toHaveValue(['a']);
void screen.getByRole('button').waitFor({ state: 'attached' });
void screen.getByRole('button').waitFor({ state: 'detached', timeout: 1000 });
// @ts-expect-error waitFor takes Playwright's four states
void screen.getByRole('button').waitFor({ state: 'gone' });
void asyncExpectation.toBeChecked({ checked: false });
void asyncExpectation.toBeVisible({ visible: false, timeout: 1000 });
void asyncExpectation.toBeInViewport({ ratio: 0 });
void asyncExpectation.toBeInViewport({ ratio: 0.5, timeout: 1000 });
void asyncExpectation.toContainText('error', { ignoreCase: true });
void asyncExpectation.toHaveAttribute('data-kind', 'error', { ignoreCase: true });
// @ts-expect-error toBeChecked has no indeterminate state
void asyncExpectation.toBeChecked({ indeterminate: true });
// @ts-expect-error toBeInViewport takes a numeric ratio
void asyncExpectation.toBeInViewport({ ratio: 'half' });
// @ts-expect-error toBeInViewport has no threshold option
void asyncExpectation.toBeInViewport({ threshold: 0.5 });
// @ts-expect-error a value is compared as it is, case included
void asyncExpectation.toHaveValue('a', { ignoreCase: true });
// @ts-expect-error presence has no case to ignore
void asyncExpectation.toHaveAttribute('data-kind', { ignoreCase: true });
void (asyncExpectation.not.toHaveRole('img', { timeout: 1000 }) satisfies Promise<void>);
// @ts-expect-error a Playwright role the vocabulary does not carry stays out of toHaveRole too
void asyncExpectation.toHaveRole('paragraph');
// @ts-expect-error a role is compared as a string, never as a pattern
void asyncExpectation.toHaveRole(/button/);
// @ts-expect-error a role has no case to ignore
void asyncExpectation.toHaveRole('button', { ignoreCase: true });
void (asyncExpectation.not.toBeEditable({ editable: false, timeout: 1000 }) satisfies Promise<void>);
// @ts-expect-error the flag is a boolean
void asyncExpectation.toBeEditable({ editable: 'yes' });
// @ts-expect-error toBeEditable has no enabled flag; that is toBeEnabled's
void asyncExpectation.toBeEditable({ enabled: true });

void (screen.getByRole('row').filter({ hasNotText: 'Paid' }) satisfies Locator);
void (screen.getByRole('row').filter({ hasText: 'Invoice', hasNotText: /Paid/i }) satisfies Locator);
// @ts-expect-error negative text filters require text or a RegExp
void screen.getByRole('row').filter({ hasNotText: 42 });
void (screen.getByRole('row').filter({ hasNot: screen.getByRole('status') }) satisfies Locator);
void (screen.getByRole('row').filter({ hasText: 'Invoice', hasNot: screen.getByText('Paid') }) satisfies Locator);
// @ts-expect-error hasNot takes a locator, not text
void screen.getByRole('row').filter({ hasNot: 'Paid' });

declare const pollMatcherNames: Exclude<keyof PollExpectation<string>, 'not'>;
declare const valueMatcherNames: Exclude<keyof ValueExpectation<string>, 'not' | 'resolves' | 'rejects'>;
pollMatcherNames satisfies typeof valueMatcherNames;
valueMatcherNames satisfies typeof pollMatcherNames;
void (expect.poll(() => 'x', { timeout: 15_000, intervals: [250], message: 'never settled' }).toBe('x') satisfies Promise<void>);
void (expect.poll(() => 'x', { interval: 250 }).toBe('x') satisfies Promise<void>);
void (expect.poll(async () => 1).not.toBeGreaterThan(1) satisfies Promise<void>);
void (expect.poll(() => 1, { intervals: [10, 50] as const }).toBe(1) satisfies Promise<void>);
const block = async () => 1;
void (expect(block, 'eventually').toPass({ intervals: [10, 50], timeout: 500 }) satisfies Promise<void>);
void (expect(block).not.toPass() satisfies Promise<void>);
void (expect.soft(block).toPass() satisfies Promise<void>);
void (expect.soft(block).not.toPass() satisfies Promise<void>);
void (expect.soft(block).not.resolves.not.toMatchSchema(z.string()) satisfies Promise<string | undefined>);
expect(block).toBe(block);
// @ts-expect-error A function is required for toPass.
void expect('x').toPass();
// @ts-expect-error Only the value matchers are available after expect.poll.
void expect.poll(() => 1).toPass();
// @ts-expect-error Set the message in expect(fn, message).
void expect(block).toPass({ message: 'retry' });
// @ts-expect-error The value overload is selected for a value of type any.
void expect(JSON.parse('{}')).toPass();
// @ts-expect-error the matcher is typed by what the read returns
void expect.poll(() => 'x').toBe(1);
// @ts-expect-error poll takes a read function, not the value itself
void expect.poll('x').toBe('x');
// @ts-expect-error the synchronous matchers take no options; a value that is still settling goes through expect.poll
expect('x').toBe('x', { timeout: 1000 });
void (expect(screen).toHaveScreenshot('home.png') satisfies Promise<void>);
void (expect(screen).not.toHaveScreenshot({ maxDiffPixelRatio: 0.01, scale: 'device', mask: [screen.getByTestId('clock')] }) satisfies Promise<void>);
void (expect(screen.getByRole('button')).toHaveScreenshot({ threshold: 0.1, maxDiffPixels: 10, scale: 'css', maskColor: '#000000', timeout: 1000 }) satisfies Promise<void>);
// @ts-expect-error scale is 'css' or 'device'
void expect(screen).toHaveScreenshot({ scale: 'native' });
// @ts-expect-error scale is 'css' or 'device' on locators too
void expect(screen.getByRole('button')).toHaveScreenshot({ scale: 'native' });
void (expect.soft(screen).toHaveScreenshot() satisfies Promise<void>);
void (expect(screen).toHaveScreenshot('page', { fullPage: true, clip: { x: 0, y: 0, width: 200, height: 100 } }) satisfies Promise<void>);
// @ts-expect-error a locator's screenshot is its match's box, so it takes no fullPage
void expect(screen.getByRole('button')).toHaveScreenshot({ fullPage: true });
// @ts-expect-error a locator's screenshot is its match's box, so it takes no clip
void expect(screen.getByRole('button')).toHaveScreenshot({ clip: { x: 0, y: 0, width: 10, height: 10 } });
// @ts-expect-error a page screenshot option the cross-platform matcher does not take
void expect(screen).toHaveScreenshot({ animations: 'disabled' });
// @ts-expect-error masks are locators, not selectors
void expect(screen).toHaveScreenshot({ mask: ['#clock'] });
void (expect(screen).toHaveScreenshot({ clip: { x: 0, y: 0, width: 200, height: 100 }, mask: [screen.getByTestId('clock')], maskRegions: [{ x: 10, y: 10, width: 20, height: 20 }] }) satisfies Promise<void>);
void (expect(screen.getByRole('button')).toHaveScreenshot({ maskRegions: [] }) satisfies Promise<void>);
// @ts-expect-error a mask region is a rectangle in CSS pixels
void expect(screen).toHaveScreenshot({ maskRegions: [{ x: 0, y: 0 }] });
// @ts-expect-error mask regions are rectangles, not locators
void expect(screen).toHaveScreenshot({ maskRegions: [screen.getByTestId('clock')] });
// @ts-expect-error screen is not a locator
void expect(screen).toBeVisible();
screen.getByRole('button', { name: 'Save', visible: true });
screen.getByRole('heading', { name: 'Dashboard', level: 1 });
screen.getByRole('img', { name: 'Logo' });
screen.getByRole('tablist', { name: 'Filter' }).getByRole('tab', { selected: true });
screen.getByRole('menu').getByRole('menuitemcheckbox', { checked: true });
screen.getByRole('progressbar');
screen.getByRole('toolbar').getByRole('spinbutton');
screen.getByRole('tree').getByRole('treeitem', { expanded: true });
screen.getByRole('grid').getByRole('rowgroup').getByRole('gridcell');
// @ts-expect-error the vocabulary is closed; a role outside it is a type error, not a runtime miss
screen.getByRole('carousel');
// @ts-expect-error a Playwright role the vocabulary does not carry stays out
screen.getByRole('generic');
// @ts-expect-error static text is `text` in a device or desktop tree, which getByText finds; it is not a role
screen.getByRole('text', 'Words');
// @ts-expect-error img is an alias getByRole accepts, never a Role an engine emits
'img' satisfies Role;
'image' satisfies Role;
'img' satisfies RoleAlias;
expect(1, 'why this holds').toBe(1);
expect(1, 'why this holds').not.toBeCloseTo(2, 0);
expect([1]).toHaveLength(1);
expect({ a: 1 }).toMatchObject({ a: expect.any(Number) });
expect({ a: { b: 1 } }).toHaveProperty('a.b');
expect({ a: { b: 1 } }).toHaveProperty(['a', 'b'], 1);
expect({ a: [1] }).toHaveProperty(['a', 0], expect.anything());
void (expect.poll(() => ({ a: 1 })).toHaveProperty('a') satisfies Promise<void>);
void (expect.poll(() => [1]).not.toHaveLength(2) satisfies Promise<void>);
// @ts-expect-error toMatchObject takes an object to match against
expect({ a: 1 }).toMatchObject(1);
// @ts-expect-error a property path is dotted text or a key array
expect({ a: 1 }).toHaveProperty({ a: 1 });
expect(1).toEqual(expect.any(Number));
expect(1n).toEqual(expect.any(BigInt));
expect(Symbol('s')).toEqual(expect.any(Symbol));
expect(['a']).toContain(expect.stringContaining('a'));
expect(['a']).toEqual(expect.arrayContaining([expect.stringMatching(/a/)]));
expect({ a: 1 }).toEqual(expect.objectContaining({ a: expect.anything() }));
// @ts-expect-error expect.any takes a class or a primitive constructor, not a value
expect.any(1);
// @ts-expect-error expect.arrayContaining takes an array
expect.arrayContaining('a');
// @ts-expect-error expect.stringContaining takes text
expect.stringContaining(/a/);
class TypedError extends Error {}
expect({ a: 1 }).toStrictEqual({ a: 1 });
expect([{ a: 1 }]).toContainEqual({ a: expect.closeTo(1, 5) });
expect(new TypedError()).toBeInstanceOf(Error);
expect(() => 1).toThrow();
expect(() => 1).not.toThrow('boom');
expect(() => 1).toThrow(/boom/);
expect(() => 1).toThrow(TypedError);
expect(() => 1).toThrow(new Error('boom'));
expect(() => 1).toThrow(expect.objectContaining({ code: 'E' }));
expect({ total: 0.3 }).toEqual({ total: expect.closeTo(0.3) });
// @ts-expect-error toBeInstanceOf takes a class, not an instance
expect(1).toBeInstanceOf(new TypedError());
// @ts-expect-error toThrow takes a string, a RegExp, a class, an error, or an asymmetric matcher
expect(() => 1).toThrow(1);
// @ts-expect-error expect.closeTo takes a number
expect.closeTo('1');
void (expect(Promise.resolve(1)).resolves.toBe(1) satisfies Promise<void>);
void (expect(Promise.resolve(1)).resolves.not.toBeGreaterThan(1) satisfies Promise<void>);
void (expect(Promise.resolve(1)).not.resolves.toBe(2) satisfies Promise<void>);
void (expect(Promise.reject(new Error('boom'))).rejects.toThrow('boom') satisfies Promise<void>);
void (expect(Promise.reject(new Error('boom'))).rejects.not.toBeInstanceOf(TypedError) satisfies Promise<void>);
void (expect(Promise.resolve([1])).resolves.toMatchSchema(z.array(z.number())) satisfies Promise<number[]>);
void (expect.soft(Promise.resolve([1])).resolves.toMatchSchema(z.array(z.number())) satisfies Promise<number[] | undefined>);
void (expect(Promise.resolve(1), 'the total').resolves.toBeCloseTo(1) satisfies Promise<void>);
declare const promisedMatcherNames: Exclude<keyof ValueExpectation<Promise<string>>['resolves'], 'not'>;
promisedMatcherNames satisfies typeof valueMatcherNames;
valueMatcherNames satisfies typeof promisedMatcherNames;
// @ts-expect-error the matcher is typed by what the promise resolves with
void expect(Promise.resolve('x')).resolves.toBe(1);
// @ts-expect-error toPass retries a function; it is not a matcher on a settled promise
void expect(Promise.resolve(block)).resolves.toPass();
expect.soft(1, 'why this holds').toBe(1);
void (expect.soft(screen.getByRole('button')).toBeVisible() satisfies Promise<void>);
void (expect(screen.getByRole('button'), 'the cart is empty').toBeVisible() satisfies Promise<void>);
void (expect(screen.getByRole('button'), 'the cart is empty').not.toHaveText('Checkout') satisfies Promise<void>);
void (expect.soft(screen.getByRole('button'), 'the cart is empty').toBeHidden() satisfies Promise<void>);
void (expect(screen, 'the page settled').toHaveScreenshot() satisfies Promise<void>);
void (expect.soft(screen, 'the page settled').not.toHaveScreenshot('before') satisfies Promise<void>);
// @ts-expect-error a locator check's message is text
void expect(screen.getByRole('button'), 1);
// @ts-expect-error soft is the call, not the whole entry
expect.soft.poll(() => 1);
// @ts-expect-error soft has no statics either
expect.soft.any(Number);
test.skip(true, 'not today');
test.skip('not today');
test.skip('later', async () => {});
// @ts-expect-error a Promise condition is always truthy; await it first
test.skip(Promise.resolve(true), 'not today');
// @ts-expect-error a Promise condition is always truthy; await it first
test.fail(Promise.resolve(true), 'known gap');
// @ts-expect-error a function condition is always truthy; call it first
test.skip(() => true, 'not today');
// @ts-expect-error a Promise condition is always truthy; await it first
test.fixme(Promise.resolve(true), 'not today');
// @ts-expect-error a Promise condition is always truthy; await it first
test.slow(Promise.resolve(true), 'large import');
test.skipIf(process.platform === 'win32')('file watcher', async () => {}) satisfies ReturnType<typeof test>;
test.runIf(process.env['CI'])('inotify', { tags: ['@fs'], skip: 'reason' }, async () => {}) satisfies ReturnType<typeof test>;
void (test.skipIf(1) satisfies TestRegistrar);
test.extend<{ x: number }>().skipIf(true)('uses x', async ({ x }) => { x satisfies number; });
test.extend<{ x: number }>().runIf(true)('uses x', async ({ x }) => { x satisfies number; });
test.extend<{}, { w: number }>().skipIf(true)('uses a worker fixture', async ({ w }) => { w satisfies number; });
// @ts-expect-error the registrar registers a test and has no modifiers
test.skipIf(true).skip('x', async () => {});
// @ts-expect-error the registrar registers a test and has no modifiers
test.runIf(true).only('x', async () => {});
// @ts-expect-error x is a number, not a string
test.extend<{ x: number }>().runIf(true)('uses x', async ({ x }) => { x satisfies string; });
// @ts-expect-error the registrar needs a body
test.skipIf(true)('no body');
// @ts-expect-error the registrar takes test options, not describe options
test.runIf(true)('serial', { serial: true }, async () => {});
// @ts-expect-error parallel is a describe option, not a test option
test('parallel', { parallel: true }, async () => {});
test.describe('parallel', { parallel: true }, () => {});
test.describe.configure({ parallel: true });
test.extend<{ x: number }>().describe.configure({ parallel: false });
// @ts-expect-error configure takes parallel, not the mode other runners take
test.describe.configure({ mode: 'parallel' });
// @ts-expect-error requires was removed; platforms scopes a test to targets
test('scoped', { requires: ['browser'] }, async () => {});
test('scoped', { platforms: ['web'] }, async () => {});
test('scoped to named targets', { targets: ['chromium'] }, async () => {});
test.describe('scoped to named targets', { targets: ['chromium'] }, () => {});
test.describe('strict about app errors', { failOnAppError: true }, () => {});
test('planted bug', { failOnAppError: false }, async () => {});
test.setup('strict setup', { sessions: ['member'], failOnAppError: true }, async () => {});
// @ts-expect-error failOnAppError is a boolean
test('planted bug', { failOnAppError: 'off' }, async () => {});
test.setup('scoped setup', { sessions: ['member'], targets: ['chromium'] }, async () => {});
// @ts-expect-error targets is a list of target names
test('scoped', { targets: 'chromium' }, async () => {});
// @ts-expect-error the registrar registers a test, it is not test.skip
test.skipIf(true)(true, 'reason');
declare const anyCondition: unknown;
declare const isFeatureOn: () => Promise<boolean>;
void test.skipIf(anyCondition);
void test.runIf(undefined as string | undefined);
// @ts-expect-error a Promise condition is always truthy; await it first
void test.skipIf(isFeatureOn());
// @ts-expect-error a Promise condition is always truthy; await it first
void test.runIf(Promise.resolve(true));
// @ts-expect-error a union with a Promise could still be a Promise
void test.runIf(isFeatureOn() as Promise<boolean> | boolean);
test.fixme('not yet', async () => {}) satisfies ReturnType<typeof test>;
test.todo('not yet') satisfies ReturnType<typeof test>;
// @ts-expect-error todo takes a title only, with no body
test.todo('not yet', async () => {});
test.fixme(true, 'flaky on webkit') satisfies void;
test.fixme('flaky on webkit') satisfies void;
test.fixme() satisfies void;
test.extend<{ x: number }>().fixme('uses x', async ({ x }) => { x satisfies number; });
test.extend<{}, { db: number }>().fixme('uses a worker fixture', async ({ db }) => { db satisfies number; });
// @ts-expect-error fixme takes no test options
test.fixme('not yet', { tags: ['@fs'] }, async () => {});
// @ts-expect-error the condition is a boolean; a truthy value must be converted first
test.fixme(process.env['CI'], 'not on CI');
// @ts-expect-error a reason is text, not a body
test.fixme(true, async () => {});
// @ts-expect-error a fixme registration is not a void call
void (test.fixme('not yet', async () => {}) satisfies void);
// @ts-expect-error a group cannot be fixme; mark each test
test.describe.fixme('later', () => {});
test.each([{ user: 'Ada' }])('signs in as $user', async ({ user }, { app }) => { user satisfies string; app; }) satisfies readonly ReturnType<typeof test>[];
test.each([[1, 'one']])('%i is %s', async (n, word, { platform }) => { n satisfies number; word satisfies string; platform satisfies string; });
test.each(['a', 'b'])('letter %s', { tags: ['@each'] }, async (letter, { app }) => { letter satisfies string; app; });
test.for([[1, 'one']])('%i is %s', async ([n, word], { app }) => { n satisfies number; word satisfies string; app; });
test.extend<{ x: number }>().each([1])('x %s', async (row, { x }) => { row satisfies number; x satisfies number; });
test.extend<{ x: number }>().for([{ id: 'a' }])('x $id', async ({ id }, { x }) => { id satisfies string; x satisfies number; });
void (test.each([1]) satisfies EachRegistrar<[number, TestFixtures]>);
test.each([[1, 'one']] as const)('%i is %s', async (n, word, { app }) => { n satisfies 1; word satisfies 'one'; app; });
declare const pairs: ReadonlyArray<readonly [number, string]>;
test.each(pairs)('%i is %s', async (n, word, { app }) => { n satisfies number; word satisfies string; app; });
test.for(pairs)('%i is %s', async ([n, word], { app }) => { n satisfies number; word satisfies string; app; });
declare const mixed: ReadonlyArray<readonly [number, string] | { user: string }>;
test.each(mixed)('row %#', async (row, { app }) => { row satisfies readonly [number, string] | { user: string }; app; });
declare const loose: unknown[];
test.for(loose)('row %#', async (row, { app }) => { row satisfies unknown; app; });
// @ts-expect-error an unknown row may be spread, so the second argument is not known to be the fixtures
test.each(loose)('row %#', async (_row, { app }) => { app; });
// @ts-expect-error rows are an array
test.each('ab');
// @ts-expect-error the registrar registers tests and has no modifiers
test.each([1]).skip('x %s', async () => {});
// @ts-expect-error the registrar needs a body
test.for([1])('no body');
// @ts-expect-error an array row is spread, so the second argument is its second item, not the fixtures
test.each([[1, 'one']])('%i', async (_n, { app }) => { app; });
// @ts-expect-error test.for passes the row whole, not spread
test.for([[1, 'one']])('%i', async (n: number) => { n; });
test.fail(true, 'known gap');
test.fail('known gap');
test.setTimeout(60_000);
// @ts-expect-error the timeout is a number of milliseconds
test.setTimeout('60s');
test.slow() satisfies void;
test.slow(true, 'imports a large file');
test.slow('imports a large file');
// @ts-expect-error there is no test.slow(title, fn); call test.slow() in the body
test.slow('slow', async () => {});
// @ts-expect-error the condition is a boolean
test.slow(1);
void (test.step('Log in', async () => 7) satisfies Promise<number>);
void (test.step('Read the title', () => 'Home') satisfies Promise<string>);
// @ts-expect-error a step needs a body
void test.step('Log in');
// @ts-expect-error the title is a string
void test.step(1, async () => {});
test.fail('gap', async () => {}) satisfies ReturnType<typeof test>;
test.fail(false) satisfies void;
test('gap', { fail: 'known gap' }, async () => {});
test.describe('gaps', { fail: 'legacy checkout' }, () => {});
test.describe.fail('gaps', () => {}) satisfies void;
describe.fail('gaps', { tags: ['legacy'] }, () => {});
// @ts-expect-error describe.fail is already marked; a reason goes in describe's fail option
describe.fail('gaps', { fail: 'legacy checkout' }, () => {});
// @ts-expect-error describe.fail registration must be synchronous
test.describe.fail('asynchronous', async () => {});
test.describe.only('checkout', () => {}) satisfies void;
describe.only('checkout', { tags: ['smoke'] }, () => {});
test.describe('checkout', { only: true }, () => {});
// @ts-expect-error describe.only is already focused
describe.only('checkout', { only: true }, () => {});
// @ts-expect-error describe.only registration must be synchronous
test.describe.only('asynchronous', async () => {});
// @ts-expect-error only is true or false, never a reason
test.describe('checkout', { only: 'debugging' }, () => {});

type SwipeAction = Extract<import('../../src/engine/index.ts').LocatorAction, { kind: 'swipe' }>;
({ kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }) satisfies SwipeAction;
({ kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400, continuation: true }) satisfies SwipeAction;
// @ts-expect-error Only a repeat swipe carries the hint.
({ kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400, continuation: false }) satisfies SwipeAction;
// @ts-expect-error An engine swipe always names its distance.
({ kind: 'swipe', direction: 'down', durationMs: 400 }) satisfies SwipeAction;
// @ts-expect-error An engine swipe always names its drag duration.
({ kind: 'swipe', direction: 'down', distance: 0.5 }) satisfies SwipeAction;

declare const payloadUploadAction: Extract<import('../../src/engine/index.ts').LocatorAction, { kind: 'setInputFilePayloads' }>;
payloadUploadAction.files[0]!.buffer satisfies Uint8Array;
declare const pathUploadAction: Extract<import('../../src/engine/index.ts').LocatorAction, { kind: 'setInputFiles' }>;
pathUploadAction.paths satisfies readonly string[];
void screen.getByLabel('Receipt').setInputFiles({ name: 'receipt.txt', mimeType: 'text/plain', buffer: Buffer.from('receipt') });
void screen.getByLabel('Receipt').setInputFiles([{ name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
void screen.getByLabel('Receipt').setInputFiles(['fixtures/receipt.txt']);
void screen.getByLabel('Receipt').setInputFiles([]);
// @ts-expect-error file payloads require bytes, not an encoded string
void screen.getByLabel('Receipt').setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: 'data' });
// @ts-expect-error a payload requires its MIME type
void screen.getByLabel('Receipt').setInputFiles({ name: 'a.txt', buffer: Buffer.alloc(0) });
// @ts-expect-error paths and payloads cannot be mixed in one array
void screen.getByLabel('Receipt').setInputFiles(['a.txt', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
void screen.getByLabel('Plan').selectOption({ value: 'pro' });
// @ts-expect-error one of label, value, or index, never two
void screen.getByLabel('Plan').selectOption({ value: 'pro', index: 1 });
// @ts-expect-error role queries never match hidden nodes; visible is the one visibility knob
screen.getByRole('button', { hidden: true });

void (screen.getByTestId('summary').screenshot('summary') satisfies Promise<string>);
// @ts-expect-error the file goes with the attempt's artifacts; there is no path option.
void screen.getByTestId('summary').screenshot({ path: 'summary.png' });
void (screen.screenshot('home', { fullPage: true }) satisfies Promise<string>);
void (screen.screenshot({ clip: { x: 0, y: 0, width: 320, height: 200 } }) satisfies Promise<string>);
// @ts-expect-error the file goes with the attempt's artifacts; there is no path option.
void screen.screenshot({ path: 'home.png' });
// @ts-expect-error a clip is a rectangle in CSS pixels
void screen.screenshot({ clip: { x: 0, y: 0 } });

declare const point: import('../../src/index.ts').Point;
void (executorContext.actions.tapAt(point) satisfies Promise<PointTapResult>);
void (executorContext.actions.hitTest(point) satisfies Promise<PointHit>);
void (executorContext.actions.dragAt(point, point) satisfies Promise<PointDragResult>);
void (executorContext.actions.swipeAt(point, point) satisfies Promise<PointDragResult>);
// @ts-expect-error a point drag names both ends
void executorContext.actions.dragAt(point);
void screen.tapAt(point, { timeout: 1_000 });
void (screen.doubleTapAt(point, { timeout: 1_000 }) satisfies Promise<void>);
// @ts-expect-error a point has both coordinates.
void screen.doubleTapAt({ x: 1 });
// @ts-expect-error viewport double-taps accept action timeout, not locator modifiers.
void screen.doubleTapAt(point, { modifiers: ['Shift'] });
void screen.swipe({ direction: 'up', distance: 0.8, duration: 150 });
// @ts-expect-error momentum was removed: use distance and duration.
void screen.swipe({ direction: 'up', momentum: 'fast' });
// @ts-expect-error a swipe along a path takes no distance.
void screen.swipe({ from: point, to: point, distance: 0.5 });
// @ts-expect-error a swipe in a direction takes no end point.
void screen.swipe({ direction: 'up', to: point });
void screen.scrollUntilVisible(screen.getByRole('button'), { direction: 'down', distance: 0.5, duration: 1_500, timeout: 1_000 });
// @ts-expect-error momentum was removed from scrollUntilVisible: use distance and duration.
void screen.scrollUntilVisible(screen.getByRole('button'), { momentum: 'slow' });
void screen.getByRole('list').swipe({ direction: 'left', distance: 0.25, duration: 600, timeout: 1_000 });
void screen.swipe({ from: point, to: point });
void screen.swipe({ from: point, to: point, duration: 300 });
void screen.getByRole('image').tap({ position: point, timeout: 1_000 });
const rangeKeys: readonly KeyModifier[] = ['Shift', 'ControlOrMeta'];
void screen.getByRole('row').click({ modifiers: rangeKeys });
void screen.getByRole('row').secondaryTap({ modifiers: ['Alt'] });
void screen.getByRole('row').dblclick({ modifiers: ['Shift'], timeout: 1_000 });
// @ts-expect-error modifiers are the key grammar's modifier names
void screen.getByRole('row').doubleTap({ modifiers: ['Hyper'] });
void screen.getByRole('image').click({ position: point });
void screen.getByRole('button').tap({ count: 3, timeout: 1_000 });
void screen.getByRole('button').click({ count: 3, modifiers: ['Shift'] });
// @ts-expect-error a tap count is a number
void screen.getByRole('button').tap({ count: '3' });
// @ts-expect-error a double tap is two taps already; count rides tap and click only
void screen.getByRole('button').doubleTap({ count: 3 });
declare const multiTapAction: Extract<import('../../src/engine/index.ts').LocatorAction, { kind: 'multiTap' }>;
multiTapAction.count satisfies number;
multiTapAction.modifiers satisfies readonly KeyModifier[] | undefined;
void screen.scrollTo('bottom');
void screen.getByTestId('feed').scrollTo('left', { timeout: 1_000 });
// @ts-expect-error scrollTo takes an edge, not a position: positions are web-only, through browser.evaluate.
void screen.scrollTo({ x: 0, y: 500 });
// @ts-expect-error an edge is top, bottom, left, or right; corners are two calls.
void screen.scrollTo('bottomRight');
declare const scrollToAction: Extract<import('../../src/engine/index.ts').LocatorAction, { kind: 'scrollTo' }>;
scrollToAction.edge satisfies import('../../src/index.ts').ScrollEdge;
declare const locatorAction: import('../../src/engine/index.ts').LocatorAction;
if (locatorAction.kind === 'tap' || locatorAction.kind === 'doubleTap' || locatorAction.kind === 'multiTap') {
  locatorAction.pointer satisfies 'mouse' | undefined;
}
// @ts-expect-error pointer only accepts 'mouse' or omitted.
({ kind: 'tap', pointer: 'touch' }) satisfies import('../../src/engine/index.ts').LocatorAction;
({ kind: 'doubleTap', pointer: 'mouse' }) satisfies import('../../src/engine/index.ts').LocatorAction;
({ kind: 'multiTap', count: 3, pointer: 'mouse' }) satisfies import('../../src/engine/index.ts').LocatorAction;
// @ts-expect-error secondaryTap has no mouse-or-touch pointer choice.
({ kind: 'secondaryTap', pointer: 'mouse' }) satisfies import('../../src/engine/index.ts').LocatorAction;
({ kind: 'tap', pointer: 'mouse' }) satisfies import('../../src/engine/index.ts').PointerAction;
// @ts-expect-error PointerAction doubleTap has no mouse-or-touch pointer choice.
({ kind: 'doubleTap', pointer: 'mouse' }) satisfies import('../../src/engine/index.ts').PointerAction;
// @ts-expect-error a point has both coordinates.
void screen.tapAt({ x: 1 });
// @ts-expect-error a path swipe names both ends.
void screen.swipe({ from: point });
// @ts-expect-error a swipe is a direction or a path, never both.
void screen.swipe({ direction: 'up', to: point });
void screen.tapAt({ x: '50%', y: '50%' });
void screen.doubleTapAt({ x: '12.5%', y: 40 }, { timeout: 1_000 });
void screen.swipe({ from: { x: '50%', y: '90%' }, to: { x: '50%', y: '10%' }, duration: 300 });
const screenPoint: import('../../src/index.ts').ScreenPoint = point;
void screen.tapAt(screenPoint);
// @ts-expect-error a percentage carries its % sign.
void screen.tapAt({ x: '50', y: 1 });
// @ts-expect-error a position is relative to the node, so it stays in pixels.
void screen.getByRole('image').tap({ position: { x: '50%', y: 0 } });
// @ts-expect-error the executor's point verbs aim at screenshot pixels, never percentages.
void executorContext.actions.tapAt({ x: '50%', y: 0 });
// @ts-expect-error a locator swipe is directional; the path form is screen.swipe.
void screen.getByRole('image').swipe({ from: point, to: point });
void screen.swipe({ direction: 'up', duration: 300 });
// @ts-expect-error only WebApp has a base URL
appFixture.baseUrl;

const actResult = await agent.act('open billing', { params: { plan: 'pro' }, timeout: 10_000 });
await agent.act('open billing', { onBeforeAction: async event => {
  event.index satisfies number;
  event.source satisfies 'model' | 'replay';
  // @ts-expect-error before dispatch has no committed summary
  event.summary;
  // @ts-expect-error no engine target or geometry is exposed
  event.target;
} });
await agent.act('tap and drag the pin', { onAction: event => {
  // @ts-expect-error details exist only once `action` is narrowed
  event.point;
  if (event.action === 'tapAt' || event.action === 'hoverAt') event.point satisfies { readonly x: number; readonly y: number };
  if (event.action === 'dragAt' || event.action === 'swipeAt') {
    event.from satisfies { readonly x: number; readonly y: number };
    event.to satisfies { readonly x: number; readonly y: number };
    // @ts-expect-error hook coordinates are read-only
    event.from.x = 1;
  }
  if (event.action === 'tap') {
    // @ts-expect-error node-ID actions carry no coordinates
    event.point;
  }
  if (event.action.startsWith('tool:')) event.summary satisfies string;
  // @ts-expect-error action names are the committed actions'
  if (event.action === 'tap_at') return;
} });
({ point: { x: 1, y: 2 } }) satisfies ActionDetails['tapAt'];
'tapAt' satisfies ActionName;
'tool:seed' satisfies ActionEvent['action'];
// @ts-expect-error the observer is a function
await agent.act('open billing', { onBeforeAction: true });
// @ts-expect-error assertions have no before-action observer
await agent.assert('ready', { onBeforeAction: () => undefined });
actResult.summary satisfies string;
actResult.modelCalls satisfies number;
// @ts-expect-error act returns no data; extract does
actResult.data;
// @ts-expect-error params travel inside the options bag
await agent.act('open billing', { plan: 'pro' }, {});
// @ts-expect-error act takes no schema; structured output is extract({ schema })
await agent.act('read total', { schema: z.object({ total: z.number() }) });
// @ts-expect-error act takes no vision; the model asks for a screenshot itself
await agent.act('open billing', { vision: true });
// @ts-expect-error act takes no vision; the model asks for a screenshot itself
await agent.act('pick the red pin', { vision: 'only' });
await agent.assert('the chart trends upward', { vision: true });
await agent.assert('the form is not covered', { vision: 'only' });
// @ts-expect-error a judgment's vision is a closed set: true, false, or 'only'
await agent.assert('the chart trends upward', { vision: 'always' });
await agent.waitFor('the page settles', { interval: 500, maxModelCalls: 3 });
await agent.assert('the table lists {name}', { params: { name: unique('acme'), owner: credentials.user('admin').password } });
await agent.waitFor('the table lists {name}', { params: { name: unique('acme') } });
// @ts-expect-error the wait interval is `interval`, in milliseconds
await agent.waitFor('the page settles', { intervalMs: 500 });
// @ts-expect-error extract has a fixed budget: one extraction plus one repair round
await agent.extract('read total', { schema: z.object({ total: z.number() }), maxModelCalls: 1 });

test.describe('synchronous', () => {});
// @ts-expect-error describe registration must be synchronous
test.describe('asynchronous', async () => {});

test.describe('as one persona', { agent: 'buyer' }, () => {});
test.describe('as each persona', { agent: ['buyer', 'admin'] }, () => {});
test('as each persona', { agent: ['buyer', 'admin'] }, async () => {});
// @ts-expect-error a setup test runs once per target, so it pins at most one agent
test.setup('sign in', { sessions: ['buyer'], agent: ['buyer', 'admin'] }, async () => {});
declare const condition: boolean;
// @ts-expect-error a conditionally async describe is still asynchronous
test.describe('conditionally asynchronous', () => condition ? undefined : Promise.resolve());

interface Workspace {
  readonly id: string;
  cleanup(): Promise<void>;
}
declare const createWorkspace: () => Promise<Workspace>;
const withWorkspace = test.extend<{ workspace: Workspace }>({
  workspace: async ({ app }, use) => {
    await app.open();
    const workspace = await createWorkspace();
    await use(workspace);
    await workspace.cleanup();
  },
});
withWorkspace('renames it', async ({ workspace, app }) => {
  workspace.id satisfies string;
  await app.open();
});
withWorkspace.beforeEach(async ({ workspace }) => {
  workspace.id satisfies string;
});
withWorkspace.extend<{ member: string }>({
  member: async ({ workspace }, use) => {
    await use(workspace.id);
  },
});
test.extend<{ member: number; owner: string }, { tenant: string }>({
  member: async ({ owner, tenant, app }, use) => {
    app;
    await use(owner.length + tenant.length);
  },
  owner: async ({}, use) => {
    await use('owner');
  },
  tenant: [async ({ platform }, use) => { await use(platform); }, { scope: 'worker' }],
});
test.extend<{ owner: string; member: string }>({
  owner: async ({}, use) => {
    await use('owner');
  },
  // @ts-expect-error a definition sees only the fixtures that exist: the base's and its siblings'
  member: async ({ nobody }, use) => {
    await use(String(nobody));
  },
});
// @ts-expect-error type-only refinements cannot replace built-in fixtures
test.extend<{ agent: string }>();
// @ts-expect-error launch must still accept an explicit target
test.extend<{ launch: string }>();
interface TenantServices { db: { url: string } }
test.extend<{ services: TenantServices }>()('uses service interfaces', ({ services }) => { services.db.url satisfies string; });
function addTenant<F extends TestFixtures>(base: import('../../src/index.ts').TestAPI<F>) {
  return base.extend<{ tenant: string }>();
}
addTenant;
const setupWithExtra: import('../../src/index.ts').SetupFn<{ account: string }> = ({ account, screen: setupScreen, session }) => {
  void setupScreen.getByText(account);
  return session.save(account);
};
setupWithExtra;
// @ts-expect-error a built-in fixture is not a new fixture: it cannot be declared with another type
test.extend<{ agent: string }>({ agent: async ({}, use) => { await use('x'); } });
// @ts-expect-error the value handed to use() has the declared fixture type
test.extend<{ count: number }>({ count: async ({}, use) => { await use('one'); } });

test('uses its context', { session: 'author', sessions: ['reviewer'] }, async ({ context, launch: launchClient }) => {
  context.name satisfies string;
  context.target satisfies string;
  context.screen satisfies Screen;
  context.agent satisfies Agent;
  const reviewer = await launchClient({ name: 'reviewer', session: 'reviewer' });
  reviewer satisfies TestContext;
  void (reviewer.storage.get() satisfies Promise<Blob>);
  await launchClient({ name: 'guest', storage: new Blob(), signal: AbortSignal.timeout(5_000) });
  await reviewer.dispose();
  // @ts-expect-error named clients cannot launch further contexts
  await reviewer.create({ name: 'child' });
  // @ts-expect-error launch requires a name
  await launchClient({ session: 'reviewer' });
  // @ts-expect-error saved sessions and storage are mutually exclusive
  await launchClient({ name: 'guest', session: 'reviewer', storage: new Blob() });
  // @ts-expect-error screens come from an engine with tabs or windows, not from the base context
  await context.screens();
});
test.describe('reviews', { sessions: ['reviewer'] }, () => {});
// @ts-expect-error sessions lists session names
test('lists one session', { sessions: 'reviewer' }, async () => {});
// @ts-expect-error context is a built-in fixture: it cannot be declared with another type
test.extend<{ context: string }>({ context: async ({}, use) => { await use('x'); } });
test.extend<{ device: unknown }>()('types a device', async ({ device }) => { device satisfies unknown; });

interface Database {
  seed(): Promise<void>;
}
declare const startDatabase: () => Promise<Database>;
const withDatabase = withWorkspace.extend<{}, { database: Database }>({
  database: [
    async ({ platform }, use) => {
      platform satisfies string;
      await use(await startDatabase());
    },
    { scope: 'worker' },
  ],
});
withDatabase('reads both scopes', async ({ database, workspace }) => {
  await database.seed();
  workspace.id satisfies string;
});
withDatabase.beforeAll(async ({ database, platform }) => {
  await database.seed();
  platform satisfies string;
});
// @ts-expect-error a suite hook does not see a test fixture
withDatabase.afterAll(({ workspace }) => { workspace; });
// @ts-expect-error a suite hook does not see the built-in test fixtures
withDatabase.beforeAll(({ screen: hookScreen }) => { hookScreen; });
withDatabase.beforeEach(async ({ database, workspace }) => {
  await database.seed();
  workspace.id satisfies string;
});
withWorkspace.extend<{}, { cache: string }>({
  // @ts-expect-error a worker fixture cannot depend on a test fixture
  cache: [async ({ workspace }, use) => { await use(workspace.id); }, { scope: 'worker' }],
});
// @ts-expect-error a worker fixture needs its scope
withWorkspace.extend<{}, { cache: string }>({ cache: async ({}, use) => { await use('c'); } });
withWorkspace.extend<{}, { cache: string; region: string }>({
  cache: [async ({ region }, use) => { await use(region); }, { scope: 'worker' }],
  region: [async ({}, use) => { await use('eu'); }, { scope: 'worker' }],
});
test.extend({ count: async ({}, use: (value: number) => Promise<void>) => { await use(1); } })('infers', async ({ count }) => {
  count satisfies number;
});
test.extend<{ page: string }>({ page: [async ({}, use) => { await use('p'); }, { scope: 'test' }] });
test.extend<{ watch: undefined }, { install: undefined }>({
  watch: [async ({ app }, use) => { app; await use(undefined); }, { auto: true }],
  install: [async ({ platform }, use) => { platform; await use(undefined); }, { scope: 'worker', auto: true }],
});
test.extend<{ watch: undefined }>({ watch: [async ({}, use) => { await use(undefined); }, { scope: 'test', auto: false }] });
// @ts-expect-error auto is a boolean
test.extend<{ watch: undefined }>({ watch: [async ({}, use) => { await use(undefined); }, { auto: 'yes' }] });
// @ts-expect-error auto does not make a worker fixture: it still needs its scope
test.extend<{}, { install: undefined }>({ install: [async ({}, use) => { await use(undefined); }, { auto: true }] });
const deviceTest = test.extend<{}, { device: { reset(): Promise<void> } }>();
deviceTest.beforeAll(async ({ device }) => {
  await device.reset();
});
// @ts-expect-error a suite hook opens no engine handle: app is a test fixture
deviceTest.beforeAll(async ({ app }) => { await app.open(); });

test.extend({ app: async ({ app, screen: s }, use) => { await s.navigate('/'); await use(app); } })('opens first', async ({ app }) => {
  await app.open({ restart: true });
});
test.extend({ screen: [async ({ screen: s }, use) => { await use(s); }, { scope: 'test' }] });
// @ts-expect-error an override hands over the built-in's type
test.extend({ app: async ({}, use) => { await use('not an app'); } });
// @ts-expect-error app is a test fixture on this test: its override cannot be a worker fixture
test.extend({ app: [async ({ app }, use) => { await use(app); }, { scope: 'worker' }] });
test.extend({ platform: async ({ platform, app }, use) => { app; await use(platform.toUpperCase()); } });
// @ts-expect-error a worker-scoped override does not see test fixtures
test.extend({ platform: [async ({ platform, app }, use) => { app; await use(platform); }, { scope: 'worker' }] });
deviceTest.extend({ device: [async ({ device }, use) => { await device.reset(); await use(device); }, { scope: 'worker' }] }).beforeAll(async ({ device }) => {
  await device.reset();
});
const testScopedDevice = deviceTest.extend({ device: async ({ device, agent: testAgent }, use) => { testAgent; await use(device); } });
testScopedDevice('resets the device', async ({ device }) => { await device.reset(); });
// @ts-expect-error a test-scoped override doesn't reach the suite hooks
testScopedDevice.beforeAll(async ({ device }) => { await device.reset(); });
test.extend<{ draft: string }>({
  draft: async ({ app }, use) => { app; await use('draft'); },
  app: async ({ app, draft, screen: s }, use) => { await s.navigate(`/${draft}`); await use(app); },
});
withWorkspace.extend({ workspace: async ({ workspace }, use) => { await use(workspace); } });

interface Pane { goto(url: string): Promise<void> }
interface Handset { closeApp(): Promise<void> }
declare function createPane(): Pane;
declare function createHandset(): Handset;
const paneEngine = defineEngine({
  name: 'pane', version: '1.0.0', platform: 'web', appIdentity: () => 'pane',
  start: startExtending(() => ({ context: createPane() })),
});
const handsetEngine = defineEngine({
  name: 'handset', version: '1.0.0', platform: 'ios', appIdentity: () => 'handset',
  start: startExtending(() => ({ context: createHandset() })),
});
const mixedConfig = { targets: [{ engine: paneEngine }, { engine: handsetEngine }] } satisfies E2EConfig;
const configTest = test.extend<{}, {}, typeof mixedConfig>();
configTest('narrows on the platform', async ({ app, platform, context }) => {
  await app.open();
  if (platform === 'web') {
    await context.goto('/');
    return;
  }
  await context.closeApp();
});
configTest('narrows on the member', async ({ context }) => {
  if (context.platform === 'ios') await context.closeApp();
});
configTest('narrows on context.platform', async ({ context }) => {
  if (context.platform === 'ios') {
    await context.closeApp();
    return;
  }
  context.platform satisfies 'web';
  await context.goto('/');
});
interface PaneMetadata { readonly browser: string; readonly version: string }
const browserEngine = defineEngine({
  name: 'browser', version: '1.0.0', platform: 'web', appIdentity: () => 'browser',
  start: startExtending(() => ({ context: createPane(), metadata: { browser: 'toy', version: '1' } as PaneMetadata })),
});
const browserConfig = { targets: [{ engine: browserEngine }] } satisfies E2EConfig;
const browserTest = test.extend<{}, {}, typeof browserConfig>();
browserTest('reads engine members on context', async ({ context }) => {
  await context.goto('/');
  context.metadata.version satisfies string;
  // @ts-expect-error metadata does not add a nested browser
  context.browser;
});
// @ts-expect-error an engine member is not a fixture
browserTest('reads a member as a fixture', async ({ goto }) => { await goto('/'); });
// @ts-expect-error there is no engine-provided browser fixture
browserTest('browser', async ({ browser }) => { browser; });
// @ts-expect-error there is no engine-provided device fixture
browserTest('device', async ({ device }) => { device; });
browserTest.extend<{ browser: string; device: number }>({
  browser: async ({}, use) => { await use('mine'); },
  device: async ({}, use) => { await use(1); },
})('custom fixtures', ({ browser, device }) => {
  browser satisfies string;
  device satisfies number;
});
configTest('reads the core context', async ({ context }) => { context.screen satisfies Screen; });
// @ts-expect-error handset is missing on the web target
configTest('reads a member without a check', async ({ context }) => { await context.closeApp(); });
// @ts-expect-error the config has no Android target
configTest('compares a platform no target has', async ({ platform }) => { (platform === 'android'); });
configTest.beforeAll(async ({ platform }) => { platform satisfies 'web' | 'ios'; });
// @ts-expect-error a context is the test's: engine members never reach a suite hook
configTest.beforeAll(async ({ context }) => { context; });
test.extend<{ start: () => Promise<void> }, {}, typeof mixedConfig>({
  start: async ({ platform, context }, use) => {
    await use(async () => {
      if (platform === 'web') await context.goto('/');
      else await context.closeApp();
    });
  },
})('starts', async ({ start, context }) => {
  await start();
  if (context.platform === 'ios') await context.closeApp();
});
test.extend<{}, { warmed: boolean }, typeof mixedConfig>({
  warmed: [async ({ platform }, use) => { await use(platform === 'ios'); }, { scope: 'worker' }],
}).beforeAll(async ({ warmed }) => { warmed satisfies boolean; });
test.extend<{}, { warmed: boolean }, typeof mixedConfig>({
  // @ts-expect-error a worker fixture never sees a context: engine members are the test's
  warmed: [async ({ context }, use) => { context; await use(true); }, { scope: 'worker' }],
});
const sharedBase = test.extend<{ shared: Pane }>().extend<{}, {}, typeof mixedConfig>();
sharedBase('reads a base fixture on any target', async ({ shared }) => { await shared.goto('/'); });
const paneBase = test.extend<{ pane: Pane }>().extend<{}, {}, typeof mixedConfig>();
paneBase('reads a base fixture an engine member shares a name with', async ({ pane }) => { await pane.goto('/'); });
configTest('runs on web', { platforms: ['web'] }, async ({ platform, context }) => {
  platform satisfies 'web';
  await context.goto('/');
});
configTest('runs on ios', { platforms: ['ios'] }, async ({ context }) => { await context.closeApp(); });
configTest<{ targets: ['ios'] }>('runs on ios by type argument', { targets: ['ios'] }, async ({ context }) => { await context.closeApp(); });
// @ts-expect-error a test has no tiemout option
configTest<{ targets: ['ios']; tiemout: 1000 }>('runs on time', { targets: ['ios'], tiemout: 1000 }, async () => {});

configTest.skipIf(false)('runs on ios after skipIf', { platforms: ['ios'] }, async ({ app, context }) => {
  await app.open();
  await context.closeApp();
});
configTest('filters by both options', { targets: ['web', 'ios'], platforms: ['ios'] }, async ({ context }) => { await context.closeApp(); });
configTest('uses the platform as the default target name', { targets: ['ios'] }, async ({ context }) => { await context.closeApp(); });
const conditionalTargets = process.env['IOS_ONLY'] ? { targets: ['ios'] as const } : {};
configTest('an optional target filter may be absent', conditionalTargets, async ({ context }) => {
  // @ts-expect-error web is still possible
  await context.closeApp();
});
const conditionalPlatforms = process.env['IOS_ONLY'] ? { platforms: ['ios'] as const } : {};
configTest('an optional platform filter may be absent', conditionalPlatforms, async ({ context }) => {
  // @ts-expect-error web is still possible
  await context.closeApp();
});
configTest.runIf(true)('runs on a named target after runIf', { targets: ['ios'] }, async ({ context }) => { await context.closeApp(); });
// @ts-expect-error the web target's context has no closeApp
configTest('runs on both targets', { targets: ['web', 'ios'] }, async ({ context }) => { await context.closeApp(); });
// @ts-expect-error no target is named phone
configTest('runs on an unknown target', { targets: ['phone'] }, async ({ context }) => { await context.closeApp(); });
const options: TestOptions = { platforms: ['ios'] };
// @ts-expect-error options typed as TestOptions keep every target
configTest('takes options', options, async ({ context }) => { await context.closeApp(); });
function registerForwarded<Options extends TestOptions, Setup extends SetupOptions>(forwarded: Options, setup: Setup) {
  configTest('takes forwarded options', forwarded, async ({ context }) => {
    // @ts-expect-error forwarded options keep every target
    await context.closeApp();
  });
  configTest.each([1])('takes forwarded options %i', forwarded, async (row, { platform }) => {
    row;
    platform satisfies 'web' | 'ios';
  });
  configTest.for([1])('takes forwarded options %i', forwarded, async (row, { platform }) => {
    row;
    platform satisfies 'web' | 'ios';
  });
  configTest.setup('signs in with forwarded options', setup, async ({ session }) => { await session.save('buyer'); });
}
registerForwarded;
function registerGeneric<Fixtures>(registering: TestAPI<Fixtures>, body: (fixtures: Fixtures) => void, suiteBody: (fixtures: WorkerFixtures) => void) {
  registering('runs the body', body);
  registering.setup('saves the session', { sessions: ['buyer'] }, body);
  registering.beforeEach(body);
  registering.afterEach(body);
  registering.beforeAll(suiteBody);
  registering.afterAll(suiteBody);
}
registerGeneric(test, ({ app }) => { app; }, ({ platform }) => { platform; });
// @ts-expect-error a test has no tiemout option
configTest.each([1])('takes a misspelled option %i', { tiemout: 1000 }, async () => {});
// @ts-expect-error a test has no tiemout option
configTest.for([1])('takes a misspelled option %i', { tiemout: 1000 }, async () => {});
// @ts-expect-error a setup test has no tiemout option
configTest.setup('takes a misspelled option', { sessions: ['buyer'], tiemout: 1000 }, async () => {});
// @ts-expect-error a fixture in the first type argument still needs a definition
test.extend<{ start: () => Promise<void> }, {}, typeof mixedConfig>({});
configTest.extend({ context: async ({ context }, use) => { await use(context); } })('narrows the override', async ({ platform, context }) => {
  if (platform === 'ios') await context.closeApp();
});
// @ts-expect-error the context is the target's, so a string can't be passed to use
configTest.extend({ context: async ({}, use) => { await use('not a context'); } });
const stringEngine: ToyEngine = defineEngine({ name: 'plain', version: '1.0.0', platform: 'plain', appIdentity: () => 'plain', start: toyStart });
const plainConfig = { targets: [{ engine: stringEngine }, { engine: handsetEngine }] } satisfies E2EConfig;
test.extend<{}, {}, typeof plainConfig>()('opens on a string platform', async ({ app, screen: view }) => {
  await app.open();
  view;
});
const apiEngine = defineEngine({ name: 'api', version: '1.0.0', platform: 'api', appIdentity: () => 'api', start: toyStart });
const plainEngine = defineEngine({ name: 'plain', version: '1.0.0', platform: 'plain', appIdentity: () => 'plain', start: toyStart });
const constApp = server({ executable: 'pnpm', args: ['dev'], port: 3000 });
const constConfig = {
  services: { app: constApp },
  targets: [
    { name: 'api', engine: apiEngine, appIdentity: 'api' },
    { engine: plainEngine, needs: { app: constApp } },
    { engine: handsetEngine, environment: 'staging' },
  ],
} as const satisfies E2EConfig;
test.extend<{}, {}, typeof constConfig>()('narrows a target platform', async ({ app, platform, context }) => {
  await app.open();
  if (platform === 'ios') await context.closeApp();
  platform satisfies 'api' | 'plain' | 'ios';
});
const annotatedConfig: E2EConfig = mixedConfig;
// @ts-expect-error the annotated config type is rejected
test.extend<{}, {}, typeof annotatedConfig>();
// @ts-expect-error the annotated config type is rejected with fixture definitions too
test.extend<{ extra: number }, {}, typeof annotatedConfig>({ extra: async ({}, use) => { await use(1); } });
const annotatedTarget: Target = { engine: paneEngine };
const spreadConfig = { targets: [{ ...annotatedTarget, name: 'one' }, { ...annotatedTarget, name: 'two' }] } as const satisfies E2EConfig;
// @ts-expect-error a target spread from an annotated Target has no engine type either
test.extend<{}, {}, typeof spreadConfig>();
const appSpreadConfig = { services: { app: constApp }, targets: [{ ...annotatedTarget, needs: { app: constApp } }] } as const satisfies E2EConfig;
// @ts-expect-error an annotated target with needs of its own has no engine type either
test.extend<{}, {}, typeof appSpreadConfig>();
declare function appTarget(): Target & { appIdentity: string };
const helperConfig = { targets: [appTarget()] } satisfies E2EConfig;
// @ts-expect-error a target from a helper typed Target has no engine type either
test.extend<{}, {}, typeof helperConfig>();
interface Kiosk { print(text: string): Promise<void> }
declare function createKiosk(): Kiosk;
const kioskEngine = defineEngine({
  name: 'kiosk', version: '1.0.0', platform: 'kiosk', appIdentity: () => 'kiosk',
  start: startExtending(() => ({ context: createKiosk() })),
});
const sharedTarget: Target = { engine: paneEngine, trace: 'off' };
const sharedConfig = defineConfig({ targets: [{ ...sharedTarget, engine: kioskEngine }] });
test.extend<{}, {}, typeof sharedConfig>()('prints on a kiosk spread from a shared target', async ({ context, platform }) => {
  await context.print('receipt');
  platform satisfies 'kiosk';
});
declare const serveApp: boolean;
const conditionalConfig = { services: { app: constApp }, targets: [{ engine: paneEngine, needs: serveApp ? { app: constApp } : {} }] } satisfies E2EConfig;
test.extend<{}, {}, typeof conditionalConfig>()('opens a pane beside conditional needs', async ({ context }) => { await context.goto('/'); });
const conditionalConstConfig = { services: { app: constApp }, targets: [{ engine: paneEngine, needs: serveApp ? { app: constApp } : {} }] } as const satisfies E2EConfig;
test.extend<{}, {}, typeof conditionalConstConfig>()('opens a pane beside const conditional needs', async ({ context }) => { await context.goto('/'); });
const conditionalDefined = defineConfig({ services: { app: constApp }, targets: [{ engine: paneEngine, needs: serveApp ? { app: constApp } : {} }] });
test.extend<{}, {}, typeof conditionalDefined>()('opens a pane beside defined conditional needs', async ({ context }) => { await context.goto('/'); });
const inferredEngine = defineEngine({ name: 'tv', version: '1.0.0', platform: 'tv', appIdentity: () => 'tv', start: toyStart });
inferredEngine.platform satisfies 'tv';
// @ts-expect-error there is no isolation: every handle a worker opens is isolated
inferredEngine.isolation;
// @ts-expect-error the literal 'ios' requires platform: 'ios' in the spec
defineEngine<undefined, 'ios'>({ name: 'tv', version: '1.0.0', platform: 'android', appIdentity: () => 'tv', start: toyStart });
// @ts-expect-error every engine declares the platform it drives
defineEngine({ name: 'tv', version: '1.0.0', start: toyStart });
// @ts-expect-error an engine declares no fixtures: extend() adds members to the test's context
defineEngine({ name: 'tv', version: '1.0.0', platform: 'tv', appIdentity: () => 'tv', start: toyStart, fixtures: {} });

const mixedDefined = defineConfig({
  targets: [
    { name: 'pane', engine: paneEngine },
    { name: 'handset', engine: handsetEngine },
  ],
});
const createdTest = createTest(mixedDefined);
createdTest('narrows on platform or context', async ({ app, platform, context }) => {
  await app.open();
  if (platform === 'web') {
    await context.goto('/');
    return;
  }
  await context.closeApp();
});
createdTest('narrows on context.platform', async ({ context }) => {
  if (context.platform === 'web') await context.goto('/');
  else await context.closeApp();
});
// @ts-expect-error closeApp is not on the web context
createdTest('reads closeApp without narrowing', async ({ context }) => { await context.closeApp(); });
// @ts-expect-error goto is not on the ios context
createdTest('reads goto without narrowing', async ({ context }) => { await context.goto('/'); });
createdTest('narrows with platforms option', { platforms: ['web'] }, async ({ context, platform }) => {
  platform satisfies 'web';
  await context.goto('/');
});
// @ts-expect-error context is a test fixture and unavailable in beforeAll
createdTest.beforeAll(async ({ context }) => { context; });
createdTest.extend<{ extra: string }>({
  extra: async ({ platform, context }, use) => {
    if (platform === 'web') await context.goto('/');
    else await context.closeApp();
    await use('ok');
  },
})('uses custom fixture beside inferred targets', async ({ extra, context }) => {
  extra satisfies string;
  if (context.platform === 'ios') await context.closeApp();
});
createTest({ targets: [{ name: 'pane', engine: paneEngine }] })('infers inline literal targets', async ({ context, platform }) => {
  platform satisfies 'web';
  await context.goto('/');
});
createTest(constConfig)('infers const config platforms', async ({ platform, context }) => {
  platform satisfies 'api' | 'plain' | 'ios';
  if (platform === 'ios') await context.closeApp();
});
createTest(mixedConfig)('infers satisfies config targets', async ({ context }) => {
  if (context.platform === 'web') await context.goto('/');
  else await context.closeApp();
});
// @ts-expect-error the annotated config type is rejected
createTest(annotatedConfig);
// @ts-expect-error a target spread from an annotated Target has no engine type either
createTest(spreadConfig);
// @ts-expect-error an inline array holding an annotated Target has no engine type either
createTest({ targets: [annotatedTarget] });
// @ts-expect-error a target without an engine is rejected
createTest({ targets: [{ name: 'bad' }] });
// @ts-expect-error createTest requires a config with targets
createTest({});
// @ts-expect-error createTest requires a config object
createTest(42);

const webTarget = { engine: webEngine({ app: { url: 'https://shop.example' } }) };
const multiTarget = createTest(defineConfig({
  targets: [
    { name: 'shop', ...webTarget },
    { name: 'admin', ...webTarget },
    { name: 'billing', ...webTarget },
    { name: 'profile', ...webTarget },
    { name: 'search', ...webTarget },
    { name: 'phone', engine: mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app' } }) },
  ],
}));
multiTarget.setup('infers setup clients by target name', { sessions: ['buyer'] }, async ({ launch: launchClient, session }) => {
  const phone = await launchClient({ name: 'buyer', target: 'phone', overrides: { device: 'iPhone' } });
  await phone.app.install();
  // @ts-expect-error setup requires a configured target name
  await launchClient({ name: 'peer', target: 'typo' });
  // @ts-expect-error a phone cannot accept browser overrides
  await launchClient({ name: 'peer', target: 'phone', overrides: { dedicatedProcess: true } });
  await session.save('buyer');
});
multiTarget('selects the destination engine', async ({ launch: launchClient }) => {
  const guest = await launchClient({ name: 'peer' });
  // @ts-expect-error the guest could be on the phone
  await guest.newScreen();
  // @ts-expect-error saved sessions and storage are mutually exclusive
  await launchClient({ name: 'guest', session: 'auth', storage: new Blob() });
  // @ts-expect-error the current target could be web
  await launchClient({ name: 'guest', overrides: { device: 'iPhone' } });
  const browser = await launchClient({ name: 'admin', target: 'shop', overrides: { dedicatedProcess: true } });
  await browser.newScreen();
  const target = Math.random() < 0.5 ? 'phone' : 'shop';
  await launchClient({ name: 'peer', target });
  // @ts-expect-error narrow the target before passing mobile-only overrides
  await launchClient({ name: 'guest', target, overrides: { device: 'iPhone' } });
  // @ts-expect-error a platform does not replace an explicit target name
  await launchClient({ name: 'guest', target: 'ios' });
});
multiTarget('restores a session on the selected target', { targets: ['shop'], sessions: ['auth'] }, async ({ launch: launchClient }) => {
  const guest = await launchClient({ name: 'guest', target: 'shop', session: 'auth' });
  await guest.newScreen();
  // @ts-expect-error a saved session cannot move to another target
  await launchClient({ name: 'guest', target: 'phone', session: 'auth' });
});

declare const singleContextWindowWorker: EngineRuntime<EngineExtensionOf<ContextBase & WindowScreens<WindowScreen>, false>>;
const singleContextWindowEngine = defineEngine({ name: 'desktop-like', version: '1.0.0', platform: 'macos', appIdentity: () => 'desktop-like', start: async () => singleContextWindowWorker });
const mixedContextTest = createTest(defineConfig({
  targets: [
    { name: 'macos', engine: singleContextWindowEngine },
    { name: 'ios', engine: handsetEngine },
  ],
}));
mixedContextTest('requires an explicit target on desktop', { platforms: ['macos'] }, async ({ context, launch: launchClient }) => {
  await context.screens();
  await context.waitForScreen({ title: 'Settings' });
  // @ts-expect-error desktop cannot launch a second client on its own target
  await launchClient({ name: 'second' });
  const phone = await launchClient({ name: 'buyer', target: 'ios' });
  await phone.closeApp();
  // @ts-expect-error naming this desktop still requests a second client
  await launchClient({ name: 'peer', target: 'macos' });
  // @ts-expect-error a saved session belongs to the test's target
  await launchClient({ name: 'phone', target: 'ios', session: 'local' });
});
mixedContextTest('preserves engine members on a same-target launch', { platforms: ['ios'] }, async ({ context, launch: launchClient }) => {
  await context.closeApp();
  const second = await launchClient({ name: 'second' });
  await second.closeApp();
  // @ts-expect-error ios target holds one screen and has no screens()
  await context.screens();
});
// @ts-expect-error context is unavailable in beforeAll on mixed configs too
mixedContextTest.beforeAll(async ({ context }) => { context; });

const mailbox = defineService({
  async *start({ signal, projectRoot, env, notice, fail }) {
    signal satisfies AbortSignal;
    projectRoot satisfies string;
    env['MAILBOX_PORT'] satisfies string | undefined;
    // @ts-expect-error the runner environment is read-only
    env['MAILBOX_PORT'] = '4010';
    notice satisfies (message: string) => void;
    fail satisfies (cause: unknown) => void;

    yield {
      url: 'http://127.0.0.1:4010',
      clear: () => {},
      count: (inbox: string) => inbox.length,
      admin: { reset: async () => true },
      sentAt: [new Date()],
    };
  },
});

const servicesApp = server({
  executable: 'node',
  args: ({ port }) => ['server.mjs', String(port)],
  env: async ({ port, services }) => {
    port satisfies number;
    services satisfies Readonly<Record<string, unknown>>;
    return { PORT: String(port), MAILBOX: undefined };
  },
  readyPath: '/health',
});
const servicesConfig = defineConfig({
  services: {
    mailbox,
    app: servicesApp,
    backend: server({ executable: 'node', port: 4000, autoStart: false }),
  },
  targets: [{ engine: paneEngine, needs: { app: servicesApp } }],
});

const servicesTest = test.extend<{}, {}, typeof servicesConfig>();
createTest(servicesConfig)('infers service types through createTest', async ({ services, context }) => {
  services.mailbox.url satisfies string;
  await services.mailbox.clear();
  (await services.mailbox.admin.reset()) satisfies boolean;
  await context.goto('/');
});

servicesTest.beforeEach(async ({ services }) => {
  await services.mailbox.clear();
});

servicesTest.beforeAll(async ({ services }) => {
  services.mailbox.url satisfies string;
});

servicesTest('reads a service', async ({ services, context }) => {
  (await services.mailbox.count('ada')) satisfies number;
  services.mailbox.sentAt[0] satisfies Date | undefined;
  void services.mailbox.admin.reset().then((reset) => reset satisfies boolean);
  // @ts-expect-error count takes a string
  void services.mailbox.count(1);
  services.app.url satisfies string;
  services.app.port satisfies number;
  services.backend satisfies { readonly url: string; readonly port: number } | undefined;
  // @ts-expect-error backend has autoStart: false, so it may be undefined
  services.backend.url;

  await context.goto(services.mailbox.url);

  // @ts-expect-error a function of a service's value returns a promise in a test
  checkType(services.mailbox.count('ada') satisfies number);
  // @ts-expect-error the config has no service called sms
  services.sms;
});

test.extend<{ inbox: string }, { resetAll: () => Promise<boolean> }, typeof servicesConfig>({
  inbox: async ({ services }, use) => {
    await use(services.mailbox.url);
  },
  resetAll: [
    async ({ services }, use) => {
      await use(() => services.mailbox.admin.reset());
    },
    { scope: 'worker' },
  ],
});

test('reads a service without the config type', async ({ services }) => {
  services satisfies Readonly<Record<string, unknown>>;
  // @ts-expect-error a service's value is unknown without the config type
  services['mailbox'].url;
});

const plainApp = server({ executable: 'node', needs: { mailbox }, env: ({ services }) => ({ MAILBOX: services.mailbox.url }) });
({
  services: { mailbox, app: plainApp },
  targets: [{ engine: paneEngine, needs: { app: plainApp } }],
} satisfies E2EConfig);

servicesConfig satisfies E2EConfig;

const frontend = server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)] });
const optionalBackend = server({ executable: 'node', port: 4000, autoStart: false });
const servedConfig = defineConfig({
  services: { frontend, mailbox, backend: optionalBackend },
  targets: [
    { name: 'chromium', engine: webEngine({ app: { service: 'frontend' } }) },
    { name: 'staging', engine: webEngine({ app: { url: 'https://staging.example' } }), needs: { mailbox } },
    { name: 'api', engine: paneEngine, needs: { backend: optionalBackend, mailbox } },
  ],
});
(servedConfig satisfies E2EConfig);
test.extend<{}, {}, typeof servedConfig>()('reads the frontend URL', async ({ services }) => {
  services.frontend.url satisfies string;
  services.backend satisfies { readonly url: string; readonly port: number } | undefined;
});
// @ts-expect-error app.service names a service the config doesn't have
defineConfig({
  services: { frontend },
  targets: [{ engine: webEngine({ app: { service: 'frontnd' } }) }],
});
// @ts-expect-error an app's service must yield { url: string }
defineConfig({
  services: { counter: defineService({ async *start() { yield { count: 1 }; } }) },
  targets: [{ engine: webEngine({ app: { service: 'counter' } }) }],
});
declare const someService: string;
// @ts-expect-error app.service must be a literal name, so the config can check it
defineConfig({
  services: { frontend },
  targets: [{ engine: webEngine({ app: { service: someService } }) }],
});
declare const maybeService: 'frontend' | 'missing';
// @ts-expect-error every member of a service-name union must be configured
defineConfig({
  services: { frontend },
  targets: [{ engine: webEngine({ app: { service: maybeService } }) }],
});
declare const unionWebOptions: import('@e2e-dev/web').WebOptions<'frontend'>;
const unionWebEngine = webEngine(unionWebOptions);
// @ts-expect-error unionWebOptions may use app.url, so `service` is optional
unionWebEngine.service satisfies 'frontend';
const urlWebEngine = webEngine({ app: { url: 'https://example.com' } });
// @ts-expect-error urlWebEngine has no service
urlWebEngine.service satisfies string;
const socketBus = defineService({ async *start() { yield { socketPath: '/tmp/bus.sock' }; } });
const customBusEngine = defineEngine({ name: 'kiosk', version: '1', platform: 'kiosk', appIdentity: () => 'kiosk', service: 'bus', start: toyStart });
customBusEngine.service satisfies 'bus';
// @ts-expect-error a custom engine's required service must be configured
defineConfig({ targets: [{ engine: customBusEngine }] });
void launch(customBusEngine, { services: { bus: { socketPath: '/tmp/bus.sock' } } });
// @ts-expect-error the named service is required by the custom engine
void launch(customBusEngine, { services: {} });
// @ts-expect-error prepared engines require their services up front
prepare(customBusEngine);
void launch(plainEngine, { services: { extra: 1 } });
defineConfig({
  services: { bus: socketBus },
  targets: [{ engine: customBusEngine }],
});
const portOnly = defineService({ async *start() { yield { port: 4000 }; } });
const urlOnly = defineService({ async *start() { yield { url: 'http://127.0.0.1:4000' }; } });
webEngine({ app: { service: 'frontend' } }) satisfies import('@e2e-dev/web').WebServedEngine<'frontend'>;
const conditionalWebEngine = webEngine({ app: ci ? { url: 'https://staging.example' } : { service: 'TYPO' } });
conditionalWebEngine satisfies (WebEngine & { readonly service?: undefined }) | import('@e2e-dev/web').WebServedEngine<'TYPO'>;
// @ts-expect-error a conditional app's service must be configured even when the other branch has a url
defineConfig({ services: { frontend: urlOnly }, targets: [{ engine: conditionalWebEngine }] });
defineConfig({
  services: { frontend: urlOnly },
  targets: [{ engine: webEngine({ app: ci ? { url: 'https://staging.example' } : { service: 'frontend' } }) }],
});
// @ts-expect-error web() refuses an option it doesn't declare
webEngine({ app: { url: 'https://example.com' }, viewprot: { width: 800, height: 600 } });
// @ts-expect-error web() refuses an app key it doesn't declare
webEngine({ app: { url: 'https://example.com', bundleId: 'dev.shop.app' } });
declare const broadWebOptions: import('@e2e-dev/web').WebOptions;
const broadWebEngine = webEngine(broadWebOptions);
broadWebEngine satisfies WebEngine;
defineConfig({ targets: [{ engine: broadWebEngine }] });
webEngine({ app: { url: 'https://example.com', basicAuth: undefined, headers: undefined }, viewport: undefined, locale: undefined, browser: undefined });
const servedWebEngine = webEngine({ app: { service: 'frontend' } });
// @ts-expect-error a served engine needs its service's value to launch
void launch(servedWebEngine);
void launch(servedWebEngine, { services: { frontend: { url: 'http://127.0.0.1:3000' } } });
const eitherWebEngine = ci ? webEngine({ app: { url: 'https://staging.example' } }) : servedWebEngine;
// @ts-expect-error an engine that may be served needs its service's value to launch
void launch(eitherWebEngine);
// @ts-expect-error an engine that may be served needs its service's value to prepare
prepare(eitherWebEngine);
void launch(eitherWebEngine, { services: { frontend: { url: 'http://127.0.0.1:3000' } } });
void prepare(eitherWebEngine, { services: { frontend: { url: 'http://127.0.0.1:3000' } } });
defineConfig({
  services: { frontend: urlOnly },
  targets: [{ engine: webEngine({ app: { service: 'frontend' } }) }],
});
// @ts-expect-error web() needs its service to yield { url: string }
defineConfig({
  services: { frontend: portOnly },
  targets: [{ engine: webEngine({ app: { service: 'frontend' } }) }],
});
interface KioskServedEngine extends Engine<unknown, 'web'>, EngineService<'kiosk', { readonly port: number }> {
  readonly service: 'kiosk';
}
declare const kioskServedEngine: KioskServedEngine;
defineConfig({
  services: { kiosk: portOnly },
  targets: [{ engine: kioskServedEngine }],
});
// @ts-expect-error a web-platform engine needs the value its EngineService declares, not { url }
defineConfig({
  services: { kiosk: urlOnly },
  targets: [{ engine: kioskServedEngine }],
});
interface EitherServedEngine extends Engine<unknown, 'web'>, EngineService<'bus' | 'kiosk', { readonly port: number }> {
  readonly service: 'bus' | 'kiosk';
}
declare const eitherServedEngine: EitherServedEngine;
defineConfig({
  services: { bus: portOnly, kiosk: portOnly },
  targets: [{ engine: eitherServedEngine }],
});
// @ts-expect-error every service a union-named engine may use must yield the value it needs
defineConfig({
  services: { bus: portOnly, kiosk: urlOnly },
  targets: [{ engine: eitherServedEngine }],
});
declare const ci: boolean;
defineConfig({
  services: { frontend: urlOnly },
  targets: [{ engine: ci ? webEngine({ app: { url: 'https://staging.example' } }) : webEngine({ app: { service: 'frontend' } }) }],
});
// @ts-expect-error a conditional engine's service must be configured even when the other branch has none
defineConfig({
  services: { frontend: urlOnly },
  targets: [{ engine: ci ? webEngine({ app: { url: 'https://staging.example' } }) : webEngine({ app: { service: 'missing' } }) }],
});
// @ts-expect-error a conditional engine's service must yield { url: string } even when the other branch has none
defineConfig({
  services: { frontend: portOnly },
  targets: [{ engine: ci ? webEngine({ app: { url: 'https://staging.example' } }) : webEngine({ app: { service: 'frontend' } }) }],
});
interface BusServedEngine extends Engine<unknown, 'web'>, EngineService<'bus', { readonly url: string }> {
  readonly service: 'bus';
}
declare const busServedEngine: BusServedEngine;
defineConfig({
  services: { bus: urlOnly, kiosk: portOnly },
  targets: [{ engine: ci ? busServedEngine : kioskServedEngine }],
});
// @ts-expect-error each branch of a conditional engine needs its own service to yield the value it declares
defineConfig({
  services: { bus: portOnly, kiosk: portOnly },
  targets: [{ engine: ci ? busServedEngine : kioskServedEngine }],
});
// @ts-expect-error each branch of a conditional engine needs its own service to yield the value it declares
defineConfig({
  services: { bus: urlOnly, kiosk: urlOnly },
  targets: [{ engine: ci ? busServedEngine : kioskServedEngine }],
});
const portFunction = defineService({ async *start() { yield { port: () => 5000 }; } });
interface AsyncPortEngine extends Engine<unknown, 'web'>, EngineService<'kiosk', { port(): Promise<number> }> {
  readonly service: 'kiosk';
}
declare const asyncPortEngine: AsyncPortEngine;
defineConfig({
  services: { kiosk: portFunction },
  targets: [{ engine: asyncPortEngine }],
});
interface SyncPortEngine extends Engine<unknown, 'web'>, EngineService<'kiosk', { port(): number }> {
  readonly service: 'kiosk';
}
declare const syncPortEngine: SyncPortEngine;
// @ts-expect-error a service function reaches the engine as an async function
defineConfig({
  services: { kiosk: portFunction },
  targets: [{ engine: syncPortEngine }],
});
const annotatedWeb: WebEngine = webEngine({ app: { url: 'https://staging.example' } });
declare const communityEngine: Engine<unknown, 'tv'>;
const broadAnnotatedTarget: Target = { engine: annotatedWeb };
defineConfig({
  targets: [{ engine: annotatedWeb }, { engine: communityEngine }, broadAnnotatedTarget],
});
defineConfig({
  services: { frontend },
  // @ts-expect-error needs must be an object of configured services
  targets: [{ engine: paneEngine, needs: ['backend'] }],
});
// @ts-expect-error needs must be an object of services
defineConfig({ services: { frontend }, targets: [{ engine: paneEngine, needs: [1] }] });
server({
  executable: 'node',
  needs: { mailbox },
  env: async ({ port, services }: ServerContext<{ mailbox: typeof mailbox }>) => {
    services.mailbox.url satisfies string;
    (await services.mailbox.count('ada')) satisfies number;
    // @ts-expect-error needs names no service called sms
    services.sms;
    return { PORT: String(port), MAILBOX_URL: services.mailbox.url };
  },
});
// @ts-expect-error a server's port is a number
server({ executable: 'node', port: '3000' });
// @ts-expect-error a server's args function returns strings
server({ executable: 'node', args: ({ port }) => [port] });
server({ executable: 'node', needs: { mailbox }, args: ({ port, services }) => ['server.mjs', String(port), services.mailbox.url] });
server({ executable: 'node', needs: { mailbox }, args: async ({ port, services }) => ['server.mjs', String(port), services.mailbox.url] }) satisfies Service<ServerValue>;
// @ts-expect-error an async args function resolves to strings
server({ executable: 'node', args: async ({ port }) => [port] });
// @ts-expect-error a server polls its own URL at readyPath; readyUrl is gone
server({ executable: 'node', port: 3000, readyUrl: 'http://127.0.0.1:3000/health' });
declare const mailboxEnabled: boolean;
// @ts-expect-error needs may be missing, so services.mailbox may be too
server({
  executable: 'node',
  ...(mailboxEnabled ? { needs: { mailbox } } : {}),
  env: ({ services }) => ({ MAILBOX_URL: services.mailbox.url }),
});
server({ executable: 'node', port: 3000, needs: mailboxEnabled ? { mailbox } : {} });
const manualServer = { executable: 'node', port: 3000, autoStart: false } satisfies ServerOptions;
server(manualServer) satisfies Service<ServerValue, false>;
server({ executable: 'pnpm', port: 3000 }) satisfies Service<ServerValue>;
server({ executable: 'pnpm', port: 3000, reuseExisting: true }) satisfies Service<ServerValue>;
server({ executable: 'pnpm', env: ({ port }) => ({ PORT: String(port) }) }) satisfies Service<ServerValue>;
server({
  executable: 'pnpm',
  autoStart: false,
  needs: { mailbox },
  args: ({ port, services }) => ['dev', '--port', String(port), '--mailbox', services.mailbox.url],
}) satisfies Service<ServerValue, false>;
// @ts-expect-error without a fixed port, an args or env function must pass the picked port to the process
server({ executable: 'pnpm', args: ['dev'] });
// @ts-expect-error reuseExisting needs a fixed port
server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)], reuseExisting: true });
declare const maybePort: number | undefined;
server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)], port: maybePort }) satisfies Service<ServerValue>;
server({ executable: 'pnpm', env: ({ port }) => ({ PORT: String(port) }), port: maybePort }) satisfies Service<ServerValue>;
// @ts-expect-error a port that may be missing needs an args or env function to pass the picked one
server({ executable: 'pnpm', args: ['dev'], port: maybePort });
// @ts-expect-error reuseExisting needs a port that is always set
server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)], port: maybePort, reuseExisting: true });

const counters = defineService({
  // @ts-expect-error a SharedArrayBuffer can't be copied to a test
  async *start() {
    yield { shared: new SharedArrayBuffer(8), bytes: new Uint8Array(8) };
  },
});

test.extend<{}, {}, { services: { counters: typeof counters }; targets: [{ engine: typeof paneEngine }] }>()('reads copied buffers', ({ services }) => {
  services.counters.shared satisfies never;
  services.counters.bytes satisfies Uint8Array;
});

defineService({
  // @ts-expect-error a service yields an object
  async *start() {
    yield 'http://127.0.0.1:4010';
  },
});

interface SentEmail {
  to: string;
  subject: string;
}

defineService({
  async *start() {
    const emails: SentEmail[] = [];

    yield {
      received: (address: string) => emails.filter((email) => email.to === address),
      waitFor: async (address: string, { subject }: { subject: RegExp }) => emails.find((email) => email.to === address && subject.test(email.subject)),
      byAddress: new Map([['ada@example.com', new Set(['Welcome'])]]),
      sentTo: new Set([{ to: 'ada@example.com' }]),
      reset: () => {},
    };
  },
});

defineService({
  // @ts-expect-error a Promise can't be copied to a test
  async *start() {
    yield { ready: Promise.resolve(true) };
  },
});

defineService({
  // @ts-expect-error a function can't take a callback from a test
  async *start() {
    yield { onEmail: (listener: (to: string) => void) => listener('ada@example.com') };
  },
});

defineService({
  // @ts-expect-error a Response has methods, so a function can't return it to a test
  async *start() {
    yield { fetchInbox: async () => new Response('[]') };
  },
});

defineService({
  // @ts-expect-error a function inside a Map can't be copied to a test
  async *start() {
    yield { handlers: new Map([['welcome', () => 'sent']]) };
  },
});

defineService({
  // @ts-expect-error a URL loses its class when it's copied to a test
  async *start() {
    yield { url: new URL('http://127.0.0.1:4010') };
  },
});

defineService({
  // @ts-expect-error a service yields a plain object, not an array
  async *start() {
    yield ['http://127.0.0.1:4010'];
  },
});

defineService({
  // @ts-expect-error a service yields a plain object, not a Map
  async *start() {
    yield new Map([['url', 'http://127.0.0.1:4010']]);
  },
});

defineService({
  // @ts-expect-error a service yields a plain object, not a Date
  async *start() {
    yield new Date();
  },
});

defineService({
  // @ts-expect-error a service yields a plain object, not a function
  async *start() {
    yield () => 'http://127.0.0.1:4010';
  },
});

declare const httpServer: import('node:http').Server;

defineService({
  // @ts-expect-error a server's methods take callbacks
  async *start() {
    yield { server: httpServer };
  },
});

// @ts-expect-error a server's env returns string values
server({ executable: 'node', env: () => ({ PORT: 4000 }) });

// @ts-expect-error a target's platform is its engine's; the target declares none
defineConfig({ targets: [{ engine: paneEngine, platform: 'web' }] });
// @ts-expect-error a target that sets platform on one branch of a condition is refused too
defineConfig({ targets: [serveApp ? { engine: paneEngine, platform: 'web' } : { engine: paneEngine }] });
const paneDefined = defineConfig({ targets: [{ name: 'pane', engine: paneEngine }] });
test.extend<{}, {}, typeof paneDefined>()('keeps the pane through defineConfig', async ({ context }) => { await context.goto('/'); });
type PaneOnlyConfig = { readonly targets: readonly [{ readonly engine: typeof paneEngine }] };
defineConfig<PaneOnlyConfig>({ targets: [{ engine: paneEngine }] });

defineConfig({
  services: { mailbox },
  targets: [{ engine: paneEngine }],
  // @ts-expect-error E2EConfig has no key called bogus
  bogus: true,
});

// @ts-expect-error E2EConfig has no key called reporter
defineConfig({ reporter: ['list'], targets: [{ engine: paneEngine }] });
// @ts-expect-error E2EConfig has no key called service
defineConfig({ service: { mailbox }, targets: [{ engine: paneEngine }] });

declare const withMailbox: boolean;
const optionalServicesConfig = {
  services: withMailbox ? { mailbox } : {},
  targets: [{ engine: paneEngine }],
} as const satisfies E2EConfig;
test.extend<{}, {}, typeof optionalServicesConfig>()('reads an optional service', async ({ services }) => {
  // @ts-expect-error mailbox is missing when the condition is false
  services.mailbox.url;
  services.mailbox?.url;
});

const disabledServiceConfig = defineConfig({
  services: { mailbox: withMailbox ? mailbox : undefined },
  targets: [{ engine: paneEngine }],
});
test.extend<{}, {}, typeof disabledServiceConfig>()('reads a service set to undefined', async ({ services }) => {
  // @ts-expect-error mailbox is undefined when the condition is false
  services.mailbox.url;
  services.mailbox?.url;
});

const payments = defineService({
  autoStart: false,
  async *start() {
    yield { url: 'http://127.0.0.1:4020', charge: (cents: number) => cents > 0 };
  },
});
payments satisfies Service<{ url: string; charge: (cents: number) => boolean }, false>;
mailbox satisfies Service<{ url: string }>;
// @ts-expect-error a service with autoStart: false may not start
payments satisfies Service<{ url: string }>;
const switched = defineService({
  autoStart: withMailbox,
  async *start() {
    yield { url: 'http://127.0.0.1:4030' };
  },
});
switched satisfies Service<{ url: string }, boolean>;
// @ts-expect-error autoStart is a boolean
defineService({ autoStart: 'no', async *start() { yield {}; } });

declare const chargeTool: ReturnType<typeof defineTool>;

const neededConfig = defineConfig({
  services: { mailbox, payments, switched },
  targets: [
    {
      name: 'shop',
      engine: paneEngine,
      needs: { payments },
    },
    {
      name: 'phone',
      engine: handsetEngine,
    },
  ],
  agents: {
    default: {
      tools: {
        charge: ({ services }) => {
          // @ts-expect-error the phone target doesn't need payments
          services.payments.url;
          return chargeTool;
        },
      },
    },
  },
});
neededConfig satisfies E2EConfig;
const neededTest = test.extend<{}, {}, typeof neededConfig>();
neededTest('reads a service another target needs', async ({ services }) => {
  services.mailbox.url satisfies string;
  // @ts-expect-error the phone target doesn't need payments
  services.payments.url;
  services.payments?.url satisfies string | undefined;
});
neededTest('charges on the shop', { targets: ['shop'] }, async ({ services, platform }) => {
  platform satisfies 'web';
  (await services.payments.charge(1)) satisfies boolean;
});
neededTest('charges on the web', { platforms: ['web'] }, async ({ services }) => {
  services.payments.url satisfies string;
});
neededTest.skipIf(false)('charges on the shop after skipIf', { targets: ['shop'] }, async ({ services }) => {
  services.payments.url satisfies string;
});
neededTest('reads on the phone', { targets: ['phone'] }, async ({ services }) => {
  // @ts-expect-error the phone target doesn't need payments
  services.payments.url;
});
neededTest.setup('saves a card on the shop', { sessions: ['card'], targets: ['shop'] }, async ({ services, session }) => {
  services.payments.url satisfies string;
  await session.save('card');
});
neededTest.beforeAll(async ({ services }) => {
  // @ts-expect-error a suite hook runs on either target
  services.payments.url;
});
neededTest.extend<{ charged: boolean }>({
  charged: async ({ services }, use) => {
    await use(services.payments === undefined);
  },
})('extends a test whose services depend on the target', { targets: ['shop'] }, async ({ charged, services }) => {
  charged satisfies boolean;
  services.payments.url satisfies string;
});
neededTest.extend({
  services: [async ({ services }, use) => { await use(services); }, { scope: 'worker' }],
})('overrides the services fixture', { targets: ['shop'] }, async ({ services }) => {
  services.payments.url satisfies string;
});

const everyTargetConfig = defineConfig({
  services: { mailbox, payments },
  targets: [{ engine: webEngine({ app: { service: 'payments' } }) }, { engine: handsetEngine, needs: { payments, mailbox } }],
  agents: {
    default: {
      tools: {
        charge: ({ services }) => {
          services.payments.url satisfies string;
          return chargeTool;
        },
      },
    },
  },
});
test.extend<{}, {}, typeof everyTargetConfig>()('charges on every target', async ({ services }) => {
  (await services.payments.charge(1)) satisfies boolean;
});

defineConfig({
  services: { mailbox, payments },
  // @ts-expect-error the config defines no sms service
  targets: [{ engine: paneEngine, needs: { sms: mailbox } }],
});
defineConfig({
  services: { mailbox, payments },
  // @ts-expect-error a needs key is the name the service has in services
  targets: [{ engine: paneEngine, needs: { pay: payments } }],
});
defineConfig({
  services: { mailbox, payments },
  // @ts-expect-error the value under a key is the service of that name
  targets: [{ engine: paneEngine, needs: { payments: mailbox } }],
});
defineConfig({
  // @ts-expect-error a config without services defines none to need
  targets: [{ engine: paneEngine, needs: { payments } }],
});
defineConfig({
  services: { payments: withMailbox ? payments : undefined },
  // @ts-expect-error a service that may be undefined starts nothing to need
  targets: [{ engine: paneEngine, needs: { payments } }],
});
defineConfig({ services: { mailbox, payments }, targets: [{ engine: paneEngine, needs: {} }] });
const neededTarget: Target = { engine: paneEngine, needs: { payments } };
defineConfig({ services: { mailbox, payments }, targets: [{ ...neededTarget, engine: paneEngine }] });
declare const pickedSms: { readonly payments: typeof payments; readonly sms: typeof mailbox } | { readonly payments: typeof payments };
defineConfig({
  services: { payments },
  // @ts-expect-error the config defines no service named sms
  targets: [{ engine: paneEngine, needs: pickedSms }],
});
// @ts-expect-error a target lists the services it needs in an object
({ targets: [{ engine: paneEngine, needs: ['payments'] }] }) satisfies E2EConfig;
// @ts-expect-error needs holds services from defineService
({ targets: [{ engine: paneEngine, needs: { payments: 'http://127.0.0.1:4020' } }] }) satisfies E2EConfig;
defineConfig({
  services: { payments },
  // @ts-expect-error needs lists a service that starts nothing
  targets: [{ engine: paneEngine, needs: { payments: undefined } }],
});

const backend = defineService({
  autoStart: false,
  async *start() {
    yield { url: 'http://127.0.0.1:4000', createUser: (name: string) => ({ id: name.length }) };
  },
});
const seed = defineService({
  needs: { backend, mailbox },
  autoStart: false,
  async *start({ services, signal }) {
    signal satisfies AbortSignal;
    services.backend.url satisfies string;
    checkType(services.mailbox.count('ada') satisfies Promise<number>);
    // @ts-expect-error a function of a needed service returns a promise
    checkType(services.backend.createUser('ada') satisfies { id: number });
    // @ts-expect-error start receives only the services in needs
    services.payments;
    yield { user: await services.backend.createUser('ada') };
  },
});
seed satisfies Service<{ user: { id: number } }, false, { backend: typeof backend; mailbox: typeof mailbox }>;
seed satisfies Service<object, boolean>;
defineService({
  async *start({ services }) {
    // @ts-expect-error a service without needs receives no services
    services.backend;
    yield {};
  },
});
defineService({
  // @ts-expect-error needs holds services from defineService
  needs: { backend: 'http://127.0.0.1:4000' },
  async *start() {
    yield {};
  },
});
// @ts-expect-error needs holds services from defineService, with a type argument too
defineService<{ id: number }>({ needs: ['backend'], async *start() { yield { id: 1 }; } });
// @ts-expect-error needs holds services on a service typed as Service too
({ needs: 'backend', async *start() { yield {}; } }) satisfies Service;
// @ts-expect-error the start of seed reads backend and mailbox
defineService({ start: seed.start });
defineService({
  // @ts-expect-error start reads payments, which needs doesn't list
  async *start({ services }: { readonly signal: AbortSignal; readonly services: { readonly payments: { readonly url: string } } }) {
    yield { url: services.payments.url };
  },
});
defineService({
  needs: withMailbox ? { backend } : {},
  async *start({ services }) {
    // @ts-expect-error backend is missing when the condition is false
    services.backend.url;
    services.backend?.url satisfies string | undefined;
    yield {};
  },
});

defineConfig({
  // @ts-expect-error the config defines no service named backend
  services: { mailbox, seed },
  targets: [{ engine: paneEngine }],
});
const apiSeed = defineService({ needs: { api: backend }, async *start() { yield {}; } });
defineConfig({
  // @ts-expect-error seed needs backend under the key api
  services: { backend, seed: apiSeed },
  targets: [{ engine: paneEngine }],
});
// @ts-expect-error needs holds services from defineService
({ services: { seed: { needs: ['backend'], async *start() { yield {}; } } }, targets: [{ engine: paneEngine }] }) satisfies E2EConfig;
// @ts-expect-error needs holds services from defineService
({ services: { seed: { needs: { backend: 'http://127.0.0.1:4000' }, async *start() { yield {}; } } }, targets: [{ engine: paneEngine }] }) satisfies E2EConfig;

const maybeSeed = defineService({
  needs: withMailbox ? { backend } : {},
  async *start({ services }) {
    yield { url: services.backend?.url ?? '' };
  },
});
const maybeSeedConfig = defineConfig({ services: { backend, maybeSeed }, targets: [{ engine: paneEngine }] });
test.extend<{}, {}, typeof maybeSeedConfig>()('reads a service whose needs depend on a condition', async ({ services }) => {
  services.maybeSeed.url satisfies string;
});
// @ts-expect-error needs lists a service that starts nothing
defineService({ needs: { backend: undefined }, async *start() { yield {}; } });
defineConfig({
  // @ts-expect-error the config defines no service named backend
  services: { mailbox, seed: withMailbox ? seed : undefined },
  targets: [{ engine: paneEngine }],
});
defineConfig({
  // @ts-expect-error the config defines no service named backend
  services: withMailbox ? { mailbox, seed } : {},
  targets: [{ engine: paneEngine }],
});
defineConfig({ services: withMailbox ? { mailbox, backend, seed } : {}, targets: [{ engine: paneEngine }] });
defineConfig({ services: { mailbox, backend, seed: withMailbox ? seed : undefined }, targets: [{ engine: paneEngine }] });
// @ts-expect-error needs is missing
defineService<{ user: { id: number } }, false, { backend: typeof backend; mailbox: typeof mailbox }>({ autoStart: false, start: seed.start });
defineConfig({
  // @ts-expect-error the start of seed reads backend and mailbox, which the entry doesn't need
  services: { mailbox, backend, copied: { start: seed.start } },
  targets: [{ engine: paneEngine }],
});
defineConfig({ services: { mailbox, backend, copied: { needs: { backend, mailbox }, start: seed.start } }, targets: [{ engine: paneEngine }] });
defineService({ ...seed }) satisfies Service<{ user: { id: number } }, false, { backend: typeof backend; mailbox: typeof mailbox }>;
defineService({ ...seed, shutdownTimeout: 1000 });
// @ts-expect-error needs is missing
({ autoStart: false, start: seed.start }) satisfies typeof seed;
defineConfig({
  services: {
    backend,
    written: {
      needs: { backend },
      async *start({ services, signal }) {
        signal satisfies AbortSignal;
        services.backend satisfies object | undefined;
        yield {};
      },
    },
    unneeded: {
      async *start({ signal }) {
        yield { aborted: signal.aborted };
      },
    },
  },
  targets: [{ engine: paneEngine }],
});
defineConfig({
  services: { backend, written: { async *start({ signal }) { yield { aborted: signal.aborted }; } } },
  targets: [{ engine: paneEngine, needs: { backend } }],
});
defineConfig({
  services: { backend, written: { async *start({ signal }) { yield { aborted: signal.aborted }; } } },
  // @ts-expect-error the config defines no service named mailbox
  targets: [{ engine: paneEngine, needs: { mailbox } }],
});
defineConfig({
  services: { backend, written: { async *start({ signal }) { yield { aborted: signal.aborted }; } } },
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { backend } }, { name: 'blog', engine: paneEngine }] : [{ name: 'blog', engine: paneEngine }],
});
defineConfig({
  services: { backend, written: { async *start({ signal }) { yield { aborted: signal.aborted }; } } },
  // @ts-expect-error the config defines no service named mailbox
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { mailbox } }, { name: 'blog', engine: paneEngine }] : [{ name: 'blog', engine: paneEngine }],
});
defineConfig({
  // @ts-expect-error the start of seed reads backend and mailbox, which the entry may not need
  services: { mailbox, backend, copied: { ...(withMailbox ? { needs: { backend, mailbox } } : {}), start: seed.start } },
  targets: [{ engine: paneEngine }],
});

const inlineServiceConfig = defineConfig({
  services: { inbox: defineService({ async *start() { yield { url: 'http://127.0.0.1:4070' }; } }) },
  targets: [{ engine: paneEngine }],
});
test.extend<{}, {}, typeof inlineServiceConfig>()('reads a service defined in services', async ({ services }) => {
  services.inbox.url satisfies string;
});
const mappedServices = { inbox: defineService({ async *start() { yield { url: 'http://127.0.0.1:4080' }; } }) } satisfies ServiceMap;
const mappedServicesConfig = defineConfig({ services: mappedServices, targets: [{ engine: paneEngine }] });
test.extend<{}, {}, typeof mappedServicesConfig>()('reads a service from a map that satisfies ServiceMap', async ({ services }) => {
  services.inbox.url satisfies string;
});

const seededConfig = defineConfig({
  services: { mailbox, backend, seed },
  targets: [
    {
      name: 'shop',
      engine: paneEngine,
      needs: { seed },
    },
  ],
});
test.extend<{}, {}, typeof seededConfig>()('reads the seeded user', async ({ services }) => {
  services.seed.user.id satisfies number;
  services.mailbox.url satisfies string;
  // @ts-expect-error the shop target needs seed, not backend
  services.backend.url;
  services.backend?.url satisfies string | undefined;
});

declare const typedService: Service<{ url: string }>;
const makeService = (): Service<{ url: string }> => defineService({ async *start() { yield { url: 'http://127.0.0.1:4040' }; } });
const satisfiedService = { async *start() { yield { url: 'http://127.0.0.1:4050' }; } } satisfies Service<{ url: string }>;
const shapesConfig = defineConfig({
  services: { typed: typedService, made: makeService(), satisfied: satisfiedService, inline: { async *start() { yield { url: 'http://127.0.0.1:4060' }; } } },
  targets: [{ engine: paneEngine }],
});
test.extend<{}, {}, typeof shapesConfig>()('reads services typed without autoStart', async ({ services }) => {
  services.typed.url satisfies string;
  services.made.url satisfies string;
  services.satisfied.url satisfies string;
  services.inline.url satisfies string;
});

declare const pickedNeeds: { readonly payments: typeof payments } | { readonly mailbox: typeof mailbox };
const listedNeeds: ServiceNeeds = { payments };
const dynamicConfig = defineConfig({
  services: { mailbox, payments },
  targets: [
    { name: 'listed', engine: paneEngine, needs: listedNeeds },
    {
      name: 'picked',
      engine: paneEngine,
      needs: pickedNeeds,
    },
    { name: 'maybe', engine: paneEngine, needs: withMailbox ? { payments } : {} },
    { ...neededTarget, name: 'spread', engine: paneEngine },
  ],
});
const dynamicTest = test.extend<{}, {}, typeof dynamicConfig>();
dynamicTest('reads payments from a needs object typed as a record', { targets: ['listed'] }, async ({ services }) => {
  // @ts-expect-error a record may not have payments
  services.payments.url;
});
dynamicTest('reads payments from a picked needs object', { targets: ['picked'] }, async ({ services }) => {
  // @ts-expect-error the picked needs may have mailbox instead
  services.payments.url;
});
dynamicTest('reads payments from a needs object that may be empty', { targets: ['maybe'] }, async ({ services }) => {
  // @ts-expect-error needs is empty when the condition is false
  services.payments.url;
});
dynamicTest('reads payments from a spread target', { targets: ['spread'] }, async ({ services }) => {
  // @ts-expect-error an annotated target's needs is typed as a record
  services.payments.url;
});
const satisfiedNeedsConfig = { services: { payments }, targets: [{ engine: paneEngine, needs: { payments } }] } satisfies E2EConfig;
test.extend<{}, {}, typeof satisfiedNeedsConfig>()('reads payments from a config that satisfies E2EConfig', async ({ services }) => {
  services.payments.url satisfies string;
});

defineConfig({
  services: withMailbox ? { payments } : {},
  // @ts-expect-error payments is missing when the condition is false
  targets: [{ engine: paneEngine, needs: { payments } }],
});

const misspelledTarget = { engine: paneEngine, platfrom: 'web' };
// @ts-expect-error a target has no platfrom
defineConfig({ targets: [misspelledTarget] });
defineConfig({
  // @ts-expect-error timeout is a number
  timeout: 'soon',
  targets: [{ engine: paneEngine }],
});
defineConfig({
  targets: [{
    engine: paneEngine,
    // @ts-expect-error trace is a recording mode
    trace: 'sometimes',
  }],
});
defineConfig({
  targets: [{
    engine: paneEngine,
    // @ts-expect-error app.url is a string
    app: { url: 3 },
  }],
});

const storefrontConfig = defineConfig({
  services: { payments },
  targets: [{ name: 'shop', engine: paneEngine, needs: { payments } }, { name: 'blog', engine: paneEngine }],
});
const storefrontTest = test.extend<{}, {}, typeof storefrontConfig>();
storefrontTest('charges on the web', { platforms: ['web'] }, async ({ services }) => {
  // @ts-expect-error the blog target is on the web too and doesn't need payments
  services.payments.url;
});
storefrontTest<{ targets: ['shop'] }>('charges on the shop by type argument', { targets: ['shop'] }, async ({ services }) => {
  services.payments.url satisfies string;
});
storefrontTest<{ platforms: ['web'] }>('charges on the web by type argument', { platforms: ['web'] }, async ({ services }) => {
  // @ts-expect-error the blog target is on the web too and doesn't need payments
  services.payments.url;
});
storefrontTest('charges on the shop', { targets: ['shop'] }, async ({ services }) => {
  services.payments.url satisfies string;
});
storefrontTest.each([1])('charges %i on the shop', { targets: ['shop'] }, async (cents, { services }) => {
  cents satisfies number;
  services.payments.url satisfies string;
});
storefrontTest.for([[1, 'card']])('charges %i by %s on the shop', { targets: ['shop'] }, async ([cents], { services }) => {
  cents satisfies number;
  services.payments.url satisfies string;
});
storefrontTest.each([1])('charges %i on either target', async (cents, { services }) => {
  cents;
  // @ts-expect-error the blog target doesn't need payments
  services.payments.url;
});
neededTest.each([1])('charges %i on the web', { platforms: ['web'] }, async (cents, { platform, services }) => {
  cents;
  platform satisfies 'web';
  services.payments.url satisfies string;
});
neededTest.for([{ cents: 1 }])('charges $cents on the phone', { platforms: ['ios'] }, async ({ cents }, { platform, services }) => {
  cents;
  platform satisfies 'ios';
  // @ts-expect-error the phone target doesn't need payments
  services.payments.url;
});

const optionalNameConfig = defineConfig({
  services: { payments },
  targets: [{ ...(withMailbox ? { name: 'shop' } : {}), engine: paneEngine, needs: { payments } }],
});
const optionalNameTest = test.extend<{}, {}, typeof optionalNameConfig>();
optionalNameTest('charges on the named target', { targets: ['shop'] }, async ({ services }) => {
  services.payments.url satisfies string;
});
optionalNameTest('charges on the unnamed target', { targets: ['web'] }, async ({ services }) => {
  services.payments.url satisfies string;
});

const shopTarget = { name: 'shop', engine: paneEngine, needs: { payments } } as const;
const blogTarget = { name: 'blog', engine: paneEngine };
const docsTarget = { name: 'docs', engine: paneEngine };
defineConfig({ services: { payments }, targets: withMailbox ? [shopTarget, blogTarget, docsTarget] : [shopTarget] });
defineConfig({ services: { payments }, targets: withMailbox ? [blogTarget] as const : [shopTarget, blogTarget] as const });
const textTarget = { name: 'text', engine: paneEngine, needs: { mailbox } } as const;
defineConfig({ services: { payments, mailbox }, targets: withMailbox ? [shopTarget, textTarget] : [shopTarget] });
defineConfig({ services: { payments }, targets: withMailbox ? [{ name: 'docs', engine: paneEngine, needs: {} }, shopTarget] : [shopTarget] });
defineConfig({
  services: { payments, mailbox },
  // @ts-expect-error a target needs payments under the key pay
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { pay: payments } }, blogTarget] : [blogTarget],
});
defineConfig({
  services: { payments },
  targets: withMailbox
    ? [{
      name: 'shop',
      engine: paneEngine,
      needs: { payments },
    }, blogTarget]
    : [blogTarget],
});
defineConfig({
  services: { payments },
  // @ts-expect-error the config defines no service named mailbox
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { mailbox } }, blogTarget] : [blogTarget],
});
defineConfig({
  services: { payments },
  // @ts-expect-error the config defines no service named mailbox
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { mailbox } }] : [blogTarget],
});
defineConfig({ services: { payments }, targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { payments } }] : [blogTarget] });
defineConfig({
  services: withMailbox ? { mailbox, payments } : {},
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { mailbox } }] : [blogTarget],
});
defineConfig({
  services: withMailbox ? {} : { mailbox },
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { mailbox } }] : [blogTarget],
});
defineConfig({
  // @ts-expect-error needs holds services
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { payments: 5 } }] : [blogTarget],
});
defineConfig({
  // @ts-expect-error needs is an object of services
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: 'payments' }] : [blogTarget],
});
defineConfig({
  // @ts-expect-error needs is an object of services
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: [payments] }] : [blogTarget],
});
defineConfig({
  services: withMailbox ? { mailbox, payments } : {},
  // @ts-expect-error needs holds services
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: { payments: 5 } }] : [blogTarget],
});
defineConfig({
  services: { payments: withMailbox ? payments : undefined },
  // @ts-expect-error needs is an object of services
  targets: withMailbox ? [{ name: 'shop', engine: paneEngine, needs: 'payments' }] : [blogTarget],
});

const maybeNeedsConfig = defineConfig({
  services: { payments },
  targets: [{
    name: 'shop',
    engine: paneEngine,
    needs: withMailbox ? { payments } : {},
  }],
  agents: {
    default: {
      tools: {
        charge: ({ services }) => {
          // @ts-expect-error the shop target may not need payments
          services.payments.url;
          return chargeTool;
        },
      },
    },
  },
});
test.extend<{}, {}, typeof maybeNeedsConfig>()('charges if the shop needs payments', async ({ services }) => {
  // @ts-expect-error the shop target may not need payments
  services.payments.url;
});
const maybeNeedsListConfig = defineConfig({
  services: { payments },
  targets: withMailbox
    ? [{
      name: 'shop',
      engine: paneEngine,
      needs: withMailbox ? { payments } : {},
    }, blogTarget]
    : [blogTarget],
  agents: {
    default: {
      tools: {
        charge: ({ services }) => {
          // @ts-expect-error the shop target may not need payments
          services.payments.url;
          return chargeTool;
        },
      },
    },
  },
});
test.extend<{}, {}, typeof maybeNeedsListConfig>()('charges if the listed shop needs payments', { targets: ['shop'] }, async ({ services }) => {
  // @ts-expect-error the shop target may not need payments
  services.payments.url;
});

const spreadNeedsConfig = defineConfig({
  services: { payments },
  targets: [{ name: 'shop', engine: paneEngine, ...(withMailbox ? { needs: { payments } } : {}) }],
});
test.extend<{}, {}, typeof spreadNeedsConfig>()('charges if the shop needs payments', async ({ services }) => {
  // @ts-expect-error the shop target may not need payments
  services.payments.url;
});

storefrontTest('charges on the shop if asked', withMailbox ? { targets: ['shop'] } : {}, async ({ services }) => {
  // @ts-expect-error the test may run on the blog target
  services.payments.url;
});
storefrontTest('charges on the shop if spread', { timeout: 1000, ...(withMailbox ? { targets: ['shop'] as const } : {}) }, async ({ services }) => {
  // @ts-expect-error the test may run on the blog target
  services.payments.url;
});
storefrontTest('charges on the shop either way', withMailbox ? { targets: ['shop'] } : { targets: ['shop'], timeout: 1000 }, async ({ services }) => {
  services.payments.url satisfies string;
});
storefrontTest.each([1])('charges %i on the shop if asked', withMailbox ? { targets: ['shop'] } : {}, async (cents, { services }) => {
  cents;
  // @ts-expect-error the test may run on the blog target
  services.payments.url;
});
storefrontTest.for([1])('charges %i on the shop if asked', withMailbox ? { targets: ['shop'] } : {}, async (cents, { services }) => {
  cents;
  // @ts-expect-error the test may run on the blog target
  services.payments.url;
});
storefrontTest.setup('signs in on the shop if asked', withMailbox ? { sessions: ['buyer'], targets: ['shop'] } : { sessions: ['buyer'] }, async ({ services }) => {
  // @ts-expect-error the setup may run on the blog target
  services.payments.url;
});
neededTest('charges on the web if asked', withMailbox ? { platforms: ['web'] } : {}, async ({ platform }) => {
  // @ts-expect-error the test may run on the phone
  platform satisfies 'web';
});
// @ts-expect-error a test has no tiemout option
storefrontTest('charges on time', { tiemout: 1000 }, async () => {});

type ExpectedConfig = { readonly targets: readonly [{ readonly name: 'shop'; readonly engine: typeof paneEngine }] };
defineConfig<ExpectedConfig>({ targets: [{ name: 'shop', engine: paneEngine }] });
// @ts-expect-error the expected target is named shop
defineConfig<ExpectedConfig>({ targets: [{ name: 'blog', engine: paneEngine }] });
// @ts-expect-error the expected target is named shop, with services given too
defineConfig<ExpectedConfig, { mailbox: typeof mailbox }>({ services: { mailbox }, targets: [{ name: 'blog', engine: paneEngine }] });
defineConfig<ExpectedConfig, { mailbox: typeof mailbox }>({ services: { mailbox }, targets: [{ name: 'shop', engine: paneEngine }] });

const switchedEngineConfig = defineConfig({ targets: [{ name: 'device', engine: withMailbox ? paneEngine : handsetEngine }] });
const switchedEngineTest = test.extend<{}, {}, typeof switchedEngineConfig>();
switchedEngineTest('narrows on the platform', async ({ context }) => {
  if (context.platform === 'ios') {
    await context.closeApp();
    return;
  }
  await context.goto('/');
});
switchedEngineTest('runs on the phone', { platforms: ['ios'] }, async ({ context }) => { await context.closeApp(); });
// @ts-expect-error the device target may be on the web, where the context has no closeApp
switchedEngineTest('runs on the device', async ({ context }) => { await context.closeApp(); });

const adminConfig = defineConfig({ targets: [{ name: 'admin', engine: paneEngine }] });
storefrontTest.extend<{}, {}, typeof adminConfig>()('opens the admin pane', async ({ context, platform }) => {
  platform satisfies 'web';
  await context.goto('/admin');
});
// @ts-expect-error no fixture names the target
storefrontTest('reads the target name', async ({ 'e2e.config.target.v1': target }) => {
  target;
});
storefrontTest.extend({
  // @ts-expect-error no fixture names the target
  'e2e.config.target.v1': async ({}, use: (value: string) => Promise<void>) => {
    await use('shop');
  },
});

test('as the buyer', { agent: 'buyer' }, async () => {});
test('traced on retries', { trace: 'on-all-retries', video: 'retain-on-failure' }, async () => {});
test.describe('untraced', { trace: 'off' }, () => {});
// @ts-expect-error a test's trace is a mode
test('traced', { trace: 'all' }, async () => {});
test.describe('admin flows', { agent: 'admin' }, () => {});
await agent.act('approve it', { agent: 'admin' });
await agent.assert('it is approved', { agent: 'buyer' });
declare const seedCart: ReturnType<typeof defineTool>;
({ targets, agents: { default: { model, judge: model, system: 'Be thorough.', context: 'Plans are called tiers.', tools: { seedCart }, providerOptions: { openai: { reasoningEffort: 'low' } } } } }) satisfies E2EConfig;
// @ts-expect-error context is one string
({ targets, agents: { default: { model, context: ['Plans are called tiers.'] } } }) satisfies E2EConfig;
declare const brain: StepExecutor;
({ targets, agents: { default: { executor: brain, model, judge: model, context: 'Plans are called tiers.', maxModelCalls: 10 } } }) satisfies E2EConfig;
({ name: 'seeing', vision: true, runStep: async (ctx) => ({ status: 'passed', summary: ctx.step.vision === 'only' ? 'pixels' : 'tree' }) }) satisfies StepExecutor;
await agent.act('seed the cart', { tools: { seedCart, skipped: undefined } });
// @ts-expect-error a tool comes from defineTool: one act call takes no tool factory
await agent.act('seed the cart', { tools: { seedCart: () => seedCart } });
({ name: 'tooled', tools: true, runStep: async (ctx) => ({ status: 'passed', summary: String(ctx.step.tools?.['seedCart']?.annotations.mutates) }) }) satisfies StepExecutor;
({
  name: 'answering',
  runStep: async () => ({ status: 'passed', summary: '' }),
  answer: async ({ system, prompt, images, attempt, signal }) => {
    [system satisfies string, prompt satisfies string, images[0]?.data satisfies Uint8Array | undefined, attempt.attemptId, signal.aborted];
    return { text: '{}', modelId: 'own', inputTokens: 1, outputTokens: 1 };
  },
  extend: ({ system, tools }) => {
    [system satisfies string | undefined, tools?.['seed']?.annotations.mutates];
    return brain;
  },
}) satisfies StepExecutor;
// @ts-expect-error an answer carries its text
({ name: 'answering', runStep: async () => ({ status: 'passed', summary: '' }), answer: async () => ({ modelId: 'own' }) }) satisfies StepExecutor;
brain.extend?.({ system: 'More rules.', tools: { seedCart } }) satisfies StepExecutor | undefined;
// @ts-expect-error vision is a declaration, not a mode
({ name: 'seeing', vision: 'only', runStep: async () => ({ status: 'passed', summary: '' }) }) satisfies StepExecutor;
// @ts-expect-error system belongs to the built-in agent; a custom executor brings its own prompt
({ targets, agents: { default: { executor: brain, system: 'Be thorough.' } } }) satisfies E2EConfig;
// @ts-expect-error tools belong to the built-in agent; a custom executor brings its own
({ targets, agents: { default: { executor: brain, tools: { seedCart } } } }) satisfies E2EConfig;
// @ts-expect-error a bare executor is not an agents entry: pass it as { executor }
({ targets, agents: { default: brain } }) satisfies E2EConfig;
// @ts-expect-error maxTurns left createToolLoopExecutor: the agent's maxModelCalls bounds its turns
createToolLoopExecutor({ name: 'brain', tools: () => ({}), buildPrompt: () => 'go', maxTurns: 3 });
createToolLoopExecutor({ name: 'brain', system: BASE_RULES, buildPrompt: () => 'go', tools: (ctx, { guard }) => createGrammarTools(ctx, { guard }) });
// @ts-expect-error the screen presenter stays internal: a caller's first observe shows the whole screen
createGrammarTools(executorContext, { screen: undefined });
// @ts-expect-error failure causes stay internal: e2e mcp counts them, a caller reads the result text
createGrammarTools(executorContext, { onActionFailed: () => undefined });
const conclusion = createVerdictTool();
({ complete_step: conclusion.tool }) satisfies ToolSet;
conclusion.verdict() satisfies StepVerdict | undefined;
const recorder = createVerdictTool('act', { checks: executorContext.recordChecks ?? false });
recorder.verdict()?.verify satisfies readonly ReplayCheck[] | undefined;
executorContext.verifyOnly satisfies boolean | undefined;
VERDICT_RULES satisfies string;
declare const thrown: unknown;
if (isRuntimeHardStop(thrown)) thrown.code satisfies string;
registerProviderKey('agent.key', 'value') satisfies void;
registerProviderKeys({ OPENAI_API_KEY: 'value', UNSET: undefined }) satisfies void;
registerProviderKeys(process.env) satisfies void;
redactSecrets('text') satisfies string;
declare const stepContext: StepExecutorContext;
redactStepText(stepContext, 'text') satisfies string;
// @ts-expect-error a key is registered under a name: the marker shows it
registerProviderKey('value');
// @ts-expect-error only text is redacted: an object's strings are the caller's to walk
redactSecrets({ text: 'text' });
// @ts-expect-error text is redacted for a step: the step's context comes first
redactStepText('text');
declare const rendered: ScreenOutput;
if (typeof rendered !== 'string') rendered.pixels.mediaType satisfies string;
// @ts-expect-error limits left the config: maxInputTokens and maxContextBytes are per agent, the rest are fixed by the runner
({ targets, limits: { maxModelTokensPerCall: 1_000 } }) satisfies E2EConfig;

declare const report: Report;
report.run.durationMs satisfies number | undefined;
// @ts-expect-error the field may be absent in older reports
report.run.durationMs satisfies number;
report.run.results[0]!.tags satisfies readonly string[];
report.run.results[0]!.repeat satisfies number;
report.run.summary.interrupted satisfies number;
report.run.explore satisfies { goal: string; findings: readonly { severity: 1 | 2 | 3 | 4 | 5; artifactId?: string | undefined }[] } | undefined;
report.run.carried satisfies
  | { results: Report['run']['results']; serialGroups: Report['run']['serialGroups']; errors: Report['run']['errors'] }
  | undefined;

report.run.filters satisfies readonly { name: string; candidates: number; excluded: number; note?: string | undefined }[] | undefined;
report.run.results[0]!.skip?.filter satisfies string | undefined;
report.run.results[0]!.expectedFailure?.reason satisfies string | undefined;
report.run.results[0]!.attempts[0]!.expectedFailure?.error?.code satisfies string | undefined;
report.run.filters?.[0]?.outcome satisfies 'failed' | 'timed-out' | undefined;
({ cause: 'fixme', reason: 'fixme: crashes on Android' }) satisfies NonNullable<Report['run']['results'][number]['skip']>;
({ cause: 'todo', reason: 'todo' }) satisfies NonNullable<Report['run']['results'][number]['skip']>;
// @ts-expect-error only a filtered skip names the test filter that left the test out
({ cause: 'explicit', reason: 'not on CI', filter: 'jev' }) satisfies NonNullable<Report['run']['results'][number]['skip']>;
report.run.changes satisfies
  | { base: string; files: number; skipped?: string | undefined }
  | { skipped: string; base?: undefined; files?: undefined }
  | undefined;
// @ts-expect-error a change git never measured has no file count
({ files: 0, skipped: '--last-failed' }) satisfies NonNullable<Report['run']['changes']>;
if (runEvent.type === 'setup' && runEvent.step.kind === 'filter') runEvent.step.name satisfies string;

if (runEvent.type === 'explore') {
  runEvent.progress.phase satisfies 'started' | 'planning' | 'step-started' | 'step-finished' | 'finding' | 'finished';
  if (runEvent.progress.phase === 'finding') runEvent.progress.finding.severity satisfies 1 | 2 | 3 | 4 | 5;
}

chatgpt('gpt-5.6-luna') satisfies LanguageModelV4;
copilot('gpt-4.1') satisfies LanguageModelV4;
grok('grok-4') satisfies LanguageModelV4;
opencodeConsole('go/deepseek-v4.1-flash') satisfies LanguageModelV4;
// @ts-expect-error the store and apiUrl options are gone
chatgpt('gpt-5.6-luna', {});
// @ts-expect-error the store and baseURL options are gone
copilot('gpt-4.1', {});
// @ts-expect-error the store and baseURL options are gone
grok('grok-4', {});
// @ts-expect-error a constructor takes the model id alone
opencodeConsole('go/deepseek-v4.1-flash', {});

({ targets: [{ engine }], agents: { default: { model, judge: model, judgmentTimeout: 30_000, maxSteps: 5, maxModelCalls: 10, maxObservationBytes: 1000, maxInputTokens: 32_000, maxContextBytes: 32_768 } } }) satisfies E2EConfig;
// @ts-expect-error the judge is an AI SDK instance like model; a string names no gateway model
({ targets: [{ engine }], agents: { default: { model, judge: 'openai/gpt-5.6-luna-fast' } } }) satisfies E2EConfig;
// @ts-expect-error judgmentTimeout is milliseconds, not a duration string
({ targets: [{ engine }], agents: { default: { model, judgmentTimeout: '30s' } } }) satisfies E2EConfig;
// @ts-expect-error timeout is now judgmentTimeout, and maxTurns is maxModelCalls
({ targets: [{ engine }], agents: { default: { model, timeout: 30_000 } } }) satisfies E2EConfig;

void (screen.getByRole('button', 'Sign in') satisfies Locator);
void (screen.getByRole('button', /sign in/i, { exact: false, disabled: false }) satisfies Locator);
// @ts-expect-error a name given positionally cannot be given again in the options
screen.getByRole('button', 'Sign in', { name: 'Sign out' });

declare const userSchema: StandardSchemaV1<unknown, { id: number }>;
expect(JSON.parse('{}') as unknown).toMatchSchema(userSchema).id satisfies number;
expect(1).not.toMatchSchema(userSchema) satisfies void;
void (expect.soft(1).toMatchSchema(userSchema) satisfies { id: number } | undefined);
// @ts-expect-error a kept soft failure returns undefined, so the output may be missing
void (expect.soft(1).toMatchSchema(userSchema) satisfies { id: number });
// @ts-expect-error a soft double negation is still soft
void (expect.soft(1).not.not.toMatchSchema(userSchema) satisfies { id: number });
void (expect.poll(() => 1).toMatchSchema(userSchema) satisfies Promise<{ id: number }>);
void (expect.poll(() => 1).not.toMatchSchema(userSchema) satisfies Promise<void>);
// @ts-expect-error a schema is a Standard Schema, not a plain object
expect(1).toMatchSchema({ id: 'number' });
declare function readBody<T = unknown>(): Promise<T>;
void (expect(await readBody()).toMatchSchema(userSchema) satisfies { id: number });
void (expect.soft(await readBody()).toMatchSchema(userSchema) satisfies { id: number } | undefined);
void (expect(JSON.parse('{}')).toMatchSchema(userSchema) satisfies { id: number });
void (expect.soft(JSON.parse('{}')).toMatchSchema(userSchema) satisfies { id: number } | undefined);

test('request', async ({ request }) => {
  request satisfies APIRequest;
  const created = await request.post('/api/orders', { json: { sku: 'A1' }, headers: { authorization: 'Bearer t' } });
  created satisfies Response;
  created.status satisfies number;
  created.ok satisfies boolean;
  created.statusText satisfies string;
  void (created.headers.getSetCookie() satisfies string[]);
  void (created.headers.get('content-type') satisfies string | null);
  created.body satisfies ReadableStream<Uint8Array> | null;
  created.bodyUsed satisfies boolean;
  created.redirected satisfies boolean;
  created.type satisfies string;
  void (created.clone() satisfies Response);
  await created.clone().arrayBuffer() satisfies ArrayBuffer;
  await created.clone().bytes() satisfies Uint8Array;
  await created.clone().blob() satisfies Blob;
  await created.clone().formData() satisfies FormData;
  // @ts-expect-error a Fetch body is a stream, not a repeatable method
  await created.body();
  // @ts-expect-error native JSON reads take no type parameter
  await created.json<{ id: number }>();
  const byHand: WebResponse = { url: 'https://api.test/', status: 200, ok: true, statusText: 'OK', headers: {}, body: async () => Buffer.from(''), json: async <T>() => ({}) as T, text: async () => '' };
  expect(byHand).toBeOK();
  byHand.ok satisfies boolean;
  byHand.statusText satisfies string;
  await byHand.body() satisfies Buffer;
  void (expect(await created.json()).toMatchSchema(userSchema) satisfies { id: number });
  expect(created.status).toBe(201);
  await request.fetch('/api/orders', { method: 'PUT', body: 'raw' });
  await request.get('/api/export', { timeout: 0 });
  await request.get('/api/login', { redirect: 'manual' });
  await request.get('/api/login', { redirect: 'follow' });
  await request.get('/api/login', { redirect: 'error' });
  // @ts-expect-error redirect accepts only follow, manual, or error
  await request.get('/api/login', { redirect: 'none' });
  // @ts-expect-error a timeout is milliseconds, not a string
  await request.get('/api/export', { timeout: '45s' });
  // @ts-expect-error the method goes in request.fetch's options, not a shorthand's
  await request.get('/api/orders', { method: 'POST' });
  // @ts-expect-error a body is text, a form, or bytes; an object goes in json
  await request.post('/api/orders', { body: { sku: 'A1' } });
  await request.post('/api/upload', { body: new FormData() });
  await request.post('/api/sign-in', { body: new URLSearchParams({ user: 'ada' }) });
  await request.put('/api/avatar', { body: Buffer.from('png') });
  await request.put('/api/avatar', { body: new Uint8Array(2) });
  await request.put('/api/avatar', { body: new ArrayBuffer(2) });
  await request.put('/api/avatar', { body: new Blob(['png'], { type: 'image/png' }) });
  await request.put('/api/upload', { body: new ReadableStream<Uint8Array>(), duplex: 'half' });
  await request.put('/api/upload', { body: createReadStream('report.csv'), duplex: 'half' });
  if (created.body !== null) await request.post('/api/upload', { body: created.body, duplex: 'half' });
  await request.post('/api/upload', { body: (async function* () { yield 'part'; })(), duplex: 'half' });
  await request.fetch('/api/items', {
    method: 'pAtCh', cache: 'no-store', referrer: 'https://example.com/', referrerPolicy: 'origin',
    integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', keepalive: true, priority: 'high',
  });
  // @ts-expect-error Fetch only accepts half duplex
  await request.post('/api/upload', { duplex: 'full' });
  // @ts-expect-error only-if-cached requires mode, which the fixture does not support
  await request.get('/api/items', { cache: 'only-if-cached' });
  // @ts-expect-error cookies and credentials are outside the request fixture
  await request.get('/api/items', { credentials: 'include' });
  // @ts-expect-error the request fixture does not support mode
  await request.get('/api/items', { mode: 'cors' });
  await request.get('/api/orders', { params: { page: 2, open: true, q: 'a b' } });
  await request.get('/api/orders', { params: new URLSearchParams([['id', '1'], ['id', '2']]) });
  await request.get('/api/orders', { params: 'page=2&open=true' });
  await request.fetch('/api/orders', { headers: new Map([['x-n', 'm']]) });
  await request.get('/api/orders', { headers: { 'x-n': 1, flag: false, count: 2n } });
  const optionalHeaders: { 'x-a'?: string } = {};
  await request.get('/api/orders', { headers: optionalHeaders });
  const fetchHeaders: HeadersInit = {};
  await request.get('/api/orders', { headers: fetchHeaders });
  // @ts-expect-error header values reject undefined so unset env vars do not send "undefined"
  await request.get('/api/orders', { headers: { authorization: undefined } });
  // @ts-expect-error header values reject null so missing values do not send "null"
  await request.get('/api/orders', { headers: { 'x-empty': null } });
  // @ts-expect-error tuple header entries also reject null and undefined
  await request.get('/api/orders', { headers: [['x-empty', null], ['x-missing', undefined]] });
  await request.get('/api/orders', { headers: [['x-n', 1], ['flag', false]] });
  await request.get('/api/orders', { headers: new Headers({ accept: 'application/json' }) });
  await request.get('/api/orders', { headers: [['accept', 'text/a'], ['accept', 'text/b']] });
  await request.get('/api/orders', { signal: new AbortController().signal });
  // @ts-expect-error a param is a string, a number, or a boolean
  await request.get('/api/orders', { params: { page: null } });
  // @ts-expect-error a header entry is a [name, value] pair
  await request.get('/api/orders', { headers: [['accept']] });
  // @ts-expect-error a signal is an AbortSignal, not its controller
  await request.get('/api/orders', { signal: new AbortController() });
  try {
    await request.get('/api/export', { signal: AbortSignal.timeout(1_000) });
  } catch (error) {
    const failed = error as APIRequestError;
    failed.kind satisfies 'network' | 'redirect' | 'timeout' | 'aborted';
    failed.code satisfies 'ACTION_FAILED';
    failed satisfies Error;
    ['network', 'redirect', 'timeout', 'aborted'] satisfies APIRequestError['kind'][];
    // @ts-expect-error the request failure kind is read-only
    failed.kind = 'network';
    // @ts-expect-error the request failure code is read-only
    failed.code = 'ACTION_FAILED';
  }
  const maybe = created as Response | undefined;
  // @ts-expect-error a response or undefined is not a response
  expect(maybe).toBeOK();
  // @ts-expect-error a response or undefined is not a response, negated too
  expect(maybe).not.toBeOK();
  // @ts-expect-error a response or undefined is not a response, soft too
  expect.soft(maybe).toBeOK();
  // @ts-expect-error a response or undefined is not a response, polled too
  void expect.poll(() => maybe).toBeOK();
  void (expect(Promise.reject(created)).rejects.toBeOK() satisfies Promise<void>);
  expect(created).toBeOK() satisfies void;
  expect(created).not.toBeOK() satisfies void;
  expect.soft(created).toBeOK() satisfies void;
  void (expect.poll(() => request.get('/api/orders')).toBeOK() satisfies Promise<void>);
  // @ts-expect-error toBeOK takes a response, not its status
  expect(created.status).toBeOK();
  // @ts-expect-error toBeOK takes a response, negated too
  expect(created.status).not.toBeOK();
  // @ts-expect-error toBeOK takes a response, soft too
  expect.soft(created.status).toBeOK();
  // @ts-expect-error toBeOK takes a response, polled too
  void expect.poll(() => 1).toBeOK();
});
// @ts-expect-error a project fixture typed as its own `request` conflicts with the built-in one
test.extend<{ request: { hello(): string } }>({ request: async ({}, use) => { await use({ hello: () => 'mine' }); } });
// @ts-expect-error request is a test fixture, so a worker fixture cannot name it
test.extend<{}, { seeded: number }>({ seeded: [async ({ request }, use) => { request; await use(1); }, { scope: 'worker' }] });
// @ts-expect-error A function isn't inferred from a return-only generic.
void expect(await readBody()).toPass();

describe('group', { tags: ['smoke'] }, () => {
  beforeEach(async ({ screen: hookScreen }) => { hookScreen; });
  afterEach(async ({ app }) => { app; });
  beforeAll(({ platform }) => { platform; });
  afterAll(({ platform }) => { platform; });
});
// @ts-expect-error a describe body is synchronous
describe('async group', async () => {});
// @ts-expect-error a suite hook sees worker fixtures only, and screen is a test fixture on the default test
beforeAll((fixtures) => { fixtures.screen; });
beforeAll((fixtures) => { fixtures satisfies WorkerFixtures; });

declare const runResult: RunResult;
void (run() satisfies Promise<RunResult>);
void run({
  cwd: '.', config: { targets }, files: ['tests/a.e2e.ts'],
  interruptSignal: new AbortController().signal,
  onEvent: (event) => { event satisfies RunEvent; },
} satisfies RunOptions);
void run({ config: 'e2e.config.ts' });
const selection = { include: ['tests/a.e2e.ts'] } as const;
void run({ selection } satisfies RunOptions);
// @ts-expect-error selection names files in an array
void run({ selection: { include: 'tests/a.e2e.ts' } });
void run({ sinceLastRun: true } satisfies RunOptions);
// @ts-expect-error sinceLastRun is a boolean
void run({ sinceLastRun: 'origin/main' });
void run({ changedSince: 'origin/main' } satisfies RunOptions);
// @ts-expect-error changedSince is a git ref
void run({ changedSince: true });
runResult.exitCode satisfies RunExitCode;
runResult.status satisfies RunStatus;
runResult.report satisfies Report;
runResult.reportPath satisfies string | undefined;
runResult.aiTracePath satisfies string | undefined;
((event: RunEvent) => { event.type; }) satisfies RunEventSink;
// @ts-expect-error runtime configuration uses config, not the internal rawConfig name
void run({ rawConfig: { targets } });
// @ts-expect-error targetIds is an internal runner option
void run({ targetIds: ['web'] });
void run({
  targets: ['web'], tags: ['smoke'], tagMode: 'all', excludeTags: ['slow'], grep: [/^plain$/], grepInvert: [/other/],
  lastFailed: false, shard: { index: 1, total: 2 }, passWithNoTests: true, output: 'out', env: {},
} satisfies RunOptions);
({}) as ListOptions satisfies RunOptions;
// @ts-expect-error grep is an array of RegExp, not strings
void run({ grep: ['plain'] });
// @ts-expect-error freshGraph is a CLI option, not an embedded execution option
void run({ freshGraph: true });
// @ts-expect-error debug terminal output is a CLI option
void run({ debug: true });
// @ts-expect-error public execution settings belong in the config
void run({ workers: 2 });
// @ts-expect-error internal registrations are not part of the public runner
void run({ tests: {} });
// @ts-expect-error outcomes do not expose live resolved configuration
runResult.config;
// @ts-expect-error progress callbacks consume RunEvent, not arbitrary strings
void run({ onEvent: (_event: string) => {} });

declare const exploreResult: ExploreResult;
void (explore() satisfies Promise<ExploreResult>);
void explore({
  cwd: '.', config: { targets }, goal: 'Explore the login flow and report any bugs', target: 'web', agent: 'default',
  session: 'signed-in', maxSteps: 8, timeoutMs: 600_000,
  interruptSignal: new AbortController().signal,
  onEvent: (event) => { event satisfies RunEvent; },
} satisfies ExploreOptions);
void explore({ config: 'e2e.config.ts' });
exploreResult satisfies RunResult;
exploreResult.explore.ended satisfies 'finished' | 'skipped' | 'step-limit' | 'time' | 'stuck' | 'aborted';
exploreResult.explore.findings[0]?.severity satisfies 1 | 2 | 3 | 4 | 5 | undefined;
exploreResult.explore.steps[0]?.status satisfies 'passed' | 'failed' | 'blocked' | 'exhausted' | undefined;
// @ts-expect-error runtime configuration uses config, not the internal rawConfig name
void explore({ rawConfig: { targets } });
// @ts-expect-error configPath is the internal name; config takes the path
void explore({ configPath: 'e2e.config.ts' });
// @ts-expect-error the public explorer renders nothing: reporters are a CLI option
void explore({ reporters: ['list'] });
// @ts-expect-error headed, video, and trace are CLI options; recording settings belong in the config
void explore({ headed: true });
// @ts-expect-error notices are the CLI's stderr lines; progress is onEvent
void explore({ notice: () => {} });
// @ts-expect-error the second signal is the CLI's force-kill ladder, not a caller option
void explore({ forceSignal: new AbortController().signal });
// @ts-expect-error outcomes do not expose live resolved configuration
exploreResult.config;

void list({
  cwd: '.', config: 'e2e.config.ts', files: ['tests/a.e2e.ts'], tags: ['smoke'], tagMode: 'all', excludeTags: ['slow'],
  grep: [/^plain$/], grepInvert: [/other/], lastFailed: false, shard: { index: 1, total: 2 }, passWithNoTests: true,
  output: 'out', env: {}, targets: ['web'], changedSince: 'origin/main',
} satisfies ListOptions);
void list({ config: { targets } });
void list({ selection } satisfies ListOptions);
void list({ selection: 'selection.json' } satisfies ListOptions);
void list({ sinceLastRun: true } satisfies ListOptions);
void isE2EError(new ConfigurationError('NO_TESTS', 'none'));
// @ts-expect-error grep is an array of RegExp, not strings
void list({ grep: ['plain'] });
// @ts-expect-error disposition is run, skip, or filtered
const disposition: ListedPair['disposition'] = 'pending';
disposition;
declare const listedPair: ListedPair;
listedPair.filter satisfies string | undefined;

declare const stepProgress: StepProgress;
if (stepProgress.phase === 'end') stepProgress.cache?.mode satisfies 'self-finalized' | 'agent-concluded' | 'missed' | undefined;
declare const serializedError: SerializedError;
serializedError.code satisfies string;

type SerialReportAttempt = Report['run']['serialGroups'][number]['attempts'][number];
declare const serialReportAttempt: SerialReportAttempt;
const cutSerialRetry: boolean | undefined = serialReportAttempt.cutRetry;
cutSerialRetry;
// @ts-expect-error the runner's cut-retry decision is a boolean, never a status string
serialReportAttempt.cutRetry = 'interrupted';

void (screen.getByRole('tab').or(screen.getByText('Discover')) satisfies Locator);
// @ts-expect-error an alternative must be a Locator
void screen.getByRole('tab').or('tab');

await agent.assert('all settings are reachable', { explore: true, maxSteps: 10, maxModelCalls: 6, vision: 'only' });

interface Gadget { poke(label: string): Promise<void> }
declare function createGadget(step: EngineStepFactory): Gadget;
const gadgetEngine = defineEngine({
  name: 'gadget', version: '1.0.0', platform: 'web', appIdentity: () => 'gadget',
  start: async () => ({
    launch: async () => ({
      extend: (step: EngineStepFactory) => ({ context: { gadget: createGadget(step) } }),
      dispose: async () => {},
    }),
    dispose: async () => {},
  }),
});
// @ts-expect-error extend returns the members the engine's type names
defineEngine<undefined, 'web', EngineExtensionOf<ContextBase & { readonly gadget: Gadget }>>({ name: 'gadget', version: '1.0.0', platform: 'web', appIdentity: () => 'gadget', start: startExtending(() => ({ context: { gadget: { poke: 'no' } } })) });
const steppedEngine = defineEngine({
  name: 'stepped', version: '1.0.0', platform: 'web', appIdentity: () => 'stepped',
  start: startExtending((step) => ({
    context: {
      resize: step({ name: 'gadget.resize', viewport: (width: number, height: number) => ({ width, height, scale: 1 }) }, async () => {}),
      poke: step({ name: 'gadget.poke', label: (label: string) => `poke ${label}` }, async (call, label: string) => { [call.signal, label]; }),
    },
  })),
});
defineEngine({
  name: 'stepped', version: '1.0.0', platform: 'web', appIdentity: () => 'stepped',
  start: startExtending((step) => ({
    // @ts-expect-error a step names itself for reports and traces
    context: { poke: step({}, async () => {}) },
  })),
});
declare const engineTool: ReturnType<typeof defineTool>;
defineEngine({ name: 'tooled', version: '1.0.0', platform: 'web', appIdentity: () => 'tooled', start: startExtending(() => ({ agentTools: { engineTool } })) });
// @ts-expect-error an engine's agent tool is a defineTool value, never a factory
defineEngine({ name: 'tooled', version: '1.0.0', platform: 'web', appIdentity: () => 'tooled', start: startExtending(() => ({ agentTools: { engineTool: () => engineTool } })) });
gadgetEngine satisfies Engine;
const gadgetContext = await launch(gadgetEngine);
gadgetContext satisfies Context<typeof gadgetEngine>;
await gadgetContext.gadget.poke('typed without an argument');
gadgetContext.screen satisfies Screen;
gadgetContext.agent satisfies Agent;
await gadgetContext.storage.get() satisfies Blob;
await gadgetContext.storage.set(new Blob());
void gadgetContext.screen.navigate('/cart');
void (gadgetContext.app.open() satisfies Promise<void>);
void (gadgetContext.dispose() satisfies Promise<void>);
// @ts-expect-error storage restores a Blob storage.get() read, nothing else
await gadgetContext.storage.set('state');
await using gadgets = prepare(gadgetEngine, { headed: true });
// @ts-expect-error Shared settings belong to the owner.
void launch(gadgets, { headed: true });
// @ts-expect-error A name identifies one client.
void prepare(gadgetEngine, { name: 'second' });
const gadgetSibling = await launch(gadgets, { name: 'second', storage: new Blob(), signal: AbortSignal.timeout(1_000) });
await gadgetSibling.gadget.poke('typed on a sibling too');
void (launch(gadgets, { storage: new Blob() }) satisfies Promise<Context<typeof gadgetEngine>>);
void (coreSecrets.get('SHOP_PASSWORD') satisfies Secret);
await using disposed = gadgetContext;
disposed;
// @ts-expect-error a program's context has no test name
gadgetContext.name;
// @ts-expect-error restart is an option on app.open()
void gadgetContext.app.restart();
// @ts-expect-error the app restarts with app.open({ restart: true })
void gadgetContext.restart();
// @ts-expect-error launch takes no env: the process's is read
void launch(gadgetEngine, { env: {} });
// @ts-expect-error nor handleSignals: a program installs its own handlers
void launch(gadgetEngine, { handleSignals: false });
// @ts-expect-error storage is the Blob storage.get() read
void launch(gadgetEngine, { storage: 'saved' });
const browserContext = await launch(browserEngine);
browserContext.metadata.browser satisfies string;
// @ts-expect-error there is no browser alias
browserContext.browser;
const steppedContext = await launch(steppedEngine);
void (steppedContext.poke('typed') satisfies Promise<void>);
// @ts-expect-error a step's member takes the arguments its run takes after the call
void steppedContext.poke(1);
const plainContext: Context = gadgetContext;
// @ts-expect-error a context typed by no engine has no engine members
plainContext.gadget;
void launch(gadgetEngine, { storage: new Blob(), agents: { default: { model } }, cache: 'read-only', secrets: { TOKEN: 'secret-value' } });
// @ts-expect-error launch() starts no services, so an agent's tool is the tool, never a factory of one
void launch(gadgetEngine, { agents: { default: { model, tools: { readInbox: () => defineTool({ inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false }) } } } });
coreSecrets satisfies CoreSecrets;
locatorBrand satisfies 'e2e.locator';
secretBrand satisfies 'e2e.secret';
gadgetContext.agent satisfies Agent;
(await gadgetContext.agent.act('checkout', { agent: 'shop' })).summary satisfies string;
// @ts-expect-error a context name scopes recordings
await gadgetContext.agent.act('checkout', { cacheKey: 'checkout' });
// @ts-expect-error createAgent was removed in favor of launch({ agents })
(await import('@e2e-dev/core/agent')).createAgent;
declare const coreExecutor: CoreStepExecutor;
declare const coreStore: CoreCacheStore;
const coreAgents = { shop: { executor: coreExecutor } } satisfies import('@e2e-dev/core').AgentsConfig;
const coreOptions = { agents: coreAgents, cache: { store: coreStore }, secrets: { PASSWORD: undefined } } satisfies import('@e2e-dev/core').LaunchOptions;
void launch(gadgetEngine, coreOptions);
void defineConfig({ targets: [{ engine: gadgetEngine }], ...coreOptions });
void (builtInAgent() satisfies CoreStepExecutor);
void (defineExecutor({ name: 'script', async runStep(step) { await step.observe(); return { status: 'passed', summary: 'seen' }; } }) satisfies CoreStepExecutor);
declare const runnerOptions: import('../../src/index.ts').TestLaunchOptions;
(runnerOptions satisfies import('@e2e-dev/core').ContextOptions);
// @ts-expect-error launch has no session registry
await launch(gadgets, { name: 'guest', session: 'saved' });
void launch(gadgetEngine, { environment: 'test' });
void prepare(gadgetEngine, { environment: 'staging' });
// @ts-expect-error environment takes the same values as a config target
void launch(gadgetEngine, { environment: 'preview' });

const lookupTool = defineTool({ inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });
const toolServicesConfig = defineConfig({
  services: { mailbox, backend: optionalBackend },
  targets: [{ engine: webEngine({ app: { service: 'backend' } }) }],
  agents: {
    default: {
      model,
      tools: {
        lookupTool,
        readInbox: ({ services }) => {
          services.mailbox.url satisfies string;
          void (services.mailbox.count('ada') satisfies Promise<number>);
          services.backend.url satisfies string;
          // @ts-expect-error the config has no service called sms
          services.sms;

          return defineTool({ inputSchema: z.object({}), execute: async () => services.mailbox.count('ada') }, { mutates: false });
        },
        maybe: withMailbox ? lookupTool : undefined,
      },
    },
  },
});
toolServicesConfig satisfies E2EConfig;
test.extend<{}, {}, typeof toolServicesConfig>();
({
  services: { mailbox },
  targets: [{ engine: paneEngine }],
  agents: {
    default: {
      tools: {
        readInbox: ({ services }) => {
          services satisfies Readonly<Record<string, unknown>>;
          services['mailbox'];

          return lookupTool;
        },
      },
    },
  },
} satisfies E2EConfig);
type MailboxServices = ServiceValues<{ mailbox: typeof mailbox }>;
const inboxTool = ({ services }: { readonly services: MailboxServices }): ReturnType<typeof defineTool> =>
  defineTool({ inputSchema: z.object({}), execute: async () => services.mailbox.url }, { mutates: false });
inboxTool satisfies AgentToolFactory<MailboxServices>;
defineConfig({ services: { mailbox }, targets: [{ engine: paneEngine }], agents: { default: { tools: { inboxTool } } } });
// @ts-expect-error the config starts no mailbox for the factory to read
defineConfig({ targets: [{ engine: paneEngine }], agents: { default: { tools: { inboxTool } } } });
const smsTool = ({ services }: { readonly services: MailboxServices & { readonly sms: { readonly send: (to: string) => Promise<void> } } }) =>
  defineTool({ inputSchema: z.object({}), execute: async () => services.sms.send(services.mailbox.url) }, { mutates: true });
// @ts-expect-error the factory reads an sms service the config doesn't start
defineConfig({ services: { mailbox }, targets: [{ engine: paneEngine }], agents: { default: { tools: { smsTool } } } });
const numericUrlTool = ({ services }: { readonly services: { readonly mailbox: { readonly url: number } } }) =>
  defineTool({ inputSchema: z.object({}), execute: async () => services.mailbox.url }, { mutates: false });
// @ts-expect-error the factory reads the mailbox's url as a number, and the service yields a string
defineConfig({ services: { mailbox }, targets: [{ engine: paneEngine }], agents: { default: { tools: { numericUrlTool } } } });
// @ts-expect-error mailbox is missing when the condition is false
defineConfig({ services: withMailbox ? { mailbox } : {}, targets: [{ engine: paneEngine }], agents: { default: { tools: { inboxTool } } } });
// @ts-expect-error nullable agents still checks tool factories
defineConfig({ targets: [{ engine: paneEngine }], agents: withMailbox ? { default: { tools: { inboxTool } } } : undefined });
// @ts-expect-error union tools map still checks tool factories
defineConfig({ targets: [{ engine: paneEngine }], agents: { default: { tools: withMailbox ? { inboxTool } : { lookupTool } } } });
// @ts-expect-error a union agent whose other member has no tools still checks tool factories
defineConfig({ targets: [{ engine: paneEngine }], agents: { default: withMailbox ? { model, tools: { inboxTool } } : { model } } });
// @ts-expect-error a union tools map whose other member is empty still checks tool factories
defineConfig({ targets: [{ engine: paneEngine }], agents: { default: { tools: withMailbox ? { inboxTool } : {} } } });
// @ts-expect-error a union agents map whose other member is empty still checks tool factories
defineConfig({ targets: [{ engine: paneEngine }], agents: withMailbox ? { default: { tools: { inboxTool } } } : {} });
// @ts-expect-error a tool factory can't return a promise
defineConfig({ targets: [{ engine: paneEngine }], agents: { default: { tools: { later: async () => lookupTool } } } });
// @ts-expect-error a tool factory can't return a promise
({ targets: [{ engine: paneEngine }], agents: { default: { tools: { later: async () => lookupTool } } } } satisfies E2EConfig);
// @ts-expect-error a custom executor brings its own tools
defineConfig({ targets: [{ engine: paneEngine }], agents: { default: { executor: coreExecutor, tools: { lookup: () => lookupTool } } } });
void launch(gadgetEngine, { agents: { default: { model, tools: { lookupTool } } } });
// @ts-expect-error a custom executor brings its own tools
void launch(gadgetEngine, { agents: { default: { executor: coreExecutor, tools: { lookupTool } } } });

declare const blurTarget: Locator;
blurTarget.blur satisfies (options?: ActionOptions) => Promise<void>;
// @ts-expect-error blur accepts action options, not a selector
void blurTarget.blur('input');

true satisfies (Exclude<import('e2e/engine').LocatorActionKind, (typeof import('@e2e-dev/core/lib/engine/contract').KNOWN_LOCATOR_ACTION_KINDS)[number]> extends never ? true : false);

const mixedContext = await launch(Math.random() > 0.5 ? webEngine({ app: { url: 'https://shop.example' } }) : mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app' } }));
// @ts-expect-error A mobile context cannot open tabs.
void mixedContext.newScreen();
// @ts-expect-error A mobile screen has no document title.
void mixedContext.screen.title();
if (mixedContext.platform === 'ios') {
  await mixedContext.app.install();
  // @ts-expect-error Mobile has no URL reader.
  void mixedContext.screen.url();
} else if (mixedContext.platform === 'web') {
  await mixedContext.screen.url();
  await mixedContext.newScreen();
  // @ts-expect-error Web has no app installation.
  void mixedContext.app.install();
}
const webContext = await launch(webEngine({ app: { url: 'https://shop.example' } }));
const plainWeb: Context = await launch(webEngine({ app: { url: 'https://shop.example' } }));
void (plainWeb.storage.get() satisfies Promise<Blob>);
webContext satisfies WindowContext<WebScreen>;
void (webContext.newScreen() satisfies Promise<WebScreen>);
// @ts-expect-error a launched context has no configured target
webContext.target;
// @ts-expect-error saved test sessions belong to the runner
await launch(urlWebEngine, { name: 'guest', session: 'saved' });
webContext.app.baseUrl satisfies string;
// @ts-expect-error the resolved base URL is read-only
webContext.app.baseUrl = 'http://127.0.0.1:3000/';
new URL('/api', webContext.app.baseUrl) satisfies URL;
// @ts-expect-error the base URL is the app's
webContext.baseUrl;
await webContext.screens() satisfies readonly WebScreen[];
await webContext.newScreen('/help') satisfies WebScreen;
await webContext.waitForScreen({ title: 'Help' }) satisfies WebScreen;
void (webContext.screen.locator('#save') satisfies Locator);
void (webContext.screen.frameLocator('iframe').locator('#save') satisfies Locator);
void (webContext.screen.frameLocator('iframe') satisfies FrameScreen);
await webContext.screen.keyboard.down('Shift');
await webContext.screen.mouse.move(1, 2);
await webContext.screen.reload();
// @ts-expect-error navigation is the screen's
void webContext.goto('/');
await webContext.app.close();
await webContext.app.open({ timeout: 1_000 });
// @ts-expect-error a web app opens with core's options alone
void webContext.app.open({ bogus: 1 });
await webContext.screen.navigate('/');
await webContext.screen.back({ timeout: 1_000 });
await expect(webContext.screen).toHaveURL('/');
await expect(webContext.screen).not.toHaveTitle('Gone');
await expect.soft(webContext.screen.locator('.card')).toHaveClass('card');
await expect(webContext.screen.frameLocator('iframe').locator('.card')).toHaveClass('card');
// @ts-expect-error toHaveClass moved from expect(screen) to expect(locator)
await expect(webContext.screen).toHaveClass(webContext.screen.locator('.card'), 'card');
// @ts-expect-error browser matchers require a screen with url()
await expect(plainContext.screen).toHaveURL('/');
// @ts-expect-error window title matchers require a WindowScreen
await expect(plainContext.screen).toHaveTitle('Home');
// @ts-expect-error FrameScreen is scoped and does not expose page matchers
await expect(webContext.screen.frameLocator('iframe')).toHaveURL('/');
// @ts-expect-error FrameScreen is scoped and does not expose window title matchers
await expect(webContext.screen.frameLocator('iframe')).toHaveTitle('Home');
// @ts-expect-error reads are the screen's
void webContext.url();
await webContext.screen.waitForURL('/done');
webContext.metadata.browser satisfies string;
// @ts-expect-error web metadata names its fields
webContext.metadata.nope;
// @ts-expect-error launch() runs no app process: command belongs to a server() service
void launch(urlWebEngine, { command: { executable: 'pnpm', args: ['dev'] } });
// @ts-expect-error nor does it wait on a readyUrl
void launch(urlWebEngine, { readyUrl: 'http://localhost:3000/health' });
// @ts-expect-error launch() takes no app: the engine factory does
void launch(urlWebEngine, { app: { url: 'http://localhost:3000' } });
declare const bareWorker: EngineRuntime;
const bareEngine = defineEngine({ name: 'bare', version: '1.0.0', platform: 'web', appIdentity: () => 'bare', start: async () => bareWorker });
const bareContext = await launch(bareEngine);
bareContext.platform satisfies string;
void (bareContext.dispose() satisfies Promise<void>);
// @ts-expect-error platform stays a string, not whatever an untyped member may be
(bareContext.platform satisfies number);
const nativeConfig = { targets: [{ engine: mobile({ platform: 'ios', app: { bundleId: 'dev.shop.app' } }) }, { engine: electron({ app: { appPath: '.' } }) }] } satisfies E2EConfig;
createTest(nativeConfig)('keeps mobile overrides after narrowing', { platforms: ['ios'] }, async ({ launch: launchClient }) => {
  await launchClient({ name: 'guest', overrides: { device: 'iPhone' } });
});
test.extend<{}, {}, typeof nativeConfig>()('opens either native app', async ({ app }) => {
  await app.open();
  await app.open({ restart: true });
  const p: string | undefined = process.env['TEST_PATH'];
  // @ts-expect-error paths belong to screen.navigate()
  await app.open(p);
});
test('navigates with the shared screen', async ({ screen: shared, context }) => {
  await shared.navigate('/orders');
  await shared.back();
  await shared.startRecording({ name: 'orders' });
  await context.screen.stopRecording();
  // @ts-expect-error start recordings on a screen
  void context.startRecording();
  // @ts-expect-error stop recordings on a screen
  void context.stopRecording();
  // @ts-expect-error locators cannot record video
  void shared.getByText('Order').startRecording();
});
const webConfig = { targets: [{ engine: webEngine({ app: { url: 'http://localhost:3000' } }) }] } satisfies E2EConfig;
test.extend<{}, {}, typeof webConfig>()('reads the web screens', async ({ app, context, screen: tab, launch: launchClient }) => {
  app.baseUrl satisfies string;
  const [first] = await context.screens();
  void (first?.locator('#save') satisfies Locator | undefined);
  void ((await context.newScreen()).frameLocator('iframe') satisfies FrameScreen);
  void (tab.locator('#save') satisfies Locator);
  void (tab.frameLocator('iframe') satisfies FrameScreen);
  // @ts-expect-error frame scopes cannot record video
  void tab.frameLocator('iframe').stopRecording();
  context.screen satisfies WebScreen;
  context satisfies WebFixtures['context'];
  const guest = await launchClient({ name: 'guest', session: 'signed-in' });
  guest satisfies WebFixtures['context'];
  guest.app.baseUrl satisfies string;
  void (guest.storage.set(await context.storage.get()) satisfies Promise<void>);
});
declare const windowsWorker: EngineRuntime<EngineExtensionOf<ContextBase & WindowScreens<WindowScreen> & { screen: WindowScreen }>>;
const windowsEngine = defineEngine({ name: 'windows', version: '1.0.0', platform: 'macos', appIdentity: () => 'windows', start: async () => windowsWorker });
const windowsContext = await launch(windowsEngine);
await windowsContext.screens() satisfies readonly WindowScreen[];
windowsContext.screen satisfies WindowScreen;
await expect(windowsContext.screen).toHaveTitle('Settings');
await expect(windowsContext.screen).not.toHaveTitle('Gone');
await expect.soft(windowsContext.screen).toHaveTitle('Settings');
// @ts-expect-error A window with a title alone has no URL.
await expect(windowsContext.screen).toHaveURL('/');
// @ts-expect-error an engine that opens no screen of its own has no newScreen()
void windowsContext.newScreen();
const windowsConfig = { targets: [{ engine: windowsEngine }, { engine: handsetEngine }] } satisfies E2EConfig;
test.extend<{}, {}, typeof windowsConfig>()('reads the windows on the target that has them', async ({ context, screen: view }) => {
  // @ts-expect-error the handset target holds one screen
  await context.screens();
  if (context.platform === 'macos') {
    await context.waitForScreen({ title: 'Settings' }) satisfies WindowScreen;
    view satisfies Screen;
  }
});
// @ts-expect-error an engine that leaves its screens untyped holds one: no screens()
void gadgetContext.screens();
declare const primitiveCall: EngineCall;
const callBudget = new CallBudget(primitiveCall, 'kiosk tap');
void (callBudget.run(() => callBudget.send(async () => 'sent')) satisfies Promise<string>);
void (callBudget.withdraw() satisfies () => void);
callBudget.sent satisfies boolean;
callBudget.waits satisfies typeof callBudget.deadline;
callAborted(primitiveCall.signal, 'tap').code satisfies string;
void (raceAbort(async () => 1, primitiveCall.signal, 'tap') satisfies Promise<number>);
void (waitDeadline(1000).remaining() satisfies number);
const callTranslation: CallFailureTranslation = translateCallFailure;
new CallBudget(primitiveCall, 'kiosk tap', (cause, label, committed) => callTranslation(cause, label, committed)) satisfies CallBudget;
// @ts-expect-error a translation returns an Error
new CallBudget(primitiveCall, 'kiosk tap', () => 'failed') satisfies CallBudget;
declare const windowScreen: WindowScreen;
void (appFixture.logs.snapshot() satisfies Promise<readonly import('../../src/index.ts').LogEntry[]>);
void (appFixture.errors.snapshot() satisfies Promise<readonly import('../../src/index.ts').AppError[]>);
void (windowScreen.logs.watch() satisfies import('../../src/index.ts').LogStream<import('../../src/index.ts').LogEntry>);
void (windowScreen.errors.subscribe((error) => error.stack satisfies string, { signal: AbortSignal.timeout(1_000) }) satisfies () => void);
appFixture.logs.subscribe((entry) => {
  entry.level satisfies import('../../src/index.ts').LogLevel;
  // @ts-expect-error an entry is read-only
  entry.text = '';
});
void appFixture.logs.snapshot().then(([entry]) => {
  entry?.level satisfies import('../../src/index.ts').LogLevel | undefined;
  entry?.location?.line satisfies number | undefined;
  // @ts-expect-error an entry is read-only
  if (entry !== undefined) entry.text = '';
});
void windowScreen.errors.snapshot().then(([error]) => error?.stack satisfies string | undefined);
// @ts-expect-error a plain screen has no logs: only a window screen does
screen.logs;
// @ts-expect-error a plain screen has no errors: only a window screen does
screen.errors;
// @ts-expect-error a locator has no logs
screen.getByRole('button').logs;
// @ts-expect-error a locator has no errors
screen.getByRole('button').errors;
// @ts-expect-error a level is one of the four the engine reports
({ at: '', level: 'verbose', text: '' }) satisfies import('../../src/index.ts').LogEntry;
// @ts-expect-error snapshot takes no filter
void appFixture.logs.snapshot({ level: 'error' });
// @ts-expect-error subscribe takes only a signal
appFixture.logs.subscribe(() => undefined, { once: true });
({ type: 'console', level: 'debug', text: 'tick', screenId: 'tab-1', firstScreen: true, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } }) satisfies EngineEvent;
({ type: 'pageError', error: { name: 'TypeError', message: 'x', stack: 'TypeError: x\n    at f' } }) satisfies EngineEvent;
({ type: 'console', level: 'warning', text: 'engine notice', traceOnly: true }) satisfies EngineEvent;
// @ts-expect-error an error's parts are all strings
({ type: 'pageError', error: { name: 'TypeError', message: 'x' } }) satisfies EngineEvent;
// @ts-expect-error a system line has no screen: only console lines and errors name one
({ type: 'system', level: 'info', text: 'x', screenId: 'tab-1' }) satisfies EngineEvent;
({ logs: true, errors: true, dispose: async () => undefined }) satisfies EngineSessionHandle;

portableAppPath('dist/App.app', '/repo') satisfies string;
// @ts-expect-error a portable path is relative to a project root
portableAppPath('dist/App.app');
