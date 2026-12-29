import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { driverOf, openHandle, startWorker, testPage, type OpenedHandle, type Driver, type AnyWorker } from '../helpers/harness.ts';
describe('held keyboard input', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let browser: Driver;
  beforeAll(async () => {
    ({ worker } = await startWorker());
  });
  beforeEach(async () => {
    opened = await openHandle(worker);
    const page = await testPage(opened.handle);
    await page.setContent('<h1 id="events"></h1>');
    browser = driverOf(opened.handle);
    await browser.shown.evaluate(() => {
      for (const type of ['keydown', 'keyup']) document.addEventListener(type, event => {
        if (!(event instanceof KeyboardEvent)) return;
        const output = document.querySelector('#events');
        if (output !== null) output.textContent += `${event.type}|${event.key}|${event.shiftKey}|${event.repeat};`;
      });
      return null;
    });
  });
  afterEach(async () => { await opened.close(); });
  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5000) });
  });
  it('keeps a modifier held across another key and releases it for later input', async () => {
    await browser.shown.keyboard.down('Shift');
    await browser.shown.keyboard.press('KeyB');
    await browser.shown.keyboard.up('Shift');
    await browser.shown.keyboard.press('KeyB');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toContain('keydown|B|true|false;');
    expect(events).toContain('keyup|Shift|false|false;');
    expect(events).toContain('keydown|b|false|false;');
  });
  it('releases a held modifier that a pressed chord names, as Playwright does', async () => {
    await browser.shown.keyboard.down('Shift');
    await browser.shown.keyboard.press('Shift+KeyB');
    await browser.shown.keyboard.press('KeyB');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe('keydown|Shift|true|false;keydown|Shift|true|true;keydown|B|true|false;keyup|B|true|false;keyup|Shift|false|false;keydown|b|false|false;keyup|b|false|false;');
  });
  it('releases a held ordinary key named in a chord, as Playwright does', async () => {
    await browser.shown.keyboard.down('KeyA');
    await browser.shown.keyboard.press('KeyA+KeyB');
    await browser.shown.keyboard.down('KeyA');
    await browser.shown.keyboard.up('KeyA');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe(
      'keydown|a|false|false;keydown|a|false|true;keydown|b|false|false;keyup|b|false|false;'
      + 'keyup|a|false|false;keydown|a|false|false;keyup|a|false|false;',
    );
  });
  it('presses ordinary keys together and releases them in reverse order', async () => {
    await browser.shown.keyboard.press('ArrowUp+ArrowRight');
    await browser.shown.keyboard.press('KeyA+KeyB');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe(
      'keydown|ArrowUp|false|false;keydown|ArrowRight|false|false;keyup|ArrowRight|false|false;keyup|ArrowUp|false|false;'
      + 'keydown|a|false|false;keydown|b|false|false;keyup|b|false|false;keyup|a|false|false;',
    );
  });
  it('rejects an unknown key before sending any part of a chord', async () => {
    await expect(browser.shown.keyboard.press('Shift+UnknownKey')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe('');
  });
  it('rejects Playwright mouse options instead of sending a primary-button press or a one-step move', async () => {
    const mouse = browser.shown.mouse as unknown as Record<'down' | 'up' | 'move', (...args: unknown[]) => Promise<void>>;
    await expect(mouse.down({ button: 'right' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.up({ button: 'right' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.move(10, 10, { steps: 5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
  it('marks a second down as repeat and a later release ends the held sequence', async () => {
    await browser.shown.keyboard.down('a');
    await browser.shown.keyboard.down('a');
    await browser.shown.keyboard.up('a');
    await browser.shown.keyboard.down('a');
    await browser.shown.keyboard.up('a');
    const events = await browser.shown.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe('keydown|a|false|false;keydown|a|false|true;keyup|a|false|false;keydown|a|false|false;keyup|a|false|false;');
  });
});
