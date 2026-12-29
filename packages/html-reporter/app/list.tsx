import { useMemo, useState } from 'react';
import {
  STATUS_FILTERS,
  byStatus,
  formatCost,
  formatDuration,
  formatTokens,
  isCiRun,
  loadWarnings,
  matchesSearch,
  onTarget,
  repeatSuffix,
  statusTabs,
  verdictAttempt,
  type ReportModel,
  type Result,
  type StatusFilter,
} from './data.ts';
import { replaceRoute, routeHref } from './route.ts';
import { Icon, StatusIcon, StatusTag, Tag } from './ui.tsx';

const FLAKY_DOCS_URL = 'https://e2e.com/docs/debugging#flaky-tests';

export function ListView({ model, status, search, target }: { model: ReportModel; status: StatusFilter; search: string; target: string | undefined }) {
  const scoped = useMemo(() => onTarget(model.results, target), [model, target]);
  const counts = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(STATUS_FILTERS).map(([name, matches]) => [name, scoped.filter((result) => matches(result.status)).length]),
      ) as Record<StatusFilter, number>,
    [scoped],
  );
  const files = useMemo(() => {
    const shown = scoped.filter((result) => STATUS_FILTERS[status](result.status) && matchesSearch(result, search));
    return [...Map.groupBy(shown, (result) => result.file)].map(([file, results]) => suiteTree(file, results)).toSorted((a, b) => byStatus(a.worst, b.worst));
  }, [scoped, status, search]);
  const params = { status: status === 'all' ? undefined : status, q: search, target };
  const targets = useMemo(() => {
    const byTarget = Map.groupBy(model.results, (result) => result.targetId);
    return model.run.targets
      .filter((runTarget) => model.targetIds.has(runTarget.id))
      .map((runTarget) => ({ id: runTarget.id, count: byTarget.get(runTarget.id)?.length ?? 0 }));
  }, [model]);
  const showTarget = model.targetIds.size > 1 && target === undefined;

  return (
    <div className="flex flex-col gap-e2e-4">
      <RunHeader model={model} counts={counts} target={target} />
      <div className="flex flex-wrap items-center gap-x-e2e-4 gap-y-e2e-2 border-b border-shade-700 pb-e2e-2">
        {targets.length > 1 ? (
          <nav aria-label="Target" className="flex w-full flex-wrap gap-x-e2e-4 gap-y-e2e-2">
            {[{ id: undefined as string | undefined, count: model.results.length }, ...targets].map(({ id, count }) => (
              <a
                key={id ?? 'all-targets'}
                href={routeHref({ ...params, target: id })}
                aria-current={id === target ? 'page' : undefined}
                className="e2e-action group flex items-baseline gap-e2e-1"
              >
                <span>{id ?? 'all targets'}</span>
                <span className="text-shade-500 group-aria-[current=page]:text-shade-100">{count}</span>
              </a>
            ))}
          </nav>
        ) : null}
        <nav aria-label="Status" className="flex flex-wrap gap-x-e2e-4 gap-y-e2e-2">
          {statusTabs(counts, status).map((name) => (
            <a key={name} href={routeHref({ ...params, status: name === 'all' ? undefined : name })} aria-current={name === status ? 'page' : undefined} className="e2e-action group flex items-baseline gap-e2e-1">
              <span>{name}</span>
              <span className="text-shade-500 group-aria-[current=page]:text-shade-100">{counts[name]}</span>
            </a>
          ))}
        </nav>
        <label className="relative ml-auto flex w-full items-center sm:w-80">
          <span className="pointer-events-none absolute left-e2e-2 text-shade-500">
            <Icon name="search" />
          </span>
          <input
            type="search"
            className="e2e-search pl-e2e-6"
            placeholder="search tests, files, tags"
            aria-label="Search tests"
            value={search}
            onChange={(event) => replaceRoute({ ...params, q: event.target.value })}
          />
        </label>
      </div>
      {files.length === 0 ? (
        <p role="status" className="type-caption py-e2e-6 text-center text-shade-500">
          no tests match these filters.
        </p>
      ) : (
        files.map((file) => <FileGroup key={file.title} file={file} model={model} showTarget={showTarget} />)
      )}
    </div>
  );
}

