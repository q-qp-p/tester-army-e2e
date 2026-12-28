/**
 * One produced artifact as handed to an `ArtifactStore`, the moment it is
 * complete on disk: its file, digest, and report identity. `path` is the
 * report-relative path the record carries, stable across runs of the same
 * test, so a host may use it as its own key.
 */
export interface StoredArtifact {
  readonly kind: 'screenshot' | 'video' | 'download' | 'log';
  readonly mediaType: string;
  /**
   * The absolute path of the finished file, there until the store's call
   * settles or runs out of time. Stream it from here, as
   * `fs.openAsBlob(artifact.file)` or `fs.createReadStream(artifact.file)`
   * do, so a long video never sits in memory whole.
   */
  readonly file: string;
  /**
   * The whole file, read synchronously the first time it is accessed.
   * @deprecated Read `file` instead. Removed no earlier than April 1, 2027.
   */
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly sha256: string;
  /** Report-relative path with `/` separators. */
  readonly path: string;
  /**
   * How much of the file the runner rewrote, as the report records it. A
   * `screenshot` and a `video` are `incomplete`: they show whatever the
   * screen showed. A `download` is `incomplete` unless the runner ran it as text through the
   * session's secret values; a store that exports only what the runner
   * vouches for reads this rather than the kind.
   */
  readonly redaction: 'complete' | 'incomplete';
  readonly runId: string;
  readonly testId: string;
  readonly attemptId: string;
  /** The step that produced it, when one was running. */
  readonly stepId?: string;
  /**
   * When a time-based artifact began recording (a video segment), so a host
   * can align step timestamps with it without reading the report.
   */
  readonly startedAt?: string;
}

/**
 * Where artifacts go. The default keeps them under the artifacts directory,
 * and the report records their paths. A host-supplied store (object storage,
 * an API) receives each artifact as it is produced and
 * returns its own reference, which the report records as the artifact's
 * `ref` beside the local path. If `put` fails, the run continues and
 * the record carries no `ref`. The attempt waits for each call at most
 * five minutes, then aborts its `signal` and records no `ref`, so a store
 * that hangs delays its test by five minutes at most; a store that retries
 * does so within that time. Like every live value, a store never crosses a process boundary.
 */
export interface ArtifactStore {
  put(artifact: StoredArtifact, options: ArtifactStoreCallOptions): Promise<{ readonly ref: string }>;
  /**
   * Receives a video a hosted service keeps (a browser or device provider's
   * own recording): a link with no bytes, so `put` never sees it. Returns a
   * reference the report records as the artifact's `ref` beside its `url`.
   * Optional: without it a link is only recorded. A passed attempt's link
   * under `retain-on-failure` is never handed over, since the report leaves
   * it out. A failed `putLink` never fails the run, like `put`.
   */
  putLink?(link: StoredArtifactLink, options: ArtifactStoreCallOptions): Promise<{ readonly ref: string }>;
}

/** What the runner hands each `ArtifactStore` call beside the artifact. */
export interface ArtifactStoreCallOptions {
  /** Aborts when the attempt stops waiting for the call; hand it to the upload so nothing runs on. */
  readonly signal: AbortSignal;
}

/** One provider-hosted recording, handed to `store.putLink` once the attempt stopped it. */
export interface StoredArtifactLink {
  readonly kind: 'video';
  /** The `http(s)` URL the service serves the recording from. */
  readonly url: string;
  readonly mediaType: string;
  /** A recording masks nothing, so a link is always `incomplete`. */
  readonly redaction: 'incomplete';
  readonly runId: string;
  readonly testId: string;
  readonly attemptId: string;
  /** When the recording started, as an ISO timestamp. */
  readonly startedAt: string;
  /** The step that was running when the recording was registered, if any. */
  readonly stepId?: string;
}

/**
 * Where artifacts go. What is recorded is not configured here: `trace` and
 * `video` choose what is kept, and a failure's screenshot and screen text
 * are captured whenever the engine can.
 */
export interface ArtifactsConfig {
  /** Host store every produced artifact is handed to; omit it to keep files local only. */
  store?: ArtifactStore;
}
