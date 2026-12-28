import { isAgentDeviceError, normalizeAgentDeviceError } from 'agent-device';
import { defaultHintForCode } from 'agent-device/contracts';
import { EngineError, ConfigurationError, InfrastructureError, TestError, raceAbort, type ViewportSize } from '@e2e-dev/core/engine';
import { cancelled } from './support.ts';

function isClassified(cause: unknown): cause is Error {
  if (cause instanceof EngineError || cause instanceof TestError) return true;
  if (cause instanceof ConfigurationError || cause instanceof InfrastructureError) return true;
  return cause instanceof Error && cause.name === 'EngineError';
}

export function message(cause: unknown): string {
  return normalizeAgentDeviceError(cause).message;
}

function details(cause: unknown): Record<string, unknown> {
  return isAgentDeviceError(cause) ? (cause.details ?? {}) : {};
}

function withHint(cause: unknown, text: string): string {
  const hint = details(cause).hint;
  if (typeof hint !== 'string' || hint.trim() === '' || CLI_ADVICE.test(hint)) return text;
  if (hint === defaultHintForCode(normalizeAgentDeviceError(cause).code)) return text;
  return `${text} Hint: ${hint.trim()}`;
}

const CLI_ADVICE = /--help|command arguments/i;

const UNSUPPORTED_CODES = new Set(['UNSUPPORTED_OPERATION', 'NOT_IMPLEMENTED', 'UNSUPPORTED_PLATFORM']);
const UNSUPPORTED_PATTERN = /\b(?:is )?not supported\b|\bunsupported\b/i;

const NO_SESSION_REASON = 'session_or_device_selector_required';

const RUNTIME_MISSING_REASON = 'generic-route-runtime-missing';

const DENSITY_UNKNOWN_REASON = 'coordinate_unit_density_unknown';

const DP_UNSUPPORTED_REASON = 'dp_coordinates_unsupported';

const STALE_REF_REASONS: ReadonlySet<string> = new Set([
  'ref_not_found',
  'ref_frame_expired',
  'ref_generation_mismatch',
  'plain_ref_requires_complete_frame',
  'ref_not_issued',
]);

export const ORIGIN_WARNING =
  'This snapshot cannot establish the window origin on screen. Coordinate-derived element interactions are unavailable until a capture measures the viewport.';

export const ORIGIN_UNKNOWN_BOUNDS =
  "app's window has no known position on the screen, so node bounds, boundingBox() included, may be offset from screen coordinates.";

const COVER_REASONS: ReadonlySet<string> = new Set(['target_covered', 'tap_keyboard_occludes_target']);

const NOT_ACTIONABLE_REASONS: ReadonlyMap<string, string | undefined> = new Map([
  ...[...COVER_REASONS].map((reason): [string, string | undefined] => [reason, undefined]),
  ['target_not_hittable', undefined],
  ['target_receiver_unconfirmed', undefined],
  [
    'window-origin-unknown',
    `Nothing was sent. The ${ORIGIN_UNKNOWN_BOUNDS} For a tap, tap a screen point with screen.tapAt(), not one taken from those bounds.`,
  ],
]);

export function isCoveredRefusal(cause: unknown): boolean {
  const { reason, dispatched } = details(cause);
  return typeof reason === 'string' && COVER_REASONS.has(reason) && dispatched === 'no';
}

const RUNNER_STATE: ReadonlyMap<string, { readonly headline: string; readonly firstMove: string }> = new Map([
  [
    'RUNNER_BUSY',
    {
      headline: 'the iOS automation runner is still finishing a command that overran its watchdog',
      firstMove: 'Wait a few seconds and rerun.',
    },
  ],
  [
    'MAIN_THREAD_TIMEOUT',
    {
      headline: "the iOS automation runner's main thread overran its watchdog on this command",
      firstMove: 'Rerun once it has drained.',
    },
  ],
  [
    'RUNNER_WEDGED',
    {
      headline: 'the iOS automation runner is wedged: its main thread is stuck in abandoned work',
      firstMove: 'agent-device restarts the runner; rerun.',
    },
  ],
]);

const PRESENTATION_CODE = 'IOS_SNAPSHOT_ENGINE_FAILED';
const PRESENTATION_REASONS = new Set([
  'invalid-viewport',
  'missing-viewport',
  'malformed-graph',
  'invalid-presented-payload',
  'invalid-quality-payload',
]);
const PRESENTATION = {
  headline: 'the iOS automation runner could not present the accessibility snapshot',
  firstMove: 'Rerun.',
};

const RUNNER_RECOVERY =
  'If the next run meets it again, stop the daemon (`npx agent-device daemon stop`) and reboot the simulator (`xcrun simctl shutdown <udid>`, then `boot`).';

