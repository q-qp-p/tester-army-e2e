/** Every wire schema in `schema/` accepts its valid fixture and rejects its invalid one, and ships in the package. */

import { globSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const SCHEMA_ROOT = path.join(PACKAGE_ROOT, 'schema');
const SHIPPED_SCHEMAS = 'schema/*.schema.json';

const schemas = readdirSync(SCHEMA_ROOT)
  .filter((name) => name.endsWith('.schema.json'))
  .map((name) => name.replace(/\.schema\.json$/, ''));

function readJson(...segments: string[]): unknown {
  return JSON.parse(readFileSync(path.join(SCHEMA_ROOT, ...segments), 'utf8'));
}

describe.each(schemas)('%s schema', (name) => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  const validate = ajv.compile(readJson(`${name}.schema.json`) as Record<string, unknown>);

  it('accepts the valid fixture', () => {
    const ok = validate(readJson('fixtures', `${name}.valid.json`));
    expect(validate.errors ?? []).toEqual([]);
    expect(ok).toBe(true);
  });

  it('rejects the invalid fixture', () => {
    expect(validate(readJson('fixtures', `${name}.invalid.json`))).toBe(false);
    if (name === 'report-v1') {
      expect(validate.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instancePath: '/run/durationMs', keyword: 'minimum' }),
          expect.objectContaining({ instancePath: '/run/shard/index', keyword: 'minimum' }),
          expect.objectContaining({ instancePath: '/run/ci/provider', keyword: 'minLength' }),
          expect.objectContaining({ instancePath: '/run/ci', keyword: 'dependentRequired' }),
          expect.objectContaining({ instancePath: '/run/ci/attempt', keyword: 'minimum' }),
          expect.objectContaining({ instancePath: '/run/merge/shardDurationMs', keyword: 'minimum' }),
          expect.objectContaining({ instancePath: '/run/merge/shards/0/index', keyword: 'minimum' }),
          expect.objectContaining({ instancePath: '/run/results/0/skip/otherShard', keyword: 'const' }),
          expect.objectContaining({ keyword: 'minimum', instancePath: expect.stringMatching(/\/steps\/\d+\/parent$/) }),
        ]),
      );
    }
  });

  if (name === 'doctor-v1') {
    it('rejects the invalid fixture for an unknown status and a target without its engine', () => {
      expect(validate(readJson('fixtures', 'doctor-v1.invalid.json'))).toBe(false);
      expect(validate.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instancePath: '/checks/0/status', keyword: 'enum' }),
          expect.objectContaining({ instancePath: '/checks/1/targets/0', keyword: 'required', params: { missingProperty: 'engine' } }),
        ]),
      );
    });
  }

  if (name === 'engine-manifest-v1') {
    it('accepts a web manifest declaring payload uploads', () => {
      expect(validate({
        name: 'web', version: '0.1.0', spiVersion: 1, platform: 'web',
        methods: ['engine/observe', 'engine/perform'],
        actions: ['setInputFiles', 'setInputFilePayloads'],
      })).toBe(true);
    });

    it('rejects the duplicate payload action specifically', () => {
      expect(validate({
        name: 'web', version: '0.1.0', spiVersion: 1, platform: 'web',
        methods: ['engine/observe', 'engine/perform'],
        actions: ['setInputFiles', 'setInputFilePayloads', 'setInputFilePayloads'],
      })).toBe(false);
      expect(validate.errors).toEqual([expect.objectContaining({ instancePath: '/actions', keyword: 'uniqueItems' })]);
    });

    it('rejects the invalid fixture for a missing platform, viewportIntersection without engine/observe, a non-boolean fileApps or fullPageScreenshots, and an unknown action kind', () => {
      expect(validate(readJson('fixtures', 'engine-manifest-v1.invalid.json'))).toBe(false);
      expect(validate.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instancePath: '', keyword: 'required', params: { missingProperty: 'platform' } }),
          expect.objectContaining({ instancePath: '/methods', keyword: 'contains' }),
          expect.objectContaining({ instancePath: '/fileApps', keyword: 'type' }),
          expect.objectContaining({ instancePath: '/fullPageScreenshots', keyword: 'type' }),
          expect.objectContaining({ instancePath: '/actions/1', keyword: 'enum' }),
        ]),
      );
      // `scrollTo`, the newest kind, is in the enum; only the made-up kind beside it fails.
      expect(validate.errors?.some((error) => error.instancePath === '/actions/0')).toBe(false);
    });

    it('rejects a method listed twice', () => {
      const manifest = readJson('fixtures', 'engine-manifest-v1.valid.json') as { methods: string[] };
      manifest.methods.push('lifecycle/doctor');
      expect(validate(manifest)).toBe(false);
    });

    it('rejects selectsDevice without lifecycle/prepare', () => {
      const manifest = readJson('fixtures', 'engine-manifest-v1.valid.json') as { methods: string[]; selectsDevice: boolean };
      expect(manifest.selectsDevice).toBe(true);
      manifest.methods = manifest.methods.filter((method) => method !== 'lifecycle/prepare');
      expect(validate(manifest)).toBe(false);
    });

    it('rejects fullPageScreenshots without artifacts/screenshot', () => {
      const manifest = readJson('fixtures', 'engine-manifest-v1.valid.json') as { methods: string[]; fullPageScreenshots: boolean };
      expect(manifest.fullPageScreenshots).toBe(true);
      manifest.methods = manifest.methods.filter((method) => method !== 'artifacts/screenshot');
      expect(validate(manifest)).toBe(false);
    });
  }

  if (name === 'report-v1') {
    it('accepts optional runner cut-retry decisions and rejects other types', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { serialGroups: { attempts: Record<string, unknown>[] }[] };
      };
      const attempt = report.run.serialGroups[0]!.attempts[1]!;
      for (const cutRetry of [true, false]) {
        attempt['cutRetry'] = cutRetry;
        expect(validate(report)).toBe(true);
      }
      for (const cutRetry of ['true', 1, null]) {
        attempt['cutRetry'] = cutRetry;
        expect(validate(report)).toBe(false);
      }
      delete attempt['cutRetry'];
      expect(validate(report)).toBe(true);
    });

    it("bounds what a step tells and what the app logged: a log line's source and level, a hook phase, and the cache detail, entry, and write", () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: (Record<string, unknown> & { steps: Record<string, unknown>[] })[] }[] };
      };
      const attempt = report.run.results[0]!.attempts[0]!;
      const step = attempt.steps[0]!;
      const cache = step['cache'] as Record<string, unknown>;
      const line = (attempt['appLog'] as Record<string, unknown>[])[0]!;
      const navigation = (step['events'] as Record<string, unknown>[]).find((event) => event['kind'] === 'navigation')!;
      const cases: [() => void, () => void][] = [
        [() => (line['level'] = 'fatal'), () => (line['level'] = 'error')],
        [() => (line['source'] = 'navigation'), () => (line['source'] = 'network')],
        [() => (line['text'] = 'x'.repeat(301)), () => (line['text'] = 'x'.repeat(300))],
        [() => (line['step'] = -1), () => (line['step'] = 0)],
        [() => (navigation['level'] = 'info'), () => delete navigation['level']],
        [() => (step['phase'] = 'body'), () => delete step['phase']],
        [() => (cache['detail'] = 'x'.repeat(601)), () => (cache['detail'] = 'x'.repeat(600))],
        [() => (cache['entry'] = 'not-a-digest'), () => (cache['entry'] = 'a'.repeat(64))],
        [() => (cache['write'] = 'written'), () => (cache['write'] = 'kept')],
      ];
      for (const [breakIt, fixIt] of cases) {
        breakIt();
        expect(validate(report)).toBe(false);
        fixIt();
        expect(validate(report)).toBe(true);
      }
    });

    it("bounds a step's screen and an attempt's environment", () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: (Record<string, unknown> & { steps: Record<string, unknown>[] })[] }[] };
      };
      const attempt = report.run.results[0]!.attempts[0]!;
      const screen = attempt.steps[1]!['screen'] as Record<string, unknown>;
      const cases: [() => void, () => void][] = [
        [() => (screen['changes'] = Array.from({ length: 13 }, () => 'added x')), () => (screen['changes'] = Array.from({ length: 12 }, () => 'added x'))],
        [() => (screen['more'] = 0), () => (screen['more'] = 1)],
        [() => delete screen['nodes'], () => (screen['nodes'] = 0)],
        [() => (attempt['environment'] = { browser: 'x'.repeat(201) }), () => (attempt['environment'] = { browser: 'x'.repeat(200) })],
        [() => (attempt['environment'] = { cores: 8 }), () => (attempt['environment'] = { cores: '8' })],
      ];
      for (const [breakIt, fixIt] of cases) {
        breakIt();
        expect(validate(report)).toBe(false);
        fixIt();
        expect(validate(report)).toBe(true);
      }
    });

    it('constrains result tags to distinct names --tag can spell back', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as { run: { results: { tags?: string[] }[] } };
      const result = report.run.results[0]!;
      for (const tags of [[''], ['a', 'a'], [' a'], ['a,b']]) {
        result.tags = tags;
        expect(validate(report)).toBe(false);
      }
      for (const tags of [[], ['a'], ['Login Form', 'billing:refunds']]) {
        result.tags = tags;
        expect(validate(report)).toBe(true);
      }
    });

    it('lets a video be a link a hosted service keeps, http(s) only', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as { run: { results: { attempts: { artifacts: Record<string, unknown>[] }[] }[] } };
      const artifacts = report.run.results[0]!.attempts[0]!.artifacts;
      const link = artifacts.find((artifact) => artifact['url'] !== undefined)!;
      expect(link).toMatchObject({ kind: 'video', redaction: 'incomplete' });
      expect(validate(report)).toBe(true);
      for (const url of ['file:///tmp/replay.mp4', 'replay.mp4', '']) {
        link['url'] = url;
        expect(validate(report)).toBe(false);
      }
    });

    it('lets a suite hook failure name its scope: a project-relative file, a target, and describe titles', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as { run: { errors: Record<string, unknown>[] } };
      const hook = { category: 'test', code: 'HOOK_FAILED', message: 'afterAll failed: teardown broke', retryable: false, phase: 'afterAll', scopeId: 'checkout' };
      const scope = { file: 'tests/example.e2e.ts', targetId: 'web', titlePath: ['checkout'] };
      report.run.errors = [{ ...hook, scope }];
      expect(validate(report)).toBe(true);
      for (const bad of [{ file: '/abs/example.e2e.ts' }, { file: '../example.e2e.ts' }, { targetId: '' }, { titlePath: [''] }, { titlePath: undefined }]) {
        report.run.errors = [{ ...hook, scope: { ...scope, ...bad } }];
        expect(validate(report)).toBe(false);
      }
    });

    it('names the filter only on a row a filter left out, records each filter by name alone and the change they judged by counts alone, marks a filter that timed out or failed, and names the filter phase', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { skip?: Record<string, unknown> }[]; filters?: Record<string, unknown>[]; changes?: Record<string, unknown>; errors: Record<string, unknown>[] };
      };
      const skip = report.run.results.find((result) => result.skip?.['filter'] !== undefined)!.skip!;
      expect(skip).toMatchObject({ cause: 'filtered', filter: 'areas' });
      const filter = report.run.filters![0]!;
      const timedOut = report.run.filters!.find((record) => record['outcome'] === 'timed-out')!;
      const changes = report.run.changes!;
      const error = report.run.errors[0]!;
      expect(validate(report)).toBe(true);
      const cases: [() => void, () => void][] = [
        [() => (skip['cause'] = 'explicit'), () => (skip['cause'] = 'filtered')],
        [() => (skip['filter'] = ''), () => (skip['filter'] = 'areas')],
        [() => (skip['filter'] = 'x'.repeat(257)), () => (skip['filter'] = 'x'.repeat(256))],
        [() => (filter['decisions'] = []), () => delete filter['decisions']],
        [() => delete filter['name'], () => (filter['name'] = 'areas')],
        [() => delete filter['candidates'], () => (filter['candidates'] = 2)],
        [() => delete filter['excluded'], () => (filter['excluded'] = 1)],
        [() => (filter['durationMs'] = 12), () => delete filter['durationMs']],
        [() => (filter['name'] = ''), () => (filter['name'] = 'areas')],
        [() => (filter['excluded'] = -1), () => (filter['excluded'] = 0)],
        [() => (filter['candidates'] = 1.5), () => (filter['candidates'] = 2)],
        [() => (filter['note'] = 'x'.repeat(1025)), () => (filter['note'] = 'x'.repeat(1024))],
        [() => (timedOut['outcome'] = 'answered'), () => (timedOut['outcome'] = 'timed-out')],
        [() => (timedOut['timedOut'] = true), () => delete timedOut['timedOut']],
        [() => (changes['base'] = 'main'), () => (changes['base'] = 'a'.repeat(40))],
        [() => (changes['base'] = 'A'.repeat(40)), () => (changes['base'] = 'a'.repeat(64))],
        [() => delete changes['files'], () => (changes['files'] = 0)],
        [() => delete changes['base'], () => (changes['base'] = 'a'.repeat(40))],
        [() => (changes['files'] = -1), () => (changes['files'] = 3)],
        [() => (changes['pinned'] = 1), () => delete changes['pinned']],
        [() => (changes['skipped'] = ''), () => (changes['skipped'] = 'no tests to judge')],
        [() => (changes['skipped'] = 'x'.repeat(1025)), () => (changes['skipped'] = 'x'.repeat(1024))],
        [() => (changes['paths'] = ['src/app.ts']), () => delete changes['paths']],
        [() => (error['phase'] = 'filtering'), () => (error['phase'] = 'filter')],
      ];
      for (const [breakIt, fixIt] of cases) {
        breakIt();
        expect(validate(report), JSON.stringify({ skip, filters: report.run.filters, changes, phase: error['phase'] })).toBe(false);
        fixIt();
        expect(validate(report)).toBe(true);
      }
      // A run that called no filter before git was asked says why, and nothing about a change.
      report.run.changes = { skipped: '--last-failed' };
      expect(validate(report)).toBe(true);
      for (const counted of [{ files: 0 }, { base: 'a'.repeat(40) }]) {
        report.run.changes = { skipped: '--last-failed', ...counted };
        expect(validate(report), JSON.stringify(counted)).toBe(false);
      }
      report.run.changes = {};
      expect(validate(report)).toBe(false);
      delete report.run.filters;
      delete report.run.changes;
      expect(validate(report)).toBe(true);
    });

    it('counts interrupted results in the summary apart from failed ones', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as { run: { summary: Record<string, number> } };
      expect(validate(report)).toBe(true);
      delete report.run.summary['interrupted'];
      expect(validate(report)).toBe(false);
      expect(validate.errors).toEqual(expect.arrayContaining([expect.objectContaining({ keyword: 'required', params: { missingProperty: 'interrupted' } })]));
    });

    it('takes fixme and explicit as skip causes, and no unknown cause', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { skip?: { cause: string }; attempts: { skip?: { cause: string } }[] }[] };
      };
      const result = report.run.results[1]!;
      expect([result.skip?.cause, result.attempts[0]?.skip?.cause]).toEqual(['fixme', 'fixme']);
      const skip = result.attempts[0]!.skip!;
      skip.cause = 'explicit';
      expect(validate(report)).toBe(true);
      skip.cause = 'broken';
      expect(validate(report)).toBe(false);
    });

    it('takes target-unavailable as the skip cause of an unselected result, and never with a filter', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { selected: boolean; skip?: Record<string, unknown> }[] };
      };
      const offTarget = report.run.results.find((result) => result.skip?.['cause'] === 'target-unavailable')!;
      expect(offTarget).toMatchObject({ selected: false, status: 'skipped', attempts: [] });
      expect(validate(report)).toBe(true);
      offTarget.skip!['filter'] = 'areas';
      expect(validate(report)).toBe(false);

      const invalid = readJson('fixtures', 'report-v1.invalid.json') as {
        run: { results: { skip?: Record<string, unknown> }[] };
      };
      const index = invalid.run.results.findIndex((result) => result.skip?.['cause'] === 'target-unavailable');
      expect(invalid.run.results[index]!.skip).toMatchObject({ filter: 'areas' });
      validate(invalid);
      expect(validate.errors).toEqual(
        expect.arrayContaining([expect.objectContaining({ instancePath: `/run/results/${index}/skip/cause`, keyword: 'const' })]),
      );
    });

    it('takes todo as a skip cause only on a plain test result with no attempts', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: Record<string, unknown>[] };
      };
      const results = report.run.results;
      const todo = results.find((result) => (result['skip'] as { cause?: string } | undefined)?.cause === 'todo')!;
      expect(todo).toMatchObject({ kind: 'test', status: 'skipped', attempts: [], skip: { cause: 'todo', reason: 'todo' } });
      expect(validate(report)).toBe(true);
      const invalid = (change: Record<string, unknown>) => {
        const changed = structuredClone(report);
        Object.assign(changed.run.results[results.indexOf(todo)]!, change);
        return !validate(changed);
      };
      expect(invalid({ skip: { cause: 'todo', reason: 'later' } })).toBe(true);
      expect(invalid({ skip: { cause: 'todo', reason: 'todo', filter: 'areas' } })).toBe(true);
      expect(invalid({ kind: 'setup' })).toBe(true);
      expect(invalid({ serialGroupId: 'group-1' })).toBe(true);
      expect(invalid({ attempts: [(results[1]!['attempts'] as unknown[])[0]] })).toBe(true);
      expect(invalid({ selected: false, skip: { cause: 'todo', reason: 'todo', otherShard: true } })).toBe(false);
    });

    it('rejects todo as the skip cause of an attempt', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: { skip?: { cause: string } }[] }[] };
      };
      report.run.results[1]!.attempts[0]!.skip!.cause = 'todo';
      expect(validate(report)).toBe(false);
    });

    it('rejects a fixme skip that names a filter, which only a filtered skip does', () => {
      const report = readJson('fixtures', 'report-v1.invalid.json') as {
        run: { results: { skip?: Record<string, unknown> }[] };
      };
      const index = report.run.results.findIndex((result) => result.skip?.['filter'] !== undefined);
      const skip = report.run.results[index]!.skip!;
      expect(skip).toMatchObject({ cause: 'fixme', filter: 'areas' });
      // The rules the skip's cause breaks; Ajv can report one rule more than once.
      const causeRules = (): string[] => {
        validate(report);
        const errors = (validate.errors ?? []).filter((error) => error.instancePath === `/run/results/${index}/skip/cause`);
        return [...new Set(errors.map((error) => error.schemaPath))];
      };
      expect(causeRules()).toEqual(['#/$defs/skip/allOf/0/then/properties/cause/const']);
      delete skip['filter'];
      expect(causeRules()).toEqual([]);
    });

    it('keeps a skip reason on a skipped or failed attempt, never on a passed one', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: { status: string; skip?: unknown; error?: unknown }[] }[] };
      };
      const attempt = report.run.results[1]!.attempts[0]!;
      expect(attempt).toMatchObject({ status: 'skipped', skip: { cause: 'fixme' } });
      const { skip } = attempt;
      delete attempt.skip;
      expect(validate(report)).toBe(false);
      attempt.skip = skip;
      attempt.status = 'failed';
      attempt.error = { category: 'test', code: 'ASSERTION_FAILED', message: '1 soft assertion failed', retryable: true, phase: 'body' };
      expect(validate(report)).toBe(true);
      delete attempt.error;
      attempt.status = 'passed';
      expect(validate(report)).toBe(false);
    });

    it('lets a --last-failed rerun carry results, serial groups, and hook failures, at least one result of them', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as { run: { carried?: Record<string, unknown> } };
      const carried = report.run.carried!;
      expect((carried['results'] as unknown[]).length).toBeGreaterThan(0);
      for (const bad of [{ results: [] }, { serialGroups: undefined }, { errors: undefined }, { results: [{}] }, { extra: true }]) {
        report.run.carried = { ...carried, ...bad };
        expect(validate(report), JSON.stringify(bad)).toBe(false);
      }
      delete report.run.carried;
      expect(validate(report)).toBe(true);
    });

    it('requires judgment evidence after a model call, while allowing capture failures before one', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: { steps: { api: string; status: string; metrics: { modelCalls: number }; observationRevision?: string; explanation?: string }[] }[] }[] };
      };
      const judgment = report.run.results[0]!.attempts[0]!.steps.find((step) => step.api === 'agent.assert')!;
      expect(judgment.metrics.modelCalls).toBe(0);
      expect(validate(report)).toBe(true);
      judgment.status = 'passed';
      expect(validate(report)).toBe(false);
      judgment.status = 'failed';
      judgment.metrics.modelCalls = 1;
      expect(validate(report)).toBe(false);
      expect(validate.errors).toEqual(expect.arrayContaining([
        expect.objectContaining({ keyword: 'required', params: { missingProperty: 'observationRevision' } }),
        expect.objectContaining({ keyword: 'required', params: { missingProperty: 'explanation' } }),
      ]));
      judgment.observationRevision = 'b1';
      judgment.explanation = 'visible in the screenshot';
      expect(validate(report)).toBe(true);
    });

    it('accepts only a boolean observation truncation marker', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: { steps: { api: string; observationTruncated?: unknown }[] }[] }[] };
      };
      const act = report.run.results[0]!.attempts[0]!.steps.find((step) => step.api === 'agent.act')!;
      expect(act.observationTruncated).toBe(true);
      expect(validate(report)).toBe(true);
      act.observationTruncated = 'yes';
      expect(validate(report)).toBe(false);
      delete act.observationTruncated;
      expect(validate(report)).toBe(true);
    });

    it('lets only a gap name the rule that made a typed value run-time data', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: { steps: { api: string; cache?: { mode: string; reason?: string; derived?: string } }[] }[] }[] };
      };
      const cache = report.run.results[0]!.attempts[0]!.steps.find((step) => step.api === 'agent.act')!.cache!;
      expect(cache).toMatchObject({ reason: 'gap', derived: 'minted-token' });
      expect(validate(report)).toBe(true);
      cache.reason = 'target-not-found';
      expect(validate(report)).toBe(false);
      cache.reason = 'gap';
      cache.derived = 'guessed';
      expect(validate(report)).toBe(false);
      delete cache.derived;
      expect(validate(report)).toBe(true);
    });

    it('validates recording identities while keeping legacy reports valid', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as { run: { results: { attempts: { steps: { cache?: Record<string, unknown> }[] }[] }[] } };
      const cache = report.run.results[0]!.attempts[0]!.steps[0]!.cache!;
      for (const field of ['provider', 'model']) {
        cache['recordedBy'] = { provider: 'test', model: 'A', [field]: 'x'.repeat(300) };
        expect(validate(report)).toBe(true);
        cache['recordedBy'] = { provider: 'test', model: 'A', [field]: 'x'.repeat(301) };
        expect(validate(report)).toBe(false);
      }
      for (const recordedBy of [null, { provider: '', model: 'A' }, { provider: 'test', model: '  ' }, { provider: 'test' }, { provider: 'test', model: 1 }, { provider: 'test', model: 'A', calls: 1 }]) {
        cache['recordedBy'] = recordedBy;
        expect(validate(report)).toBe(false);
      }
      delete cache['recordedBy'];
      expect(validate(report)).toBe(true);
    });

    it('lets a missed or handed-off step say why it was not recorded, with a closed reason', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { results: { attempts: { steps: { api: string; cache?: { mode: string; reason?: string; notRecorded?: string } }[] }[] }[] };
      };
      const steps = report.run.results.flatMap((result) => result.attempts.flatMap((attempt) => attempt.steps));
      const cache = steps.find((step) => step.cache?.notRecorded !== undefined)!.cache!;
      expect(cache).toMatchObject({ mode: 'missed', notRecorded: 'param-collision' });
      expect(validate(report)).toBe(true);
      cache.notRecorded = 'guessed';
      expect(validate(report)).toBe(false);
      cache.notRecorded = 'param-collision';
      cache.mode = 'self-finalized';
      delete cache.reason;
      delete (cache as { derived?: string }).derived;
      expect(validate(report)).toBe(false);
    });

    it('validates run.merge provenance and rejects empty or malformed shards', () => {
      const report = readJson('fixtures', 'report-v1.valid.json') as {
        run: { merge?: Record<string, unknown> };
      };
      expect(report.run.merge).toBeDefined();
      expect(validate(report)).toBe(true);
      const valid = structuredClone(report.run.merge!);
      for (const bad of [
        { shardDurationMs: -1, shards: valid['shards'] },
        { shardDurationMs: 100, shards: [] },
        { shardDurationMs: 100, shards: valid['shards'], extra: true },
        { shardDurationMs: 100, shards: [{ ...(valid['shards'] as Record<string, unknown>[])[0], index: 0 }] },
        { shardDurationMs: 100, shards: [{ ...(valid['shards'] as Record<string, unknown>[])[0], exitCode: 5 }] },
        { shardDurationMs: 100, shards: [{ ...(valid['shards'] as Record<string, unknown>[])[0], configDigest: 'bad' }] },
      ]) {
        report.run.merge = bad;
        expect(validate(report)).toBe(false);
      }
      delete report.run.merge;
      expect(validate(report)).toBe(true);
    });
  }
});

it('ships a schema for every fixture pair', () => {
  const fixtures = readdirSync(path.join(SCHEMA_ROOT, 'fixtures'))
    .map((name) => name.replace(/\.(valid|invalid)\.json$/, ''));
  expect(new Set(fixtures)).toEqual(new Set(schemas));
});

it('publishes every schema and no fixture: package.json files names the glob, and the glob matches the schema set', () => {
  const { files } = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { files: string[] };
  expect(files).toContain(SHIPPED_SCHEMAS);
  const shipped = globSync(SHIPPED_SCHEMAS, { cwd: PACKAGE_ROOT }).map((file) => file.split(path.sep).join('/'));
  expect(new Set(shipped)).toEqual(new Set(schemas.map((name) => `schema/${name}.schema.json`)));
  expect(shipped).toHaveLength(schemas.length);
});
