import { describe, expect, it } from 'vitest';
import type { ModelMessage, ToolResultPart } from 'ai';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import {
  checkFailureStreak,
  checkLoopGuards,
  DEFAULT_LOOP_GUARD_THRESHOLDS,
  extractGuardCalls,
  extractToolResults,
  type GuardToolCall,
  type GuardToolResult,
  isFailedResult,
  markWaitingTool,
  waitingToolNames,
} from '@e2e-dev/core/lib/agent/loop-guards';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';

const call = (toolName: string, input = '{}'): GuardToolCall => ({ toolName, input });

describe('loop guards', () => {
  it('stays clear on varied work', () => {
    const calls = [
      call('tap', '{"target":"n1"}'),
      call('type', '{"target":"n2","value":"a"}'),
      call('tap', '{"target":"n3"}'),
      call('observe'),
      call('tap', '{"target":"n4"}'),
    ];
    expect(checkLoopGuards(calls).kind).toBe('clear');
  });

  it('warns on three identical calls and stops on five', () => {
    const repeated = (count: number) =>
      Array.from({ length: count }, () => call('tap', '{"target":"n1"}'));
    expect(checkLoopGuards([call('observe'), ...repeated(2)]).kind).toBe('clear');
    const warned = checkLoopGuards([call('observe'), ...repeated(3)]);
    expect(warned.kind).toBe('warn');
    const stopped = checkLoopGuards([call('observe'), ...repeated(5)]);
    expect(stopped.kind).toBe('stop');
    expect((stopped as { reason: string }).reason).toContain('"tap"');
  });

  it('gives repeated calls to a waiting tool more room: waiting on a save in progress is not a loop', () => {
    const observes = (count: number) => [call('tap', '{"target":"n1"}'), ...Array.from({ length: count }, () => call('observe'))];
    const waiting = new Set(['observe']);
    const check = (count: number) => checkLoopGuards(observes(count), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting).kind;
    expect(check(5)).toBe('clear');
    expect(check(6)).toBe('warn');
    expect(checkLoopGuards(observes(6), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting)).toMatchObject({ waiting: true });
    expect(checkLoopGuards(observes(3))).not.toHaveProperty('waiting');
    expect(check(10)).toBe('stop');
    expect(checkLoopGuards(observes(3)).kind).toBe('warn');
    expect(checkLoopGuards(observes(5)).kind).toBe('stop');
  });

  it('counts observe and screenshot in turn as one wait, in calls, and keeps the cycle limits for anything else in the cycle', () => {
    const waiting = new Set(['observe', 'screenshot']);
    const alternating = (pairs: number) => [call('tap', '{"target":"n1"}'), ...Array.from({ length: pairs }, () => [call('observe'), call('screenshot')]).flat()];
    const check = (pairs: number) => checkLoopGuards(alternating(pairs), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting);
    expect(check(2).kind).toBe('clear');
    expect(check(3)).toMatchObject({ kind: 'warn', waiting: true });
    expect(check(5).kind).toBe('stop');
    const withTap = [call('observe'), call('tap', '{"target":"n1"}')];
    expect(checkLoopGuards([...withTap, ...withTap], DEFAULT_LOOP_GUARD_THRESHOLDS, waiting).kind).toBe('warn');
    expect(checkLoopGuards([...withTap, ...withTap, ...withTap], DEFAULT_LOOP_GUARD_THRESHOLDS, waiting).kind).toBe('stop');
  });

  it('ends a waiting streak at the observe that saw the screen change, so the wait can lead on to the next action', () => {
    const waiting = new Set(['observe']);
    const turn = (id: string, text: string): ModelMessage[] => [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'observe', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'observe', output: { type: 'text', value: text } }] },
    ];
    const still = (n: number) => `Observed.\n\nScreen unchanged since revision b${n} (re-observed as revision b${n + 1}); the ids you have stay valid.`;
    const waits = Array.from({ length: 9 }, (_, index) => turn(`o${index}`, still(index))).flat();
    expect(checkLoopGuards(extractGuardCalls(waits, 'complete_step', waiting), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting).kind).toBe('warn');
    const saved = [...waits, ...turn('o9', 'Observed.\n\nScreen changes since revision b9 (now revision b10): 1 changed.\nchanged #n1 button "Saved" (was: #n1 button "Saving" [disabled])')];
    expect(checkLoopGuards(extractGuardCalls(saved, 'complete_step', waiting), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting).kind).toBe('clear');
    const stuck = [...waits, ...turn('o9', still(9))];
    expect(checkLoopGuards(extractGuardCalls(stuck, 'complete_step', waiting), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting).kind).toBe('stop');
    expect(checkLoopGuards(extractGuardCalls(stuck, 'complete_step')).kind).toBe('stop');
  });

  const waiting = new Set(['observe', 'screenshot']);
  let id = 0;
  const turn = (toolName: string, text: string, input: Record<string, unknown> = {}): ModelMessage[] => {
    id += 1;
    const toolCallId = `c${String(id)}`;
    return [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName, input }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName, output: { type: 'text', value: text } }] },
    ];
  };
  const verdict = (messages: ModelMessage[]) => checkLoopGuards(extractGuardCalls(messages, 'complete_step', waiting), DEFAULT_LOOP_GUARD_THRESHOLDS, waiting);
  const repeat = (count: number, make: (index: number) => ModelMessage[]) => Array.from({ length: count }, (_, index) => make(index)).flat();

  describe('a repeat, counted from the results the calls got', () => {
    const screen = (revision: number, lines: readonly string[]): ExecutorObservation => ({
      revision: `b${String(revision)}`,
      text: ['#n1 document "App"', ' #n3 button "Go"', ...lines].join('\n'),
      truncated: false,
      viewport: { width: 1280, height: 720 },
    });
    const taps = (count: number, page: (index: number) => string, lead: (index: number) => string = () => 'Tapped #n3.') => {
      const presenter = new ScreenPresenter();
      presenter.open(screen(0, [page(0)]));
      return repeat(count, (index) => {
        const shown = presenter.present(screen(index + 1, [page(index + 1)]), { lead: lead(index + 1), expectChange: true });
        return turn('tap', typeof shown === 'string' ? shown : shown.text, { target: 'n3' });
      });
    };
    const counter = (index: number) => ` #n4 status "Count: ${String(index)}"`;
    const noticeKey = (messages: ModelMessage[]) => {
      const guard = verdict(messages);
      expect(guard).toMatchObject({ kind: 'warn', varied: true });
      return (guard as { key?: string }).key;
    };

    it('gives a call that keeps getting new results one notice and a far limit', () => {
      expect(verdict(taps(4, counter)).kind).toBe('clear');
      expect(noticeKey(taps(11, counter))).toBe(noticeKey(taps(5, counter)));
      expect(verdict(taps(12, counter)).kind).toBe('stop');
    });

    it('still stops a call that gets the same result under new revision and node ids', () => {
      const rejected = (index: number) => ` #n${String(index + 100)} alert "Invalid email"`;
      expect(verdict(taps(3, rejected)).kind).toBe('warn');
      expect(verdict(taps(3, rejected))).not.toHaveProperty('varied');
      expect(verdict(taps(5, rejected)).kind).toBe('stop');
      const remounted = (index: number) => ` #n${String(index + 100)} button "Save"`;
      const hit = (index: number) => `Tapped the point (50, 50) inside ${remounted(index).trim()}.`;
      expect(verdict(taps(5, remounted, hit)).kind).toBe('stop');
    });

    it('does not take a result the call already got for a new one', () => {
      const flipped = (index: number) => ` #n4 switch "Wi-Fi"${index % 2 ? ' [checked]' : ''}`;
      expect(verdict(taps(4, flipped))).toMatchObject({ kind: 'warn' });
      expect(verdict(taps(4, flipped))).not.toHaveProperty('varied');
      expect(verdict(taps(6, flipped)).kind).toBe('stop');
    });

    it('does not take a clock that ticks beside a control with no effect for progress', () => {
      const ticking = (index: number) => ` #n4 timer "Resend in 0:${String(59 - index)}"`;
      expect(verdict(taps(3, ticking))).toMatchObject({ kind: 'warn' });
      expect(verdict(taps(5, ticking)).kind).toBe('stop');
      const ticks = [0, 1, 1, 2, 3, 3, 4];
      const uneven = (index: number) => ` #n4 text "Updated ${String(ticks[index])} seconds ago"`;
      expect(verdict(taps(4, uneven))).not.toHaveProperty('varied');
      expect(verdict(taps(6, uneven)).kind).toBe('stop');
    });

    it('reads a result a project tool returned as an object', () => {
      const polls = (count: number, progress: (index: number) => number) =>
        repeat(count, (index) => {
          const [called, result] = turn('job_status', '');
          const part = (result!.content as ToolResultPart[])[0]!;
          return [called!, { role: 'tool' as const, content: [{ ...part, output: { type: 'json' as const, value: { job: '#export', progress: progress(index) } } }] }];
        });
      expect(verdict(polls(5, (index) => index * 10))).toMatchObject({ kind: 'warn', varied: true });
      expect(verdict(polls(5, () => 10)).kind).toBe('stop');
    });

    it('gives a caller\'s own look and an action in turn the same room while each look shows something new', () => {
      const cycles = (count: number) => {
        const tapped = taps(count, counter);
        return repeat(count, (index) => [...turn('read_screen', `#n4 status "Count: ${String(index)}"`), ...tapped.slice(index * 2, index * 2 + 2)]);
      };
      expect(verdict(cycles(2)).kind).toBe('clear');
      expect(noticeKey([...cycles(3), ...turn('read_screen', '#n4 status "Count: 3"')])).toBe(noticeKey(cycles(3)));
      expect(verdict(cycles(6)).kind).toBe('stop');
    });
  });

  describe('a wait, counted from the results the looks got', () => {
    const unchanged = (n: number) => `Observed.\n\nScreen unchanged since revision b${String(n)} (re-observed as revision b${String(n + 1)}); the ids you have stay valid.`;
    const ticked = (n: number) => `Observed.\n\nScreen changes since revision b${String(n)} (now revision b${String(n + 1)}, 3 nodes): 1 changed. Every node not listed as removed is still on screen under the id you have.\nchanged #n1 text "Saving ${String(n)}s" (was: #n1 text "Saving ${String(n - 1)}s")`;
    const truncated = (n: number) => `Observed.\n\nScreen changes since revision b${String(n)} (now revision b${String(n + 1)}, 900 nodes): no listed node changed. The screen listing is truncated: nodes past the cut are not listed and none is reported removed; every listed node keeps the id you have.`;

    it('does not take a truncated listing with no line changed for a change', () => {
      expect(verdict(repeat(9, (index) => turn('observe', truncated(index)))).kind).toBe('warn');
      expect(verdict(repeat(10, (index) => turn('observe', truncated(index)))).kind).toBe('stop');
    });

    it('reads only the first line, so app text that looks like a change is not one', () => {
      const lookalike = (n: number) => `${unchanged(n)}\n#n5 text "Screen changes since revision 3 (now revision 4): 1 changed."`;
      expect(verdict(repeat(10, (index) => turn('observe', lookalike(index)))).kind).toBe('stop');
    });

    it('does not count a change in pixels alone, such as an animated spinner', () => {
      const pixels = (n: number) => `Since revision b${String(n)} (re-observed as revision b${String(n + 1)}): listed nodes unchanged; the screenshot changed. Read the effect off the image (a focus ring alone is no effect); the ids you have stay valid.`;
      expect(verdict(repeat(10, (index) => turn('screenshot', pixels(index)))).kind).toBe('stop');
    });

    it('takes a tab the app opened for a change', () => {
      const opened = `Observed.\n\nThe app opened a new tab (tab 2 of 2). The screen still shows tab 1; use switch_tab to see it. ${unchanged(9).slice('Observed.\n\n'.length)}`;
      expect(verdict([...repeat(9, (index) => turn('observe', unchanged(index))), ...turn('observe', opened)]).kind).toBe('clear');
    });

    it('counts looks in any order, not as cycles', () => {
      const mixed = (index: number) => turn(index % 6 === 5 ? 'screenshot' : 'observe', unchanged(index));
      expect(verdict(repeat(9, mixed)).kind).toBe('warn');
      expect(verdict(repeat(10, mixed)).kind).toBe('stop');
    });

    it('warns a wait whose screen changes on every look at twelve looks and ends it at twenty', () => {
      expect(verdict(repeat(11, (index) => turn('observe', ticked(index)))).kind).toBe('clear');
      expect(verdict(repeat(12, (index) => turn('observe', ticked(index))))).toMatchObject({ kind: 'warn', waiting: true });
      expect(verdict(repeat(19, (index) => turn('observe', ticked(index)))).kind).toBe('warn');
      const stopped = verdict(repeat(20, (index) => turn('observe', ticked(index))));
      expect(stopped).toMatchObject({ kind: 'stop' });
      expect((stopped as { reason: string }).reason).toContain('20 times in a row while it kept changing');
    });

    it('keeps the cycle limit for a submit and a look in turn, even when every look shows a change', () => {
      const cycle = (index: number) => [...turn('tap', `Tapped #n1.\n\n${ticked(index).slice('Observed.\n\n'.length)}`, { target: 'n1' }), ...turn('observe', ticked(index + 100))];
      expect(verdict(repeat(2, cycle)).kind).toBe('warn');
      expect(verdict(repeat(3, cycle)).kind).toBe('stop');
    });

    it('keys the waiting notice by the wait, so a wait is warned once and a later wait in the step again', () => {
      const first = repeat(6, (index) => turn('observe', unchanged(index)));
      const six = verdict(first);
      const eight = verdict([...first, ...repeat(2, (index) => turn('observe', unchanged(index + 6)))]);
      expect(six).toMatchObject({ kind: 'warn', waiting: true });
      expect((six as { reason: string }).reason).toBe((eight as { reason: string }).reason);
      expect((six as { key?: string }).key).toBe((eight as { key?: string }).key);
      const second = verdict([...first, ...turn('tap', 'Tapped #n2.', { target: 'n2' }), ...repeat(6, (index) => turn('observe', unchanged(index + 20)))]);
      expect(second).toMatchObject({ kind: 'warn', waiting: true });
      expect((second as { key?: string }).key).not.toBe((six as { key?: string }).key);
    });
  });

  it('recognizes a waiting handler marked by another installed copy, and nothing else', () => {
    const own = markWaitingTool({ execute: async () => 'observed' });
    const foreignHandler = async () => 'observed';
    Object.defineProperty(foreignHandler, Symbol.for('e2e.agent.waiting-handler.v1'), { value: true });
    const names = waitingToolNames({ own, foreign: { execute: foreignHandler }, write: { execute: async () => 'wrote' }, bare: {} });
    expect([...names].toSorted()).toEqual(['foreign', 'own']);
  });

  it('identical inputs are required: alternating targets are not a repeat', () => {
    const calls = Array.from({ length: 8 }, (_, index) =>
      call('tap', `{"target":"n${index}"}`),
    );
    expect(checkLoopGuards(calls).kind).toBe('clear');
  });

  it('detects a two-call cycle: warn at two repetitions, stop at three', () => {
    const pair = [call('tap', '{"target":"a"}'), call('tap', '{"target":"b"}')];
    expect(checkLoopGuards([...pair, ...pair]).kind).toBe('warn');
    const stopped = checkLoopGuards([...pair, ...pair, ...pair]);
    expect(stopped.kind).toBe('stop');
    expect((stopped as { reason: string }).reason).toContain('2-call sequence');
  });

  it('detects a three-call cycle with an observe interleaved', () => {
    const cycle = [
      call('tap', '{"target":"expense"}'),
      call('tap', '{"target":"zone"}'),
      call('observe'),
    ];
    expect(checkLoopGuards([...cycle, ...cycle, ...cycle]).kind).toBe('stop');
  });

  it('a uniform window is owned by the period-1 policy, not reported as a cycle', () => {
    const calls = Array.from({ length: 4 }, () => call('tap', '{"target":"n1"}'));
    const warned = checkLoopGuards(calls);
    expect(warned.kind).toBe('warn');
    expect((warned as { reason: string }).reason).toContain('4 times in a row');
  });
});