function RunHeader({ model, counts, target }: { model: ReportModel; counts: Record<StatusFilter, number>; target: string | undefined }) {
  const { run } = model;
  const { usage } = run;
  const duration = run.durationMs ?? Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  const scope = run.targets
    .filter((runTarget) => model.targetIds.has(runTarget.id) && (target === undefined || runTarget.id === target))
    .map((runTarget) => `${runTarget.id} (${runTarget.engine.name})`)
    .join(', ');
  const groups = {
    when: new Date(run.startedAt).toLocaleString(),
    duration: formatDuration(duration),
    spend: [
      usage.modelTokens > 0 ? `${formatTokens(usage.modelTokens)} tokens` : undefined,
      usage.estimatedCostUsd === undefined ? undefined : formatCost(usage.estimatedCostUsd),
    ],
    version: `e2e ${run.runner.version}`,
  };
  const facts = (target === undefined ? [groups.when, groups.duration, scope, ...groups.spend, groups.version] : [scope, 'run totals:', groups.when, groups.duration, ...groups.spend, groups.version]).filter(
    (fact) => fact !== undefined && fact !== '',
  );
  const segments = [
    { label: 'passed', value: counts.passed, color: 'bg-status-passed' },
    { label: 'flaky', value: counts.flaky, color: 'bg-status-flaky' },
    { label: 'failed', value: counts.failed, color: 'bg-status-failed' },
    { label: 'interrupted', value: counts.interrupted, color: 'bg-status-interrupted' },
    { label: 'skipped', value: counts.skipped, color: 'bg-status-skipped' },
  ].filter((segment) => segment.value > 0);
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  const warnings = loadWarnings(run);
  const showFlakyHint = run.explore === undefined && counts.flaky > 0 && isCiRun(run);

  return (
    <header className="flex flex-col gap-e2e-3">
      <div className="flex items-end justify-between gap-e2e-3">
        <h1 className="type-h3">{target === undefined ? `tests ${run.status === 'error' ? 'errored' : run.status}` : `tests on ${target}`}</h1>
        <p className="flex shrink-0 flex-col items-end gap-e2e-half">
          <span className="type-caption text-shade-500">passed</span>
          <span className="type-number-l">
            {counts.passed}/{total}
          </span>
        </p>
      </div>
      {total === 0 ? null : (
        <div role="img" aria-label={segments.map((segment) => `${segment.value} ${segment.label}`).join(', ')} className="flex h-e2e-1 gap-[2px]">
          {segments.map((segment) => (
            <div key={segment.label} title={`${segment.value} ${segment.label}`} className={`basis-0 ${segment.color}`} style={{ flexGrow: segment.value }} />
          ))}
        </div>
      )}
      <p className="type-caption flex flex-wrap gap-x-e2e-2 gap-y-e2e-half text-shade-400">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
      </p>
      {showFlakyHint ? (
        <div role="note" aria-label="Flaky tests" className="type-body-s flex gap-e2e-2 border-l-2 border-status-flaky bg-shade-800 px-e2e-2 py-e2e-1 text-shade-200">
          <span className="pt-e2e-half text-status-flaky">
            <Icon name="triangle-alert" />
          </span>
          <p>
            {counts.flaky === 1 ? '1 test' : `${counts.flaky} tests`} marked flaky. Reproduce locally with{' '}
            <code className="type-code-s">e2e run --repeat-each 5</code>, or see{' '}
            <a href={FLAKY_DOCS_URL} target="_blank" rel="noreferrer" className="underline decoration-shade-600 underline-offset-4 hover:text-shade-100">
              debugging flaky tests
            </a>
            .
          </p>
        </div>
      ) : null}
      {warnings.length === 0 ? null : (
        <div role="note" aria-label="System load" className="type-body-s flex gap-e2e-2 border-l-2 border-status-flaky bg-shade-800 px-e2e-2 py-e2e-1 text-shade-200">
          <span className="pt-e2e-half text-status-flaky">
            <Icon name="triangle-alert" />
          </span>
          <ul className="flex flex-col gap-e2e-half">
            {warnings.map((warning) => (
              <li key={`${warning.shard ?? 'run'}:${warning.text}`} className="flex flex-wrap items-baseline gap-x-e2e-1">
                {warning.shard === undefined ? null : <Tag>{`shard ${warning.shard}`}</Tag>}
                <span>{warning.text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {run.errors.map((error) => (
        <p key={`${error.code}:${error.message}`} className="type-code-s border-l-2 border-status-failed bg-shade-800 px-e2e-2 py-e2e-1 whitespace-pre-wrap text-shade-200">
          <span className="text-status-failed">{error.code}</span> {error.message}
        </p>
      ))}
    </header>
  );
}

interface Suite {
  readonly title: string;
  readonly tests: readonly Result[];
  readonly suites: readonly Suite[];
  readonly worst: Result;
}

function suiteTree(title: string, results: readonly Result[], depth = 0): Suite {
  const tests = results.filter((result) => result.titlePath.length - 1 <= depth).toSorted(byStatus);
  const nested = Map.groupBy(
    results.filter((result) => result.titlePath.length - 1 > depth),
    (result) => result.titlePath[depth]!,
  );
  const suites = [...nested].map(([name, inner]) => suiteTree(name, inner, depth + 1)).toSorted((a, b) => byStatus(a.worst, b.worst));
  return { title, tests, suites, worst: results.toSorted(byStatus)[0]! };
}

function FileGroup({ file, model, showTarget }: { file: Suite; model: ReportModel; showTarget: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <section aria-label={file.title} className="flex flex-col">
      <h2 className="pb-e2e-1">
        <button
          type="button"
          className="type-caption flex cursor-pointer items-center gap-e2e-half text-shade-400"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? 'disclosure-open' : 'disclosure-closed'} />
          {file.title}
        </button>
      </h2>
      {open ? <SuiteItems suite={file} model={model} showTarget={showTarget} /> : null}
    </section>
  );
}

function SuiteItems({ suite, model, showTarget }: { suite: Suite; model: ReportModel; showTarget: boolean }) {
  const [first, ...rest] = suite.tests;
  const shared = rest.length === 0 ? [] : (first?.tags ?? []).filter((tag) => rest.every((result) => result.tags.includes(tag)));
  return (
    <ul className="flex flex-col pl-e2e-2 sm:pl-e2e-3">
      {suite.tests.map((result) => (
        <li key={result.id}>
          <TestRow result={result} model={model} tags={result.tags.filter((tag) => !shared.includes(tag))} showTarget={showTarget} />
        </li>
      ))}
      {suite.suites.map((child) => (
        <li key={child.title}>
          <span className="type-body-s block px-e2e-1 py-e2e-1 text-shade-400">{child.title}</span>
          <SuiteItems suite={child} model={model} showTarget={showTarget} />
        </li>
      ))}
    </ul>
  );
}

function TestRow({ result, model, tags, showTarget }: { result: Result; model: ReportModel; tags: readonly string[]; showTarget: boolean }) {
  const attempts = model.attempts(result);
  const verdict = verdictAttempt(result, attempts);
  const retries = attempts.length - 1;
  const tagged = result.status !== 'passed' && result.status !== 'failed';
  return (
    <a
      href={routeHref({ test: result.id })}
      className="group flex items-center gap-e2e-2 px-e2e-1 py-e2e-1 hover:bg-shade-800 focus-visible:bg-shade-800"
    >
      <StatusIcon status={result.status} named={!tagged} />
      <span className="min-w-0 flex-1">
        <span className="type-body-s block truncate text-shade-100">{result.titlePath.at(-1)}
          {repeatSuffix(result)}
        </span>
        {verdict?.error === undefined ? null : <span className="type-code-s block truncate text-shade-500">{verdict.error.message.split('\n')[0]}</span>}
      </span>
      <span className="flex shrink-0 items-center gap-e2e-1">
        <span className="hidden items-center gap-e2e-1 sm:flex">
          {tags.map((tag) => (
            <Tag key={tag}>{tag}</Tag>
          ))}
          {showTarget ? <Tag>{result.targetId}</Tag> : null}
        </span>
        {tagged ? <StatusTag status={result.status} /> : null}
        {retries > 0 ? (
          <Tag tone="flaky" hint="Ran again after a failed attempt.">
            {retries === 1 ? '1 retry' : `${retries} retries`}
          </Tag>
        ) : null}
        <span className="type-caption w-16 text-right text-shade-500">{verdict === undefined ? '' : formatDuration(verdict.durationMs)}</span>
        <span className="text-shade-600">
          <Icon name="chevron-right" />
        </span>
      </span>
    </a>
  );
}
