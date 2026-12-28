import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSkillFiles, readSkillOverview, SHIPPED_SKILL_FILES } from '../../src/cli/skill.ts';

describe('the bundled agent skill', () => {
  it('starts with a SKILL.md whose frontmatter names the skill after its directory', () => {
    const [skill, ...rest] = readSkillFiles();
    expect(skill?.relative).toBe('SKILL.md');
    expect(skill?.content).toMatch(/^---\nname: e2e\ndescription: .+\n(?:[ a-z].*\n)*---\n/);
    expect(rest).toEqual([]);
    const description = /^description: (.+)$/m.exec(skill?.content ?? '')?.[1] ?? '';
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).not.toContain(': ');
  });

  it('lists every file it ships among the files the skill has ever shipped, which init and upgrade may remove once retired', () => {
    expect(SHIPPED_SKILL_FILES).toEqual(expect.arrayContaining(readSkillFiles().map((file) => file.relative)));
    const shippedBy0_25 = [
      'SKILL.md',
      'references/agent.md',
      'references/bug-bash.md',
      'references/debugging.md',
      'references/explore.md',
      'references/mcp.md',
      'references/running.md',
      'references/setup.md',
      'references/writing-tests.md',
    ];
    expect(SHIPPED_SKILL_FILES).toEqual(expect.arrayContaining(shippedBy0_25));
    expect(new Set(SHIPPED_SKILL_FILES).size).toBe(SHIPPED_SKILL_FILES.length);
  });

  it('ships only SKILL.md and points to the bundled docs under node_modules/e2e/docs/', () => {
    const files = readSkillFiles();
    expect(files.map((file) => file.relative)).toEqual(['SKILL.md']);
    const overview = readSkillOverview() ?? '';
    expect(overview.startsWith('# e2e')).toBe(true);
    expect(overview).not.toContain('\n---\n');
    expect(overview).toContain('node_modules/e2e/docs/');
  });

  it('runs the CLI only as npx --no-install e2e, so a missing e2e is never downloaded, and never by the scoped package name', () => {
    const skills = new URL('../../../../skills/', import.meta.url);
    for (const entry of readdirSync(skills, { withFileTypes: true }).filter((dirent) => dirent.isDirectory())) {
      const content = readFileSync(new URL(`${entry.name}/SKILL.md`, skills), 'utf8');
      expect(content, entry.name).not.toMatch(/\b(?:npx|bunx)\s+(?:-(?!-no-install\b)\S*\s+)*e2e\b/);
      expect(content, entry.name).not.toMatch(/@e2edev\/e2e/);
    }
  });

  it('writes every consumer skill frontmatter in block style', () => {
    const skills = new URL('../../../../skills/', import.meta.url);
    for (const entry of readdirSync(skills, { withFileTypes: true }).filter((dirent) => dirent.isDirectory())) {
      const content = readFileSync(new URL(`${entry.name}/SKILL.md`, skills), 'utf8');
      const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(content)?.[1] ?? '';
      expect(frontmatter, entry.name).toMatch(new RegExp(`^name: ${entry.name}\\n`));
      expect(frontmatter, entry.name).not.toMatch(/(?::|^\s*-)[ \t]*[[{]/m);
    }
  });

  it('links every file of a consumer skill from its SKILL.md', () => {
    const skills = new URL('../../../../skills/', import.meta.url);
    for (const entry of readdirSync(skills, { withFileTypes: true }).filter((dirent) => dirent.isDirectory())) {
      const skill = new URL(`${entry.name}/`, skills);
      const content = readFileSync(new URL('SKILL.md', skill), 'utf8');
      const files = markdownFiles(skill, '').filter((file) => file !== 'SKILL.md');
      for (const file of files) expect(content, `${entry.name}/${file}`).toContain(`](${file})`);
    }
  });
});

function markdownFiles(root: URL, dir: string): string[] {
  return readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', 'ja', 'zh', 'cs', 'es', 'pt', 'hi', 'fr', 'pl', 'id', 'uk', 'ko', 'tr', 'sw'].includes(entry.name) ? [] : markdownFiles(root, `${path}/`);
    return /\.mdx?$/.test(entry.name) ? [path] : [];
  });
}