describe('checkLoopGuards thresholds', () => {
  it('honors caller thresholds over the defaults', () => {
    const calls = Array.from({ length: 2 }, () => call('tap', '{"target":"n1"}'));

    expect(checkLoopGuards(calls).kind).toBe('clear');
    expect(checkLoopGuards(calls, { ...DEFAULT_LOOP_GUARD_THRESHOLDS, repeatWarn: 2 }).kind).toBe('warn');
    expect(checkLoopGuards(calls, { ...DEFAULT_LOOP_GUARD_THRESHOLDS, repeatWarn: 1, repeatStop: 2 }).kind).toBe('stop');
  });
});

describe('failure streak', () => {
  const failed = 'tap #n6 failed: LOCATOR_NOT_FOUND: node #n6 is not on the current screen (observation b3); it was removed or never existed\n\nCurrent screen (revision b3, 2 nodes):\n#n1 document\n #n2 heading "X"';
  const tapped = 'Tapped #n6.\n\nScreen unchanged since revision b3 (2 nodes).';

  it('recognizes every failure shape a tool result takes, and nothing else', () => {
    expect(isFailedResult('tap', failed)).toBe(true);
    expect(isFailedResult('tap', 'Action failed: the step budget is spent')).toBe(true);
    expect(isFailedResult('seed', 'Tool "seed" failed: connection refused')).toBe(true);
    expect(isFailedResult('tap', tapped)).toBe(false);
    expect(isFailedResult('navigate', 'navigate file:///etc/passwd failed: POLICY_DENIED: forbidden URL scheme: file:')).toBe(true);
    expect(isFailedResult('upload', 'upload "voucher.txt" to #n12006 failed: no file at "voucher.txt" under the project root')).toBe(true);
    expect(isFailedResult('back', 'back failed: there is no page to go back to')).toBe(true);
    expect(isFailedResult('navigate', 'Navigated to https://example.test/failed: x.\n\nScreen changes since revision b3:')).toBe(false);
    expect(isFailedResult('ci_status', 'build failed: 2 tests red')).toBe(false);
    expect(isFailedResult('ci_status', 'Action failed: the step budget is spent')).toBe(true);
    expect(isFailedResult('tap', 'Typed "failed: no" into #n3.\n\nScreen unchanged since revision b3 (2 nodes).')).toBe(false);
    expect(isFailedResult('tap', 'Typed "(x) failed: no" into #n3.\n\nScreen unchanged since revision b3 (2 nodes).')).toBe(false);
  });

  it('recognizes the point verbs, whose lead is the verb and the point rather than a sentence', () => {
    const missed = 'nothing the screen lists is at (50, 50)';
    expect(isFailedResult('tap_at', `tap_at (30, 30) failed: ${missed}; this engine taps listed nodes only\n\nScreen unchanged since revision b3 (2 nodes).`)).toBe(true);
    expect(isFailedResult('type_at', `type_at (60, 189) failed: ${missed}; type_at needs a control the screen lists.`)).toBe(true);
    expect(isFailedResult('press_at', `press_at (60, 189) failed: ${missed}; press_at needs a control the screen lists.`)).toBe(true);
    expect(isFailedResult('select_at', `select_at (30, 30) failed: ${missed}; select_at needs a control the screen lists.`)).toBe(true);
    expect(isFailedResult('tap', 'Tapped the point (300, 60); no listed control is there.\n\nScreen unchanged since revision b3 (2 nodes).')).toBe(false);
    expect(isFailedResult('tap', 'Typed into the field at (120, 60) (tapped to focus it; nothing the screen lists is at (200, 100)).')).toBe(false);
  });

  const failure: GuardToolResult = { text: failed, failed: true };
  const success: GuardToolResult = { text: tapped, failed: false };

  it('warns at three failures in a row, stops at five, and starts over after a success', () => {
    const streak = (count: number) => Array.from({ length: count }, () => failure);
    expect(checkFailureStreak(streak(2)).kind).toBe('clear');
    const warned = checkFailureStreak([success, ...streak(3)]);
    expect(warned.kind).toBe('warn');
    expect((warned as { reason: string }).reason).toBe('the last 3 actions failed in a row');
    expect(checkFailureStreak(streak(5)).kind).toBe('stop');
    expect(checkFailureStreak([...streak(4), success, ...streak(2)]).kind).toBe('clear');
  });

  const result = (toolName: string, output: ToolResultPart['output']): ModelMessage => ({
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: toolName, toolName, output }],
  });
  const withScreenshot = (text: string): ToolResultPart['output'] => ({
    type: 'content',
    value: [
      { type: 'text', text: `${text}\n\nScreenshot attached: 640 by 360 pixels.` },
      { type: 'file', data: { type: 'data', data: Buffer.from('not really a png').toString('base64') }, mediaType: 'image/png' },
    ],
  });

  const undeclaredField = 'Invalid input for tool tap: Type validation failed: Value: {"target":"n6","force":true}.\nError message: [{"code":"unrecognized_keys","keys":["force"],"path":[],"message":"Unrecognized key: \\"force\\""}]';
  const unknownTool = "Model tried to call unavailable tool 'click'. Available tools: observe, tap, type, complete_step.";
  const refusedVerdict = 'Invalid input for tool complete_step: Type validation failed: Value: {"status":"passed","summary":"done","code":"ACTION_FAILED"}.\nError message: [{"code":"unrecognized_keys","keys":["code"],"path":[],"message":"Unrecognized key: \\"code\\""}]';

  it('reads text results for the failure shape, counts a call the SDK refused as failed, and skips the conclusion tool and structured results', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Execute this test step' },
      result('tap', { type: 'text', value: failed }),
      result('lookup', { type: 'json', value: { rows: 3 } }),
      result('complete_step', { type: 'text', value: 'Action failed: summary too long' }),
      result('tap', { type: 'error-text', value: undeclaredField }),
      result('click', { type: 'error-text', value: unknownTool }),
      result('tap', { type: 'text', value: tapped }),
    ];
    expect(extractToolResults(messages, 'complete_step')).toEqual([
      failure,
      { text: undeclaredField, failed: true },
      { text: unknownTool, failed: true },
      success,
    ]);
  });

  it('reads the text beside a screenshot, so the streak warns and stops in pixel mode too', () => {
    const streak = (count: number) => Array.from({ length: count }, () => result('tap', withScreenshot(failed)));
    const results = extractToolResults([result('tap', withScreenshot(tapped)), ...streak(3)], 'complete_step');
    expect(results).toHaveLength(4);
    expect(results[0]!.failed).toBe(false);
    expect(results[1]!.text).toMatch(/^tap #n6 failed: /);
    expect(results[1]!.failed).toBe(true);
    expect(checkFailureStreak(results)).toEqual({ kind: 'warn', reason: 'the last 3 actions failed in a row' });
    expect(checkFailureStreak(extractToolResults(streak(5), 'complete_step')).kind).toBe('stop');
  });

  it('counts a refused conclusion toward the streak: three warn, five force the verdict, and the conclusion tool\'s own text neither counts nor resets', () => {
    const refused = (count: number) => Array.from({ length: count }, () => result('complete_step', { type: 'error-text', value: refusedVerdict }));
    expect(extractToolResults(refused(1), 'complete_step')).toEqual([{ text: refusedVerdict, failed: true }]);
    expect(checkFailureStreak(extractToolResults(refused(2), 'complete_step')).kind).toBe('clear');
    expect(checkFailureStreak(extractToolResults(refused(3), 'complete_step')).kind).toBe('warn');
    expect(checkFailureStreak(extractToolResults(refused(5), 'complete_step')).kind).toBe('stop');
    const sentBack = result('complete_step', { type: 'text', value: 'Rejected: a blocked verdict requires errorCode naming what blocked you.' });
    expect(checkFailureStreak(extractToolResults([...refused(2), sentBack, ...refused(1)], 'complete_step')).kind).toBe('warn');
    expect(checkFailureStreak(extractToolResults([...refused(4), result('tap', { type: 'text', value: tapped })], 'complete_step')).kind).toBe('clear');
  });
});
