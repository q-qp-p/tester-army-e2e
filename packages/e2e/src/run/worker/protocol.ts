import type { ResolvedTestOptions } from '../../collect/select.ts';
import type { SkipInfo, TestIdentity } from '../records.ts';
import type { CliOverrides, ResolvedTarget } from '../../config/project.ts';
import type { AiTraceSnapshot } from '@e2e-dev/otel';
import type { DebugSnapshot } from '@e2e-dev/core/lib/internal/debug';
import type { SerializedError } from '@e2e-dev/core/lib/internal/errors';
import type { AttemptRecord, ResultRecord, RunError, SerialAttemptRecord, SerialGroupRecord, SerialMemberRecord, WireResultRecord } from '../records.ts';
import type { SerialAttemptStart } from '../serial.ts';
import type { McpToolResult } from '../../session-tools/tools.ts';
import type { SessionGateway } from '../../session-tools/surface.ts';
import type { HeldTestOpening, HeldTestToolDetail } from '../step-attachment-wire.ts';
import type { StepHold } from '../step-hold.ts';
import type { StepProgress } from '../records.ts';
import type { HostAllocation, HostAvailability } from '@e2e-dev/core/lib/run/reservations';
import type { ServiceReply, ServiceWire } from '../services.ts';

export interface WirePair {
  readonly test: TestIdentity;
  readonly agent: string;
  readonly repeat: number;
  readonly options: ResolvedTestOptions;
}

export interface WorkerBootstrapMessage {
  readonly type: 'bootstrap';
  readonly bootstrap: WorkerBootstrap;
}

export type ChildProcessInbound = WorkerBootstrapMessage | ServiceReplyMessage | MainToWorker
  | { readonly type: 'host-ready'; readonly id: number; readonly held: HostAvailability };

export type ChildProcessOutbound = ServiceCallMessage | WorkerToMain
  | { readonly type: 'reserve-host'; readonly id: number; readonly engine: string; readonly target: string }
  | { readonly type: 'commit-host'; readonly id: number; readonly allocation: HostAllocation | 'abandoned' }
  | { readonly type: 'release-host'; readonly id: number };

export interface WorkerBootstrap {
  readonly configPath: string;
  readonly projectRoot: string;
  readonly configDigest: string;
  readonly cli: CliOverrides;
  readonly targetName: string;
  readonly workerSlot: number;
  readonly resource?: unknown;
  readonly runId: string;
  readonly output: string;
  readonly rerunDir: string | undefined;
  readonly headed: boolean;
  readonly sessionKeyBase64: string;
  readonly debug: boolean;
  readonly aiTrace: boolean;
  readonly holdSteps: boolean;
  readonly streamProgress?: boolean;
  readonly services: Readonly<Record<string, ServiceWire>>;
}

export interface RunUnitMessage {
  readonly type: 'run-unit';
  readonly unitId: string;
  readonly kind: 'setup' | 'file';
  readonly file: string;
  readonly absolutePath: string;
  readonly pairs: readonly WirePair[];
  readonly split?: true;
  readonly answersFailures?: true;
}

export interface InterruptMessage {
  readonly type: 'interrupt';
  readonly skip?: SkipInfo;
}

export interface ShutdownMessage {
  readonly type: 'shutdown';
  readonly preserveResources?: true;
}

export interface TerminateMessage {
  readonly type: 'terminate';
}

export interface PingMessage {
  readonly type: 'ping';
}

export interface ContinueMessage {
  readonly type: 'continue';
}

export interface StepReleaseMessage {
  readonly type: 'step-release';
  readonly holdId: string;
  readonly error?: SerializedError;
}

export type HoldRequestMessage = {
  readonly type: 'screen-request' | 'logs-request';
  readonly holdId: string;
  readonly requestId: string;
};

export type StepAttachmentRequest =
  | {
      readonly kind: 'attach';
      readonly holdId: string;
      readonly attachId: string;
      readonly sessionId: string;
      readonly gateway: SessionGateway;
    }
  | { readonly kind: 'detail'; readonly attachmentId: string; readonly name: string }
  | {
      readonly kind: 'call';
      readonly attachmentId: string;
      readonly name: string;
      readonly args: Record<string, unknown>;
    }
  | { readonly kind: 'detach'; readonly attachmentId: string };

type StepAttachmentRequestMessage = {
  readonly type: 'step-attachment-request';
  readonly requestId: string;
  readonly request: StepAttachmentRequest;
};

type StepAttachmentCancelMessage = {
  readonly type: 'step-attachment-cancel';
  readonly requestId: string;
};

type ServiceReplyMessage = {
  readonly type: 'service-reply';
  readonly requestId: string;
  readonly reply: ServiceReply;
};

export type MainToWorker =
  | RunUnitMessage
  | InterruptMessage
  | ShutdownMessage
  | TerminateMessage
  | PingMessage
  | StepReleaseMessage
  | HoldRequestMessage
  | StepAttachmentRequestMessage
  | StepAttachmentCancelMessage
  | ContinueMessage;

export interface ReadyMessage {
  readonly type: 'ready';
}

export interface PairStart {
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly title: string;
  readonly file: string;
  readonly serialId: string | undefined;
}

