import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { EngineError } from '@e2e-dev/core/engine';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { createSessionCatalog } from '../../src/session-tools/catalog.ts';
import { captureFailureEvidence } from '../../src/run/failure-evidence.ts';
import { invokeTool } from '../../src/session-tools/tools.ts';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';

const extra = { signal: new AbortController().signal };

const SCREEN: ExecutorObservation = { revision: 'r1', text: '#n1 button "Submit"', truncated: false, viewport: { width: 1280, height: 720 } };
const NODE = { ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Submit', states: { hidden: false } };

beforeAll(async () => {
  await loadAiSdk();
});

function catalog() {
  const { context } = fakeExecutorContext();
  const observe = vi.fn(async (): Promise<ExecutorObservation> => SCREEN);
  const readAllNow = vi.fn(async () => [NODE]);
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-screen-policy-'));
  const { tools } = createSessionCatalog({
    context: { ...context, observe },
    screen: new ScreenPresenter(),
    locator: { forAgent: () => ({ readAllNow }), operation: () => ({ signal: extra.signal, timeoutMs: 1_000, origin: 'test' }) } as never,
    session: { artifacts: {}, windows: { addressable: false, list: async () => ({ screens: [], activeId: undefined, primaryId: undefined }) } },
    tools: {},
    redact: (text) => text,
    projectRoot,
    attemptDir: path.join(projectRoot, '.e2e', 'results', 'attempt'),
    recorder: undefined,
    warn: () => undefined,
  });
  return { tools, observe, readAllNow, cleanup: () => rmSync(projectRoot, { recursive: true, force: true }) };
}

describe('locate', () => {
  it('returns the matching nodes on a screen the model may read', async () => {
    const { tools, readAllNow, observe, cleanup } = catalog();
    try {
      const result = await invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra);
      expect(JSON.stringify(result)).toContain('Submit');
      expect(readAllNow).toHaveBeenCalledOnce();
      expect(observe).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

});

describe('failure screenshots', () => {
  const capture = async (failure?: Error) => {
    const screenshot = vi.fn(async () => 'screenshots/001-failure.png');
    const observe = vi.fn(async () => { throw failure ?? new ConfigurationError('UNSUPPORTED_CAPABILITY', 'no observation'); });
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-fail-ev-'));
    try {
      const evidence = await captureFailureEvidence({
        session: { hasObserve: failure !== undefined, observe, artifacts: { screenshot } } as never,
        error: new ConfigurationError('ASSERTION_FAILED', 'failed'),
        ownStep: true,
        ledger: new SecretLedger(),
        config: { limits: { maxObservationBytes: 10_000 } } as never,
        artifacts: { dir, register: (_kind, relative) => relative, link: (kind) => kind },
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: extra.signal,
      });
      return { evidence, observe, screenshot };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('takes no screenshot when observation is denied', async () => {
    const { evidence, observe, screenshot } = await capture(new ConfigurationError('POLICY_DENIED', 'withheld'));
    expect(observe).toHaveBeenCalledOnce();
    expect(evidence).toBeUndefined();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it.each([new Error('page crashed'), new EngineError('OPERATION_TIMEOUT', 'observation timed out', { retryable: false })])(
    'still captures a failure screenshot after %s',
    async (error) => {
      const { evidence } = await capture(error);
      expect(evidence).toEqual({ screenshot: 'screenshots/001-failure.png' });
    },
  );

  it('still takes a failure screenshot on a handle without observe capability', async () => {
    const { evidence, observe, screenshot } = await capture();
    expect(observe).not.toHaveBeenCalled();
    expect(screenshot).toHaveBeenCalledOnce();
    expect(evidence).toEqual({ screenshot: 'screenshots/001-failure.png' });
  });
});
