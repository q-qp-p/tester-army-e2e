import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, noInspectorBinary, scriptedModel, toolCall } from './app.ts';

function pageOf(title: string): string {
  return `<title>${title}</title><h1>${title}</h1><button onclick="this.nextElementSibling.value = Number(this.nextElementSibling.value) + 1">Tap</button><output>0</output><input aria-label="Note" class="note" /><div style="height: 3000px"></div>`;
}

const THREE_WINDOWS = `app.on('window-all-closed', () => undefined);
app.whenReady().then(async () => {
  for (const url of ${JSON.stringify(['First', 'Second', 'Third'].map((title) => dataUrl(pageOf(title))))}) await new BrowserWindow({ show: false, width: 500, height: 400 }).loadURL(url);
});`;

const WEBVIEWS = (() => {
  const guest = (title: string): string => `<webview src="${dataUrl(`<title>${title}</title><input aria-label="Field">`)}"></webview>`;
  const boxed = `<div id="box"></div><script>document.getElementById('box').attachShadow({ mode: 'closed' }).innerHTML = '${guest('Boxed')}';</script>`;
  const host = `<title>Host</title><input aria-label="Host field">${guest('Left')}${guest('Right')}${guest('Right')}${boxed}`;
  return `app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(host))}));`;
})();

describe('screens', () => {
  it('opens the app again right after it quits on its own, and fails screen reads once the app is closed', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);
    await context.waitForScreen({ title: 'Third' });

    await context.app.evaluate(({ app }) => new Promise<void>((resolve) => {
      app.once('before-quit', () => resolve());
      setImmediate(() => app.quit());
    }));
    await context.app.open();

    expect(await context.app.evaluate(() => process.pid)).not.toBe(pid);
    await expect.poll(async () => (await context.screens()).length).toBe(3);

    await context.app.close();

    await expect(context.screen.title()).rejects.toThrow('the app is not running: open it with app.open()');
  });

  it('reads and acts on a background window without making it active, while screen stays on the first window', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });
    const third = await context.waitForScreen({ title: 'Third' });
    await third.activate();

    await expect(context.screen.getByRole('heading')).toHaveText('First');
    await context.screen.getByRole('button').tap();
    await expect(context.screen.getByRole('status')).toHaveText('1');

    await second.getByRole('button').tap();
    await expect(second.getByRole('status')).toHaveText('1');

    await second.getByRole('textbox').tap();
    await second.keyboard.type('hello');
    await second.keyboard.press('!');
    await expect(second.getByRole('textbox')).toHaveValue('hello!');
    await expect(second.getByRole('textbox')).toBeInViewport();
    await expect(context.screen.getByRole('textbox')).toHaveValue('');

    const box = await second.getByRole('button').boundingBox();

    if (box === null) {
      throw new Error('the button has no box');
    }

    await second.tapAt({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await expect(second.getByRole('status')).toHaveText('2');

    await second.swipe({ direction: 'down' });
    await expect.poll(() => second.evaluate(() => scrollY)).toBeGreaterThan(0);
    expect(await context.screen.evaluate(() => scrollY)).toBe(0);
    expect(await third.evaluate(() => scrollY)).toBe(0);

    await expect(context.screen.getByRole('status')).toHaveText('1');
    expect(await third.isActive()).toBe(true);
    expect(await second.isActive()).toBe(false);
  });

  it('tells the agent which of the open windows it sees, and how many are open', async () => {
    const prompts: string[] = [];
    const model = scriptedModel(({ prompt }) => {
      const content = prompt.findLast((message) => message.role === 'user')?.content ?? '';
      prompts.push(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('\n'));

      return toolCall(String(prompts.length), 'complete_step', { status: 'passed', summary: 'Read the window.' });
    });
    await using context = await launchApp(THREE_WINDOWS, { agents: { default: { model } } });
    await context.app.open();
    const third = await context.waitForScreen({ title: 'Third' });

    await context.agent.act('Read the window');
    await third.activate();
    await context.agent.act('Read the window');

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('tab 1 of 3');
    expect(prompts[0]).toContain('heading "First"');
    expect(prompts[1]).toContain('tab 3 of 3');
    expect(prompts[1]).toContain('heading "Third"');
  });

  it('fails calls on a closed window, and on screen once the first window closes, without reading another window', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });
    const third = await context.waitForScreen({ title: 'Third' });

    await second.close();

    await expect(second.getByRole('heading').count()).rejects.toThrow(/has closed/);
    await expect(second.getByRole('button').tap()).rejects.toThrow(/has closed/);
    await expect(second.getByRole('button').press('Enter')).rejects.toThrow(/has closed/);
    await expect(second.keyboard.press('a')).rejects.toThrow(/has closed/);
    await expect(second.swipe({ direction: 'down' })).rejects.toThrow(/has closed/);
    await expect(second.tapAt({ x: 10, y: 10 })).rejects.toThrow(/has closed/);
    await expect(second.back()).rejects.toThrow(/has closed/);
    await expect(second.screenshot()).rejects.toThrow(/has closed/);

    await context.screen.close();

    await expect(context.screen.getByRole('heading').count()).rejects.toThrow('the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones');
    await expect(third.getByRole('heading')).toHaveText('Third');
  });

  it('reads a background window\'s URL, runs code in its page, fills a field there by CSS selector, and fails an evaluate the window closes under', async () => {
    await using context = await launchApp(THREE_WINDOWS);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });

    expect(await second.url()).toBe(dataUrl(pageOf('Second')));
    expect(await context.screen.url()).toBe(dataUrl(pageOf('First')));

    expect(await second.evaluate((suffix) => document.title + suffix, '!')).toBe('Second!');
    await expect(second.evaluate(() => {
      throw new Error('boom');
    })).rejects.toThrow(/boom/);
    const third = await context.waitForScreen({ title: 'Third' });
    await expect(third.evaluate(() => {
      setTimeout(() => window.close(), 0);
      throw new Error('Target closed');
    })).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });

    await second.locator('.note').fill('kept');
    await expect(second.locator('.note')).toHaveValue('kept');
    await expect(context.screen.locator('.note')).toHaveValue('');
    expect(() => second.locator(' ')).toThrow(/takes a CSS selector string/);

    await expect(second.evaluate(() => new Promise(() => setTimeout(() => window.close(), 0)))).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    await expect(second.url()).rejects.toThrow(/has closed/);
    await expect(second.evaluate(() => 1)).rejects.toThrow(/has closed/);
    expect(await context.screen.isActive()).toBe(true);
  });

  it('sends keys for a <webview> guest to that guest, also inside a closed shadow root, not to the field the host window had focused', async () => {
    await using context = await launchApp(WEBVIEWS);
    await context.app.open();
    const left = await context.waitForScreen({ title: 'Left' });
    await expect.poll(async () => (await context.screens({ title: 'Right' })).length).toBe(2);
    const [right, twin] = await context.screens({ title: 'Right' });
    if (right === undefined || twin === undefined) {
      throw new Error('the two Right guests are not listed');
    }
    const hostField = context.screen.getByRole('textbox', 'Host field');

    await hostField.tap();
    await right.getByRole('textbox').fill('typed');
    await hostField.tap();
    await right.getByRole('textbox').press('!');
    await twin.getByRole('textbox').fill('twin');
    await expect(right.getByRole('textbox')).toHaveValue('typed!');
    await expect(twin.getByRole('textbox')).toHaveValue('twin');
    await expect(left.getByRole('textbox')).toHaveValue('');

    const boxed = await context.waitForScreen({ title: 'Boxed' });
    await hostField.tap();
    await boxed.getByRole('textbox').fill('boxed');
    await expect(boxed.getByRole('textbox')).toHaveValue('boxed');
    await expect(hostField).toHaveValue('');
  });

  it.skipIf(process.platform === 'win32')('finds the <webview> of a guest by its URL in an app with no inspector, and refuses keys when two <webview> elements show that URL', async () => {
    await using context = await launchApp(WEBVIEWS, {}, { executable: noInspectorBinary() });
    await context.app.open();
    const left = await context.waitForScreen({ title: 'Left' });
    const right = await context.waitForScreen({ title: 'Right' });
    await expect.poll(async () => (await context.screens({ title: 'Right' })).length).toBe(2);
    const hostField = context.screen.getByRole('textbox', 'Host field');

    await hostField.tap();
    await left.getByRole('textbox').fill('typed');
    await expect(left.getByRole('textbox')).toHaveValue('typed');

    await hostField.tap();
    await expect(right.getByRole('textbox').fill('secret')).rejects.toThrow(/did not take focus/);
    await expect(hostField).toHaveValue('');
  });
});
