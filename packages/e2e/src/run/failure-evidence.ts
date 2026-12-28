import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { formatNode, prepareObservation, type AgentObservation, type RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { ResolvedConfig } from '../config/project.ts';
import { diagnosticCall, type EngineCall, type TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { isE2EError, truncateUtf8, type E2EError } from '@e2e-dev/core/lib/internal/errors';
import type { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { isTypoOf } from '@e2e-dev/core/lib/internal/suggest';
import { Deadline, withAbort } from '@e2e-dev/core/lib/internal/time';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import type { FailureEvidence } from './records.ts';

const EVIDENCE_TIMEOUT_MS = 5_000;
const MAX_CANDIDATES = 5;
const MAX_CANDIDATE_BYTES = 1024;
const MAX_NEAR_WORD_LENGTH = 24;
const MAX_URL_BYTES = 2048;
const SCREEN_FILE = 'screen-at-failure.txt';

export interface FailureEvidenceOptions {
  readonly session: TargetSession;
  readonly error: E2EError;
  readonly ownStep: boolean;
  readonly ledger: SecretLedger;
  readonly config: ResolvedConfig;
  readonly artifacts: ArtifactSink;
  readonly operation: (signal: AbortSignal, timeoutMs: number) => EngineCall;
  readonly interrupt: AbortSignal;
}

export async function captureFailureEvidence(options: FailureEvidenceOptions): Promise<FailureEvidence | undefined> {
  const evidence: FailureEvidence = {};
  const deadline = new Deadline(EVIDENCE_TIMEOUT_MS);
  const timeout = AbortSignal.timeout(EVIDENCE_TIMEOUT_MS);
  const signal = AbortSignal.any([options.interrupt, timeout]);
  if (signal.aborted) return finish(evidence);
  const { screenshot } = options.session.artifacts;
  const canCapture = screenshot !== undefined;
  const { redact } = options.ledger;
  const appOrigin = options.session.baseUrl?.origin;

  const exhausted = () => new Error('failure evidence ran out of budget');

  let observation: AgentObservation | undefined;
  if (options.session.hasObserve) {
    try {
      const budget = canCapture ? EVIDENCE_TIMEOUT_MS / 2 : EVIDENCE_TIMEOUT_MS;
      const read = canCapture ? AbortSignal.any([signal, AbortSignal.timeout(budget)]) : signal;
      const operation = diagnosticCall(options.operation(read, budget));
      const raw = await withAbort(() => options.session.observe(operation), read, exhausted);
      observation = prepareObservation(raw, {
        redact,
        maxBytes: options.config.limits.maxObservationBytes,
        appOrigin,
      });
    } catch (cause) {
      if (isE2EError(cause) && cause.code === 'POLICY_DENIED') return finish(evidence);
    }
  }

  if (observation?.location !== undefined) evidence.url = truncateUtf8(observation.location, MAX_URL_BYTES);

  if (observation !== undefined) {
    evidence.viewport = { width: observation.viewport.width, height: observation.viewport.height };
    if (observation.kind === 'semantic') evidence.nodes = observation.nodes.size;
    try {
      const file = path.join(options.artifacts.dir, SCREEN_FILE);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${observation.text}\n`);
      evidence.screen = options.artifacts.register('log', SCREEN_FILE);
    } catch {
    }
    const candidates = options.ownStep ? locatorCandidates(options.error, observation, redact, appOrigin) : [];
    if (candidates.length > 0) evidence.candidates = candidates;
  }

  const remaining = deadline.remaining();
  if (!signal.aborted && remaining > 0 && canCapture) {
    try {
      const operation = diagnosticCall(options.operation(signal, remaining));
      const relative = await withAbort(() => screenshot('failure', operation), signal, exhausted);
      evidence.screenshot = options.artifacts.register('screenshot', relative);
    } catch {
    }
  }
  return finish(evidence);
}

function finish(evidence: FailureEvidence): FailureEvidence | undefined {
  return Object.keys(evidence).length === 0 ? undefined : evidence;
}

function testIdScore(actual: string | undefined, requested: string | undefined): number {
  if (actual === undefined || requested === undefined) return 0;
  if (actual === requested) return 6;
  return actual.includes(requested) || requested.includes(actual) ? 3 : 0;
}

function locatorCandidates(
  error: E2EError,
  observation: AgentObservation,
  redact: (text: string) => string,
  appOrigin: string | undefined,
): string[] {
  if (observation.kind === 'pixels') return [];
  if (error.code !== 'LOCATOR_NOT_FOUND' && error.code !== 'LOCATOR_AMBIGUOUS') return [];
  const details = error.details ?? {};
  const [role, testId, name] = [details.role, details.testId, details.name].map((value) => (value === undefined ? undefined : redact(value)));
  const words = tokens(name ?? '');
  if (role === undefined && testId === undefined && words.length === 0) return [];

  const scored: { score: number; node: RedactedNode }[] = [];
  for (const node of observation.nodes.values()) {
    const roleMatched = role !== undefined && node.role?.toLowerCase() === role.toLowerCase();
    const idScore = testIdScore(node.testId, testId);
    const own = new Set(tokens(`${node.name ?? ''} ${node.text ?? ''} ${node.attributes?.['placeholder'] ?? ''}`));
    const exact = words.filter((word) => own.has(word)).length;
    const roleEligible = role === undefined || roleMatched;
    const near = roleEligible ? words.filter((word) => !own.has(word) && [...own].some((other) => nearWord(word, other))).length : 0;
    const shared = exact + near;
    const nameMatched = shared > 0 && roleEligible;
    if (!(nameMatched || idScore > 0 || (roleMatched && words.length === 0))) continue;
    const score =
      (roleMatched ? 3 : 0) +
      idScore +
      exact * 2 +
      near +
      (words.length > 0 && exact === words.length ? 2 : 0);
    scored.push({ score, node });
  }
  return scored
    .toSorted((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map(({ node }) => truncateUtf8(formatNode(node, 0, appOrigin), MAX_CANDIDATE_BYTES));
}

function nearWord(asked: string, seen: string): boolean {
  const eligible = (word: string) => word.length >= 4 && word.length <= MAX_NEAR_WORD_LENGTH;
  return eligible(asked) && eligible(seen) && isTypoOf(asked, seen);
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1);
}
