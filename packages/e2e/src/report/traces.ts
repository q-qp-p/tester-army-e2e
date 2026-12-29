import { readFileSync } from 'node:fs';
import path from 'node:path';
import { displayPath } from '@e2e-dev/core/lib/internal/paths';
import { resultSegment } from '../run/result-paths.ts';
import type { Report1Document, ReportExplore, ReportResult } from './build.ts';
import { renderTracePage, type TracePageReport } from './failure-text.ts';
import { outcome, type Outcome } from './outcome.ts';
import { posixRelative, writeTextReport } from './write.ts';

export type TracePages = ReadonlyMap<string, string>;

export function isExploreVerdict(final: Outcome, explore: ReportExplore): boolean {
  return final.final.error?.code === 'ASSERTION_FAILED' && explore.findings.some((finding) => finding.kind === 'issue');
}

interface TraceReport {
  readonly run: TracePageReport['run'] & Pick<Report1Document['run'], 'serialGroups' | 'results' | 'explore'>;
}

function tracedResults(report: TraceReport, traced: ReadonlySet<string>): ReportResult[] {
  const explore = report.run.explore;
  const serialGroups = new Map(report.run.serialGroups.map((group) => [group.id, group]));
  return report.run.results.filter((result) => {
    if (!traced.has(result.id)) return false;
    return explore === undefined || !isExploreVerdict(outcome(result, serialGroups), explore);
  });
}

export interface WriteTracePagesOptions {
  readonly projectRoot: string;
  readonly resultsRoot: string;
  readonly publishedResultsRoot?: string;
  readonly cacheDir?: string | undefined;
  readonly running?: boolean | undefined;
}

const TRACE_PAGE = 'trace.md';

export async function writeTracePages(report: TraceReport, traced: ReadonlySet<string>, options: WriteTracePagesOptions): Promise<TracePages> {
  const relative = (absolute: string): string => posixRelative(options.projectRoot, absolute);
  const serialGroups = new Map(report.run.serialGroups.map((group) => [group.id, group]));
  const readArtifact = (reportPath: string): string | undefined => {
    try {
      return readFileSync(path.join(options.resultsRoot, reportPath), 'utf8');
    } catch {
      return undefined;
    }
  };
  const publishedResults = options.publishedResultsRoot ?? options.resultsRoot;
  const pages = new Map<string, string>();
  for (const result of tracedResults(report, traced)) {
    const dir = resultSegment(result);
    const file = path.join(options.resultsRoot, dir, TRACE_PAGE);
    const page = renderTracePage(report, result, outcome(result, serialGroups), {
      artifactsDir: relative(publishedResults),
      pageDir: dir,
      readArtifact,
      ...(options.cacheDir === undefined ? {} : { cacheDir: displayPath(options.projectRoot, options.cacheDir) }),
      running: options.running,
    });
    await writeTextReport(file, page);
    pages.set(result.id, relative(path.join(publishedResults, dir, TRACE_PAGE)));
  }
  return pages;
}
