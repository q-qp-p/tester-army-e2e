import type { BuiltinReporter, FinishedRun, Reporter, ReportFile } from '../run-types.ts';

const BUILTIN_ID = Symbol.for('e2e.reporter.builtin');

export const BUILTIN_REPORTERS = ['list', 'dot', 'line', 'json', 'junit', 'markdown', 'ctrf'] as const satisfies readonly BuiltinReporter[];

const REPORTS_FINISHED_RUN = {
  list: false,
  dot: false,
  line: false,
  json: true,
  junit: true,
  markdown: true,
  ctrf: true,
} as const satisfies Record<BuiltinReporter, boolean>;

export const FINISHED_BUILTIN_REPORTERS: readonly BuiltinReporter[] = BUILTIN_REPORTERS.filter((id) => REPORTS_FINISHED_RUN[id]);

export function isBuiltinReporter(value: string): value is BuiltinReporter {
  return (BUILTIN_REPORTERS as readonly string[]).includes(value);
}

interface BuiltinMark {
  readonly id: BuiltinReporter;
  readonly asId: boolean;
  readonly stream?: 'stdout' | 'stderr';
  readonly onEvent?: unknown;
}

export function builtin<R extends Reporter>(id: BuiltinReporter, reporter: R, asId = false, stream?: 'stdout' | 'stderr'): R {
  const onEvent: unknown = Reflect.get(reporter, 'onEvent');
  Object.defineProperty(reporter, BUILTIN_ID, {
    value: {
      id,
      asId,
      ...(stream === undefined ? {} : { stream }),
      ...(onEvent === undefined ? {} : { onEvent }),
    } satisfies BuiltinMark,
  });
  return reporter;
}

export function builtinFile(id: BuiltinReporter, makeFile: (run: FinishedRun) => ReportFile): Reporter {
  return builtin(id, {
    name: id,
    reportFiles: (run) => (run.reportPath === undefined ? [] : [makeFile(run)]),
  });
}

export function builtinMark(reporter: Reporter): BuiltinMark | undefined {
  const mark: unknown = (reporter as { [BUILTIN_ID]?: unknown })[BUILTIN_ID];
  if (typeof mark !== 'object' || mark === null) return undefined;
  const { id, asId, stream, onEvent } = mark as Partial<Record<keyof BuiltinMark, unknown>>;
  if (typeof id !== 'string' || !isBuiltinReporter(id)) return undefined;
  return {
    id,
    asId: asId === true,
    ...(stream === 'stdout' || stream === 'stderr' ? { stream } : {}),
    ...(typeof onEvent === 'function' ? { onEvent } : {}),
  };
}

export function builtinId(reporter: Reporter): BuiltinReporter | undefined {
  return builtinMark(reporter)?.id;
}
