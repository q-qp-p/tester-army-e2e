import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { decodeSync, encodeSync } from '@swc/anyfiles-image';
import { aroundEach, describe, expect, it } from 'vitest';
import type { EngineObserveOptions, ObservationPixels, SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/index.ts';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP_URL, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { runExisting, runProject, type RunOutcome } from '../helpers/run-project.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';

type Rgb = readonly [number, number, number];

const WIDTH = 400;
const HEIGHT = 300;
const BUTTON = { x: 100, y: 50, width: 40, height: 20 };
const SUFFIX = `-fake-${process.platform}`;

const TREE: SemanticNode = {
  ref: { id: 'root', revision: '' },
  role: 'document',
  children: [
    { ref: { id: 'button', revision: '' }, role: 'button', name: 'Submit', rect: BUTTON, states: { hidden: false } },
    { ref: { id: 'clock', revision: '' }, role: 'text', name: 'Clock', testId: 'clock', rect: { x: 300, y: 10, width: 50, height: 10 }, states: { hidden: false } },
  ],
};

function screenPng(background: Rgb, button: Rgb, scale = 1): ObservationPixels {
  const width = WIDTH * scale;
  const height = HEIGHT * scale;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inButton =
        x >= BUTTON.x * scale && x < (BUTTON.x + BUTTON.width) * scale && y >= BUTTON.y * scale && y < (BUTTON.y + BUTTON.height) * scale;
      const color = inButton ? button : background;
      const at = (y * width + x) * 4;
      rgba[at] = color[0];
      rgba[at + 1] = color[1];
      rgba[at + 2] = color[2];
      rgba[at + 3] = 255;
    }
  }
  return { data: new Uint8Array(encodeSync({ width, height, data: rgba }, { format: 'png' })), mediaType: 'image/png', scale };
}

function pagePng(height: number, scrollY: number, scale = 1): ObservationPixels {
  const rgba = new Uint8Array(WIDTH * scale * height * scale * 4).fill(255);
  const data = new Uint8Array(encodeSync({ width: WIDTH * scale, height: height * scale, data: rgba }, { format: 'png' }));
  return { data, mediaType: 'image/png', scale, scroll: { x: 0, y: scrollY } };
}

function rgbAt(image: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4;
  return [...image.data.subarray(at, at + 3)];
}

function countColor(image: { width: number; height: number; data: Uint8Array }, rgb: readonly number[]): number {
  let count = 0;
  for (let at = 0; at < image.width * image.height * 4; at += 4) {
    if (image.data[at] === rgb[0] && image.data[at + 1] === rgb[1] && image.data[at + 2] === rgb[2]) count += 1;
  }
  return count;
}

const SECURE_TREE: SemanticNode = {
  ...TREE,
  children: [...TREE.children!, { ref: { id: 'password', revision: '' }, role: 'textbox', name: 'Password', states: { secure: true, hidden: false } }],
};

const WHITE: Rgb = [255, 255, 255];
const BLUE: Rgb = [0, 0, 255];
const RED: Rgb = [255, 0, 0];

interface ScreenEngineOptions {
  readonly tree?: SemanticNode;
  readonly observe?: () => void | Promise<void>;
  readonly fullPage?: boolean;
  readonly domClasses?: boolean;
  readonly platform?: string;
  readonly gadget?: boolean;
}

function screenEngine(
  current: () => ObservationPixels | undefined,
  { tree = TREE, observe, fullPage = false, domClasses = false, platform = 'web', gadget = false }: ScreenEngineOptions = {},
): { fake: FakeEngineHandle; asked: EngineObserveOptions[] } {
  const asked: EngineObserveOptions[] = [];
  const fake = createFakeEngine({
    platform,
    tree,
    ...(fullPage ? { fullPage: true } : {}),
    ...(domClasses ? { domClasses: true } : {}),
    ...(gadget ? { gadget: true } : {}),
    ...(observe === undefined ? {} : { observe }),
    locate: (located) => {
      const expression = located.kind === 'custom' && located.source !== undefined ? located.source : located;
      if (expression.kind === 'query' && expression.query.kind === 'role') return [tree.children![0]!];
      if (expression.kind === 'query' && expression.query.kind === 'testId') return [tree.children![1]!];
      return [];
    },
    pixels: (options) => {
      asked.push(options);
      const pixels = current();
      return pixels === undefined ? undefined : { pixels };
    },
  });
  return { fake, asked };
}

function fakeConfig(fake: FakeEngineHandle, extra: Partial<E2EConfig> = {}): E2EConfig {
  return { targets: [{ name: 'fake', engine: fake.engine }], ...extra } as E2EConfig;
}

function attemptOf(outcome: RunOutcome, title: string) {
  const result = outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === title);
  if (result === undefined) throw new Error(`no reported result titled ${title}`);
  return result.attempts.at(-1)!;
}

function readPng(file: string): { width: number; height: number; data: Uint8Array } {
  const { width, height, data, info } = decodeSync(readFileSync(file), { formats: ['png'] });
  if (info.format !== 'png' || info.colorType !== 'rgba' || info.bitDepth !== 8) throw new Error(`${file} is not an 8-bit RGBA PNG`);
  return { width, height, data };
}

const SCREEN_TEST = `import { test, expect } from 'e2e';

test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home.png', { timeout: 1000 });
});
`;

describe('toHaveScreenshot', () => {
  aroundEach(withAcceleratedClock);

  it(
    'writes a missing screenshot and fails, passes against it next run, fails with the stored, actual, and diff images once the screen changes, and rewrites it under updateSnapshots',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake, asked } = screenEngine(() => screen);
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        const stored = path.join(project.dir, 'tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`);
        const first = attemptOf(outcome, 'home');
        expect(first.error?.code).toBe('ASSERTION_FAILED');
        expect(first.error?.message).toContain(`no stored screenshot at tests/home.e2e.ts-snapshots/home${SUFFIX}.png`);
        expect(existsSync(stored)).toBe(true);
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((option) => option.comparable === true)).toBe(true);

        const second = await runExisting(project, options);
        expect(attemptOf(second, 'home').error).toBeUndefined();

        screen = screenPng(WHITE, RED);
        const third = await runExisting(project, options);
        assertValidReport(third.report);
        const attempt = attemptOf(third, 'home');
        expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', details: { expected: `tests/home.e2e.ts-snapshots/home${SUFFIX}.png` } });
        expect(attempt.error?.message).toContain(`${BUTTON.width * BUTTON.height} pixels`);
        const step = attempt.steps.find((candidate) => candidate.api === 'expect.toHaveScreenshot')!;
        const attached = attempt.artifacts.filter((artifact) => step.artifacts.includes(artifact.id));
        expect(attached.map((artifact) => path.posix.basename(artifact.path!))).toEqual(['home-diff.png', 'home-actual.png', 'home-expected.png']);
        for (const [label, artifact] of [['diff', attached[0]], ['actual', attached[1]], ['expected', attached[2]]] as const) {
          expect(attempt.error?.message).toContain(`\n${label}: .e2e/results/${artifact!.path}`);
          expect(existsSync(path.join(project.dir, '.e2e', 'results', artifact!.path!))).toBe(true);
        }

        const updated = await runExisting(project, { ...options, runOptions: { updateSnapshots: true } });
        expect(attemptOf(updated, 'home').error).toBeUndefined();
        const rewritten = readPng(stored);
        const at = (BUTTON.y * WIDTH + BUTTON.x) * 4;
        expect([...rewritten.data.subarray(at, at + 3)]).toEqual([...RED]);
        expect(attemptOf(await runExisting(project, options), 'home').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps screenshots at one image pixel per viewport pixel, cuts a locator to its box, paints masks, and names an unnamed call after the test',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE, 2));
      const test = `import { test, expect } from 'e2e';

test('crops and masks', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('full', { mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
  await expect(screen.getByRole('button')).toHaveScreenshot();
  await expect(screen.getByRole('button')).toHaveScreenshot();
});
`;
      const { project } = await runProject({ 'tests/crop.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const directory = path.join(project.dir, 'tests', 'crop.e2e.ts-snapshots');
        const full = readPng(path.join(directory, `full${SUFFIX}.png`));
        expect([full.width, full.height]).toEqual([WIDTH, HEIGHT]);
        const clock = (15 * WIDTH + 310) * 4;
        expect([...full.data.subarray(clock, clock + 3)]).toEqual([0, 255, 0]);
        await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        for (const name of [`crops-and-masks-1${SUFFIX}.png`, `crops-and-masks-2${SUFFIX}.png`]) {
          const button = readPng(path.join(directory, name));
          expect([button.width, button.height]).toEqual([BUTTON.width, BUTTON.height]);
          expect([...button.data.subarray(0, 3)]).toEqual([...BLUE]);
        }
        const last = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(last, 'crops and masks').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'tolerates the differences its options allow, and .not passes on a screen that differs',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen);
      const test = `import { test, expect } from 'e2e';

test('tolerant', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixels: 800, timeout: 0 });
  await expect(screen).toHaveScreenshot('home', { maxDiffPixelRatio: 0.01, timeout: 1000 });
  await expect(screen).not.toHaveScreenshot('home', { timeout: 1000 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/tolerant.e2e.ts': test }, options);
      try {
        screen = screenPng(WHITE, RED);
        const outcome = await runExisting(project, options);
        expect(attemptOf(outcome, 'tolerant').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'starts every call from the config tolerance, and a call that sets a pixel budget uses its own',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen);
      const test = `import { test, expect } from 'e2e';

test('from the config', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { timeout: 250 });
});

test('stricter pixels', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixels: 0, timeout: 250 });
});