function runnerState(cause: unknown): { readonly headline: string; readonly firstMove: string } | undefined {
  const normalized = normalizeAgentDeviceError(cause);
  const wire = details(cause).runnerErrorCode;
  return RUNNER_STATE.get(normalized.code) ?? (typeof wire === 'string' ? RUNNER_STATE.get(wire) : undefined);
}

function isPresentationFailure(cause: unknown): boolean {
  if (normalizeAgentDeviceError(cause).code === PRESENTATION_CODE) return true;
  const reason = details(cause).reason;
  return typeof reason === 'string' && PRESENTATION_REASONS.has(reason);
}

function runnerMessage(
  operation: string,
  where: string | undefined,
  state: { readonly headline: string; readonly firstMove: string },
  cause: unknown,
): string {
  const location = where === undefined ? '' : ` (${where})`;
  return `${operation} failed: ${state.headline}${location}: ${message(cause)} The app is fine. ${state.firstMove} ${RUNNER_RECOVERY}`;
}

export function isNoSession(cause: unknown): boolean {
  return normalizeAgentDeviceError(cause).code === 'SESSION_NOT_FOUND' || details(cause).reason === NO_SESSION_REASON;
}

export function isDaemonUnavailable(error: unknown): boolean {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const reason = details(cause).reason;
  return reason === 'daemon-not-running' || reason === 'daemon-incompatible';
}

class DensityUnknownError extends EngineError {}

export function densityUnknown(operation: string, cause?: unknown): EngineError {
  return new DensityUnknownError(
    'UNSUPPORTED_CAPABILITY',
    `${operation} failed: this Android device reports no display density, so its coordinates can't be converted to density-independent pixels (dp). Use physical pixels on it with mobile({ platform: 'android', coordinates: 'px' })`,
    { retryable: false, cause },
  );
}

export function isDensityUnknown(error: unknown): boolean {
  return error instanceof DensityUnknownError;
}

export function isDpUnsupported(cause: unknown): boolean {
  return details(cause).reason === DP_UNSUPPORTED_REASON;
}

const SESSION_ALREADY_ACTIVE = /\bsession already active\b/i;

export function isSessionAlreadyActive(cause: unknown): boolean {
  return SESSION_ALREADY_ACTIVE.test(normalizeAgentDeviceError(cause).message);
}

export function isProviderRefusal(error: unknown): boolean {
  return error instanceof Error && details(error.cause).reason === 'provider-refused';
}

export function translateError(cause: unknown, operation: string, where?: string): Error {
  if (isClassified(cause)) return cause;
  if (cause instanceof Error && cause.name === 'AbortError') return cancelled(`${operation} cancelled`);
  const normalized = normalizeAgentDeviceError(cause);
  const text = `${operation} failed: ${withHint(cause, normalized.message)}`;
  const options = { retryable: false, cause };
  if (isNoSession(cause)) {
    return new EngineError('INVALID_STATE', text, options);
  }
  if (details(cause).reason === DENSITY_UNKNOWN_REASON) return densityUnknown(operation, cause);
  if (isDpUnsupported(cause)) {
    return new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `${operation} failed: the agent-device daemon doesn't convert Android coordinates to density-independent pixels (dp). Upgrade the daemon to agent-device 0.21.47 or newer, or use physical pixels with mobile({ platform: 'android', coordinates: 'px' })`,
      { cause },
    );
  }
  if (UNSUPPORTED_CODES.has(normalized.code) || UNSUPPORTED_PATTERN.test(normalized.message) || details(cause).reason === RUNTIME_MISSING_REASON) {
    return new EngineError('UNSUPPORTED_CAPABILITY', text, options);
  }
  const state = runnerState(cause);
  if (state !== undefined) return new EngineError('ENGINE_FAILURE', runnerMessage(operation, where, state, cause), options);
  if (isPresentationFailure(cause)) {
    return new EngineError('ENGINE_FAILURE', runnerMessage(operation, where, PRESENTATION, cause), options);
  }
  return new EngineError('ENGINE_FAILURE', text, options);
}

export function isRunnerFailure(error: unknown): boolean {
  return error instanceof Error && runnerState(error.cause) !== undefined;
}

export function isSnapshotPresentationFailure(error: unknown): boolean {
  return error instanceof Error && isPresentationFailure(error.cause);
}

export function isIncompleteAndroidCapture(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  if (!isAgentDeviceError(cause) || cause.code !== 'COMMAND_FAILED') return false;
  const { errorType, helper } = cause.details ?? {};
  const type = errorType ?? (typeof helper === 'object' && helper !== null && 'errorType' in helper ? helper.errorType : undefined);
  return type === 'com.callstack.agentdevice.snapshothelper.AccessibilityCaptureStabilizer$IncompleteCaptureException';
}

