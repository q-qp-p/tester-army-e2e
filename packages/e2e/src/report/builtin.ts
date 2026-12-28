import { requireRelative } from '../internal/lazy-module.ts';
import type { BuiltinReporter, Reporter } from '../run-types.ts';
import { BUILTIN_REPORTERS } from './builtin-id.ts';

export const BUILTIN_REPORTER_LIST = `${BUILTIN_REPORTERS.slice(0, -1).join(', ')}, and ${BUILTIN_REPORTERS.at(-1)}`;

type Stream = 'stdout' | 'stderr';
type Factory = (stream: Stream) => Reporter;

const loaded: Partial<Record<BuiltinReporter, Factory>> = {};

function loadSync(id: BuiltinReporter): Factory {
  const existing = loaded[id];
  if (existing !== undefined) return existing;
  let factory: Factory;
  switch (id) {
    case 'list': {
      const { list } = requireRelative(import.meta.url, './list') as typeof import('./list.ts');
      factory = (stream) => list({ stream });
      break;
    }
    case 'dot': {
      const { dot } = requireRelative(import.meta.url, './dot') as typeof import('./dot.ts');
      factory = (stream) => dot({ stream });
      break;
    }
    case 'line': {
      const { line } = requireRelative(import.meta.url, './line') as typeof import('./line.ts');
      factory = (stream) => line({ stream });
      break;
    }
    case 'json': {
      const { json: makeJson } = requireRelative(import.meta.url, './json') as typeof import('./json.ts');
      factory = () => makeJson();
      break;
    }
    case 'junit': {
      const { junit } = requireRelative(import.meta.url, './junit') as typeof import('./junit.ts');
      factory = () => junit();
      break;
    }
    case 'markdown': {
      const { markdown } = requireRelative(import.meta.url, './markdown') as typeof import('./markdown.ts');
      factory = () => markdown();
      break;
    }
    case 'ctrf': {
      const { ctrf } = requireRelative(import.meta.url, './ctrf') as typeof import('./ctrf.ts');
      factory = () => ctrf();
      break;
    }
  }
  loaded[id] = factory;
  return factory;
}

export async function preloadBuiltinReportersIfNeeded(): Promise<void> {
  if (process.features.require_module !== false) return;
  if (loaded.list !== undefined) return;
  const [listMod, dotMod, lineMod, { json: makeJson }, junitMod, markdownMod, ctrfMod] = await Promise.all([
    import('./list.ts'),
    import('./dot.ts'),
    import('./line.ts'),
    import('./json.ts'),
    import('./junit.ts'),
    import('./markdown.ts'),
    import('./ctrf.ts'),
  ]);
  loaded.list = (stream) => listMod.list({ stream });
  loaded.dot = (stream) => dotMod.dot({ stream });
  loaded.line = (stream) => lineMod.line({ stream });
  loaded.json = () => makeJson();
  loaded.junit = () => junitMod.junit();
  loaded.markdown = () => markdownMod.markdown();
  loaded.ctrf = () => ctrfMod.ctrf();
}

export function builtinReporter(id: BuiltinReporter, stream: Stream = 'stdout'): Reporter {
  return loadSync(id)(stream);
}
