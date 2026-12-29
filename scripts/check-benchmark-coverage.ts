import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiSurface } from './benchmark-coverage.ts';
import { interfaceMembers, mobileApiProblems, mobileNames, mobileProblems, unreadableMobileNames, unreadableWebSlugs, webProblems, webSlugs } from './benchmark-coverage.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const MOBILE_WITHOUT_AGENT = [
  'Control Inventory',
  'Tap After Scroll',
  'Stack Transitions',
  'Late Overlay',
  'Hit Testing',
  'Never Settles',
  'Busy App',
  'Moving Targets',
  'Horizontal Scrollers',
  'List Edges',
  'Drag And Drop',
  'Tap Timing',
  'Visibility Edges',
  'Code Entry',
  'Keyboard Traps',
  'Accessibility States',
  'App Lifecycle',
  'Native SwiftUI',
  'Native UIKit',
  'Native Compose',
  'Native Views',
  'Gesture Handler',
  'Bottom Sheet',
  'Recycled Lists',
  'Keyboard Controller',
  'Animation Loops',
  'Native Pickers',
  'Stack Presentations',
  'Drawer And Tabs',
  'System Menus',
  'Leaving The App',
];

const MOBILE_API_UNTESTED: Readonly<Record<string, string>> = {
  'context.fold': 'foldables only; neither CI nor the device lab has one',
  'context.pressRemote': 'Apple TV and Android TV only; the benchmark has no TV target',
  'agent.waitFor': 'no agentic benchmark scenario asks for one yet',
  'agent.extract': 'no agentic benchmark scenario asks for one yet',
  'expect.toHaveScreenshot': 'a stored screenshot of a control fits one device model and OS version, and the suite runs on several',
  'screen.debug': 'prints for a person at the terminal',
  'screen.pause': 'waits for a person at the terminal',
};

const webDir = join(ROOT, 'apps', 'web-benchmark');
const mobileDir = join(ROOT, 'apps', 'mobile-benchmark');

const webSource = readFileSync(join(webDir, 'app', 'src', 'examples.ts'), 'utf8');
const testFiles = new Set(readdirSync(join(webDir, 'tests')).filter((file) => file.endsWith('.e2e.ts')));

const mobileSource = readFileSync(join(mobileDir, 'src', 'examples.ts'), 'utf8');
const scenariosSource = readFileSync(join(mobileDir, 'tests-agent', 'scenarios.e2e.ts'), 'utf8');

function members(file: string, name: string): string[] {
  const found = interfaceMembers(readFileSync(join(ROOT, file), 'utf8'), name);
  if (found === undefined || found.length === 0) throw new Error(`benchmark coverage: ${file} declares no interface ${name} with members; update scripts/check-benchmark-coverage.ts`);
  return found;
}

function sources(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => readFileSync(join(dir, file), 'utf8'))
    .join('\n');
}

const CORE_TYPES = 'packages/core/src/types.ts';
const MOBILE_FIXTURES = 'packages/mobile/src/fixtures.ts';
const EXPECT_TYPES = 'packages/e2e/src/types/expect.ts';

const mobileApi: ApiSurface[] = [
  { name: 'context', receivers: ['context', 'device'], members: members('packages/mobile/src/device.ts', 'MobileContextMembers') },
  { name: 'app', receivers: ['app'], members: [...members(CORE_TYPES, 'App'), ...members(MOBILE_FIXTURES, 'MobileApp')] },
  {
    name: 'screen',
    receivers: ['screen'],
    members: [...members(CORE_TYPES, 'ScreenQueries'), ...members(CORE_TYPES, 'Screen'), ...members(MOBILE_FIXTURES, 'MobileScreenMembers')].filter((member) => member !== 'keyboard'),
  },
  { name: 'keyboard', receivers: ['keyboard'], members: [...members(CORE_TYPES, 'Keyboard'), ...members(MOBILE_FIXTURES, 'MobileKeyboard')] },
  { name: 'locator', members: [...members(CORE_TYPES, 'ScreenQueries'), ...members(CORE_TYPES, 'Locator')] },
  { name: 'expect', members: members(EXPECT_TYPES, 'AsyncExpectation').filter((member) => member !== 'not') },
  {
    name: 'expect(screen)',
    receivers: ['expect\\(screen\\)(?:\\.not)?'],
    members: members(EXPECT_TYPES, 'ScreenExpectation').filter((member) => member !== 'not'),
  },
  { name: 'agent', receivers: ['agent'], members: members(CORE_TYPES, 'Agent') },
];

const mobileTests = `${sources(join(mobileDir, 'tests'))}\n${sources(join(mobileDir, 'tests-agent'))}`;

const slugs = webSlugs(webSource);
const names = mobileNames(mobileSource);

if (slugs.length === 0 || names.length === 0) {
  const empty = [slugs.length === 0 ? 'web' : undefined, names.length === 0 ? 'mobile' : undefined].filter(Boolean).join(' and ');
  process.stderr.write(`benchmark coverage: the ${empty} catalog parses to no scenarios; nothing was checked\n`);
  process.exitCode = 1;
} else {
  const problems = [
    ...unreadableWebSlugs(webSource),
    ...unreadableMobileNames(mobileSource),
    ...webProblems({ slugs, testFiles }),
    ...mobileProblems({ names, scenariosSource, testsSource: sources(join(mobileDir, 'tests')), withoutAgent: MOBILE_WITHOUT_AGENT }),
    ...mobileApiProblems({ surfaces: mobileApi, testsSource: mobileTests, untested: MOBILE_API_UNTESTED }),
  ];
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`benchmark coverage: ${slugs.length} web scenarios and ${names.length} mobile scenarios have their tests, and a mobile benchmark test calls each of the ${mobileApi.reduce((count, surface) => count + new Set(surface.members).size, 0) - Object.keys(MOBILE_API_UNTESTED).length} engine APIs\n`);
  }
}