export function isUnreadableCapture(error: unknown): boolean {
  return error instanceof Error && UNREADABLE_CAPTURE_REASONS.has(details(error.cause).androidSnapshotHelperFailureReason);
}

const UNREADABLE_CAPTURE_REASONS: ReadonlySet<unknown> = new Set(['empty-helper-output', 'system-window-only', 'content-poor-app-window']);

const ENTER_FALLBACK_RUNNER_CODES: ReadonlySet<unknown> = new Set(['TEXT_INPUT_NOT_FOCUSED', 'TEXT_INPUT_SYNTHESIS_UNAVAILABLE']);

export function canFallbackEnter(cause: unknown): boolean {
  return ENTER_FALLBACK_RUNNER_CODES.has(details(cause).runnerErrorCode);
}

export function isKeyboardStatusUnavailable(cause: unknown): boolean {
  if (!isAgentDeviceError(cause)) return false;
  const { runnerErrorCode, reason } = details(cause);
  return runnerErrorCode === 'OBSERVATION_UNAVAILABLE'
    || reason === 'observation-unavailable'
    || normalizeAgentDeviceError(cause).code === 'UNSUPPORTED_OPERATION';
}

export function isAppNotRunning(error: unknown): boolean {
  return error instanceof Error && details(error.cause).runnerErrorCode === 'APP_NOT_RUNNING';
}

const LIVE_HOLDER_REASONS: ReadonlySet<unknown> = new Set([undefined, 'DEVICE_CLAIM_LIVE_OWNER', 'WORKSPACE_SESSION_SCOPE_CONFLICT']);

const TRANSIENT_HOLDER = 'transient:';

export function deviceHolder(error: unknown): string | undefined {
  if (!(error instanceof Error) || !isAgentDeviceError(error.cause) || normalizeAgentDeviceError(error.cause).code !== 'DEVICE_IN_USE') return undefined;
  const { reason, owner, session } = details(error.cause);
  if (!LIVE_HOLDER_REASONS.has(reason)) return undefined;
  const holder = typeof owner === 'object' && owner !== null ? (owner as { session?: unknown }).session : session;
  return typeof holder === 'string' ? holder : undefined;
}

export function isShortLivedClaim(error: unknown): boolean {
  if (deviceHolder(error) === undefined || !(error instanceof Error)) return false;
  const { owner } = details(error.cause);
  const session = typeof owner === 'object' && owner !== null ? (owner as { session?: unknown }).session : undefined;
  return typeof session === 'string' && session.startsWith(TRANSIENT_HOLDER);
}

const UNREAD_REPLY_REASONS: ReadonlySet<string> = new Set(['daemon_response_read_failure', 'daemon_response_invalid']);

export function daemonRequestSent(error: unknown): boolean | undefined {
  if (!(error instanceof Error)) return undefined;
  const { daemonRequestSent: sent, reason, dispatched } = details(error.cause);
  if (typeof sent === 'boolean') return sent;
  return dispatched === 'unknown' || (typeof reason === 'string' && UNREAD_REPLY_REASONS.has(reason)) ? true : undefined;
}

export function dismissalRefused(error: unknown, signal: AbortSignal): boolean {
  if (error instanceof EngineError && (error.code === 'CANCELLED' || error.code === 'ACTION_MAY_HAVE_COMMITTED')) return false;
  if (signal.aborted && error instanceof EngineError && error.code === 'OPERATION_TIMEOUT') return false;
  const sent = daemonRequestSent(error);
  if (sent !== undefined) return !sent;
  if (error instanceof EngineError && error.code === 'ENGINE_FAILURE') {
    return details(error.cause).dispatched === 'no' || isDaemonUnavailable(error);
  }
  return true;
}

export function isNoActiveRecording(error: unknown): boolean {
  if (!(error instanceof Error) || !isAgentDeviceError(error.cause)) return false;
  const { code, message: text } = normalizeAgentDeviceError(error.cause);
  return code === 'INVALID_ARGS' && /\bno active recording\b/i.test(text);
}

function notInstalledCause(cause: unknown): boolean {
  return isAgentDeviceError(cause) && normalizeAgentDeviceError(cause).code === 'APP_NOT_INSTALLED';
}

export function isAppNotInstalled(error: unknown): error is Error {
  return error instanceof Error && notInstalledCause(error.cause);
}