test('stricter ratio', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixelRatio: 0, timeout: 250 });
});

test('looser pixels', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { maxDiffPixels: ${BUTTON.width * BUTTON.height}, timeout: 250 });
});
`;
      const pixels = BUTTON.width * BUTTON.height;
      type Tolerance = NonNullable<NonNullable<E2EConfig['expect']>['toHaveScreenshot']>;
      const under = (toHaveScreenshot: Tolerance) => ({ appUrl: FAKE_APP_URL, config: fakeConfig(fake, { expect: { toHaveScreenshot } }) });
      const passes = async (toHaveScreenshot: Tolerance): Promise<boolean[]> => {
        const outcome = await runExisting(project, under(toHaveScreenshot));
        return ['from the config', 'stricter pixels', 'stricter ratio', 'looser pixels'].map((title) => attemptOf(outcome, title).error === undefined);
      };
      const { project } = await runProject({ 'tests/tolerant.e2e.ts': test }, { ...under({}), runOptions: { updateSnapshots: true } });
      try {
        screen = screenPng(WHITE, RED);
        expect(await passes({})).toEqual([false, false, false, true]);
        expect(await passes({ maxDiffPixels: pixels })).toEqual([true, false, false, true]);
        expect(await passes({ maxDiffPixelRatio: pixels / (WIDTH * HEIGHT) })).toEqual([true, false, false, true]);
        expect(await passes({ maxDiffPixelRatio: 0 })).toEqual([false, false, false, true]);
        expect(await passes({ maxDiffPixels: pixels, maxDiffPixelRatio: (pixels - 1) / (WIDTH * HEIGHT) })).toEqual([false, false, false, true]);
        expect(await passes({ threshold: 1 })).toEqual([true, true, true, true]);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'fails on a screen that never holds still, with the last two screenshots and their diff attached',
    async () => {
      let frame = 0;
      const { fake } = screenEngine(() => screenPng(WHITE, (frame += 1) % 2 === 0 ? BLUE : RED));
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const attempt = attemptOf(outcome, 'home');
        expect(attempt.error?.code).toBe('ASSERTION_FAILED');
        expect(attempt.error?.message).toContain('never held still');
        const names = attempt.artifacts.map((artifact) => path.posix.basename(artifact.path ?? ''));
        expect(names).toEqual(expect.arrayContaining(['home-previous.png', 'home-actual.png', 'home-diff.png']));
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'names a match or mask that moved between screenshots, and fails a match that never held still in view without a scroll error',
    async () => {
      let shift = 0;
      let statusReads = 0;
      const node = (id: string, rect: NonNullable<SemanticNode['rect']>, hidden = false): SemanticNode => ({ ref: { id, revision: '' }, role: id, name: id, rect, states: { hidden } });
      const fake = createFakeEngine({
        tree: TREE,
        locate: (expression) => {
          const role = expression.kind === 'query' && expression.query.kind === 'role' && expression.query.value.kind === 'string' ? expression.query.value.value : undefined;
          switch (role) {
            case 'region':
              return [node('region', { x: 90 + shift / 40, y: 40, width: 100, height: 50 })];
            case 'image':
              return [node('image', { x: 110 + shift, y: 55, width: 10, height: 10 })];
            case 'status':
              statusReads += 1;
              return [node('status', { x: 300 + shift, y: 10, width: 50, height: 10 }, statusReads === 1)];
            default: {
              const found = TREE.children![role === 'button' ? 0 : 1]!;
              return [{ ...found, rect: { ...found.rect!, x: found.rect!.x + shift } }];
            }
          }
        },
        observe: () => {
          shift = 4 - shift;
        },
        perform: async (ref, action, call) => {
          if (action.kind !== 'scrollIntoView') return;
          if (ref.id === 'status') {
            await new Promise((resolve) => setTimeout(resolve, call.timeoutMs));
          }
          if (ref.id === 'clock' || ref.id === 'status') throw engineFailure('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving');
        },
        pixels: () => ({ pixels: screenPng(WHITE, BLUE) }),
      });
      const test = `import { test, expect } from 'e2e';

test('moving mask', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('masked', { mask: [screen.getByTestId('clock')], timeout: 1000 });
});

test('moving match', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { timeout: 1000 });
});

test('unscrollable match', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByTestId('clock')).toHaveScreenshot('clock', { timeout: 1000 });
});

test('match shown while moving', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('status')).toHaveScreenshot('status', { timeout: 1000 });
});

