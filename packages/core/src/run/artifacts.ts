import { mkdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EngineError } from '../engine/contract.ts';
import type { SessionArtifacts } from '../engine/surface.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { joinInside } from '../internal/paths.ts';
import type { SecretLedger } from '../internal/redact.ts';
import type { ArtifactSink } from './client.ts';

export function localArtifacts(dir: string, id: string) {
  mkdirSync(dir, { recursive: true });
  const downloads = new AbortController();
  let next = 0;
  const reference = () => `${id}:artifact:${next++}`;
  const sink: ArtifactSink = {
    dir,
    downloadSignal: downloads.signal,
    register(_kind, relative) {
      artifactFile(dir, relative);
      return reference();
    },
    link: reference,
  };
  return {
    sink,
    async settle() {
      downloads.abort();
    },
  };
}

export function requireScreenshot(artifacts: SessionArtifacts, what: string): NonNullable<SessionArtifacts['screenshot']> {
  const { screenshot } = artifacts;
  if (screenshot === undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${what} needs screenshots, and the handle the engine opened declares no artifacts`);
  return screenshot;
}

export function artifactFile(dir: string, relativePath: string): string {
  const absolute = joinInside(dir, relativePath);
  if (absolute === undefined) {
    throw new EngineError('ENGINE_FAILURE', `artifact path is outside the attempt's artifact directory: ${JSON.stringify(relativePath)}`, { retryable: false });
  }
  return absolute;
}

const TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/rtf',
  'application/x-ndjson',
  'application/xml',
  'application/yaml',
  'application/javascript',
  'image/svg+xml',
]);

function isTextLike(mediaType: string): boolean {
  const base = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base.startsWith('text/') || TEXT_MEDIA_TYPES.has(base);
}

export async function writeNumberedArtifact(dir: string, relative: string, bytes: Uint8Array): Promise<string> {
  await mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
  const extension = path.extname(relative);
  const stem = relative.slice(0, relative.length - extension.length);
  for (let copy = 1; ; copy += 1) {
    const taken = copy === 1 ? relative : `${stem}-${String(copy)}${extension}`;
    try {
      await writeFile(path.join(dir, taken), bytes, { flag: 'wx' });
      return taken;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
  }
}

const MAX_LABEL_CHARS = 100;

export async function writeScreenshot(dir: string, label: string, bytes: Uint8Array): Promise<string> {
  return writeNumberedArtifact(dir, `${label.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, MAX_LABEL_CHARS)}.png`, bytes);
}

const MAX_REDACTED_DOWNLOAD_BYTES = 16 * 1024 * 1024;

export async function redactDownload(relativePath: string, data: Blob, ledger: SecretLedger | undefined): Promise<{ readonly data: Blob; readonly redaction?: 'complete' | 'incomplete' }> {
  if (ledger === undefined || !ledger.redactsAnything || !isTextLike(mediaTypeFor(relativePath)) || data.size > MAX_REDACTED_DOWNLOAD_BYTES) return { data };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await data.arrayBuffer());
  } catch {
    return { data };
  }
  const redacted = ledger.redact(text);
  return {
    data: redacted === text ? data : new Blob([redacted], { type: data.type }),
    redaction: ledger.hasAppSecrets ? 'complete' : 'incomplete',
  };
}

export function mediaTypeFor(relativePath: string): string {
  const name = relativePath.toLowerCase();
  for (const [extension, mediaType] of Object.entries(MEDIA_TYPES)) {
    if (name.endsWith(extension)) return mediaType;
  }
  return 'application/octet-stream';
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.zip': 'application/zip',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.ics': 'text/calendar',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.ndjson': 'application/x-ndjson',
  '.rtf': 'application/rtf',
  '.svg': 'image/svg+xml',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.vcf': 'text/vcard',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
};
