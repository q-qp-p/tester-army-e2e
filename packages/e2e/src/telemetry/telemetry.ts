import { randomBytes } from 'node:crypto';
import picocolors from 'picocolors';
import { DOCS_URL } from '../cli/docs-url.ts';
import { envFlag } from '@e2e-dev/core/lib/internal/env';
import { timestamp } from '@e2e-dev/core/lib/internal/ids';
import { onConfigLoaded } from '../config/loaded-listeners.ts';
import { collectEnvironment, statedIdentity } from './environment.ts';
import { cliSessionEvent, type TelemetryEvent } from './session-event.ts';
import { postBatch, type PostHogEvent } from './posthog.ts';
import { anonymousProjectId, ciProjectId, type ProjectIdentity } from './project.ts';
import { dispatchBatch } from './sender.ts';
import { preferencesPath, TelemetryStore, telemetryConfigDir } from './store.ts';

export const NOTICE_VERSION = 4;
const DEFAULT_FLUSH_MS = 2_000;

export type TelemetryDisabledBy = 'E2E_TELEMETRY_DISABLED' | 'DO_NOT_TRACK' | 'checkout' | 'config' | 'preference' | 'store';

export interface TelemetryOptions {
  readonly version: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly checkout?: boolean;
  readonly cwd?: string;
  readonly configDir?: string;
  readonly fetch?: typeof fetch;
  readonly write?: (text: string) => void;
  readonly projectId?: typeof anonymousProjectId;
  readonly endpoint?: string;
}

function noticeText(): string {
  return [
    `${picocolors.bold('e2e collects anonymous usage telemetry')} to improve the framework: the command, the versions, the OS, and summaries of runs and MCP sessions. Never test names, app data, or credentials.`,
    `Opt out with ${picocolors.cyan('e2e telemetry disable')} or ${picocolors.cyan('E2E_TELEMETRY_DISABLED=1')}. What is sent: ${picocolors.underline(`${DOCS_URL}/telemetry`)}`,
    '',
    '',
  ].join('\n');
}

function aborted(signal: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
}

export class Telemetry {
  readonly sessionId = randomBytes(16).toString('hex');

  private readonly version: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly configDir: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly write: (text: string) => void;
  private readonly projectId: typeof anonymousProjectId | undefined;
  private readonly endpoint: string | undefined;
  private readonly checkout: boolean;
  private configDisabled = false;
  private readonly statedId: string | undefined;
  private opened: { readonly store: TelemetryStore | undefined } | undefined;
  private readonly queue: TelemetryEvent[] = [];
  private project: Promise<ProjectIdentity | undefined> | undefined;
  private readonly startedAt = Date.now();
  private command: { readonly name: string; readonly flags: readonly string[] } | undefined;
  private failure: string | undefined;
  private exitCode: number | undefined;
  private readonly sending = new Set<Promise<void>>();
  private noticeDue = false;

  constructor(options: TelemetryOptions) {
    this.version = options.version;
    this.env = options.env ?? process.env;
    this.cwd = options.cwd ?? process.cwd();
    this.configDir = options.configDir ?? telemetryConfigDir(this.env);
    this.fetchImpl = options.fetch;
    const stderr = process.stderr.write.bind(process.stderr);
    this.write = options.write ?? ((text) => void stderr(text));
    this.projectId = options.projectId;
    this.endpoint = options.endpoint;
    this.checkout = options.checkout ?? false;
    this.statedId = statedIdentity(this.env);
  }

  private store(): TelemetryStore | undefined {
    this.opened ??= { store: TelemetryStore.open(this.configDir) };
    return this.opened.store;
  }

  get disabledBy(): TelemetryDisabledBy | undefined {
    if (envFlag(this.env, 'E2E_TELEMETRY_DISABLED')) return 'E2E_TELEMETRY_DISABLED';
    if (envFlag(this.env, 'DO_NOT_TRACK')) return 'DO_NOT_TRACK';
    if (this.checkout) return 'checkout';
    if (this.configDisabled) return 'config';
    if (this.statedId !== undefined) return undefined;
    const store: TelemetryStore | undefined = this.store();
    if (store === undefined) return 'store';
    return store.enabled ? undefined : 'preference';
  }

  applyConfig(config: { readonly telemetry: boolean } | undefined): void {
    if (config === undefined) return;
    if (config.telemetry) this.printNotice();
    else this.configDisabled = true;
  }

  followConfigs(): () => void {
    return onConfigLoaded((config) => this.applyConfig({ telemetry: config.telemetry !== false }));
  }

  get enabled(): boolean {
    return this.disabledBy === undefined;
  }

  get distinctId(): string | undefined {
    if (!this.enabled) return undefined;
    return this.statedId ?? this.store()?.anonymousId;
  }