test('moving mask in a still crop', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('region')).toHaveScreenshot('region', { mask: [screen.getByRole('img')], timeout: 1000 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome, project } = await runProject({ 'tests/moving.e2e.ts': test }, options);
      try {
        expect(attemptOf(outcome, 'moving mask').error).toMatchObject({
          code: 'ASSERTION_FAILED',
          message: expect.stringContaining('never held still: no two of'),
        });
        expect(attemptOf(outcome, 'moving mask').error?.message).toContain('the mask getByTestId("clock") moved between the last two screenshots');
        expect(attemptOf(outcome, 'moving match').error?.message).toContain('getByRole("button") moved between the last two screenshots');
        expect(attemptOf(outcome, 'unscrollable match').error).toMatchObject({
          code: 'ASSERTION_FAILED',
          message: expect.stringContaining('getByTestId("clock") cannot be cropped: the element cannot be scrolled into view: it is still moving'),
        });
        expect(attemptOf(outcome, 'match shown while moving').error?.message).toContain('getByRole("status") cannot be cropped: the element cannot be scrolled into view: it is still moving');
        expect(attemptOf(outcome, 'moving mask in a still crop').error?.message).toContain('the mask getByRole("image") moved between the last two screenshots');
        const stored = path.join(project.dir, 'tests', 'moving.e2e.ts-snapshots');
        expect(existsSync(stored)).toBe(false);

        mkdirSync(stored);
        writeFileSync(path.join(stored, `masked${SUFFIX}.png`), screenPng(WHITE, BLUE).data);
        const compared = attemptOf(await runExisting(project, options), 'moving mask');
        expect(compared.error?.message).toContain(`differ from tests/moving.e2e.ts-snapshots/masked${SUFFIX}.png; the mask getByTestId("clock") moved between the last two screenshots`);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'stores a screenshot of a screen with a secure field after a secret fill',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE), { tree: SECURE_TREE });
      const filled = `import { test, expect, secrets } from 'e2e';

test('after a fill', async ({ screen }) => {
  await screen.navigate('/');
  await screen.getByRole('button').fill(secrets.get('token'));
  await expect(screen).toHaveScreenshot('home');
});
`;
      const afterFill = await runProject(
        { 'tests/fill.e2e.ts': filled },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { secrets: { token: 'a-very-secret-token' } }) },
      );
      try {
        expect(attemptOf(afterFill.outcome, 'after a fill').error?.message).toContain(`no stored screenshot at tests/fill.e2e.ts-snapshots/home${SUFFIX}.png`);
        expect(existsSync(path.join(afterFill.project.dir, 'tests', 'fill.e2e.ts-snapshots', `home${SUFFIX}.png`))).toBe(true);
      } finally {
        afterFill.project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps waiting for a screenshot the engine did not take on a screen with a secure field',
    async () => {
      let captures = 0;
      const fake = createFakeEngine({
        tree: SECURE_TREE,
        pixels: () => {
          captures += 1;
          return undefined;
        },
      });
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'home').error).toMatchObject({
          code: 'ASSERTION_FAILED',
          message: expect.stringContaining('the engine returned no screenshot'),
        });
        expect(captures).toBeGreaterThan(1);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'reports the mismatch it saw when a later capture comes back without pixels, as a read the deadline cut short does',
    async () => {
      let captures = 0;
      let changed = false;
      const { fake } = screenEngine(() => {
        if (!changed) return screenPng(WHITE, BLUE);
        captures += 1;
        return captures === 1 ? screenPng(WHITE, RED) : undefined;
      });
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        changed = true;
        const attempt = attemptOf(await runExisting(project, options), 'home');
        expect(attempt.error?.message).toContain(`${BUTTON.width * BUTTON.height} pixels`);
        expect(attempt.artifacts.map((artifact) => path.posix.basename(artifact.path ?? ''))).toContain('home-diff.png');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'writes a missing screenshot and passes under updateSnapshots',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': SCREEN_TEST },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { updateSnapshots: true } },
      );
      try {
        expect(attemptOf(outcome, 'home').error).toBeUndefined();
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`))).toBe(true);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'replaces a stored screenshot that is not a PNG under updateSnapshots',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const stored = path.join('tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`);
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': SCREEN_TEST, [stored]: 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123\n' },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { updateSnapshots: true } },
      );
      try {
        expect(attemptOf(outcome, 'home').error).toBeUndefined();
        expect(readPng(path.join(project.dir, stored)).width).toBe(WIDTH);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'never passes a retry against the screenshot its first attempt wrote, and in CI writes none into the project, attaching it under the path it belongs at',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const local = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { retries: 1 }) });
      try {
        const result = local.outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === 'home')!;
        expect(result.status).toBe('failed');
        expect(result.attempts.map((attempt) => attempt.error?.message)).toEqual([
          expect.stringContaining('wrote this run\'s there'),
          expect.stringContaining('written earlier in this run'),
        ]);
      } finally {
        local.project.cleanup();
      }

      const ci = await runProject(
        { 'tests/home.e2e.ts': SCREEN_TEST },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { retries: 1 }), runOptions: { env: { ...process.env, CI: '1' } } },
      );
      try {
        const result = ci.outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === 'home')!;
        expect(result.status).toBe('failed');
        expect(result.attempts).toHaveLength(2);
        expect(existsSync(path.join(ci.project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);
        const attempt = result.attempts.at(-1)!;
        expect(attempt.error?.message).toContain('CI writes none');
        expect(attempt.error?.message).toContain(`\nactual: .e2e/results/${attempt.artifacts.find((artifact) => artifact.path?.includes('/snapshots/'))!.path}`);
        const kept = attempt.artifacts.find((artifact) => artifact.path?.endsWith(`snapshots/tests/home.e2e.ts-snapshots/home${SUFFIX}.png`));
        expect(kept).toBeDefined();
        expect(readPng(path.join(ci.project.dir, '.e2e', 'results', kept!.path!)).width).toBe(WIDTH);
      } finally {
        ci.project.cleanup();
      }
    },
    60_000,
  );

  it(
    'keeps stored screenshots where snapshotPathTemplate puts them, with no empty segment for a test file at the root of its directory',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const options = {
        appUrl: FAKE_APP_URL,
        config: fakeConfig(fake, { tests: ['tests/**/*.e2e.ts', '*.e2e.ts'], snapshotPathTemplate: '__screenshots__/{testFileDir}/{testFileName}/{arg}-{target}{ext}' }),
      };
      const { outcome, project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST, 'root.e2e.ts': SCREEN_TEST }, options);
      try {
        const errors = outcome.report.run.results.map((result) => result.attempts.at(-1)!.error?.message ?? '');
        expect(errors.some((message) => message.includes('no stored screenshot at __screenshots__/tests/home.e2e.ts/home-fake.png'))).toBe(true);
        expect(errors.some((message) => message.includes('no stored screenshot at __screenshots__/root.e2e.ts/home-fake.png'))).toBe(true);
        expect(existsSync(path.join(project.dir, '__screenshots__', 'tests', 'home.e2e.ts', 'home-fake.png'))).toBe(true);
        expect(existsSync(path.join(project.dir, '__screenshots__', 'root.e2e.ts', 'home-fake.png'))).toBe(true);
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);

        const second = await runExisting(project, options);
        expect(second.report.run.results.map((result) => result.attempts.at(-1)!.error)).toEqual([undefined, undefined]);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'cuts the screen to a clip, the masks painted where they fall inside it, over a hidden match\'s box too on a DOM engine only, and never over one inside a frame',
    async () => {
      const tree: SemanticNode = { ...TREE, children: [TREE.children![0]!, { ...TREE.children![1]!, states: { hidden: true } }] };
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE, 2), { tree, domClasses: true, gadget: true });
      const { fake: native } = screenEngine(() => screenPng(WHITE, BLUE, 2), { tree, platform: 'ios' });
      const test = `import { test, expect } from 'e2e';

test('clipped', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('top', { clip: { x: 90, y: 0, width: 300, height: 100 }, mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});
`;
      const framedTest = `import { test, expect } from 'e2e';

test('framed', async ({ screen }) => {
  await screen.navigate('/');
  const frame = (screen as unknown as { frame(): typeof screen }).frame();
  await expect(screen).toHaveScreenshot('framed', { clip: { x: 90, y: 0, width: 300, height: 100 }, mask: [frame.getByTestId('clock')], maskColor: '#00ff00' });
});
`;
      const { project } = await runProject({ 'tests/clip.e2e.ts': test, 'tests/framed.e2e.ts': framedTest }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      const { project: nativeProject } = await runProject({ 'tests/clip.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(native) });
      try {
        const top = readPng(path.join(project.dir, 'tests', 'clip.e2e.ts-snapshots', `top${SUFFIX}.png`));
        expect([top.width, top.height]).toEqual([300, 100]);
        expect(rgbAt(top, BUTTON.x - 90, BUTTON.y)).toEqual([...BLUE]);
        expect(rgbAt(top, 310 - 90, 15)).toEqual([0, 255, 0]);
        expect(rgbAt(top, 0, 0)).toEqual([...WHITE]);
        const framed = readPng(path.join(project.dir, 'tests', 'framed.e2e.ts-snapshots', `framed${SUFFIX}.png`));
        expect(rgbAt(framed, 310 - 90, 15)).toEqual([...WHITE]);
        const nativeTop = readPng(path.join(nativeProject.dir, 'tests', 'clip.e2e.ts-snapshots', `top${SUFFIX}.png`));
        expect(rgbAt(nativeTop, 310 - 90, 15)).toEqual([...WHITE]);
      } finally {
        project.cleanup();
        nativeProject.cleanup();
      }
    },
    30_000,
  );

  it(
    'paints maskRegions measured from the viewport into a clip, beside locator masks, and keeps the rest of the clip',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE, 2));
      const test = `import { test, expect } from 'e2e';

test('regions', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('top', {
    clip: { x: 90, y: 0, width: 300, height: 100 },
    mask: [screen.getByTestId('clock')],
    maskRegions: [{ x: 120, y: 50, width: 20, height: 20 }, { x: 80, y: 80, width: 20, height: 10 }, { x: 600, y: 0, width: 10, height: 10 }],
    maskColor: '#00ff00',
  });
});

test('whole screen regions', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('whole', { maskRegions: [{ x: 120, y: 50, width: 20, height: 20 }], maskColor: '#00ff00' });
});

test('locator regions', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { maskRegions: [{ x: 130, y: 60, width: 100, height: 100 }], maskColor: '#00ff00' });
});
`;
      const { outcome, project } = await runProject({ 'tests/regions.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'regions').error?.message).toContain('no stored screenshot');
        expect(attemptOf(outcome, 'locator regions').error?.message).toContain('no stored screenshot');
        expect(attemptOf(outcome, 'whole screen regions').error?.message).toContain('no stored screenshot');
        const directory = path.join(project.dir, 'tests', 'regions.e2e.ts-snapshots');
        const top = readPng(path.join(directory, `top${SUFFIX}.png`));
        const GREEN = [0, 255, 0];
        expect([top.width, top.height]).toEqual([300, 100]);
        expect(rgbAt(top, 100 - 90, 50)).toEqual([...BLUE]);
        expect(rgbAt(top, 119 - 90, 69)).toEqual([...BLUE]);
        expect(rgbAt(top, 120 - 90, 50)).toEqual(GREEN);
        expect(rgbAt(top, 139 - 90, 69)).toEqual(GREEN);
        expect(rgbAt(top, 140 - 90, 60)).toEqual([...WHITE]);
        expect(rgbAt(top, 129 - 90, 70)).toEqual([...WHITE]);
        expect(rgbAt(top, 0, 80)).toEqual(GREEN);
        expect(rgbAt(top, 9, 89)).toEqual(GREEN);
        expect(rgbAt(top, 10, 85)).toEqual([...WHITE]);
        expect(rgbAt(top, 0, 79)).toEqual([...WHITE]);
        expect(rgbAt(top, 310 - 90, 15)).toEqual(GREEN);
        const painted = countColor(top, GREEN);
        expect(painted).toBe(20 * 20 + 10 * 10 + 50 * 10);

        const whole = readPng(path.join(directory, `whole${SUFFIX}.png`));
        expect([whole.width, whole.height]).toEqual([WIDTH, HEIGHT]);
        expect(rgbAt(whole, 119, 50)).toEqual([...BLUE]);
        expect(rgbAt(whole, 120, 50)).toEqual(GREEN);
        expect(rgbAt(whole, 139, 69)).toEqual(GREEN);
        expect(countColor(whole, GREEN)).toBe(20 * 20);

        const button = readPng(path.join(directory, `button${SUFFIX}.png`));
        expect([button.width, button.height]).toEqual([BUTTON.width, BUTTON.height]);
        expect(rgbAt(button, 29, 19)).toEqual([...BLUE]);
        expect(rgbAt(button, 30, 9)).toEqual([...BLUE]);
        expect(rgbAt(button, 30, 10)).toEqual(GREEN);
        expect(rgbAt(button, 39, 19)).toEqual(GREEN);
        expect(countColor(button, GREEN)).toBe(10 * 10);

        const second = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(second, 'regions').error).toBeUndefined();
        expect(attemptOf(second, 'locator regions').error).toBeUndefined();
        expect(attemptOf(second, 'whole screen regions').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'passes when only pixels under maskRegions change, and paints a fractional region ending on a half-pixel tie in a clip where it falls on the uncut screen',
    async () => {
      let screen = screenPng(WHITE, BLUE, 2);
      const { fake } = screenEngine(() => screen);
      const test = `import { test, expect } from 'e2e';

test('held', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('held', {
    clip: { x: 90, y: 0, width: 300, height: 100 },
    maskRegions: [${JSON.stringify(BUTTON)}, { x: 92.3, y: 0, width: 0.2, height: 1 }],
    maskColor: '#00ff00',
  });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome, project } = await runProject({ 'tests/held.e2e.ts': test }, options);
      try {
        expect(attemptOf(outcome, 'held').error?.message).toContain('no stored screenshot');
        const held = readPng(path.join(project.dir, 'tests', 'held.e2e.ts-snapshots', `held${SUFFIX}.png`));
        expect(rgbAt(held, 2, 0)).toEqual([0, 255, 0]);
        expect(rgbAt(held, 1, 0)).toEqual([...WHITE]);
        expect(rgbAt(held, 3, 0)).toEqual([...WHITE]);
        expect(countColor(held, [0, 255, 0])).toBe(BUTTON.width * BUTTON.height + 1);

        screen = screenPng(WHITE, RED, 2);
        expect(attemptOf(await runExisting(project, options), 'held').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'paints maskRegions on a whole screen at one image pixel per CSS pixel, with no clip or locator mask',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen);
      const test = `import { test, expect } from 'e2e';

test('plain', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('plain', { maskRegions: [${JSON.stringify(BUTTON)}], maskColor: '#00ff00' });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome, project } = await runProject({ 'tests/plain.e2e.ts': test }, options);
      try {
        expect(attemptOf(outcome, 'plain').error?.message).toContain('no stored screenshot');
        const plain = readPng(path.join(project.dir, 'tests', 'plain.e2e.ts-snapshots', `plain${SUFFIX}.png`));
        expect([plain.width, plain.height]).toEqual([WIDTH, HEIGHT]);
        expect(rgbAt(plain, BUTTON.x, BUTTON.y)).toEqual([0, 255, 0]);
        expect(rgbAt(plain, BUTTON.x - 1, BUTTON.y)).toEqual([...WHITE]);
        expect(countColor(plain, [0, 255, 0])).toBe(BUTTON.width * BUTTON.height);

        screen = screenPng(WHITE, RED);
        expect(attemptOf(await runExisting(project, options), 'plain').error).toBeUndefined();
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'measures maskRegions from the page on a full page, as a clip is, not moved by the scroll',
    async () => {
      const { fake } = screenEngine(() => pagePng(HEIGHT * 3, 600), { fullPage: true });
      const test = `import { test, expect } from 'e2e';

test('page regions', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page', { fullPage: true, clip: { x: 0, y: 500, width: 200, height: 200 }, maskRegions: [{ x: 10, y: 600, width: 30, height: 40 }], maskColor: '#00ff00' });
});
`;
      const { outcome, project } = await runProject({ 'tests/page-regions.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'page regions').error?.message).toContain('no stored screenshot');
        const page = readPng(path.join(project.dir, 'tests', 'page-regions.e2e.ts-snapshots', `page${SUFFIX}.png`));
        expect([page.width, page.height]).toEqual([200, 200]);
        expect(rgbAt(page, 10, 100)).toEqual([0, 255, 0]);
        expect(rgbAt(page, 39, 139)).toEqual([0, 255, 0]);
        expect(rgbAt(page, 10, 99)).toEqual([...WHITE]);
        expect(countColor(page, [0, 255, 0])).toBe(30 * 40);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'compares the whole page on an engine that captures it, with masks moved by how far the page is scrolled',
    async () => {
      const { fake, asked } = screenEngine(() => pagePng(HEIGHT * 3, 600), { fullPage: true });
      const test = `import { test, expect } from 'e2e';

test('page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page', { fullPage: true, mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
  await expect(screen).toHaveScreenshot('footer', { fullPage: true, clip: { x: 0, y: ${HEIGHT * 3 - 100}, width: 200, height: 500 } });
});
`;
      const { project } = await runProject({ 'tests/page.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((options) => options.fullPage === true && options.pixels === true)).toBe(true);
        const directory = path.join(project.dir, 'tests', 'page.e2e.ts-snapshots');
        const page = readPng(path.join(directory, `page${SUFFIX}.png`));
        expect([page.width, page.height]).toEqual([WIDTH, HEIGHT * 3]);
        expect(rgbAt(page, 310, 600 + 15)).toEqual([0, 255, 0]);
        expect(rgbAt(page, 310, 15)).toEqual([...WHITE]);
        await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        const footer = readPng(path.join(directory, `footer${SUFFIX}.png`));
        expect([footer.width, footer.height]).toEqual([200, 100]);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'refuses fullPage on an engine that captures the viewport only and a clip on a locator before it reads the screen, and a clip outside the viewport at once',
    async () => {
      const { fake, asked } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('no full page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page', { fullPage: true });
});

test('locator clip', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { clip: { x: 0, y: 0, width: 10, height: 10 } });
});

test('clip below the viewport', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('below', { clip: { x: 0, y: ${HEIGHT + 10}, width: 10, height: 10 }, timeout: 20000 });
});
`;
      const { outcome, project } = await runProject({ 'tests/refused.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'no full page').error).toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: 'the fake engine captures the viewport only',
        });
        expect(attemptOf(outcome, 'locator clip').error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('on a locator compares the match\'s box and takes no clip'),
        });
        const below = attemptOf(outcome, 'clip below the viewport');
        expect(below.error).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(`is outside the ${WIDTH}x${HEIGHT} viewport`) });
        expect(below.durationMs).toBeLessThan(10_000);
        expect(asked).toHaveLength(1);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'paints a mask at the right place inside a locator\'s box',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('masked button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { mask: [screen.getByRole('button')], maskColor: '#00ff00' });
});
`;
      const { project } = await runProject({ 'tests/mask.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const button = readPng(path.join(project.dir, 'tests', 'mask.e2e.ts-snapshots', `button${SUFFIX}.png`));
        expect([button.width, button.height]).toEqual([BUTTON.width, BUTTON.height]);
        expect([...button.data.subarray(0, 3)]).toEqual([0, 255, 0]);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'compares the whole box of a locator taller than the viewport on an engine that captures the page, and its part on screen elsewhere',
    async () => {
      const tall = { x: 50, y: -200, width: 200, height: 800 };
      const tree: SemanticNode = { ...TREE, children: [{ ...TREE.children![0]!, rect: tall }, TREE.children![1]!] };
      const rgba = new Uint8Array(WIDTH * 1200 * 4);
      for (let y = 0; y < 1200; y += 1) {
        for (let x = 0; x < WIDTH; x += 1) rgba.set(x >= 50 && x < 250 && y >= 100 && y < 900 ? [...BLUE, 255] : [...WHITE, 255], (y * WIDTH + x) * 4);
      }
      const page: ObservationPixels = { data: new Uint8Array(encodeSync({ width: WIDTH, height: 1200, data: rgba }, { format: 'png' })), mediaType: 'image/png', scale: 1, scroll: { x: 0, y: 300 } };
      const test = `import { test, expect } from 'e2e';

test('tall', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('tall', { maskRegions: [{ x: 60, y: 10, width: 20, height: 20 }], maskColor: '#00ff00' });
});
`;
      const whole = screenEngine(() => page, { tree, fullPage: true });
      const onPage = await runProject({ 'tests/tall.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(whole.fake) });
      const viewportOnly = screenEngine(() => screenPng(WHITE, BLUE), { tree });
      const onScreen = await runProject({ 'tests/tall.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(viewportOnly.fake) });
      try {
        const stored = readPng(path.join(onPage.project.dir, 'tests', 'tall.e2e.ts-snapshots', `tall${SUFFIX}.png`));
        expect([stored.width, stored.height]).toEqual([200, 800]);
        expect(rgbAt(stored, 0, 0)).toEqual([...BLUE]);
        expect(rgbAt(stored, 199, 799)).toEqual([...BLUE]);
        expect(rgbAt(stored, 10, 210)).toEqual([0, 255, 0]);
        expect(countColor(stored, [0, 255, 0])).toBe(20 * 20);
        expect(whole.asked.some((options) => options.fullPage === true)).toBe(true);
        const part = readPng(path.join(onScreen.project.dir, 'tests', 'tall.e2e.ts-snapshots', `tall${SUFFIX}.png`));
        expect([part.width, part.height]).toEqual([200, HEIGHT]);
        expect(rgbAt(part, 10, 10)).toEqual([0, 255, 0]);
        expect(countColor(part, [0, 255, 0])).toBe(20 * 20);
        expect(viewportOnly.asked).toHaveLength(2);
      } finally {
        onPage.project.cleanup();
        onScreen.project.cleanup();
      }
    },
    60_000,
  );

  it(
    'fails on a screen of another size, on a .not that still matches, and with one screenshot before the timeout; honors threshold',
    async () => {
      let screen = screenPng(WHITE, BLUE);
      let delayMs = 0;
      const { fake } = screenEngine(() => screen, { observe: () => new Promise((resolve) => setTimeout(resolve, delayMs)) });
      const test = `import { test, expect } from 'e2e';

test('size', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('small', { timeout: 500 });
});

test('negated', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).not.toHaveScreenshot('home', { timeout: 500 });
});

test('threshold', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { timeout: 500 });
  await expect(screen).toHaveScreenshot('home', { threshold: 0, timeout: 500 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/edges.e2e.ts': test }, options);
      try {
        const directory = path.join(project.dir, 'tests', 'edges.e2e.ts-snapshots');
        writeFileSync(path.join(directory, `small${SUFFIX}.png`), encodeSync({ width: 10, height: 10, data: new Uint8Array(10 * 10 * 4).fill(255) }, { format: 'png' }));

        screen = screenPng(WHITE, [0, 0, 250]);
        const outcome = await runExisting(project, options);
        expect(attemptOf(outcome, 'size').error?.message).toContain(`a ${WIDTH}x${HEIGHT} screenshot where tests/edges.e2e.ts-snapshots/small${SUFFIX}.png is 10x10`);
        expect(attemptOf(outcome, 'negated').error?.message).toContain('the screen still matches');
        const threshold = attemptOf(outcome, 'threshold');
        expect(threshold.error?.message).toContain(`${BUTTON.width * BUTTON.height} pixels`);
        expect(threshold.steps.filter((step) => step.api === 'expect.toHaveScreenshot').map((step) => step.status)).toEqual(['passed', 'failed']);

        delayMs = 1_100;
        const late = await runProject({ 'tests/late.e2e.ts': SCREEN_TEST }, options);
        try {
          expect(attemptOf(late.outcome, 'home').error?.message).toContain('took 1 screenshot before the timeout');
        } finally {
          late.project.cleanup();
        }
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'reports the mismatch it saw when the deadline cuts off a later capture, and a capture that hung as a timeout',
    async () => {
      let armed = false;
      let observations = 0;
      let hangsAt = 3;
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen, {
        observe: async () => {
          if (!armed) return;
          observations += 1;
          if (observations !== hangsAt) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          throw engineFailure('OPERATION_TIMEOUT', 'the screenshot outlived its budget');
        },
      });
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        armed = true;
        screen = screenPng(WHITE, RED);
        const attempt = attemptOf(await runExisting(project, options), 'home');
        expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining(`${BUTTON.width * BUTTON.height} pixels`) });
        expect(attempt.artifacts.map((artifact) => path.posix.basename(artifact.path ?? ''))).toContain('home-diff.png');

        observations = 0;
        hangsAt = 2;
        const hung = attemptOf(await runExisting(project, options), 'home');
        expect(hung.error).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('timed out') });
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'passes every call without reading the screen under ignoreSnapshots, from the config or the run, and still checks its arguments',
    async () => {
      const { fake, asked } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('ignored', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home.png');
  await expect(screen.getByRole('button')).not.toHaveScreenshot('home.png');
});

test('still checked', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home.png', { treshold: 0.1 } as never);
});
`;
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': test },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { ignoreSnapshots: true }) },
      );
      try {
        const ignored = attemptOf(outcome, 'ignored');
        expect(ignored.error).toBeUndefined();
        expect(ignored.steps.filter((step) => step.api.endsWith('toHaveScreenshot')).map((step) => [step.label, step.status])).toEqual([
          ['screen vs home.png (ignored)', 'passed'],
          [expect.stringContaining('vs home.png (ignored)'), 'passed'],
        ]);
        expect(attemptOf(outcome, 'still checked').error?.code).toBe('INVALID_ARGUMENT');
        expect(asked).toEqual([]);
        expect(existsSync(path.join(project.dir, 'tests', 'home.e2e.ts-snapshots'))).toBe(false);

        const compared = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(compared, 'ignored').error?.message).toContain('no stored screenshot');
        const stored = path.join(project.dir, 'tests', 'home.e2e.ts-snapshots');
        const files = readdirSync(stored);
        const reads = asked.length;
        const byFlag = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { ignoreSnapshots: true, updateSnapshots: true } });
        expect(attemptOf(byFlag, 'ignored').error).toBeUndefined();
        expect(asked.length).toBe(reads);
        expect(readdirSync(stored)).toEqual(files);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'passes a .not on the first capture that differs',
    async () => {
      let armed = false;
      let observations = 0;
      let screen = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => screen, {
        observe: async () => {
          if (armed) observations += 1;
        },
      });
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { project } = await runProject({ 'tests/home.e2e.ts': SCREEN_TEST }, options);
      try {
        writeFileSync(
          path.join(project.dir, 'tests', 'home.e2e.ts'),
          `import { test, expect } from 'e2e';

test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).not.toHaveScreenshot('home.png', { timeout: 1000 });
});
`,
        );
        armed = true;
        screen = screenPng(WHITE, RED);
        const attempt = attemptOf(await runExisting(project, options), 'home');
        expect(attempt.error).toBeUndefined();
        expect(observations).toBe(1);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'passes no repeat against a screenshot another worker wrote in the same run, and names an unnamed one after a long title within a file name\'s bytes',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const title = 'スクリーンショット'.repeat(10);
      const test = `import { test, expect } from 'e2e';

test('${title}', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot({ timeout: 1000 });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/repeat.e2e.ts': test },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { workers: 2 }), runOptions: { repeatEach: 2 } },
      );
      try {
        const results = outcome.report.run.results.filter((result) => result.titlePath.at(-1) === title);
        expect(results).toHaveLength(2);
        expect(results.map((result) => result.status)).toEqual(['failed', 'failed']);
        const [file] = readdirSync(path.join(project.dir, 'tests', 'repeat.e2e.ts-snapshots'));
        expect(file).toMatch(/^[スクリーンショット]+-[0-9a-f]{8}-1-fake-/u);
        expect(Buffer.byteLength(file!)).toBeLessThanOrEqual(150);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'gives tests whose titles differ only in symbols unnamed screenshots of their own, and keeps the names that did not collide',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

for (const title of ['theme C', 'theme C++', 'theme D', 'checkout '.repeat(13) + 'C++', 'checkout '.repeat(13) + 'C#']) {
  test(title, async ({ screen }) => {
    await screen.navigate('/');
    await expect(screen).toHaveScreenshot({ timeout: 1000 });
  });
}

test.describe('theme', () => {
  test('C', async ({ screen }) => {
    await screen.navigate('/');
    await expect(screen).toHaveScreenshot({ timeout: 1000 });
  });
});

for (const [title, target] of [['mode A', 'fake'], ['mode A+', 'other']]) {
  test(title, { targets: [target] }, async ({ screen }) => {
    await screen.navigate('/');
    await expect(screen).toHaveScreenshot({ timeout: 1000 });
  });
}

test('mode A#', { platforms: [] }, async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot({ timeout: 1000 });
});
`;
      const targets = [{ name: 'fake', engine: fake.engine }, { name: 'other', engine: fake.engine }];
      const { project } = await runProject({ 'tests/symbols.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake, { targets }) });
      try {
        const files = readdirSync(path.join(project.dir, 'tests', 'symbols.e2e.ts-snapshots'));
        expect(files.filter((file) => /^theme-c-[0-9a-f]{8}-1-fake-/u.test(file))).toHaveLength(3);
        expect(files).toContain(`theme-d-1${SUFFIX}.png`);
        expect(files).toContain(`${'checkout-'.repeat(11)}c-23f101c4-1${SUFFIX}.png`);
        expect(files).toContain(`${'checkout-'.repeat(11)}c-c92879d6-1${SUFFIX}.png`);
        expect(files).toContain(`mode-a-1${SUFFIX}.png`);
        expect(files).toContain(`mode-a-1-other-${process.platform}.png`);
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it.each([
    ['a name with a path separator', `'../home'`, 'name must be a file name'],
    ['an unknown option', `'home', { animations: 'disabled' }`, '"animations"'],
    ['a fullPage that is not a boolean', `'home', { fullPage: 'yes' }`, 'fullPage must be a boolean'],
    ['an empty clip', `'home', { clip: { x: 0, y: 0, width: 0, height: 10 } }`, 'clip must be { x, y, width, height }'],
    ['maskRegions that are not an array', `'home', { maskRegions: { x: 0, y: 0, width: 10, height: 10 } }`, 'maskRegions must be an array of { x, y, width, height } rectangles'],
    ['a mask region with no height', `'home', { maskRegions: [{ x: 0, y: 0, width: 10, height: 0 }] }`, 'maskRegions[0] must be { x, y, width, height }'],
    ['a mask region with a coordinate that is not finite', `'home', { maskRegions: [{ x: 0, y: 0, width: 10, height: 10 }, { x: Infinity, y: 0, width: 10, height: 10 }] }`, 'maskRegions[1] must be { x, y, width, height }'],
    ['a mask region that is a locator', `'home', { maskRegions: [screen.getByTestId('clock')] }`, 'maskRegions[0] must be { x, y, width, height }'],
    ['a mask region that is a hole in the array', `'home', { maskRegions: [, { x: 0, y: 0, width: 10, height: 10 }] }`, 'maskRegions[0] must be { x, y, width, height }'],
    ['maskRegions that are an empty sparse array', `'home', { maskRegions: new Array(1) }`, 'maskRegions[0] must be { x, y, width, height }'],
    ['a mask region with an unknown key', `'home', { maskRegions: [{ x: 0, y: 0, w: 10, height: 10 }] }`, '"w"'],
    ['a threshold above 1', `'home', { threshold: 2 }`, 'threshold must be a number from 0 to 1'],
    ['a negative timeout', `'home', { timeout: -1 }`, 'timeout must be a finite number of milliseconds, 0 or more'],
    ['a mask that is not a locator', `'home', { mask: ['#clock'] }`, 'mask must be an array of locators'],
    ['a mask color that is not #rrggbb', `'home', { maskColor: 'red' }`, 'maskColor must be a color written #rrggbb'],
    ['a scale that is not css or device', `'home', { scale: 'native' }`, 'scale must be "css" or "device"'],
    ['a name too long for a file name', `'${'あ'.repeat(60)}'`, 'at most 150 bytes'],
  ])('refuses %s before it reads the screen', async (_label, args, message) => {
    const { fake, asked } = screenEngine(() => screenPng(WHITE, BLUE));
    const test = `import { test, expect } from 'e2e';

test('invalid', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot(${args});
});
`;
    const { outcome, project } = await runProject({ 'tests/invalid.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
    try {
      const error = attemptOf(outcome, 'invalid').error;
      expect(error?.code).toBe('INVALID_ARGUMENT');
      expect(error?.message).toContain(message);
      expect(asked).toEqual([]);
    } finally {
      project.cleanup();
    }
  }, 30_000);

  it(
    'refuses a .not with nothing stored to differ from',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('negated', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).not.toHaveScreenshot('home');
});
`;
      const { outcome, project } = await runProject({ 'tests/negated.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const error = attemptOf(outcome, 'negated').error;
        expect(error?.code).toBe('ASSERTION_FAILED');
        expect(error?.message).toContain('no stored screenshot');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'fails a locator under a missing frame as an assertion, not a missing locator',
    async () => {
      const fake = createFakeEngine({
        tree: TREE,
        locate: () => {
          throw engineFailure('FRAME_NOT_FOUND', 'no frame matches "#late"', true);
        },
        pixels: () => ({ pixels: screenPng(WHITE, BLUE) }),
      });
      const test = `import { test, expect } from 'e2e';

test('framed', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button', { timeout: 300 });
});
`;
      const { outcome, project } = await runProject({ 'tests/framed.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        expect(attemptOf(outcome, 'framed').error).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('no node matches') });
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'opens a locator and a screen screenshot failure with the caller\'s message, when none is stored, in CI too, and on a mismatch',
    async () => {
      let shown = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => shown);
      const test = `import { test, expect } from 'e2e';

test('button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button', { name: 'Submit' }), 'the button kept its style').toHaveScreenshot('button', { timeout: 1000 });
});

test('page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen, 'the page kept its look').toHaveScreenshot('page', { timeout: 1000 });
});
`;
      const options = { appUrl: FAKE_APP_URL, config: fakeConfig(fake) };
      const { outcome: ci, project } = await runProject(
        { 'tests/labelled.e2e.ts': test },
        { ...options, runOptions: { env: { ...process.env, CI: '1' } } },
      );
      try {
        for (const [title, message] of [['button', 'the button kept its style'], ['page', 'the page kept its look']] as const) {
          const error = attemptOf(ci, title).error;
          expect(error?.message.startsWith(`${message}: expect.toHaveScreenshot failed\nno stored screenshot at `), title).toBe(true);
          expect(error?.message, title).toContain('CI writes none');
        }
        const outcome = await runExisting(project, options);
        for (const [title, message] of [['button', 'the button kept its style'], ['page', 'the page kept its look']] as const) {
          expect(attemptOf(outcome, title).error?.message.startsWith(`${message}: expect.toHaveScreenshot failed\nno stored screenshot at `), title).toBe(true);
        }
        shown = screenPng(WHITE, RED);
        const changed = await runExisting(project, options);
        for (const [title, message] of [['button', 'the button kept its style'], ['page', 'the page kept its look']] as const) {
          const error = attemptOf(changed, title).error;
          expect(error?.code, title).toBe('ASSERTION_FAILED');
          expect(error?.message.startsWith(`${message}: expect.toHaveScreenshot failed\n`), title).toBe(true);
          expect(error?.message, title).toContain('pixels');
        }
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'opens a negated locator and screen screenshot failure with the caller\'s message',
    async () => {
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE));
      const test = `import { test, expect } from 'e2e';

test('labelled', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button', { name: 'Submit' }), 'the button restyled').not.toHaveScreenshot('button');
});

test('labelled screen', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen, 'the page changed').not.toHaveScreenshot('page');
});
`;
      const { outcome, project } = await runProject({ 'tests/labelled.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const error = attemptOf(outcome, 'labelled').error;
        expect(error?.code).toBe('ASSERTION_FAILED');
        expect(error?.message.startsWith('the button restyled: expect.not.toHaveScreenshot failed\nno stored screenshot')).toBe(true);
        const screenError = attemptOf(outcome, 'labelled screen').error;
        expect(screenError?.code).toBe('ASSERTION_FAILED');
        expect(screenError?.message.startsWith('the page changed: expect.not.toHaveScreenshot failed\nno stored screenshot')).toBe(true);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'preserves unmodified PNG bytes verbatim on baseline write and matches byte-identical captures',
    async () => {
      const raw = screenPng(WHITE, BLUE);
      const { fake } = screenEngine(() => raw);
      const suite = `import { test, expect } from 'e2e';

test('home', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('home', { timeout: 1000 });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/home.e2e.ts': suite },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions: { updateSnapshots: true } },
      );
      try {
        const stored = path.join(project.dir, 'tests', 'home.e2e.ts-snapshots', `home${SUFFIX}.png`);
        expect(attemptOf(outcome, 'home').status).toBe('passed');
        expect(Buffer.compare(readFileSync(stored), raw.data)).toBe(0);
        const second = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(second, 'home').status).toBe('passed');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'captures native device pixels with scale: "device" for screen, locator, clip, fullPage, and masks, and honors config.expect.toHaveScreenshot.scale',
    async () => {
      const raw3x = screenPng(WHITE, BLUE, 3);
      const { fake: fake3x } = screenEngine(() => raw3x);
      const screenAndLocatorTest = `import { test, expect } from 'e2e';

test('device screen', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('screen-3x', { scale: 'device' });
});

test('device masked screen', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('screen-masked-3x', { scale: 'device', mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});

test('device button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button-3x', { scale: 'device' });
});

test('device masked button', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('button')).toHaveScreenshot('button-masked-3x', { scale: 'device', mask: [screen.getByRole('button')], maskColor: '#00ff00' });
});
`;
      const { project: p3x } = await runProject(
        { 'tests/device.e2e.ts': screenAndLocatorTest },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fake3x), runOptions: { updateSnapshots: true } },
      );
      try {
        const directory = path.join(p3x.dir, 'tests', 'device.e2e.ts-snapshots');
        const storedScreen = path.join(directory, `screen-3x${SUFFIX}.png`);
        expect(Buffer.compare(readFileSync(storedScreen), raw3x.data)).toBe(0);
        const full = readPng(storedScreen);
        expect([full.width, full.height]).toEqual([WIDTH * 3, HEIGHT * 3]);

        const maskedScreen = readPng(path.join(directory, `screen-masked-3x${SUFFIX}.png`));
        expect([maskedScreen.width, maskedScreen.height]).toEqual([WIDTH * 3, HEIGHT * 3]);
        expect(rgbAt(maskedScreen, 900, 30)).toEqual([0, 255, 0]);
        expect(rgbAt(maskedScreen, 1049, 59)).toEqual([0, 255, 0]);
        expect(rgbAt(maskedScreen, 899, 30)).toEqual([...WHITE]);

        const button = readPng(path.join(directory, `button-3x${SUFFIX}.png`));
        expect([button.width, button.height]).toEqual([BUTTON.width * 3, BUTTON.height * 3]);
        expect(rgbAt(button, 0, 0)).toEqual([...BLUE]);
        expect(rgbAt(button, BUTTON.width * 3 - 1, BUTTON.height * 3 - 1)).toEqual([...BLUE]);

        const maskedButton = readPng(path.join(directory, `button-masked-3x${SUFFIX}.png`));
        expect([maskedButton.width, maskedButton.height]).toEqual([BUTTON.width * 3, BUTTON.height * 3]);
        expect(rgbAt(maskedButton, 0, 0)).toEqual([0, 255, 0]);
        expect(rgbAt(maskedButton, BUTTON.width * 3 - 1, BUTTON.height * 3 - 1)).toEqual([0, 255, 0]);
      } finally {
        p3x.cleanup();
      }

      const { fake: fake2x } = screenEngine(() => screenPng(WHITE, BLUE, 2));
      const clipAndConfigTest = `import { test, expect } from 'e2e';

test('config device default', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('from-config');
});

test('per-call css override', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('override-css', { scale: 'css' });
});

test('device clip with mask', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('clipped-2x', { clip: { x: 90, y: 0, width: 300, height: 100 }, mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});

test('device clip outside viewport', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('outside', { clip: { x: 0, y: ${HEIGHT + 10}, width: 10, height: 10 }, timeout: 5000 });
});
`;
      const { outcome: clipOutcome, project: p2x } = await runProject(
        { 'tests/config-scale.e2e.ts': clipAndConfigTest },
        {
          appUrl: FAKE_APP_URL,
          config: fakeConfig(fake2x, { expect: { toHaveScreenshot: { scale: 'device' } } }),
          runOptions: { updateSnapshots: true },
        },
      );
      try {
        const directory = path.join(p2x.dir, 'tests', 'config-scale.e2e.ts-snapshots');
        const fromConfig = readPng(path.join(directory, `from-config${SUFFIX}.png`));
        expect([fromConfig.width, fromConfig.height]).toEqual([WIDTH * 2, HEIGHT * 2]);

        const overrideCss = readPng(path.join(directory, `override-css${SUFFIX}.png`));
        expect([overrideCss.width, overrideCss.height]).toEqual([WIDTH, HEIGHT]);

        const clipped = readPng(path.join(directory, `clipped-2x${SUFFIX}.png`));
        expect([clipped.width, clipped.height]).toEqual([600, 200]);
        expect(rgbAt(clipped, (BUTTON.x - 90) * 2, BUTTON.y * 2)).toEqual([...BLUE]);
        expect(rgbAt(clipped, (310 - 90) * 2, 15 * 2)).toEqual([0, 255, 0]);
        expect(rgbAt(clipped, 0, 0)).toEqual([...WHITE]);

        const outside = attemptOf(clipOutcome, 'device clip outside viewport');
        expect(outside.error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining(`is outside the ${WIDTH}x${HEIGHT} viewport`),
        });
      } finally {
        p2x.cleanup();
      }

      const { fake: fakePage2x } = screenEngine(() => pagePng(HEIGHT * 3, 600, 2), { fullPage: true });
      const pageTest = `import { test, expect } from 'e2e';

test('device fullPage', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page-2x', { fullPage: true, scale: 'device', mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
  await expect(screen).toHaveScreenshot('footer-2x', { fullPage: true, scale: 'device', clip: { x: 0, y: ${HEIGHT * 3 - 100}, width: 200, height: 500 } });
});
`;
      const { project: pPage } = await runProject(
        { 'tests/page-device.e2e.ts': pageTest },
        { appUrl: FAKE_APP_URL, config: fakeConfig(fakePage2x), runOptions: { updateSnapshots: true } },
      );
      try {
        const directory = path.join(pPage.dir, 'tests', 'page-device.e2e.ts-snapshots');
        const page = readPng(path.join(directory, `page-2x${SUFFIX}.png`));
        expect([page.width, page.height]).toEqual([WIDTH * 2, HEIGHT * 3 * 2]);
        expect(rgbAt(page, 310 * 2, (600 + 15) * 2)).toEqual([0, 255, 0]);
        expect(rgbAt(page, 310 * 2, 15 * 2)).toEqual([...WHITE]);
        const footer = readPng(path.join(directory, `footer-2x${SUFFIX}.png`));
        expect([footer.width, footer.height]).toEqual([400, 200]);
      } finally {
        pPage.cleanup();
      }
    },
    60_000,
  );

  it(
    'scales fractional maskRegions to device pixels with scale: "device" on a screen, a clip, a locator, and a full page, and covers a fractional DOM mask snapped either way but none of a collapsed one',
    async () => {
      const region = { x: 120.5, y: 50.5, width: 10, height: 10.25 };
      const tree = { ...TREE, children: [TREE.children![0]!, { ...TREE.children![1]!, rect: { x: 161.25, y: 11.6, width: 101.6, height: 40.8 } }] };
      const { fake } = screenEngine(() => screenPng(WHITE, BLUE, 2), { tree, domClasses: true });
      const test = `import { test, expect } from 'e2e';

const options = { scale: 'device', maskRegions: [${JSON.stringify(region)}], maskColor: '#00ff00' };

test('regions', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('css', { ...options, scale: 'css' });
  await expect(screen).toHaveScreenshot('whole', options);
  await expect(screen).toHaveScreenshot('clipped', { ...options, clip: { x: 90.25, y: 10.25, width: 100, height: 100 } });
  await expect(screen.getByRole('button')).toHaveScreenshot('button', options);
  await expect(screen).toHaveScreenshot('masked', { scale: 'device', mask: [screen.getByTestId('clock')], maskColor: '#00ff00' });
});
`;
      const pageTree = { ...TREE, children: [TREE.children![0]!, { ...TREE.children![1]!, rect: { x: 50.25, y: 120.5, width: 30, height: 0 } }] };
      const { fake: pageFake } = screenEngine(() => pagePng(HEIGHT * 3, 600, 2), { fullPage: true, tree: pageTree, domClasses: true });
      const pageTest = `import { test, expect } from 'e2e';

test('page', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('page', {
    fullPage: true,
    scale: 'device',
    clip: { x: 0, y: 650, width: 200, height: 100 },
    maskRegions: [{ x: 10.5, y: 700.5, width: 10, height: 10 }],
    mask: [screen.getByTestId('clock')],
    maskColor: '#00ff00',
  });
});
`;
      const runOptions = { updateSnapshots: true };
      const onScreen = await runProject({ 'tests/regions.e2e.ts': test }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake), runOptions });
      const onPage = await runProject({ 'tests/regions.e2e.ts': pageTest }, { appUrl: FAKE_APP_URL, config: fakeConfig(pageFake), runOptions });
      try {
        expect(attemptOf(onScreen.outcome, 'regions').error).toBeUndefined();
        expect(attemptOf(onPage.outcome, 'page').error).toBeUndefined();
        const cases = [
          { project: onScreen.project, name: 'css', size: [WIDTH, HEIGHT], first: [121, 51], last: [130, 60], around: BLUE },
          { project: onScreen.project, name: 'whole', size: [WIDTH * 2, HEIGHT * 2], first: [241, 101], last: [260, 121], around: BLUE },
          { project: onScreen.project, name: 'clipped', size: [200, 200], first: [60, 80], last: [79, 100], around: BLUE },
          { project: onScreen.project, name: 'button', size: [BUTTON.width * 2, BUTTON.height * 2], first: [41, 1], last: [60, 21], around: BLUE },
          { project: onPage.project, name: 'page', size: [400, 200], first: [21, 101], last: [40, 120], around: WHITE },
          { project: onScreen.project, name: 'masked', size: [WIDTH * 2, HEIGHT * 2], first: [322, 23], last: [525, 104], around: WHITE },
        ] as const;
        for (const { project, name, size, first, last, around } of cases) {
          const image = readPng(path.join(project.dir, 'tests', 'regions.e2e.ts-snapshots', `${name}${SUFFIX}.png`));
          expect([image.width, image.height], name).toEqual(size);
          expect(rgbAt(image, first[0], first[1]), name).toEqual([0, 255, 0]);
          expect(rgbAt(image, last[0], last[1]), name).toEqual([0, 255, 0]);
          expect(rgbAt(image, first[0] - 1, first[1]), name).toEqual([...around]);
          expect(rgbAt(image, first[0], first[1] - 1), name).toEqual([...around]);
          expect(countColor(image, [0, 255, 0]), name).toBe((last[0] - first[0] + 1) * (last[1] - first[1] + 1));
        }
      } finally {
        onScreen.project.cleanup();
        onPage.project.cleanup();
      }
    },
    60_000,
  );

  it(
    'rejects identical truncated PNG bytes and unreadable stored paths as INVALID_ARGUMENT',
    async () => {
      const truncated = screenPng(WHITE, BLUE).data.subarray(0, 33);
      const { fake } = screenEngine(() => ({ data: truncated, mediaType: 'image/png', scale: 1 }));
      const suite = `import { test, expect } from 'e2e';

test('corrupt', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen).toHaveScreenshot('corrupt', { timeout: 1000 });
});
`;
      const { project } = await runProject({ 'tests/corrupt.e2e.ts': suite }, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
      try {
        const storedFile = path.join(project.dir, 'tests', 'corrupt.e2e.ts-snapshots', `corrupt${SUFFIX}.png`);
        mkdirSync(path.dirname(storedFile), { recursive: true });
        writeFileSync(storedFile, truncated);
        const corruptRun = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(corruptRun, 'corrupt').error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('could not read the stored screenshot'),
        });
        rmSync(storedFile, { force: true });
        mkdirSync(storedFile, { recursive: true });
        const dirRun = await runExisting(project, { appUrl: FAKE_APP_URL, config: fakeConfig(fake) });
        expect(attemptOf(dirRun, 'corrupt').error).toMatchObject({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('could not read the stored screenshot'),
        });
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );
});
