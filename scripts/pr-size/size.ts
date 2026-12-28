import { matchesGlob } from 'node:path';
import { DOCS_LANGUAGES } from '../docs-languages.ts';

interface SizeLabel {
  name: string;
  max: number;
  color: string;
}

export const SIZE_LABELS: readonly SizeLabel[] = [
  { name: 'size:XS', max: 49, color: '0e8a16' },
  { name: 'size:S', max: 149, color: '5ebd3e' },
  { name: 'size:M', max: 399, color: 'fbca04' },
  { name: 'size:L', max: 999, color: 'fe7d37' },
  { name: 'size:XL', max: 1999, color: 'd93f0b' },
  { name: 'size:XXL', max: Infinity, color: 'b60205' },
];

const EXCLUDED: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*.e2e.*',
  '**/tests/**',
  '**/tests-*/**',
  '**/__tests__/**',
  '**/__snapshots__/**',
  '**/*-snapshots/**',
  '**/fixtures/**',
  'apps/testbed/**',
  'apps/*-testbed/**',
  'apps/*-benchmark/**',
  'apps/dom-conformance/**',
  '.changeset/**',
  'pnpm-lock.yaml',
  'Cargo.lock',
  ...DOCS_LANGUAGES.map((language) => `docs/${language}/**`),
];

export interface ChangedFile {
  filename: string;
  additions: number;
  deletions: number;
}

interface Size {
  total: number;
  counted: number;
  label: SizeLabel | undefined;
}

export function sizeDescription(label: SizeLabel): string {
  const bound = label.max === Infinity ? '2,000+' : `Up to ${label.max.toLocaleString('en-US')}`;
  return `${bound} changed lines, excluding tests, fixtures, testbeds, translated docs, and lockfiles`;
}

export function isExcluded(path: string): boolean {
  return EXCLUDED.some((glob) => matchesGlob(path, glob));
}

export function sizeOf(files: readonly ChangedFile[]): Size {
  const lines = ({ additions, deletions }: ChangedFile) => additions + deletions;
  const total = files.reduce((sum, file) => sum + lines(file), 0);
  const counted = files.filter(({ filename }) => !isExcluded(filename)).reduce((sum, file) => sum + lines(file), 0);
  if (counted === 0) return { total, counted, label: undefined };
  const label = SIZE_LABELS.find(({ max }) => counted <= max);
  if (label === undefined) throw new Error(`no size label for ${counted} lines`);
  return { total, counted, label };
}
