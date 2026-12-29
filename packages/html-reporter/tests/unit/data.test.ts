import type { Report } from 'e2e';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  attemptNetwork,
  buildModel,
  formatBytes,
  formatDuration,
  formatTokens,
  loadWarnings,
  prettyBody,
  selectedTarget,
  shortenLoopbackUrl,
  statusTabs,
  stepDepths,
  timedVideos,
  verdictAttempt,
  videoName,
  videoPosition,
  type Artifact,
  type Step,
} from '../../app/data.ts';
import { ListView } from '../../app/list.tsx';
import { bindRouteListeners, replaceRoute, useRoute } from '../../app/route.ts';
import { TestView } from '../../app/test.tsx';
import { NetworkPanel } from '../../app/network.tsx';
import fixture from '../../../e2e/schema/fixtures/report-v1.valid.json' with { type: 'json' };

const REPORT = fixture as unknown as Report;

describe('the run summary', () => {
  const renderList = (run: typeof REPORT.run) =>
    renderToStaticMarkup(
      createElement(ListView, {
        model: buildModel({ report: { ...REPORT, run }, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} }),
        status: 'all',
        search: '',
        target: undefined,
      }),
    );

  it('shows the recorded run duration. For older reports the duration comes from the timestamps', () => {
    const report = { ...REPORT, run: { ...REPORT.run, durationMs: 765 } };
    const model = buildModel({ report, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} });
    const page = createElement(ListView, { model, status: 'all', search: '', target: undefined });

    expect(renderToStaticMarkup(page)).toContain('>765ms<');
    delete model.run.durationMs;
    expect(renderToStaticMarkup(page)).toContain('>1.0s<');
  });

  it('shows the flaky docs hint only for non-explore CI runs with flaky tests', () => {
    const { ci, explore: _explore, merge, systemLoad: _load, ...local } = REPORT.run;
    const [first, ...rest] = local.results;
    const withFlaky = [{ ...first!, status: 'flaky' as const }, ...rest.map((r) => ({ ...r, status: 'passed' as const }))];
    const allPassed = local.results.map((r) => ({ ...r, status: 'passed' as const }));

    const directCi = renderList({ ...local, ci: ci!, results: withFlaky });
    expect(directCi).toContain('aria-label="Flaky tests"');
    expect(directCi).toContain('https://e2e.com/docs/debugging#flaky-tests');

    const mergedCi = renderList({ ...local, results: withFlaky, merge: { ...merge!, shards: [{ ...merge!.shards[0]!, ci: ci! }] } });
    expect(mergedCi).toContain('aria-label="Flaky tests"');

    expect(renderList({ ...local, results: withFlaky })).not.toContain('aria-label="Flaky tests"');
    expect(renderList({ ...local, ci: ci!, results: allPassed })).not.toContain('aria-label="Flaky tests"');
    expect(renderList({ ...local, ci: ci!, results: withFlaky, explore: REPORT.run.explore })).not.toContain('aria-label="Flaky tests"');
  });
});

describe('loadWarnings', () => {
  const { merge, systemLoad, ...single } = REPORT.run;
  const shards = merge!.shards;
  const load = systemLoad!;

  it('names each overloaded shard of a merged run by its index, and skips the ones that kept up', () => {
    const run = {
      ...single,
      merge: {
        ...merge!,
        shards: [
          { ...shards[0]!, systemLoad: { ...load, warning: 'first overloaded' } },
          { ...shards[1]!, systemLoad: { ...load, warning: undefined } },
          { ...shards[1]!, index: 3, systemLoad: { ...load, warning: 'third overloaded' } },
        ],
      },
    };
    expect(loadWarnings(run)).toEqual([
      { shard: 1, text: 'first overloaded' },
      { shard: 3, text: 'third overloaded' },
    ]);
  });

  const page = (run: typeof REPORT.run) =>
    renderToStaticMarkup(
      createElement(ListView, {
        model: buildModel({ report: { ...REPORT, run }, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} }),
        status: 'all',
        search: '',
        target: undefined,
      }),
    );

  it('shows in the run header only when there is one', () => {
    const own = page({ ...single, systemLoad: load });
    expect(own).toContain(`aria-label="System load"`);
    expect(own).toContain(`<span>${load.warning}</span>`);
    expect(own).not.toMatch(/>shard \d+</);
    expect(page(single)).not.toContain('System load');
  });

  it('labels a merged shard\'s warning with its index', () => {
    const run = { ...single, merge: { ...merge!, shards: [{ ...shards[0]!, index: 2, systemLoad: { ...load, warning: 'second overloaded' } }] } };
    expect(page(run)).toMatch(/<span class="e2e-tag[^"]*">shard 2<\/span><span>second overloaded<\/span>/);
  });
});