export function appNotInstalled(error: unknown, app: string, where: string | undefined, operation = 'open'): unknown {
  if (!isAppNotInstalled(error)) return error;
  const location = where === undefined ? '' : ` (${where})`;
  return new ConfigurationError(
    'TEST_SETUP_FAILED',
    `${operation} ${app} failed: ${app} is not installed on the device${location}. Check the bundle id or package name. Install the build with app.install(path), or set the engine's app.appPath and call app.install().`,
    { cause: error.cause },
  );
}

export async function runCommand<T>(label: string, work: () => Promise<T>, signal: AbortSignal, where?: string): Promise<T> {
  try {
    return await raceAbort(work, signal, label);
  } catch (cause) {
    throw translateError(cause, label, where);
  }
}

const OUT_OF_BOUNDS_REASON = 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS';

function hundredths(value: number): number {
  return Math.round(value * 100) / 100;
}

function rectIn(value: unknown): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  return typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' ? { x, y, width, height } : undefined;
}

export async function refusedSwipePath(
  cause: unknown,
  operation: string,
  swipe: { readonly timed: boolean; readonly origin: 'test' | 'agent' },
  screen: () => Promise<ViewportSize>,
): Promise<unknown> {
  const { timed, origin } = swipe;
  const { reason, viewport, sample, coordinates } = details(cause);
  if (reason !== OUT_OF_BOUNDS_REASON) return cause;
  const checked = rectIn(viewport);
  const point = typeof sample === 'object' && sample !== null ? (sample as Record<string, unknown>).point : undefined;
  const at = typeof point === 'object' && point !== null ? (point as Record<string, unknown>) : {};
  const { x, y } = at;
  const inDp = typeof coordinates === 'object' && coordinates !== null && (coordinates as Record<string, unknown>).unit === 'dp';
  let text = withHint(cause, message(cause));

  if (checked !== undefined && typeof x === 'number' && typeof y === 'number') {
    const belowCut = !timed && x >= checked.x + 1 && x <= checked.x + checked.width && y > checked.y + checked.height;
    const size = belowCut ? await screen().catch(() => undefined) : undefined;
    const offset = checked.x === 0 && checked.y === 0 ? '' : ` at (${hundredths(checked.x)}, ${hundredths(checked.y)})`;
    const refused = inDp
      ? `Gesture point (${hundredths(x)}, ${hundredths(y)}) is outside the usable area of the ${hundredths(checked.width)}x${hundredths(checked.height)} dp viewport${offset}.`
      : message(cause);

    const sameWidth = (width: number): boolean => (inDp ? Math.abs(checked.width - width) < 1 : checked.width === width);

    if (size !== undefined && sameWidth(size.width) && checked.height < size.height && y <= size.height - 1) {
      text = `${refused} Hint: Nothing was sent. The open soft keyboard cuts the ${size.height}-${inDp ? 'dp' : 'point'} screen to that viewport for a swipe with no duration; ${origin === 'agent' ? 'dismiss the keyboard first, or end the swipe above it' : 'pass duration to send the path as given, across the keyboard'}.`;
    } else if (inDp) {
      text = `${refused} Hint: Nothing was sent. ${origin === 'agent' ? 'Choose a point farther inside the screenshot, away from its edges.' : 'Use the density-independent pixels (dp) the screen reports, not screenshot pixels, and move the gesture away from the edge.'}`;
    }
  }

  return new EngineError('NOT_ACTIONABLE', `${operation} failed: ${text}`, { retryable: false, cause });
}

export function afterCover(failure: Error, cover: Error): Error {
  if (!(failure instanceof EngineError)) return failure;
  const stop = /[.!?]$/.test(failure.message) ? '' : '.';
  return new EngineError(failure.code, `${failure.message}${stop} Earlier tries were refused: ${cover.message}`, { retryable: failure.retryable, cause: failure });
}

export function staleOr(cause: unknown, operation: string, where?: string): Error {
  if (isClassified(cause)) return cause;
  const { reason, dispatched } = details(cause);
  if ((typeof reason === 'string' && STALE_REF_REASONS.has(reason)) ||
      (reason === 'target_still_moving' && dispatched === 'no')) {
    return new EngineError('NODE_STALE', `${operation}: ${message(cause)}`, { retryable: true, cause });
  }
  if (typeof reason === 'string' && NOT_ACTIONABLE_REASONS.has(reason) && dispatched === 'no') {
    const hint = NOT_ACTIONABLE_REASONS.get(reason);
    const text = hint === undefined ? withHint(cause, message(cause)) : `${message(cause)} Hint: ${hint}`;
    return new EngineError('NOT_ACTIONABLE', `${operation} failed: ${text}`, { retryable: false, cause });
  }
  return translateError(cause, operation, where);
}
