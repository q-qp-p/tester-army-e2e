/** Where an attempt's `toHaveScreenshot` calls keep their screenshots, and what the run has written so far. */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ImageTolerance } from '../internal/image.ts';
import type { ArtifactSink } from './fixtures.ts';
import { renderSnapshotPath } from '../config/snapshot-path.ts';

/** Where one attempt keeps its screenshots, and how it names them. */
export interface ScreenshotContext {
  /** The project root; stored screenshots are reported relative to it. */
  readonly projectRoot: string;
  /** The absolute path of the stored screenshot named `stem`, as the config's `snapshotPathTemplate` places it. */
  readonly file: (stem: string) => string;
  /** The test's title path, which names a screenshot the test does not name. */
  readonly titlePath: readonly string[];
  /** `--update-snapshots`: a missing or different stored screenshot is written, and the matcher passes. */
  readonly update: boolean;
  /** Without `update`, a CI run never writes into the project: a missing screenshot is only attached to the results. */
  readonly ci: boolean;
  /**
   * Stored screenshots this run wrote. A retry, a repeat, or another test
   * naming the same screenshot compares against an unreviewed file, so the
   * comparison fails rather than passes.
   */
  readonly written: WrittenScreenshots;
  /** `ignoreSnapshots`: every call passes without reading the screen or a stored screenshot. */
  readonly ignore: boolean;
  readonly artifacts: ArtifactSink;
  /** The tolerance a call starts from; each of its own options wins. */
  readonly tolerance: ImageTolerance;
}

/** What `createScreenshotContext` reads about the attempt. */
export interface ScreenshotContextOptions {
  readonly projectRoot: string;
  readonly ci: boolean;
  readonly update: boolean;
  readonly targetName: string;
  /** The config's `snapshotPathTemplate`. */
  readonly pathTemplate: string;
  /** The test file, project-relative with `/` separators. */
  readonly file: string;
  readonly titlePath: readonly string[];
  readonly written: WrittenScreenshots;
  readonly ignore: boolean;
  readonly artifacts: ArtifactSink;
  readonly tolerance: ImageTolerance;
}

/**
 * The stored screenshots a run wrote, shared by every worker: one empty
 * marker file per screenshot under the run's results directory, which the
 * runner clears of everything but the last report's files before the tests
 * start, so a marker never outlives its run.
 */
export class WrittenScreenshots {
  private readonly directory: string;

  constructor(resultsRoot: string) {
    this.directory = path.join(resultsRoot, '.written-screenshots');
  }

  /** Whether this run wrote the stored screenshot at `file`. */
  has(file: string): boolean {
    return existsSync(this.marker(file));
  }

  /** Records that this run wrote the stored screenshot at `file`. */
  add(file: string): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.marker(file), '');
  }

  /** The marker of one stored screenshot, named by a hash of its path. */
  private marker(file: string): string {
    return path.join(this.directory, createHash('sha256').update(file).digest('hex'));
  }
}

/** The screenshot context of one attempt. */
export function createScreenshotContext(options: ScreenshotContextOptions): ScreenshotContext {
  return {
    projectRoot: options.projectRoot,
    file: (stem) =>
      path.join(options.projectRoot, ...renderSnapshotPath(options.pathTemplate, { testFile: options.file, arg: stem, target: options.targetName }).split('/')),
    titlePath: options.titlePath,
    update: options.update,
    ci: options.ci,
    written: options.written,
    ignore: options.ignore,
    artifacts: options.artifacts,
    tolerance: options.tolerance,
  };
}