describe('serial members', () => {
  it('keeps the original failure when the retry never reached the member', () => {
    const model = buildModel({ report: REPORT, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} });
    const result = model.results.find((candidate) => candidate.serialGroupId === 'serial-example')!;
    const attempts = model.attempts(result);
    expect(verdictAttempt(result, attempts)?.durationMs).toBe(1250);
    expect(attempts.at(-1)?.durationMs).toBe(0);
  });

  it('shows the hook that blocked a rerun without offering a failure prompt for the skipped member', () => {
    const report = structuredClone(REPORT);
    const group = report.run.serialGroups[0]!;
    const retry = group.attempts[1]!;
    retry.error = { category: 'test', code: 'HOOK_FAILED', message: 'beforeAll failed: setup exploded', retryable: false };
    const member = retry.members[0]!;
    member.status = 'skipped';
    member.skip = { cause: 'hook-failed', reason: retry.error.message };
    const result = report.run.results.find((each) => each.serialGroupId === group.id)!;
    const model = buildModel({ report, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} });
    const page = renderToStaticMarkup(createElement(TestView, { model, result, attemptParam: '2' }));
    expect(page).toContain(retry.error.message);
    expect(page).not.toContain('copy prompt');
  });

  it('keeps a sibling\'s error off passed and skipped members and falls back to the group error for failures', () => {
    const [group] = REPORT.run.serialGroups;
    const [attempt] = group!.attempts;
    const [member] = attempt!.members;
    const result = REPORT.run.results.find((candidate) => candidate.serialGroupId === group!.id);
    const failure = REPORT.run.results.flatMap((each) => each.attempts).find((each) => each.error !== undefined)!.error!;
    const members = [
      { ...member!, testId: 'failed', status: 'failed', error: failure },
      { ...member!, testId: 'passed', status: 'passed' },
      { ...member!, testId: 'skipped', status: 'skipped' },
      { ...member!, testId: 'failed in afterAll', status: 'failed' },
    ] as const;
    const model = buildModel({
      report: {
        ...REPORT,
        run: {
          ...REPORT.run,
          results: members.map(({ testId }) => ({ ...result!, testId, selected: true })),
          serialGroups: [{ ...group!, attempts: [{ ...attempt!, error: failure, members }] }],
        },
      },
      media: { mode: 'none' },
      resultsDir: '.e2e/results',
      traces: {},
      sources: {},
    });
    expect(model.results.map((each) => [each.testId, model.attempts(each)[0]?.error?.message])).toEqual([
      ['failed', failure.message],
      ['passed', undefined],
      ['skipped', undefined],
      ['failed in afterAll', failure.message],
    ]);
  });
});

describe('a failed test whose retry the run interrupted', () => {
  it('shows the failure in the list and by default, and keeps the interrupted retry selectable', () => {
    const passed = REPORT.run.results.find((candidate) => candidate.attempts[0]?.error !== undefined)!;
    const [attempt] = passed.attempts;
    const result = {
      ...passed,
      status: 'failed',
      attempts: [
        { ...attempt!, index: 0, status: 'failed', durationMs: 1234, error: { ...attempt!.error!, message: 'card declined' } },
        { ...attempt!, index: 1, status: 'interrupted', durationMs: 4, error: { ...attempt!.error!, message: 'run interrupted in phase body' } },
      ],
    } as const;
    const model = buildModel({ report: { ...REPORT, run: { ...REPORT.run, results: [result] } }, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} });
    const list = renderToStaticMarkup(createElement(ListView, { model, status: 'all', search: '', target: undefined }));
    const view = (attemptParam: string | null) => renderToStaticMarkup(createElement(TestView, { model, result, attemptParam }));

    expect(list).toContain('card declined');
    expect(list).toContain('>1.2s<');
    expect(list).not.toContain('run interrupted');
    expect(view(null)).toContain('card declined');
    expect(view(null)).not.toContain('run interrupted');
    expect(view('2')).toContain('run interrupted in phase body');
  });
});

describe('formatDuration', () => {
  it('rounds before choosing the unit, so the value carries over', () => {
    expect(formatDuration(999.6)).toBe('1.0s');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(59_949)).toBe('59.9s');
    expect(formatDuration(59_960)).toBe('1m 0s');
    expect(formatDuration(119_600)).toBe('2m 0s');
  });
});

