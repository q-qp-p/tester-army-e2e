import { describe, expect, it } from 'vitest';
import { AgentError } from 'e2e/agent';
import { decisionExecutor } from '../src/index.ts';
import { BUTTONS, context, invalidConfig, scriptedDecision, scriptedOutputs, whitePixels } from './helpers.ts';
import { pngOf, rgbaOf } from './png-helpers.ts';

describe('vision', () => {
  const PIXELS = { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' as const, width: 800, height: 600, scale: 1 };
  it('with vision, asks for pixels, sends the screenshot, and taps the point two score questions locate', async () => {
    const { model, requests } = scriptedDecision((id, keys, call) => {
      if (id === 'operation') return { choice: call === 0 ? 'tap_at' : 'done' };
      if (id === 'verdict') return { choice: 'holds' };
      if (id === 'x') return { choice: '2', score: 2.5 };
      if (id === 'y') return { choice: '3', score: 3 };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 1 }, () => ({ target: 'the Add key' })));
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS }, model: text.model });
    const executor = decisionExecutor({ model, textModel: text.model, vision: true });
    expect(executor.vision).toBe(true);
    const verdict = await executor.runStep(fixture.ctx);
    expect(verdict).toMatchObject({ status: 'passed' });
    expect(fixture.observe).toHaveBeenCalledWith({ tree: true, pixels: true });
    expect(fixture.actions.tapAt).toHaveBeenCalledWith({ x: 240, y: 263 });
    expect(Object.keys(requests[0]?.questions['operation']?.criteria as object)).toContain('tap_at');
    expect(Object.keys(requests[0]?.questions ?? {})).not.toContain('tap_at_target');
    expect(requests[0]?.files).toEqual([]);
    expect(requests[1]?.questions['x']).toMatchObject({ type: 'score' });
    const rows = requests[1]?.questions['y']?.criteria as unknown[] | undefined;
    expect(rows?.length).toBe(8);
    expect(requests[1]?.files).toHaveLength(1);
    expect(requests[1]?.files[0]).toMatchObject({ mediaType: 'image/png' });
    expect([...(requests[1]?.files[0]?.data as Uint8Array ?? [])]).toEqual([1, 2, 3]);
    expect(fixture.transcripts[0]).toContain('"screenshot":"800x600"');
    expect(fixture.turns[0]?.calls[0]).toBe('tap the Add key at (240, 263)');
  });
  const typesAt = () => scriptedDecision((id, keys, call) => {
    if (id === 'operation') return { choice: call === 0 ? 'type_at' : 'done' };
    if (id === 'verdict') return { choice: 'holds' };
    if (id === 'x') return { choice: '2', score: 2.5 };
    if (id === 'y') return { choice: '3', score: 3 };
    return { choice: keys[0] ?? '' };
  }, { supported: ['choice', 'score'] });
  it('types into a drawn field: one text ask names it and its value, the locator finds it, a tap focuses it', async () => {
    const { model, requests } = typesAt();
    const text = scriptedOutputs([{ target: 'the Name field', text: 'Ada' }]);
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS }, model: text.model });
    const verdict = await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    expect(verdict).toMatchObject({ status: 'passed' });
    expect(Object.keys(requests[0]?.questions['operation']?.criteria as object)).toContain('type_at');
    expect(requests[1]?.state).toMatchObject({ target: 'the Name field' });
    expect(fixture.actions.tapAt).toHaveBeenCalledWith({ x: 240, y: 263 });
    expect(fixture.actions.typeText).toHaveBeenCalledWith('Ada');
    expect(text.prompts).toHaveLength(1);
    expect(fixture.turns[0]?.calls[0]).toBe('type into the Name field at (240, 263)');
  });
  it('types a drawn field value without the full stop that ends the instruction', async () => {
    const text = scriptedOutputs([{ target: 'the Name field', text: 'Ada.' }]);
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS }, model: text.model });
    const step = { ...fixture.ctx.step, instruction: 'Sign the form as Ada.' };
    await decisionExecutor({ model: typesAt().model, textModel: text.model, vision: true }).runStep({ ...fixture.ctx, step });
    expect(fixture.actions.typeText).toHaveBeenCalledWith('Ada');
  });
  it('skips a drawn field the goal gives no value for, and never taps it', async () => {
    const { model } = scriptedDecision((id, keys, call) => {
      if (id === 'operation') return { choice: call === 0 ? 'type_at' : 'blocked' };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs([{ target: 'the City field', text: null }]);
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS }, model: text.model });
    await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    expect(fixture.actions.tapAt).not.toHaveBeenCalled();
    expect(fixture.actions.typeText).not.toHaveBeenCalled();
  });
  it('offers type_at only when the engine types into whatever holds focus', async () => {
    const { model, requests } = scriptedDecision((id, keys) => ({ choice: id === 'operation' ? 'blocked' : (keys[0] ?? '') }), { supported: ['choice', 'score'] });
    const text = scriptedOutputs([]);
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS }, model: text.model, verbs: ['tap', 'tapAt'] });
    await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    const offered = Object.keys(requests[0]?.questions['operation']?.criteria as object);
    expect(offered).toContain('tap_at');
    expect(offered).not.toContain('type_at');
  });
  it('never offers tap_at to a model that does not score', async () => {
    const { model, requests } = scriptedDecision((id, keys) => ({ choice: id === 'operation' ? 'blocked' : (keys[0] ?? '') }));
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS } });
    await decisionExecutor({ model, vision: true }).runStep(fixture.ctx);
    expect(Object.keys(requests[0]?.questions['operation']?.criteria as object)).not.toContain('tap_at');
  });
  it('never offers tap_at without a text model to name the control', async () => {
    const { model, requests } = scriptedDecision((id, keys) => ({ choice: id === 'operation' ? 'blocked' : (keys[0] ?? '') }), { supported: ['choice', 'score'] });
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS } });
    await decisionExecutor({ model, vision: true }).runStep(fixture.ctx);
    expect(Object.keys(requests[0]?.questions['operation']?.criteria as object)).not.toContain('tap_at');
  });
  it('without vision never asks for pixels nor offers tap_at', async () => {
    const { model, requests } = scriptedDecision((id, keys) => ({ choice: id === 'operation' ? 'blocked' : (keys[0] ?? '') }));
    const fixture = context({ tree: BUTTONS, observation: { pixels: PIXELS } });
    expect(decisionExecutor({ model }).vision).toBeUndefined();
    await decisionExecutor({ model }).runStep(fixture.ctx);
    expect(fixture.observe).toHaveBeenCalledWith({ tree: true, pixels: false });
    expect(Object.keys(requests[0]?.questions['operation']?.criteria as object)).not.toContain('tap_at');
  });
  it('judges an assert with vision only on the pixels alone', async () => {
    const { model, requests } = scriptedDecision(() => ({ choice: 'holds' }));
    const fixture = context({ kind: 'assert', tree: BUTTONS, observation: { pixels: PIXELS, path: '/checkout?step=2' }, vision: 'only' });
    const verdict = await decisionExecutor({ model, vision: true }).runStep(fixture.ctx);
    expect(verdict).toMatchObject({ status: 'passed' });
    expect(requests[0]?.state).toMatchObject({ elements: [], page: { path: '', text: '' } });
    expect(requests[0]?.files.map((file) => file.mediaType)).toEqual(['image/png']);
    expect(JSON.stringify(requests[0])).not.toContain('checkout');
    expect(fixture.transcripts.join('\n')).not.toContain('checkout');
  });
  it('honors an assert vision:false over the executor default vision', async () => {
    const { model, requests } = scriptedDecision(() => ({ choice: 'holds' }));
    const fixture = context({ kind: 'assert', tree: BUTTONS, observation: { pixels: PIXELS, path: '/checkout?step=2' }, vision: false });
    const verdict = await decisionExecutor({ model, vision: true }).runStep(fixture.ctx);
    expect(verdict).toMatchObject({ status: 'passed' });
    expect(fixture.observe).toHaveBeenCalledWith({ tree: true, pixels: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.files).toEqual([]);
    expect(requests[0]?.state).toMatchObject({ page: { path: '/checkout?step=2' } });
  });
  it('sends the location beside the tree for an assert with vision true', async () => {
    const { model, requests } = scriptedDecision(() => ({ choice: 'holds' }));
    const fixture = context({ kind: 'assert', tree: BUTTONS, observation: { pixels: PIXELS, path: '/checkout?step=2' }, vision: true });
    await decisionExecutor({ model, vision: true }).runStep(fixture.ctx);
    expect(requests[0]?.state).toMatchObject({ page: { path: '/checkout?step=2' } });
  });
  it('does not fall back to the tree for a vision-only assert when pixels are withheld', async () => {
    const { model, requests } = scriptedDecision(() => ({ choice: 'holds' }));
    const fixture = context({ kind: 'assert', tree: BUTTONS, observation: { pixelsWithheld: 'UNSUPPORTED_CAPABILITY' }, vision: 'only' });
    await expect(decisionExecutor({ model, vision: true }).runStep(fixture.ctx)).rejects.toMatchObject({ name: 'AgentError', code: 'POLICY_DENIED', message: expect.stringContaining("vision: 'only'") });
    expect(requests).toEqual([]);
    expect(fixture.transcripts).toEqual(['']);
  });
  it('rejects a non-boolean vision option', () => {
    const { model } = scriptedDecision(() => ({ choice: 'done' }));
    expect(() => decisionExecutor({ model, vision: 'only' as never })).toThrow(invalidConfig('vision'));
  });
});