  get debug(): boolean {
    return envFlag(this.env, 'E2E_TELEMETRY_DEBUG');
  }

  get preferencesPath(): string {
    return preferencesPath(this.configDir);
  }

  setEnabled(value: boolean): string | undefined {
    const store: TelemetryStore | undefined = this.store();
    if (store === undefined) return undefined;
    return store.saveEnabled(value) ? store.path : undefined;
  }

  notice(): void {
    this.noticeDue = true;
  }

  private printNotice(): void {
    if (!this.noticeDue) return;
    this.noticeDue = false;
    if (this.statedId !== undefined) return;
    const store: TelemetryStore | undefined = this.store();
    if (store === undefined) return;
    store.reload();
    if (!this.enabled || store.wasNotified(NOTICE_VERSION)) return;
    store.markNotified(NOTICE_VERSION, timestamp());
    this.write(noticeText());
  }

  session(command: string, flags: readonly string[] = []): void {
    if (!this.enabled) return;
    this.command = { name: command, flags };
  }

  discardSession(): void {
    this.command = undefined;
  }

  failSession(code: string): void {
    this.failure ??= code;
  }

  endSession(exitCode: number): void {
    this.exitCode = exitCode;
  }

  record(event: TelemetryEvent): void {
    if (!this.enabled) return;
    this.queue.push(event);
  }

  private lookUpProject(): Promise<ProjectIdentity | undefined> {
    const resolve = this.projectId ?? anonymousProjectId;
    this.project ??= resolve(this.cwd, this.env);
    return this.project;
  }

  private sessionEvent(): TelemetryEvent[] {
    if (this.command === undefined) return [];
    const ended =
      this.exitCode === undefined
        ? undefined
        : { exitCode: this.exitCode, errorCode: this.failure, elapsedMs: Date.now() - this.startedAt };
    return [cliSessionEvent(this.command.name, this.command.flags, ended)];
  }

  async flush(maxWaitMs: number = DEFAULT_FLUSH_MS): Promise<void> {
    const events = [...this.sessionEvent(), ...this.queue.splice(0)];
    this.command = undefined;
    await Promise.all([this.send(events, maxWaitMs), ...this.sending]);
  }

  sendQueued(maxWaitMs: number = DEFAULT_FLUSH_MS): Promise<void> {
    const sending = this.send(this.queue.splice(0), maxWaitMs).finally(() => this.sending.delete(sending));
    this.sending.add(sending);
    return sending;
  }

  private buildItems(
    events: readonly TelemetryEvent[],
    store: TelemetryStore | undefined,
    distinctId: string,
    project: ProjectIdentity | undefined,
  ): PostHogEvent[] {
    const environment = collectEnvironment({ env: this.env, cwd: this.cwd, version: this.version });
    return events.map((event) => ({
      event: event.name,
      timestamp: event.at ?? timestamp(),
      properties: {
        ...environment,
        first_run: store?.fresh ?? null,
        days_since_first_run: store?.ageDays() ?? null,
        ...event.properties,
        distinct_id: distinctId,
        project_id: project?.id ?? null,
        project_id_source: project?.source ?? null,
        session_id: this.sessionId,
        $lib: 'e2e',
        $lib_version: this.version,
        $process_person_profile: false,
        $geoip_disable: true,
      },
    }));
  }

  private async send(events: readonly TelemetryEvent[], maxWaitMs: number): Promise<void> {
    if (events.length === 0) return;
    const store: TelemetryStore | undefined = this.statedId === undefined ? this.store() : undefined;
    store?.reload();
    const distinctId = this.distinctId;
    if (distinctId === undefined) return;
    this.printNotice();
    if (!this.debug && this.fetchImpl === undefined && this.projectId === undefined) {
      if (!this.enabled) return;
      const fallbackProject = ciProjectId(this.env);
      dispatchBatch({
        events: this.buildItems(events, store, distinctId, undefined),
        cwd: this.cwd,
        ...(fallbackProject === undefined ? {} : { fallbackProject }),
        ...(this.endpoint === undefined ? {} : { endpoint: this.endpoint }),
      });
      return;
    }
    const deadline = AbortSignal.timeout(maxWaitMs);
    const project = await Promise.race([this.lookUpProject(), aborted(deadline)]);
    if (!this.enabled) return;
    const items = this.buildItems(events, store, distinctId, project);
    if (this.debug) {
      for (const item of items) this.write(`[telemetry] ${JSON.stringify(item)}\n`);
      return;
    }
    await postBatch(items, {
      signal: deadline,
      fetch: this.fetchImpl ?? fetch,
      ...(this.endpoint === undefined ? {} : { endpoint: this.endpoint }),
    });
  }
}
