export function webSlugs(source: string): string[] {
  return [...source.matchAll(/\bslug:\s*(['"])(.*?)\1/g)].map((match) => match[2]!);
}

export function mobileNames(source: string): string[] {
  return [...source.matchAll(/\bname:\s*(['"])(.*?)\1/g)].map((match) => match[2]!);
}

export function unreadableWebSlugs(source: string): string[] {
  return unreadable(source, 'slug', 'web');
}

export function unreadableMobileNames(source: string): string[] {
  return unreadable(source, 'name', 'mobile');
}

function unreadable(source: string, key: 'slug' | 'name', side: 'web' | 'mobile'): string[] {
  return [...source.matchAll(new RegExp(`\\b${key}\\s*:([^\\n]*)`, 'g'))]
    .map((match) => (match[1] ?? '').trim())
    .filter((value) => !/^(['"])[^\n]*?\1/.test(value) && !/^[A-Za-z_][\w.$<>[\]|]*\s*;$/.test(value))
    .map((value) => `${side}: the catalog declares a ${key} this check cannot read: ${bounded(value)}; write it as a quoted ${key}, such as ${key}: "name"`);
}

function bounded(value: string): string {
  const [first = ''] = value.split(/[,}]/);
  const trimmed = first.trim();
  return trimmed.length > 40 ? `${trimmed.slice(0, 40)}...` : trimmed;
}

interface WebCoverage {
  readonly slugs: readonly string[];
  readonly testFiles: ReadonlySet<string>;
}

export function webProblems(coverage: WebCoverage): string[] {
  const problems: string[] = [];
  for (const slug of coverage.slugs) {
    if (!coverage.testFiles.has(`${slug}.e2e.ts`)) {
      problems.push(`web: ${slug} has no tests/${slug}.e2e.ts; the README promises every scenario a deterministic twin`);
    }
  }
  return problems;
}

interface MobileCoverage {
  readonly names: readonly string[];
  readonly scenariosSource: string;
  readonly testsSource: string;
  readonly withoutAgent: readonly string[];
}

export function mobileProblems(coverage: MobileCoverage): string[] {
  const excluded = new Set(coverage.withoutAgent);
  const opened = new Set([...uncommented(coverage.testsSource).matchAll(/\bopenScenario\(\s*\w+\s*,\s*(['"])(.*?)\1/g)].map((match) => match[2]!));
  return coverage.names.flatMap((name) => {
    if (!excluded.has(name)) {
      return declaresName(coverage.scenariosSource, name) ? [] : [`mobile: ${name} has no entry in tests-agent/scenarios.e2e.ts; the README promises one agent.act per scenario`];
    }
    return opened.has(name) ? [] : [`mobile: ${name} is excused from the agentic suite and no test under tests/ opens it with openScenario; a scenario needs one or the other`];
  });
}

function declaresName(source: string, name: string): boolean {
  return mobileNames(uncommented(source)).includes(name);
}

function uncommented(source: string): string {
  let inBlock = false;
  return source
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      if (inBlock) {
        inBlock = !trimmed.includes('*/');
        return '';
      }
      if (trimmed.startsWith('/*')) {
        inBlock = !trimmed.includes('*/');
        return '';
      }
      return trimmed.startsWith('//') ? '' : line;
    })
    .join('\n');
}

export function interfaceMembers(source: string, name: string): string[] | undefined {
  const start = new RegExp(`\\binterface ${name}\\b[^{;]*\\{`).exec(source);
  if (start === null) return undefined;
  const open = start.index + start[0].length;
  let depth = 1;
  let index = open;
  for (; index < source.length && depth > 0; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  const body = source
    .slice(open, index - 1)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const members = new Set<string>();
  let nesting = 0;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (nesting === 0) {
      const member = /^(?:readonly\s+)?([A-Za-z_]\w*)\??\s*[(:<]/.exec(trimmed);
      if (member !== null) members.add(member[1]!);
    }
    for (const char of trimmed) {
      if (char === '{' || char === '(') nesting += 1;
      else if (char === '}' || char === ')') nesting -= 1;
    }
  }
  return [...members];
}

export interface ApiSurface {
  readonly name: string;
  readonly members: readonly string[];
  readonly receivers?: readonly string[];
}

interface MobileApiCoverage {
  readonly surfaces: readonly ApiSurface[];
  readonly testsSource: string;
  readonly untested: Readonly<Record<string, string>>;
}

export function mobileApiProblems(coverage: MobileApiCoverage): string[] {
  const receivers = coverage.surfaces.flatMap((surface) => surface.receivers ?? []);
  const code = coverage.testsSource.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''");
  const declared = new Set<string>();
  const problems: string[] = [];
  for (const surface of coverage.surfaces) {
    for (const member of new Set(surface.members)) {
      const key = `${surface.name}.${member}`;
      declared.add(key);
      const called = calls(code, member, surface.receivers, receivers);
      const reason = coverage.untested[key];
      if (called && reason !== undefined) {
        problems.push(`mobile api: ${key} is listed as untested, but a benchmark test calls it; remove it from the list`);
      } else if (!called && reason === undefined) {
        problems.push(`mobile api: no benchmark test calls ${key}; add one under apps/mobile-benchmark/tests, or list it as untested with the reason`);
      }
    }
  }
  for (const key of Object.keys(coverage.untested)) {
    if (!declared.has(key)) problems.push(`mobile api: the untested list names ${key}, which the engine does not declare`);
  }
  return problems;
}

function calls(source: string, member: string, own: readonly string[] | undefined, all: readonly string[]): boolean {
  if (own !== undefined) return new RegExp(`\\b(?:${own.join('|')})\\.${member}\\b`).test(source);
  const others = all.length === 0 ? '' : `(?<!\\b(?:${all.join('|')}))`;
  return new RegExp(`${others}\\.${member}\\s*\\(`).test(source);
}