describe('formatTokens', () => {
  it('rounds before choosing the unit, so the value carries over', () => {
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1_000)).toBe('1.0k');
    expect(formatTokens(12_400)).toBe('12.4k');
    expect(formatTokens(999_949)).toBe('999.9k');
    expect(formatTokens(999_950)).toBe('1.0M');
    expect(formatTokens(2_500_000)).toBe('2.5M');
  });
});

describe('selectedTarget', () => {
  const two = new Set(['web', 'mobile']);
  const one = new Set(['web']);

  it('answers the target a multi-target run carries', () => {
    expect(selectedTarget(two, 'mobile')).toBe('mobile');
  });

  it('answers none for a target the run did not carry, or for no value at all', () => {
    expect(selectedTarget(two, 'tablet')).toBeUndefined();
    expect(selectedTarget(two, null)).toBeUndefined();
    expect(selectedTarget(two, undefined)).toBeUndefined();
  });

  it('answers none on a single-target run, which renders no tab that could clear the choice', () => {
    expect(selectedTarget(one, 'web')).toBeUndefined();
  });
});

describe('statusTabs', () => {
  const counts = { all: 3, failed: 0, flaky: 0, passed: 2, skipped: 1, interrupted: 0 };

  it('keeps every status with results, in tab order, with all first', () => {
    expect(statusTabs(counts, 'all')).toEqual(['all', 'passed', 'skipped']);
  });

  it('keeps the active tab even at 0, so a filter never strands itself', () => {
    expect(statusTabs(counts, 'failed')).toEqual(['all', 'failed', 'passed', 'skipped']);
  });
});

describe('stepDepths', () => {
  it('counts the test.step calls around each step', () => {
    const step = (index: number, parent?: number): Step => ({ index, ...(parent === undefined ? {} : { parent }) }) as Step;
    const steps = [step(0), step(1, 0), step(2, 1), step(3, 0), step(4)];
    expect(steps.map(stepDepths(steps))).toEqual([0, 1, 2, 1, 0]);
  });
});

describe('videos of a test that drove a second session', () => {
  const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
  const video = (id: string, startedAt: string, actor?: string): Artifact => ({
    id, kind: 'video', mediaType: 'video/webm', path: `t/attempt-1/video/${id}.webm`, startedAt,
    redaction: 'incomplete', producer: { kind: 'attempt' }, ...(actor === undefined ? {} : { actor }),
  });
  const step = (startedAt: string, actor?: string): Step => ({ startedAt, ...(actor === undefined ? {} : { actor }) }) as Step;
  const videos = timedVideos([video('video', at(0)), video('video-part2', at(10)), video('launch-1', at(2), 'launch-1')], { mode: 'link', base: 'results' });

  it('switches parts at the exact start of the next recording in the same session', () => {
    expect(videoPosition(step(at(5)), videos)).toEqual({ video: 0, seconds: 5 });
    expect(videoPosition(step(at(10)), videos)).toEqual({ video: 2, seconds: 0 });
    expect(videoPosition(step(at(12)), videos)).toEqual({ video: 2, seconds: 2 });
  });

  it('keeps seeking in the other session across the switch', () => {
    expect(videoPosition(step(at(2), 'launch-1'), videos)).toEqual({ video: 1, seconds: 0 });
    expect(videoPosition(step(at(12), 'launch-1'), videos)).toEqual({ video: 1, seconds: 10 });
  });

  it('uses the last part in artifact order when two parts start together', () => {
    const tied = timedVideos([video('video', at(2)), video('video-part2', at(2))], { mode: 'link', base: 'results' });
    expect(videoPosition(step(at(1)), tied)).toEqual({ video: 0, seconds: 0 });
    expect(videoPosition(step(at(2)), tied)).toEqual({ video: 1, seconds: 0 });
    expect(videoPosition(step(at(3)), tied)).toEqual({ video: 1, seconds: 1 });
  });

  it('clamps early steps to the first recording of their session, if any', () => {
    expect(videoPosition(step(at(1), 'launch-1'), videos)).toEqual({ video: 1, seconds: 0 });
    expect(videoPosition(step(at(5), 'launch-2'), videos)).toBeUndefined();
  });

  it('names each recording by its session, and the test\'s own parts by number', () => {
    expect(videos.map((each) => videoName(each, videos))).toEqual(['test part 1', 'launch-1', 'test part 2']);
    const alone = timedVideos([video('video', at(0)), video('video-part2', at(10))], { mode: 'link', base: 'results' });
    expect(alone.map((each) => videoName(each, alone))).toEqual(['part 1', 'part 2']);
  });
});