describe('vision details', () => {
  it('sends the plain screenshot to the first look and draws the grid only on the zoomed looks', async () => {
    const { model, requests } = scriptedDecision((id, keys, call) => {
      if (id === 'operation') return { choice: call === 0 ? 'tap_at' : 'blocked' };
      if (id === 'x' || id === 'y') return { choice: '4' };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs([{ target: 'the 3 key on the keypad' }]);
    const fixture = context({ tree: BUTTONS, observation: { pixels: whitePixels() }, model: text.model });
    await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    expect(text.prompts).toHaveLength(1);
    expect(JSON.stringify(text.prompts[0])).toContain('Do the thing');
    expect(requests[1]?.questions['x']?.instructions).toContain('The control to tap now: the 3 key on the keypad');
    expect(requests[1]?.state).toMatchObject({ target: 'the 3 key on the keypad' });
    expect(fixture.turns[0]?.calls[0]).toMatch(/^tap the 3 key on the keypad at \(\d+, \d+\)$/);
    expect(fixture.usage).toHaveLength(6);
    const sent = (index: number) => {
      const png = rgbaOf(requests[index]?.files[0]?.data as Uint8Array);
      return { png, at: (x: number, y: number) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)] };
    };
    const full = sent(1);
    expect([full.png.width, full.png.height]).toEqual([800, 600]);
    expect(full.at(159, 300)).toEqual([255, 255, 255]);
    expect(full.at(2, 2)).toEqual([255, 255, 255]);
    expect(requests[1]?.questions['x']?.instructions).toContain('no grid is drawn on it');
    const zoomed = sent(2);
    expect([zoomed.png.width, zoomed.png.height]).toEqual([800, 800]);
    expect(zoomed.at(100, 300)).toEqual([255, 0, 255]);
    expect(zoomed.at(2, 2)).toEqual([255, 255, 255]);
    expect(zoomed.at(250, 250)).toEqual([255, 255, 255]);
    expect(requests[1]?.questions['x']?.instructions).toContain('The image is 800 pixels wide and 600 pixels tall');
    expect(requests[2]?.questions['x']?.instructions).toContain('2x zoom of a 400 by 400 pixel region');
    const closest = sent(3);
    expect([closest.png.width, closest.png.height]).toEqual([400, 400]);
    expect(closest.at(50, 150)).toEqual([255, 0, 255]);
    expect(closest.at(125, 125)).toEqual([255, 255, 255]);
    expect(requests[3]?.questions['x']?.instructions).toContain('2x zoom of a 200 by 200 pixel region');
    expect(fixture.actions.tapAt).toHaveBeenCalledWith({ x: 398, y: 376 });
  });
  it('judges a vision-only assert from the pixels when the tree is unavailable', async () => {
    const { model, requests } = scriptedDecision(() => ({ choice: 'holds' }));
    const fixture = context({ kind: 'assert', observation: { treeUnavailable: true, pixels: whitePixels() }, vision: 'only' });
    const verdict = await decisionExecutor({ model, vision: true }).runStep(fixture.ctx);
    expect(verdict).toMatchObject({ status: 'passed' });
    expect(requests[0]?.state).toMatchObject({ elements: [], page: { text: '' } });
    const noPixels = context({ kind: 'assert', observation: { treeUnavailable: true }, vision: 'only' });
    await expect(decisionExecutor({ model, vision: true }).runStep(noPixels.ctx)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });
  it('tells the model where a point tap landed', async () => {
    const { model, requests } = scriptedDecision((id, keys, call) => {
      if (id === 'operation') return { choice: call === 0 ? 'tap_at' : 'blocked' };
      if (id === 'x' || id === 'y') return { choice: '0' };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 1 }, () => ({ target: 'the Add key' })));
    const fixture = context({ tree: BUTTONS, observation: { pixels: whitePixels() }, model: text.model });
    fixture.actions.tapAt.mockResolvedValue({ point: { x: 80, y: 80 }, target: { id: 'n9' }, summary: 'tapped button "Add"' });
    await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    expect(requests.slice(0, 5).map((request) => Object.keys(request.questions))).toEqual([['operation'], ['x', 'y'], ['x', 'y'], ['x', 'y'], ['operation']]);
    expect(requests[2]?.questions['x']?.instructions).toContain('2x zoom of a 400 by 400 pixel region');
    const state = requests[4]?.state as { recentActions: { note?: string }[] } | undefined;
    expect(state?.recentActions.at(-1)?.note).toBe('landed on listed control n9');
    expect(requests[4]?.questions['operation']?.instructions).toContain('(landed on listed control n9)');
  });
  it('reuses a landed point but relocates after a refusal or a miss', async () => {
    const frame = (dot: boolean) => {
      const rgba = new Uint8Array(800 * 600 * 4).fill(255);
      if (dot) for (let i = 0; i < 4; i += 1) rgba[(100 * 800 + 100) * 4 + i] = 0;
      return { data: pngOf(800, 600, rgba), mediaType: 'image/png' as const, width: 800, height: 600, scale: 1 };
    };
    let look = 0;
    const { model } = scriptedDecision((id, keys) => {
      if (id === 'operation') return { choice: look <= 4 ? 'tap_at' : 'blocked' };
      if (id === 'x' || id === 'y') return { choice: look === 2 || look === 3 ? '4' : '1' };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 4 }, () => ({ target: 'the 1 key' })));
    const fixture = context({ tree: BUTTONS, observation: { pixels: frame(false) }, model: text.model });
    fixture.actions.tapAt
      .mockImplementationOnce(async (point) => ({ point, summary: 'tap' }))
      .mockRejectedValueOnce(new AgentError('ACTION_FAILED', 'Cannot check keyboard coverage.'));
    fixture.observe.mockImplementation(async () => ({
      revision: String(look += 1), text: 'x', truncated: false, viewport: { width: 800, height: 600 }, tree: BUTTONS,
      pixels: frame(look === 2),
    }));
    await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    expect(fixture.actions.tapAt.mock.calls.map(([point]) => point.y)).toEqual([38, 38, 376, 38]);
  });
  it('locates the exposed part again when a control moves above the keyboard and after dismissal', async () => {
    let look = 0;
    const { model } = scriptedDecision((id) => {
      if (id === 'operation') return { choice: look <= 5 ? 'tap_at' : 'blocked' };
      return { choice: id === 'y' && look !== 3 && look !== 5 ? '4' : '1' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 5 }, () => ({ target: 'the visible part of Save' })));
    const fixture = context({ tree: BUTTONS, model: text.model });
    const pixels = whitePixels();
    const moved = rgbaOf(pixels.data);
    for (let i = 0; i < moved.data.length; i += 4) moved.data[i] = 0;
    const shifted = { ...pixels, data: pngOf(moved.width, moved.height, moved.data) };
    fixture.observe.mockImplementation(async () => ({
      revision: String(++look), text: 'Save', truncated: false, viewport: { width: 800, height: 600 }, tree: BUTTONS,
      keyboardVisible: look === 3 || look === 4, pixels: look % 2 === 0 ? shifted : pixels,
    }));
    await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    const taps = fixture.actions.tapAt.mock.calls.map(([point]) => point.y);
    expect(taps).toEqual([376, 376, 38, 376, 38]);
  });
  it('counts a pixel change as a page change under vision, so a drawn control is progress', async () => {
    const { model } = scriptedDecision((id, keys, call) => {
      if (id === 'operation') return { choice: call < 9 ? 'tap_at' : 'blocked' };
      if (id === 'x' || id === 'y') return { choice: '1' };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 9 }, (_, index) => ({ target: `the ${index} key` })));
    const fixture = context({ tree: BUTTONS, model: text.model });
    let look = 0;
    fixture.observe.mockImplementation(async () => {
      look += 1;
      const rgba = new Uint8Array(800 * 600 * 4).fill(255);
      rgba[look] = 0;
      return { revision: String(look), text: 'x', truncated: false, viewport: { width: 800, height: 600 }, tree: BUTTONS, pixels: { data: pngOf(800, 600, rgba), mediaType: 'image/png' as const, width: 800, height: 600, scale: 1 } };
    });
    const verdict = await decisionExecutor({ model, textModel: text.model, vision: true }).runStep(fixture.ctx);
    expect(verdict).toMatchObject({ status: 'blocked', summary: 'The decision model cannot make progress.' });
    expect(fixture.actions.tapAt).toHaveBeenCalledTimes(3);
    const noVision = context({ tree: BUTTONS });
    noVision.observe.mockImplementation(fixture.observe.getMockImplementation()!);
    const { model: plain } = scriptedDecision((id, keys, call) => {
      if (id === 'operation') return { choice: call < 9 ? 'tap' : 'blocked' };
      return { choice: keys[0] ?? '' };
    });
    expect(await decisionExecutor({ model: plain }).runStep(noVision.ctx)).toMatchObject({ summary: 'Three actions in a row failed or changed nothing on screen.' });
  });
  it('gates a point on the mass around the scored position, not the top level', async () => {
    const { model } = scriptedDecision((id, keys) => {
      if (id === 'operation') return { choice: 'tap_at' };
      if (id === 'x' || id === 'y') return { choice: '2', score: 2.5, probabilities: Object.fromEntries(keys.map((key) => [key, key === '2' || key === '3' ? 0.5 : 0])) };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 25 }, () => ({ target: 'the Add key' })));
    const fixture = context({ tree: BUTTONS, observation: { pixels: whitePixels() }, model: text.model });
    await decisionExecutor({ model, textModel: text.model, vision: true, minProbability: 0.9 }).runStep(fixture.ctx);
    expect(fixture.actions.tapAt).toHaveBeenNthCalledWith(1, { x: 165, y: 150 });
    const { model: spread } = scriptedDecision((id, keys) => {
      if (id === 'operation') return { choice: 'tap_at' };
      if (id === 'x' || id === 'y') return { choice: '2', score: 4, probabilities: Object.fromEntries(keys.map((key) => [key, key === '2' || key === '6' ? 0.5 : 0])) };
      return { choice: keys[0] ?? '' };
    }, { supported: ['choice', 'score'] });
    const wideText = scriptedOutputs(Array.from({ length: 25 }, () => ({ target: 'the Add key' })));
    const wide = context({ tree: BUTTONS, observation: { pixels: whitePixels() }, model: wideText.model });
    expect(await decisionExecutor({ model: spread, textModel: wideText.model, vision: true, minProbability: 0.5 }).runStep(wide.ctx)).toMatchObject({ status: 'blocked', summary: expect.stringContaining('tap point is uncertain') });
    expect(wide.actions.tapAt).not.toHaveBeenCalled();
  });
  it('taps a committed score without a distribution under a probability gate, and blocks it under a confidence gate', async () => {
    const committed = (): ReturnType<typeof scriptedDecision> =>
      scriptedDecision((id, keys) => {
        if (id === 'operation') return { choice: 'tap_at', confidence: 1 };
        if (id === 'x' || id === 'y') return { choice: '2', score: 2, bare: true };
        return { choice: keys[0] ?? '', confidence: 1 };
      }, { supported: ['choice', 'score'] });
    const text = scriptedOutputs(Array.from({ length: 25 }, () => ({ target: 'the Add key' })));
    const fixture = context({ tree: BUTTONS, observation: { pixels: whitePixels() }, model: text.model });
    await decisionExecutor({ model: committed().model, textModel: text.model, vision: true, minProbability: 0.9 }).runStep(fixture.ctx);
    expect(fixture.actions.tapAt).toHaveBeenCalled();
    const gatedText = scriptedOutputs(Array.from({ length: 25 }, () => ({ target: 'the Add key' })));
    const gated = context({ tree: BUTTONS, observation: { pixels: whitePixels() }, model: gatedText.model });
    expect(await decisionExecutor({ model: committed().model, textModel: gatedText.model, vision: true, minConfidence: 0.5 }).runStep(gated.ctx)).toMatchObject({ status: 'blocked', summary: expect.stringContaining('tap point is uncertain') });
    expect(gated.actions.tapAt).not.toHaveBeenCalled();
  });
});
