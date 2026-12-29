import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import { call } from '../helpers/harness.ts';
import { selectorNode } from '../helpers/locators.ts';

let page: DomPage;
let file: string;

beforeAll(async () => {
  page = await openDomPage();
  file = path.join(mkdtempSync(path.join(tmpdir(), 'e2e-upload-')), 'avatar.png');
  writeFileSync(file, 'png');
});

afterAll(async () => {
  await page?.close();
});

async function upload(selector: string, paths: readonly string[] = [file]): Promise<Error | undefined> {
  const [node] = await page.locate(selectorNode(selector));
  return page.handle.perform(node!.ref, { kind: 'setInputFiles', paths }, call({ timeoutMs: 2000 })).then(() => undefined, (cause: Error) => cause);
}

function state(): Promise<{ files: string; clicks: number }> {
  return page.evaluate(() => ({
    files: Array.from(document.querySelector<HTMLInputElement>('#avatar')!.files ?? [], (picked) => picked.name).join(', '),
    clicks: (window as unknown as { clicks: number }).clicks,
  }));
}

const COUNT_CLICKS = '<script>window.clicks = 0; document.addEventListener("click", () => window.clicks++, true)</script>';

function statFailure(target: string): string {
  try {
    statSync(target);
  } catch (cause) {
    return (cause as Error).message;
  }
  throw new Error(`${target} exists`);
}

describe('uploading files', () => {
  it('sets a file input directly', async () => {
    await page.setContent(`<input id="avatar" type="file">${COUNT_CLICKS}`);
    expect(await upload('#avatar')).toBeUndefined();
    expect(await state()).toEqual({ files: 'avatar.png', clicks: 0 });
  });

  it('sets the input a label names without clicking the label', async () => {
    await page.setContent(`<label id="pick" for="avatar">Choose avatar</label><input id="avatar" type="file" hidden>${COUNT_CLICKS}`);
    expect(await upload('#pick')).toBeUndefined();
    expect(await state()).toEqual({ files: 'avatar.png', clicks: 0 });
  });

  it('clicks a button over a hidden input and sets the files through its chooser', async () => {
    await page.setContent(`
      <button id="pick" type="button" onclick="document.getElementById('avatar').click()">Choose avatar</button>
      <input id="avatar" type="file" hidden>${COUNT_CLICKS}`);
    expect(await upload('#pick')).toBeUndefined();
    expect((await state()).files).toBe('avatar.png');
  });

  it.each([
    ['a file input', '<input id="avatar" type="file">', '#avatar'],
    ['a button over a hidden input', `<button id="pick" type="button" onclick="document.getElementById('avatar').click()">Choose avatar</button><input id="avatar" type="file" hidden>`, '#pick'],
  ])('clears %s with an empty list and fires input and change', async (_name, html, selector) => {
    await page.setContent(`${html}${COUNT_CLICKS}`);
    expect(await upload(selector)).toBeUndefined();
    await page.evaluate(() => {
      const events: string[] = [];
      (window as unknown as { events: string[] }).events = events;
      const input = document.querySelector('#avatar')!;
      input.addEventListener('input', () => events.push('input'));
      input.addEventListener('change', () => events.push('change'));
    });
    expect(await upload(selector, [])).toBeUndefined();
    expect((await state()).files).toBe('');
    expect(await page.evaluate(() => (window as unknown as { events: string[] }).events)).toEqual(['input', 'change']);
  });

  it.each([
    ['input', '<input id="avatar" type="file" multiple>', '#avatar'],
    ['label', '<label id="pick" for="avatar">Choose</label><input id="avatar" type="file" multiple hidden>', '#pick'],
    ['chooser', `<button id="pick" onclick="document.getElementById('avatar').click()">Choose</button><input id="avatar" type="file" multiple hidden>`, '#pick'],
  ])('preserves in-memory file metadata and binary contents through a %s', async (_name, html, selector) => {
    await page.setContent(html);
    const files = [
      { name: 'résumé.bin', mimeType: 'application/octet-stream', buffer: new Uint8Array([17, 0, 128, 255, 18]).subarray(1, 4) },
      { name: 'empty.txt', mimeType: 'text/plain', buffer: new Uint8Array() },
    ];
    await page.act(selectorNode(selector), { kind: 'setInputFilePayloads', files });
    expect(await page.on('#avatar', async (node) => Promise.all(
      Array.from((node as HTMLInputElement).files ?? [], async (picked) => ({
        name: picked.name, mimeType: picked.type, bytes: Array.from(new Uint8Array(await picked.arrayBuffer())),
      })),
    ))).toEqual([
      { name: 'résumé.bin', mimeType: 'application/octet-stream', bytes: [0, 128, 255] },
      { name: 'empty.txt', mimeType: 'text/plain', bytes: [] },
    ]);
    expect(await upload(selector, [])).toBeUndefined();
    expect(await page.on('#avatar', (node) => (node as HTMLInputElement).files?.length)).toBe(0);
  });

  it.each([
    ['a file input', '<input id="avatar" type="file">', '#avatar'],
    ['a button over a hidden input', `<button id="pick" type="button" onclick="document.getElementById('avatar').click()">Choose avatar</button><input id="avatar" type="file" hidden>`, '#pick'],
  ])('fails a path that does not exist as INVALID_ARGUMENT before it touches %s', async (_name, html, selector) => {
    await page.setContent(`${html}${COUNT_CLICKS}`);
    for (const missing of [path.join(path.dirname(file), 'missing.png'), path.join(file, 'inside-a-file.png')]) {
      const error = await upload(selector, [file, missing]);
      expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', category: 'test', message: `setInputFiles path does not exist or is under a directory the runner cannot search: ${statFailure(missing)}` });
      expect((error as Error).message).toContain(missing);
    }
    expect(await state()).toEqual({ files: '', clicks: 0 });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails a path under a directory it may not search as INVALID_ARGUMENT',
    async () => {
      await page.setContent(`<input id="avatar" type="file">${COUNT_CLICKS}`);
      const locked = path.join(path.dirname(file), 'locked');
      mkdirSync(locked);
      const hidden = path.join(locked, 'avatar.png');
      writeFileSync(hidden, 'png');
      chmodSync(locked, 0o000);
      try {
        const error = await upload('#avatar', [hidden]);
        expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', category: 'test', message: `setInputFiles path does not exist or is under a directory the runner cannot search: EACCES: permission denied, stat '${hidden}'` });
      } finally {
        chmodSync(locked, 0o700);
      }
      expect(await state()).toEqual({ files: '', clicks: 0 });
    },
  );

  it('fails when the button opens no file chooser', async () => {
    await page.setContent(`<button id="pick" type="button">Choose avatar</button><input id="avatar" type="file" hidden>${COUNT_CLICKS}`);
    const error = await upload('#pick');
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('opened no file chooser') });
    expect((await state()).files).toBe('');
  });

  it('fails as not actionable when the button opens a File System Access picker', async () => {
    const app = await startFixtureApp();
    try {
      await page.goto(`${app.url}/`);
      await page.setContent(`<button id="pick" type="button" onclick="showOpenFilePicker().catch(() => {})">Choose avatar</button>`);
      expect(await upload('#pick')).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('belongs to no file input') });
    } finally {
      await app.close();
    }
  });
});