function RouteProbe() {
  const params = useRoute();
  return createElement('span', null, params.get('q') ?? '');
}

describe('TestView portrait layout', () => {
  it('gives steps full width on mobile tests when no video is rendered, and reserves the 22rem column only with video', () => {
    const baseResult = REPORT.run.results.find((candidate) => candidate.attempts.length > 0)!;
    const mobileNoVideo = { ...baseResult, platform: 'android', attempts: [{ ...baseResult.attempts[0]!, artifacts: [] }] };
    const noVideoHtml = renderToStaticMarkup(
      createElement(TestView, {
        model: buildModel({ report: { ...REPORT, run: { ...REPORT.run, results: [mobileNoVideo] } }, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} }),
        result: mobileNoVideo,
        attemptParam: null,
      }),
    );
    expect(noVideoHtml).not.toContain('md:grid-cols-[22rem_minmax(0,1fr)]');

    const withVideo = {
      ...mobileNoVideo,
      attempts: [
        {
          ...mobileNoVideo.attempts[0]!,
          artifacts: [
            {
              id: 'vid-1',
              kind: 'video' as const,
              mediaType: 'video/webm',
              path: 't/attempt-1/video.webm',
              startedAt: mobileNoVideo.attempts[0]!.startedAt,
              redaction: 'incomplete' as const,
              producer: { kind: 'attempt' as const },
            },
          ],
        },
      ],
    };
    const withVideoHtml = renderToStaticMarkup(
      createElement(TestView, {
        model: buildModel({ report: { ...REPORT, run: { ...REPORT.run, results: [withVideo] } }, media: { mode: 'link', base: 'results' }, resultsDir: '.e2e/results', traces: {}, sources: {} }),
        result: withVideo,
        attemptParam: null,
      }),
    );
    expect(withVideoHtml).toContain('md:grid-cols-[22rem_minmax(0,1fr)]');
  });
});

