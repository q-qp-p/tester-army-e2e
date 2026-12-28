import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { TargetSession } from '../engine/surface.ts';
import { writeBlob } from '../internal/blob.ts';
import type { SecretLedger } from '../internal/redact.ts';
import { redactDownload } from './artifacts.ts';
import type { ArtifactSink } from './client.ts';

const KEPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.7z', '.avif', '.bin', '.bmp', '.bz2', '.css', '.csv', '.doc', '.docx', '.epub', '.gif', '.gz', '.htm', '.html', '.ics', '.jpeg', '.jpg',
  '.js', '.json', '.jsonl', '.log', '.md', '.mov', '.mp3', '.mp4', '.ndjson', '.odp', '.ods', '.odt', '.ogg', '.pdf', '.png', '.ppt', '.pptx',
  '.rtf', '.svg', '.tar', '.tgz', '.tif', '.tiff', '.tsv', '.txt', '.vcf', '.wav', '.webm', '.webp', '.xls', '.xlsx', '.xml', '.xz', '.yaml',
  '.yml', '.zip',
]);

function downloadExtension(suggested: string): string {
  const base = path.basename(suggested).toLowerCase();
  if (KEPT_EXTENSIONS.has(base)) return base;
  const extension = path.extname(base);
  return KEPT_EXTENSIONS.has(extension) ? extension : '';
}

export function routeDownloads(
  session: TargetSession,
  sink: ArtifactSink,
  captureAttach: () => { readonly stepId: string | undefined; readonly attach: (artifactId: string) => void },
  ledger: () => SecretLedger | undefined,
): void {
  const { downloadSignal } = sink;
  session.downloads.route((download) => {
    const { stepId, attach } = captureAttach();
    return async () => {
      if (downloadSignal?.aborted) return;
      const extension = downloadExtension(download.suggestedFilename ?? '');
      const { data, redaction } = await redactDownload(`download${extension}`, download.data, ledger());
      if (downloadSignal?.aborted) return;
      const relative = await writeNumbered(path.join(sink.dir, 'downloads'), extension, data, downloadSignal);
      attach(sink.register('download', path.join('downloads', relative), { ...(stepId === undefined ? {} : { stepId }), ...(redaction === undefined ? {} : { redaction }) }));
    };
  });
}

async function writeNumbered(directory: string, extension: string, blob: Blob, signal?: AbortSignal): Promise<string> {
  await mkdir(directory, { recursive: true });
  const taken = (await readdir(directory)).map((name) => Number.parseInt(name, 10)).filter((index) => Number.isSafeInteger(index));
  const name = (index: number): string => `${String(index).padStart(3, '0')}${extension}`;
  for (let index = Math.max(0, ...taken) + 1; ; index += 1) {
    try {
      await writeBlob(path.join(directory, name(index)), blob, { exclusive: true, signal });
      return name(index);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
  }
}
