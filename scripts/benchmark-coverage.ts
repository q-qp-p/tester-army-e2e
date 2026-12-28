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
  readonly withoutAgent: readonly string[];
}

export function mobileProblems(coverage: MobileCoverage): string[] {
  const excluded = new Set(coverage.withoutAgent);
  return coverage.names
    .filter((name) => !excluded.has(name) && !declaresName(coverage.scenariosSource, name))
    .map((name) => `mobile: ${name} has no entry in tests-agent/scenarios.e2e.ts; the README promises one agent.act per scenario`);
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
