import { realmSlot } from '../internal/realm-slot.ts';
import type { AppLogRecord } from '../run/steps.ts';
import { AgentError } from './error.ts';
import type { AgentContext } from './invocation.ts';

export interface AgentAppLogSnapshot {
  readonly attemptId: string;
  readonly records: readonly AppLogRecord[];
  readonly full: boolean;
  readonly supported: boolean;
}

export type AgentAppLogReader = () => AgentAppLogSnapshot;

export const appLogReaders = realmSlot<AgentAppLogReader>('e2e.app-log-reader.v1');

export function createAgentAppLogReader(runtime: Pick<AgentContext, 'attempt' | 'steps' | 'engine'>): AgentAppLogReader {
  return () => {
    const { attempt, steps } = runtime;
    if (attempt.signal.aborted) throw new AgentError('POLICY_DENIED', 'the app log is unavailable after the attempt ended');
    const { session } = runtime.engine;
    return {
      attemptId: attempt.attemptId,
      records: steps.appLog({ excludeTraceOnly: true }),
      full: steps.appLogFull(),
      supported: session.reportsLogs || session.reportsErrors,
    };
  };
}