describe('sandboxed iframe routing', () => {
  it.each([
    ['srcdoc', 'about:srcdoc', 'https://github.com/octo/app/pull/1/artifacts/1'],
    ['viewscreen', 'https://viewscreen.githubusercontent.com/view/embedded_html?url=client://sandbox', 'https://viewscreen.githubusercontent.com/view/embedded_html?url=client://sandbox'],
  ])('clears the in-memory search filter when clicking All tests (#) again in %s', (_mode, href, baseURI) => {
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<(event: MouseEvent) => void>>();
    const dispatched: string[] = [];
    const location = { href, hash: '#' };
    const fakeWindow = {
      history: {
        replaceState() {
          throw new DOMException('blocked', 'SecurityError');
        },
      },
      location,
      addEventListener(type: string, fn: () => void) {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener(type: string, fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
      dispatchEvent(event: Event) {
        dispatched.push(event.type);
        for (const fn of winListeners.get(event.type) ?? []) fn();
        return true;
      },
    };
    const fakeDocument = {
      baseURI,
      addEventListener(type: string, fn: (event: MouseEvent) => void) {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener(type: string, fn: (event: MouseEvent) => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    class FakeElement {
      private readonly anchorHref: string;
      constructor(anchorHref: string) {
        this.anchorHref = anchorHref;
      }
      closest(selector: string) {
        return selector === 'a[href^="#"]' ? this : null;
      }
      getAttribute(name: string) {
        return name === 'href' ? this.anchorHref : null;
      }
      hasAttribute() {
        return false;
      }
    }

    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const originalElement = globalThis.Element;
    Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Element', { value: FakeElement, configurable: true, writable: true });
    const unbind = bindRouteListeners();
    try {
      replaceRoute({ q: 'Cart' });
      expect(location.hash).toBe('#');
      expect(dispatched).toEqual(['e2e-route-change']);
      expect(renderToStaticMarkup(createElement(RouteProbe))).toBe('<span>Cart</span>');

      dispatched.length = 0;
      let prevented = false;
      const clickEvent = {
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: new FakeElement('#'),
        preventDefault() {
          prevented = true;
        },
      } as unknown as MouseEvent;
      for (const listener of docListeners.get('click') ?? []) listener(clickEvent);
      expect(prevented).toBe(_mode === 'srcdoc');
      expect(dispatched).toEqual(['e2e-route-change']);
      expect(renderToStaticMarkup(createElement(RouteProbe))).toBe('<span></span>');
    } finally {
      unbind();
      Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'Element', { value: originalElement, configurable: true, writable: true });
    }
  });
});

describe("a failed step's code frame", () => {
  const result = REPORT.run.results.find((candidate) => candidate.attempts.some((attempt) => attempt.error?.details?.observed !== undefined))!;
  const attempt = result.attempts[0]!;
  const render = (steps: typeof attempt.steps) => {
    const shown = { ...result, attempts: [{ ...attempt, steps }] };
    const sources = { 'tests/example.e2e.ts': { '3': "await expect(screen.getByRole('status')).toHaveText('2 remaining');" } };
    const model = buildModel({ report: { ...REPORT, run: { ...REPORT.run, results: [shown] } }, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources });
    return renderToStaticMarkup(createElement(TestView, { model, result: shown, attemptParam: null }));
  };

  it('says under the line what the app showed, and the first line of an error that observed nothing', () => {
    expect(render(attempt.steps)).toContain('╰─ semantic capture timed out<');
    expect(render(attempt.steps.map((step) => (step.error === undefined ? step : { ...step, error: attempt.error! })))).toContain('╰─ received text &quot;1 remaining&quot;<');
  });
});

describe('network tab data', () => {
  it('flattens step network events in chronological order with severity, step numbers, and helpers', () => {
    const model = buildModel({ report: REPORT, media: { mode: 'none' }, resultsDir: '.e2e/results', traces: {}, sources: {} });
    const attempt = model.attempts(model.results[0]!)[0]!;
    const entries = attemptNetwork(attempt);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      stepNumber: 1,
      method: 'POST',
      url: 'https://example.test/api/orders',
      shortUrl: 'https://example.test/api/orders',
      status: 422,
      durationMs: 42,
      count: 1,
      severity: 'warning',
    });
    expect(formatBytes(82)).toBe('82 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(shortenLoopbackUrl('http://127.0.0.1:4299/api/cart')).toBe('/api/cart');
    expect(prettyBody('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyBody('{"id":9007199254740993,"empty":{},"list":[]}')).toBe('{\n  "id": 9007199254740993,\n  "empty": {},\n  "list": []\n}');
    expect(prettyBody('plain text')).toBe('plain text');
    const html = renderToStaticMarkup(createElement(NetworkPanel, { entries }));
    expect(html).toContain('POST');
    expect(html).toContain('https://example.test/api/orders');
    expect(html).toContain('42ms');

    const multi: typeof attempt = {
      ...attempt,
      startedAt: '2026-01-01T00:00:00.000Z',
      steps: [
        {
          ...attempt.steps[0]!,
          index: 0,
          events: [
            {
              kind: 'network',
              startedAt: '2026-01-01T00:00:00.200Z',
              durationMs: 20,
              status: 'passed',
              network: { method: 'POST', url: 'http://127.0.0.1:4299/api/warn', status: 422, responseBody: '{"err":"bad"}' },
            },
            {
              kind: 'network',
              startedAt: '2026-01-01T00:00:00.050Z',
              durationMs: 5,
              status: 'passed',
              network: { method: 'GET', url: 'http://127.0.0.1:4299/api/ok', status: 200 },
            },
          ],
        },
        {
          ...attempt.steps[0]!,
          index: 1,
          events: [
            {
              kind: 'network',
              startedAt: '2026-01-01T00:00:00.100Z',
              durationMs: 12,
              status: 'failed',
              network: { method: 'GET', url: 'http://127.0.0.1:4299/api/err', status: 500 },
            },
            {
              kind: 'network',
              startedAt: '2026-01-01T00:00:00.300Z',
              durationMs: 3,
              status: 'failed',
              network: { method: 'GET', url: 'http://127.0.0.1:4299/api/down', error: 'net::ERR_FAILED' },
            },
          ],
        },
      ],
    };
    const sorted = attemptNetwork(multi);
    expect(sorted.map((entry) => ({ url: entry.shortUrl, step: entry.stepNumber, severity: entry.severity, offsetMs: entry.offsetMs }))).toEqual([
      { url: '/api/ok', step: 1, severity: 'ok', offsetMs: 50 },
      { url: '/api/err', step: 2, severity: 'error', offsetMs: 100 },
      { url: '/api/warn', step: 1, severity: 'warning', offsetMs: 200 },
      { url: '/api/down', step: 2, severity: 'error', offsetMs: 300 },
    ]);
  });
});
