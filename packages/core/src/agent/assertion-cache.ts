import { assertionHolds, readChecks, resultText, type ReplayCheck } from '../cache/checks.ts';
import { recordedProvenance } from '../cache/recorder.ts';
import { resultLocator } from '../cache/relocate.ts';
import { readRecording } from '../cache/store.ts';
import { sha256Hex } from '../internal/ids.ts';
import { bound } from '../internal/text.ts';
import type { JsonValue, VisionMode } from '../types.ts';
import { withAbort, withTimeout } from '../internal/time.ts';
import { AgentError } from './error.ts';
import type { AgentContext, Invocation } from './invocation.ts';
import type { AgentObservation, SemanticAgentObservation } from './observation.ts';
import type { JudgmentResponse } from './protocol.ts';
import { MAX_CACHE_DETAIL_CHARS } from './step-cache.ts';

function evidenceDigest(screen: SemanticAgentObservation): string {
  const text = screen.text.replace(/^( *)#\S+/gmu, '$1#');
  return sha256Hex(JSON.stringify([screen.judgedLocation?.text, screen.viewport.width, screen.viewport.height, text]));
}

function resolveChecks(screen: SemanticAgentObservation, picks: NonNullable<JudgmentResponse['verify']>): readonly ReplayCheck[] | undefined {
  return readChecks(picks.map(({ node: id, check }) => {
    const node = screen.nodes.get(id.replace(/^#/u, ''));
    if (!node || node.states?.hidden || node.states?.secure) return undefined;
    const locator = resultLocator(node, check, screen.nodes, screen.parents);
    return locator && { ...locator, check, ...(check === 'exact' ? { expected: resultText(node) } : {}) };
  }));
}

function mismatchDetail(edited: boolean, differs: boolean): string | undefined {
  if (edited) return 'The edited assertion recording no longer matches. Fix or delete it to record again.';
  if (differs) return 'The screen differs from the recorded one, so the assertion requires a model. Delete the recording to record it again.';
  return undefined;
}

export async function judgeAssertion(
  runtime: AgentContext,
  invocation: Invocation,
  screen: AgentObservation,
  request: { instruction: string; params: Readonly<Record<string, JsonValue>> | undefined; vision: VisionMode; hasUniqueParams: boolean },
  judge: (record: boolean) => Promise<JudgmentResponse>,
): Promise<JudgmentResponse> {
  const cache = runtime.cache;
  const { instruction, params, vision } = request;
  if (!cache || vision || request.hasUniqueParams || screen.kind !== 'semantic') return judge(false);
  if (screen.truncated || screen.pixels) return judge(false);
  const { name, agentContext } = invocation.agent;
  const prompt = runtime.redact(instruction);
  if (prompt !== instruction || (agentContext && runtime.redact(agentContext) !== agentContext)) return judge(false);
  const claim = cache.claimKey('assert', prompt, params, { name, context: agentContext });
  const { keyHash } = claim;
  const assertionDigest = evidenceDigest(screen);
  const nodes = [...screen.nodes.values()];
  invocation.checkDeadline();
  const timeout = new Error('assertion recording lookup timed out');
  const shouldRead = cache.replayEligible || cache.mode === 'read-write';
  const read = shouldRead ? await withTimeout(
    withAbort(() => readRecording(cache.store, keyHash), runtime.engine.signal, () => new AgentError('CANCELLED', 'agent.assert was cancelled')),
    Math.min(1_000, invocation.deadline.remaining() / 2),
    () => timeout,
  ).catch((cause: unknown) => {
    if (cause !== timeout) throw cause;
    return undefined;
  }) : undefined;
  if (shouldRead && !read) return judge(false);
  invocation.checkDeadline();
  const saved = read?.status === 'hit' ? read.entry.payload : undefined;
  const details = { entry: keyHash, replayedActions: 0, totalActions: 0 };
  if (cache.replayEligible && saved?.assertionDigest === assertionDigest && assertionHolds(saved.verify, nodes)) {
    invocation.checkDeadline();
    runtime.steps.attachAgentDetails({ cache: { ...details, mode: 'self-finalized' } });
    return { protocolVersion: 'agent-judgment-2', verdict: 'holds', explanation: 'Verified the recorded assertion on the current screen.' };
  }
  const retried = !cache.replayEligible;
  const missed = (reason: 'retry' | 'end-mismatch' | 'invalid-entry' | 'no-entry', detail?: string): void => {
    runtime.steps.attachAgentDetails({ cache: { ...details, mode: 'missed', reason, ...(detail === undefined ? {} : { detail }) } });
  };
  if (retried) missed('retry');
  if (read?.status === 'invalid') {
    const fix = read.edited ? 'Fix or delete the edited assertion recording to record again. ' : '';
    if (!retried) missed('invalid-entry', bound(runtime.redact(`${fix}${read.reason}`), MAX_CACHE_DETAIL_CHARS));
    if (read.edited) return judge(false);
  }
  if (saved) {
    const edited = read?.status === 'hit' && read.edited === true;
    const differs = saved.assertionDigest !== assertionDigest;
    if (!retried) missed('end-mismatch', mismatchDetail(edited, differs));
    if (edited || differs) return judge(false);
  }
  if (cache.mode !== 'read-write') return judge(false);

  const judgment = await judge(true);
  if (judgment.verdict !== 'holds') return judgment;
  const step = runtime.steps.trackCompletion();
  if (!step) return judgment;
  const verify = judgment.verify?.length ? resolveChecks(screen, judgment.verify) : undefined;
  const usable = verify !== undefined && assertionHolds(verify, nodes)
    && !verify.some((check) => Object.values({ ...check }).some((value) => runtime.redact(value) !== value));
  if (read?.status === 'miss') missed(retried ? 'retry' : 'no-entry', usable ? undefined : 'The judge returned no valid replay checks.');
  if (!usable) {
    cache.staged.push({ kind: 'decided', outcome: saved ? 'kept' : 'no-change', keyHash, step });
    return judgment;
  }
  cache.staged.push({
    kind: 'write', step, keyHash, prompt: () => runtime.redact(instruction), redact: runtime.redact,
    trace: {
      actions: [], assertionDigest, verify, summary: 'Verify the assertion on the current screen',
      executor: { name: 'agent.assert' },
      recordedFor: recordedProvenance(claim.step, runtime.redact),
      keyedBy: claim.context,
    },
  });
  return judgment;
}
