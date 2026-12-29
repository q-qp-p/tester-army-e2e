import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestTargetPair } from '../collect/select.ts';
import type { ResolvedConfig } from '../config/project.ts';
import type { ImageTolerance } from '@e2e-dev/core/lib/internal/image';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import type { ScreenshotScale } from '@e2e-dev/core/lib/types';
import { renderSnapshotPath } from '../config/snapshot-path.ts';

const MAX_TITLE_NAME_BYTES = 100;

export interface ScreenshotContext {
  readonly projectRoot: string;
  readonly file: (stem: string) => string;
  readonly titlePath: readonly string[];
  readonly titleShared: boolean;
  readonly context?: string;
  readonly update: boolean;
  readonly ci: boolean;
  readonly written: WrittenScreenshots;
  readonly ignore: boolean;
  readonly tolerance: ImageTolerance;
  readonly scale: ScreenshotScale;
}

export class WrittenScreenshots {
  private readonly directory: string;

  constructor(resultsRoot: string) {
    this.directory = path.join(resultsRoot, '.written-screenshots');
  }

  has(file: string): boolean {
    return existsSync(this.marker(file));
  }

  add(file: string): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.marker(file), '');
  }

  private marker(file: string): string {
    return path.join(this.directory, createHash('sha256').update(file).digest('hex'));
  }
}

export interface TestArtifacts extends ArtifactSink {
  readonly screenshots?: ScreenshotContext;
}

export function testArtifacts(config: ResolvedConfig, pair: TestTargetPair, written: WrittenScreenshots, sink: ArtifactSink): TestArtifacts {
  const file = (arg: string) => renderSnapshotPath(config.snapshotPathTemplate, {
    testFile: pair.test.file, arg, target: pair.target.name,
  });
  return {
    ...sink,
    screenshots: {
      projectRoot: config.projectRoot,
      file: (stem) => path.join(config.projectRoot, ...file(stem).split('/')),
      titlePath: pair.test.titlePath,
      titleShared: pair.test.screenshotTitleShared,
      update: config.updateSnapshots,
      ci: config.ci,
      written,
      ignore: config.ignoreSnapshots,
      tolerance: {
        threshold: config.toHaveScreenshot.threshold,
        maxDiffPixels: config.toHaveScreenshot.maxDiffPixels,
        maxDiffPixelRatio: config.toHaveScreenshot.maxDiffPixelRatio,
      },
      scale: config.toHaveScreenshot.scale,
    },
  };
}

export function unnamedScreenshotTitle(titlePath: readonly string[], shared: boolean): string {
  const dashed = titlePath.join(' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-');
  const title = dashed.slice(dashed.startsWith('-') ? 1 : 0, dashed.length > 1 && dashed.endsWith('-') ? -1 : undefined);
  const cut = cutToBytes(title, MAX_TITLE_NAME_BYTES);
  const name = cut === '' ? 'screenshot' : cut;
  if (shared) return `${name}-${shortDigest(JSON.stringify(titlePath))}`;
  return cut === title ? name : `${name}-${shortDigest(titlePath.join(' '))}`;
}

function shortDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

function cutToBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    bytes += Buffer.byteLength(point);
    if (bytes > maxBytes) break;
    end += point.length;
  }
  return text.slice(0, end);
}
