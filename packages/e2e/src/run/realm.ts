import type { ActiveConfigContext } from '../config/config-identity.ts';
import { collectFile, inLoadOf } from '../collect/collect-file.ts';
import { PollScope, runInPollScope } from '../expect/poll-scope.ts';
import {
  classifyError,
  E2EError,
  serializeError,
  TestTimeoutError,
  type SerializedError,
} from '@e2e-dev/core/lib/internal/errors';
import { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { AttemptTimeout } from './attempt-timeout.ts';
import { deriveTestIds, type CollectedFile, type CollectedTest } from '../collect/collect.ts';
import {
  groupTitles,
  hooksFor,
  scopeChain,
  type CollectionSecrets,
  type ModuleRegistration,
  type RegisteredHook,
  type RegisteredTest,
  type Scope,
  type SuiteHook,
  type TestHook,
} from '../collect/registry.ts';
import type { TestTargetPair } from '../collect/select.ts';
import type { RunError } from './records.ts';

export type FileRef = Pick<CollectedFile, 'file' | 'absolutePath'>;

export interface Realm {
  file: string;
  registration: ModuleRegistration;
  testsById: ReadonlyMap<string, RegisteredTest>;
  entered: Map<Scope, { failed: SerializedError | undefined }>;
}

export function findRegistered(realm: Realm, test: Pick<CollectedTest, 'id'>): RegisteredTest | undefined {
  return realm.testsById.get(test.id);
}

export async function runHook(
  label: string,
  run: () => void | Promise<void>,
  timeout: number | AttemptTimeout,
  onTimeout?: () => void,
): Promise<void> {
  const polls = new PollScope(`the ${label}`);
  const work = runInPollScope(polls, () => Promise.resolve().then(run));
  const timedOut = (): Error => {
    onTimeout?.();
    return new TestTimeoutError(`${label} timed out`);
  };
  try {
    await (typeof timeout === 'number' ? withTimeout(work, timeout, timedOut) : timeout.race(work, timedOut));
  } catch (cause) {
    polls.close();
    await polls.settle();
    throw cause;
  }
  const notAwaited = polls.close();
  await polls.settle();
  if (notAwaited !== undefined) throw notAwaited;
}

export interface SuiteHookRunner {
  run(hook: SuiteHook, timeoutMs: number): Promise<void>;
}

export interface RealmManagerOptions {
  readonly targetName: string;
  readonly suiteHooks: SuiteHookRunner;
  readonly timeout: number;
  readonly cleanupTimeout: number;
  readonly runErrors: RunError[];
  readonly secrets: CollectionSecrets;
  readonly activeConfig?: ActiveConfigContext | undefined;
  readonly debug?: DebugTrace;
}

export class RealmManager {
  private realmCounter = 0;
  private readonly debug: DebugTrace;
  private readonly reusable = new Map<string, ModuleRegistration>();

  constructor(private readonly options: RealmManagerOptions) {
    this.debug = options.debug ?? new DebugTrace(false);
  }

  async create(file: FileRef): Promise<Realm> {
    this.realmCounter += 1;
    const registration = await this.debug.time('realm.import', () =>
      collectFile(file.absolutePath, `${this.options.targetName}-${this.realmCounter}`, this.options.secrets, undefined, this.options.activeConfig),
    );
    return this.adopt(registration, file);
  }

  adopt(registration: ModuleRegistration, file: FileRef): Realm {
    const ids = deriveTestIds(file.file, registration.tests);
    const testsById = new Map<string, RegisteredTest>();
    for (let index = 0; index < registration.tests.length; index += 1) {
      testsById.set(ids[index]!, registration.tests[index]!);
    }
    return { file: file.file, registration, testsById, entered: new Map() };
  }

  takeReusable(file: string): ModuleRegistration | undefined {
    const registration = this.reusable.get(file);
    this.reusable.delete(file);
    return registration;
  }

  keep(realm: Realm): void {
    this.reusable.set(realm.file, realm.registration);
  }

  hooksFor(realm: Realm, test: RegisteredTest, kind: TestHook['kind']): TestHook[] {
    const ordered = hooksFor(realm.registration, test).filter((hook): hook is TestHook => hook.kind === kind);
    return kind === 'beforeEach' ? ordered : ordered.toReversed();
  }

  async enterScopes(realm: Realm, test: RegisteredTest): Promise<SerializedError | undefined> {
    return this.inRealm(realm, async (hooks) => {
      for (const scope of scopeChain(test)) {
        const entered = realm.entered.get(scope);
        if (entered !== undefined) {
          if (entered.failed !== undefined) return entered.failed;
          continue;
        }
        let failed: SerializedError | undefined;
        for (const hook of this.scopeHooks<SuiteHook>(realm, scope, 'beforeAll')) {
          try {
            await hooks.run(hook, this.options.timeout);
          } catch (cause) {
            failed = this.hookFailed(realm, scope, 'beforeAll', cause);
            break;
          }
        }
        realm.entered.set(scope, { failed });
        if (failed !== undefined) return failed;
      }
      return undefined;
    });
  }

  async leaveFinished(
    realm: Realm,
    remaining: readonly TestTargetPair[],
  ): Promise<SerializedError | undefined> {
    const needed = new Set<Scope>();
    for (const pair of remaining) {
      const registered = findRegistered(realm, pair.test);
      if (registered !== undefined) for (const scope of scopeChain(registered)) needed.add(scope);
    }
    return this.inRealm(realm, async (hooks) => {
      let failure: SerializedError | undefined;
      for (const scope of [...realm.entered.keys()].toReversed()) {
        if (needed.has(scope)) continue;
        realm.entered.delete(scope);
        for (const hook of this.scopeHooks<SuiteHook>(realm, scope, 'afterAll').toReversed()) {
          try {
            await hooks.run(hook, this.options.cleanupTimeout);
          } catch (cause) {
            const failed = this.hookFailed(realm, scope, 'afterAll', cause);
            failure ??= failed;
          }
        }
      }
      return failure;
    });
  }

  leave(realm: Realm): Promise<SerializedError | undefined> {
    return this.leaveFinished(realm, []);
  }

  private async inRealm<T>(realm: Realm, work: (hooks: SuiteHookRunner) => Promise<T>): Promise<T> {
    return inLoadOf(realm.registration, () => work(this.options.suiteHooks));
  }

  private hookFailed(realm: Realm, scope: Scope, phase: 'beforeAll' | 'afterAll', cause: unknown): SerializedError {
    const failed = serializeError(
      new E2EError('test', 'HOOK_FAILED', `${phase} failed: ${classifyError(cause).message}`, { cause }),
      {
        phase,
        scopeId: scopeId(scope),
        scope: { file: realm.file, targetId: this.options.targetName, titlePath: scope === undefined ? [] : groupTitles(scope) },
      },
    );
    this.options.runErrors.push({ error: failed });
    return failed;
  }

  private scopeHooks<Hook extends RegisteredHook>(
    realm: Realm,
    scope: Scope,
    kind: Hook['kind'],
  ): Hook[] {
    return realm.registration.hooks.filter(
      (hook): hook is Hook => hook.kind === kind && hook.group === scope,
    );
  }

}

function scopeId(scope: Scope): string {
  return scope === undefined ? 'file' : groupTitles(scope).join(' \u203a ');
}
