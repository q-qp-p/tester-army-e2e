/** The `e2e init` flags: one per wizard question. */

import { InvalidArgumentError, Option, type Command } from 'commander';
import type { InitOptions } from '../init.ts';
import { parseNames } from '../parse-names.ts';
import { SKILL_LOCATIONS } from './agent-skill.ts';
import { CI_IDS, MCP_LOCATIONS } from './choices.ts';
import { getEnginePresets, type EngineId } from './engines.ts';
import { EXAMPLES, findExample } from './examples.ts';
import { GATEWAYS, validateEndpoint } from './gateways.ts';

/** The values commander parses the init flags to, before {@link checkInitFlags}. */
export type InitFlagValues = Omit<InitOptions, 'directory' | 'interactive' | 'engines' | 'skills' | 'mcp'> & {
  engine?: string[];
  skills?: string[];
  mcp?: string[];
};

const ENGINE_IDS: readonly EngineId[] = getEnginePresets().map((preset) => preset.id);
const SKILL_DIRS = SKILL_LOCATIONS.map((location) => location.dir);
const MCP_FILES = MCP_LOCATIONS.map((location) => location.file);
const EXAMPLE_IDS = EXAMPLES.map((example) => example.id).join(', ');

/** Adds a flag per wizard question to the `init` command. */
export function addInitOptions(command: Command): Command {
  return command
    .addOption(
      new Option(
        '--example [name]',
        `start from an example app downloaded from GitHub: ${EXAMPLE_IDS}; without a name, pick one from the list`,
      ).argParser(parseExample),
    )
    .option('--engine <ids>', `engines for a new config, comma-separated: ${ENGINE_IDS.join(', ')}`, parseNames('engine'))
    .addOption(
      new Option('--gateway <id>', 'model gateway for agent steps in a new config; none for deterministic tests only').choices([
        ...GATEWAYS.map((gateway) => gateway.id),
        'none',
      ]),
    )
    .addOption(
      new Option('--endpoint <url>', 'base URL of the API for --gateway openai-compatible, which it implies')
        .argParser(parseEndpoint)
        .implies({ gateway: 'openai-compatible' }),
    )
    .option('--skills <dirs>', `where to install the agent skill and point AGENTS.md or CLAUDE.md at it, comma-separated: ${SKILL_DIRS.join(', ')}, or none for neither`, parseNames('skill directory'))
    .option('--mcp <files>', `where to register the MCP server, comma-separated: ${MCP_FILES.join(', ')}, or none`, parseNames('MCP config file'))
    .addOption(
      new Option('--ci <id>', 'CI pipeline that runs the tests, one job per platform; none writes none, and --yes alone writes none').choices([...CI_IDS, 'none']),
    )
    .option('--install', 'install dependencies after scaffolding')
    .option('--no-install', 'do not install dependencies');
}

/**
 * The init flags as `init` takes them. A location list that names an unknown
 * location or combines `none` with others, and an `--endpoint` next to
 * another gateway, fail as usage errors before anything is written. So does
 * `--example` without a name next to `--yes`, which leaves nobody to pick one.
 */
export function checkInitFlags(options: InitFlagValues, command: Command): Omit<InitOptions, 'directory' | 'interactive'> {
  if (options.endpoint !== undefined && options.gateway !== 'openai-compatible') {
    command.error(`error: --endpoint is the base URL for --gateway openai-compatible, not --gateway ${options.gateway}`, { exitCode: 2 });
  }
  if (options.example === true && options.yes) {
    command.error(`error: --example without a name asks which example, and --yes skips the prompts; name one of ${EXAMPLE_IDS}`, { exitCode: 2 });
  }
  if (options.example !== undefined) {
    const conflicts = (['engine', 'gateway', 'endpoint'] as const).filter((flag) => options[flag] !== undefined);
    if (conflicts.length > 0) {
      command.error(`error: an example brings its own e2e.config.ts; drop ${conflicts.map((flag) => `--${flag}`).join(', ')}`, { exitCode: 2 });
    }
  }
  const { engine, skills, mcp, ...rest } = options;
  return {
    ...rest,
    ...(engine === undefined ? {} : { engines: checkNames(command, '--engine', 'engine', engine, ENGINE_IDS, false) }),
    ...(skills === undefined ? {} : { skills: checkNames(command, '--skills', 'skill directory', skills, SKILL_DIRS, true) }),
    ...(mcp === undefined ? {} : { mcp: checkNames(command, '--mcp', 'MCP config file', mcp, MCP_FILES, true) }),
  };
}

/**
 * What an `--engine`, `--skills`, or `--mcp` list names: known values, each
 * once, or none for `none` alone where `takesNone` (every target needs an
 * engine, so `--engine` takes no `none`). Anything else exits 2 with the
 * valid values.
 */
function checkNames<Name extends string>(command: Command, flag: string, noun: string, names: readonly string[], known: readonly Name[], takesNone: boolean): Name[] {
  if (takesNone && names.includes('none')) {
    if (names.length > 1) command.error(`error: ${flag}: none cannot be combined with other values`, { exitCode: 2 });
    return [];
  }
  const locations = names.map(trimSlashes);
  const isKnown = (name: string): name is Name => (known as readonly string[]).includes(name);
  const unknown = locations.find((name) => !isKnown(name));
  if (unknown !== undefined) {
    command.error(`error: ${flag}: unknown ${noun} "${unknown}"; expected ${[...known, ...(takesNone ? ['none'] : [])].join(', ')}`, { exitCode: 2 });
  }
  return [...new Set(locations.filter(isKnown))];
}

/** A location with its trailing slashes dropped, so `.agents/skills/` is `.agents/skills`. */
function trimSlashes(name: string): string {
  return name.replace(/\/+$/u, '');
}

/**
 * The `--example` value as its folder name; `expo` and `with-expo` both name
 * `with-expo`. The name is optional, so a directory typed after the flag
 * lands here; the message says where it goes.
 */
function parseExample(value: string): string {
  const example = findExample(value.trim());
  if (example === undefined) {
    throw new InvalidArgumentError(`unknown example "${value}"; expected ${EXAMPLE_IDS}. A directory goes before --example`);
  }
  return example.id;
}

/** The `--endpoint` URL, by the rule config resolution applies; `init` trims it. */
function parseEndpoint(value: string): string {
  const problem = validateEndpoint(value);
  if (problem !== undefined) throw new InvalidArgumentError(problem);
  return value;
}
