const MAX_CACHED_PATTERNS = 256;
const compiled = new Map<string, (input: string) => boolean>();

export function compilePattern(source: string, flags: string): (input: string) => boolean {
  const key = `${flags}\n${source}`;
  const cached = compiled.get(key);
  if (cached !== undefined) return cached;
  const pattern = new RegExp(source, flags);
  const test = (input: string): boolean => {
    pattern.lastIndex = 0;
    return pattern.test(input);
  };
  if (compiled.size >= MAX_CACHED_PATTERNS) {
    compiled.delete(compiled.keys().next().value as string);
  }
  compiled.set(key, test);
  return test;
}

export function testPattern(source: string, flags: string, input: string): boolean {
  return compilePattern(source, flags)(input);
}