export interface PairStartMessage extends PairStart {
  readonly type: 'pair-start';
}

export interface ProgressMessage {
  readonly type: 'progress';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly progress: StepProgress;
}

export interface OutputMessage {
  readonly type: 'output';
  readonly pair: { readonly testId: string; readonly agent: string; readonly repeat: number } | undefined;
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
}

export interface NoticeMessage {
  readonly type: 'notice';
  readonly message: string;
  readonly perTarget?: true;
}

export interface AttemptDeadlineMessage {
  readonly type: 'attempt-deadline';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly attempt: number;
  readonly attemptId: string;
  readonly startedAt: string;
  readonly timeoutMs: number;
  readonly remainingMs?: number;
  readonly graceMs: number;
}

export interface AttemptEndMessage {
  readonly type: 'attempt-end';
}

export interface PongMessage {
  readonly type: 'pong';
}

export interface StepHoldMessage {
  readonly type: 'step-hold';
  readonly holdId: string;
  readonly attemptId: string;
  readonly step: StepHold;
  readonly attachmentLabels: Pick<StepHold, 'title' | 'target'>;
}

export interface ScreenReplyMessage {
  readonly type: 'screen-reply';
  readonly requestId: string;
  readonly screen?: string;
}

type LogsReplyMessage = {
  readonly type: 'logs-reply';
  readonly requestId: string;
  readonly logs?: readonly string[];
};

export type StepAttachmentResponse =
  | { readonly kind: 'attach'; readonly opening: HeldTestOpening }
  | ({ readonly kind: 'detail' } & HeldTestToolDetail)
  | { readonly kind: 'call'; readonly tool: string; readonly result: McpToolResult; readonly errorCode: string | undefined; readonly errorCategory?: SerializedError['category'] | undefined }
  | { readonly kind: 'detach'; readonly recording?: string }
  | { readonly kind: 'error'; readonly error: Pick<SerializedError, 'category' | 'code' | 'message'> };

type StepAttachmentReplyMessage = {
  readonly type: 'step-attachment-reply';
  readonly requestId: string;
  readonly response: StepAttachmentResponse;
};

type ServiceCallMessage = {
  readonly type: 'service-call';
  readonly requestId: string;
  readonly target: string;
  readonly call: number;
  readonly args: string;
};

export interface StepCancelMessage {
  readonly type: 'step-cancel';
  readonly holdId: string;
}

export type ResultMessage =
  | { readonly type: 'result'; readonly result: WireResultRecord; readonly attemptCount?: undefined }
  | {
    readonly type: 'result';
    readonly result: Omit<WireResultRecord, 'attempts'> & { readonly attempts?: undefined };
    readonly attemptCount: number;
  };

export interface SerialGroupMessage {
  readonly type: 'serial-group';
  readonly group: SerialGroupRecord;
}

export interface AttemptStartMessage {
  readonly type: 'attempt-start';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly index: number;
}

export interface AttemptMessage {
  readonly type: 'attempt';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly attempt: AttemptRecord;
}

export interface SerialMemberMessage {
  readonly type: 'serial-member';
  readonly groupId: string;
  readonly attempt: SerialAttemptStart;
  readonly member: SerialMemberRecord;
}

export interface SerialAttemptMessage {
  readonly type: 'serial-attempt';
  readonly groupId: string;
  readonly attempt: SerialAttemptRecord;
}

export interface UnitDoneMessage {
  readonly type: 'unit-done';
  readonly unitId: string;
  readonly runErrors: readonly RunError[];
  readonly debug?: DebugSnapshot;
  readonly aiTrace?: AiTraceSnapshot;
}

export interface CleanupErrorMessage {
  readonly type: 'cleanup-error';
  readonly runError: RunError;
}

export interface ShutdownDoneMessage {
  readonly type: 'shutdown-done';
  readonly runErrors: readonly RunError[];
  readonly debug?: DebugSnapshot;
  readonly aiTrace?: AiTraceSnapshot;
}

export interface FatalMessage {
  readonly type: 'fatal';
  readonly error: SerializedError;
}

export interface RunAbortMessage {
  readonly type: 'run-abort';
  readonly error: SerializedError;
}

export type WorkerToMain =
  | ReadyMessage
  | PairStartMessage
  | ProgressMessage
  | AttemptDeadlineMessage
  | AttemptEndMessage
  | PongMessage
  | StepHoldMessage
  | StepCancelMessage
  | ScreenReplyMessage
  | LogsReplyMessage
  | StepAttachmentReplyMessage
  | OutputMessage
  | NoticeMessage
  | ResultMessage
  | SerialGroupMessage
  | AttemptStartMessage
  | AttemptMessage
  | SerialMemberMessage
  | SerialAttemptMessage
  | UnitDoneMessage
  | CleanupErrorMessage
  | ShutdownDoneMessage
  | FatalMessage
  | RunAbortMessage;

export function decodeResult(
  wire: ResultMessage['result'],
  target: ResolvedTarget,
  deliveredAttempts?: readonly AttemptRecord[],
): ResultRecord {
  return { ...wire, attempts: wire.attempts ?? [...(deliveredAttempts ?? [])], target };
}
