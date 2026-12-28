import type { Command } from 'commander';
import { docsLine, examples } from './help.ts';

export type CacheCommand = 'ls' | 'clear' | 'stats';

export const CACHE_DIR_DESCRIPTION =
  'replay cache directory, relative to the project root (default: E2E_CACHE_DIR, else cache.dir in the config, else .e2e/cache)';

export function registerCacheCommand(program: Command): void {
  const cacheCommand = program
    .command('cache')
    .summary('inspect, measure, and clear the replay cache')
    .description(
      'Read the replay cache the runs write, under .e2e/cache by default: what a committed cache holds, how much room it takes, and how to empty it. Reads the same config as e2e run, so --cache-dir, E2E_CACHE_DIR, cache.dir, and --config decide which store is meant.',
    )
    .addHelpText(
      'after',
      ['', examples(['e2e cache ls', 'e2e cache stats', 'e2e cache clear']), '', docsLine('/reference/cli#e2e-cache')].join('\n'),
    );

  const cacheSubcommand = (name: CacheCommand, summary: string, description: string): void => {
    cacheCommand
      .command(name)
      .summary(summary)
      .description(description)
      .option('--config <path>', 'config file (default: the nearest e2e.config.ts, .mts, .js, or .mjs)')
      .option('--cache-dir <dir>', CACHE_DIR_DESCRIPTION)
      .action(async (options: { config?: string; cacheDir?: string }) => {
        const { runCacheCommand } = await import('./cache.ts');
        process.exitCode = await runCacheCommand(name, options);
      });
  };

  cacheSubcommand(
    'ls',
    'list the cached recordings',
    'Print one row per recording: the test and target it was recorded for, its age, how many steps a replay would run, and its .replay.yaml file, marked (edited) when changed by hand.',
  );
  cacheSubcommand(
    'clear',
    'delete every cached recording',
    'Delete recordings (including hand edits) and JSON entries from earlier releases. Unrelated files stay in the directory.',
  );
  cacheSubcommand('stats', 'print the entry count and size', 'Print the cache directory, the count and size of readable recordings, and counts of edited or unreadable recordings and legacy entries.');
}
