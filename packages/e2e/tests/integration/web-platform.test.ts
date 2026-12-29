import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { decodeSync } from '@swc/anyfiles-image';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import {
  resultByTitle,
  runProjectWithConfigFile,
  workerConfigSource,
  type FixtureProject,
  type RunOutcome,
} from '../helpers/run-project.ts';

const KITCHEN_SINK = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('deterministic queries and reads', async ({ app, screen }) => {
  await app.open();

  await expect(screen.getByRole('heading', { name: 'Home' })).toBeVisible();
  await expect(screen.getByLabel('Email')).toBeVisible();
  await expect(screen.getByPlaceholder('you@example.test')).toBeVisible();
  await expect(screen.getByText('Item Alpha')).toBeVisible();
  await expect(screen.getByDisplayValue('hello-value')).toBeVisible();
  await expect(screen.getByTestId('items')).toBeVisible();

  await expect(screen.getByTestId('item')).toHaveCount(3);
  await expect(
    screen.getByTestId('item').filter({ hasText: 'Beta' }),
  ).toHaveCount(1);

  const count = await screen.getByTestId('item').count();
  expect(count).toBe(3);

  const items = await screen.getByTestId('item').all();
  const texts: string[] = [];
  for (const item of items) texts.push((await item.textContent()) ?? '');
  expect(texts).toEqual(['Item Alpha', 'Item Beta', 'Item Gamma']);
  expect(await screen.getByTestId('item').allTextContents()).toEqual(texts);
  expect(await screen.getByTestId('missing').all()).toEqual([]);
  await expect(screen.getByTestId('item')).toHaveText(['Item Alpha', /Beta/, 'Item Gamma']);
  await expect(screen.getByTestId('item')).toContainText(['Alpha', 'Beta', 'Gamma']);
  await expect(screen.getByTestId('item')).toContainText(['Alpha', 'Gamma']);
  await expect(screen.getByTestId('item')).not.toContainText(['Gamma', 'Alpha'], { timeout: 200 });
  await expect(screen.getByTestId('item')).not.toHaveText(['Item Alpha', 'Item Beta'], { timeout: 200 });

  expect(await screen.getByTestId('items').getAttribute('class')).toBeNull();
  expect(await screen.locator('#class-card').getAttribute('class')).toBe('card active');
  expect(await screen.getByLabel('Readonly').getAttribute('readonly')).toBe('');
  expect(await screen.locator('#fixture-image').getAttribute('src')).toBe('/fixture.png');
  expect(await screen.locator('#class-card').getAttribute('constructor')).toBe('own');
  expect(await screen.getByTestId('items').getAttribute('constructor')).toBeNull();
  expect(await screen.getByTestId('items').getAttribute('toString')).toBeNull();
  expect(await screen.getByTestId('items').getAttribute('__proto__')).toBeNull();
});

test('class assertions report the observed class on failure', async ({ app, screen }) => {
  await app.open();
  try {
    await expect(screen.locator('#class-card')).toHaveClass('card inactive', { timeout: 300 });
    throw new Error('toHaveClass unexpectedly passed');
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('class "card active"')) throw error;
  }
});

test('a textarea value compares raw', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByLabel('Notes')).toHaveValue('line1\\n\\nline2  ');
  await expect(screen.getByLabel('Notes')).toHaveValue(/^line1\\n\\nline2 {2}$/);
  await expect(screen.getByLabel('Notes')).not.toHaveValue('line1 line2', { timeout: 200 });
});

test('a textarea value is never normalized to match', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByLabel('Notes')).toHaveValue('line1 line2', { timeout: 500 });
});

test('toHaveAttribute reads the value attribute of plain fields', async ({ screen }) => {
  await screen.navigate('/value-attributes');
  await expect(screen.getByLabel('Plain')).toHaveAttribute('value', 'marker-5e0c');
  await expect(screen.getByLabel('Blank')).not.toHaveAttribute('value', { timeout: 200 });
});

test('toHaveAttribute never judges a secure field', async ({ screen }) => {
  await screen.navigate('/value-attributes');
  await expect(screen.getByLabel('Secret')).toHaveAttribute('value');
});

test('a negated toHaveAttribute never judges a secure field', async ({ screen }) => {
  await screen.navigate('/value-attributes');
  await expect(screen.getByLabel('Secret')).not.toHaveAttribute('value');
});

test('a negated toHaveAttribute fails on a plain field that holds the same marker', async ({ screen }) => {
  await screen.navigate('/value-attributes');
  await expect(screen.getByLabel('Plain')).not.toHaveAttribute('value', { timeout: 500 });
});

test('toHaveRole compares the role the tree reads', async ({ screen }) => {
  await screen.navigate('/role-matcher');
  await expect(screen.getByLabel('Name')).toHaveRole('textbox');
  await expect(screen.getByLabel('Secret')).toHaveRole('textbox');
  await expect(screen.getByTestId('logo')).toHaveRole('img');
  await expect(screen.getByTestId('logo')).toHaveRole('image');
  await expect(screen.getByTestId('title')).toHaveRole('heading');
  await expect(screen.getByText('Wi-Fi')).toHaveRole('switch');
  await expect(screen.getByText('Wi-Fi')).not.toHaveRole('checkbox', { timeout: 200 });
  await expect(screen.getByTestId('plain')).not.toHaveRole('button', { timeout: 200 });
  // An editing host reads as a textbox in the tree, though getByRole finds it by its tag's role.
  await expect(screen.getByRole('heading', { name: 'Untitled' })).toHaveRole('textbox');
});

test('toHaveRole fails on another role', async ({ screen }) => {
  await screen.navigate('/role-matcher');
  await expect(screen.getByText('Wi-Fi')).toHaveRole('checkbox', { timeout: 500 });
});

test('toHaveRole fails on a secure field without its value', async ({ screen }) => {
  await screen.navigate('/role-matcher');
  await expect(screen.getByLabel('Secret')).toHaveRole('searchbox', { timeout: 300 });
});

test('toBeEmpty reads an input or textarea by value and anything else by text content', async ({ screen }) => {
  await screen.navigate('/empty-matcher');
  await expect(screen.getByTestId('blank-input')).toBeEmpty();
  await expect(screen.getByTestId('blank-textarea')).toBeEmpty();
  await expect(screen.getByTestId('blank-div')).toBeEmpty();
  await expect(screen.getByTestId('blank-editor')).toBeEmpty();
  for (const testId of [
    'filled-input', 'space-input', 'adopted-input', 'text', 'hidden-text', 'combobox', 'listbox', 'textbox',
    'aria-textbox', 'select', 'submit', 'checkbox',
  ]) {
    await expect(screen.getByTestId(testId), testId).not.toBeEmpty();
  }
  await screen.getByTestId('blank-input').fill('typed');
  await expect(screen.getByTestId('blank-input')).not.toBeEmpty();
});

test('toBeEmpty is denied on a secure field', async ({ screen }) => {
  await screen.navigate('/empty-matcher');
  await expect(screen.getByLabel('Secret')).not.toBeEmpty();
});

test('toBeEditable reads readonly, aria-readonly, and the disabled state', async ({ screen }) => {
  await screen.navigate('/editable-matcher');
  await expect(screen.getByLabel('Name')).toBeEditable();
  await expect(screen.getByLabel('Size')).toBeEditable();
  // A native select reads readonly and ignores aria-readonly.
  await expect(screen.getByLabel('Size locked')).not.toBeEditable();
  await expect(screen.getByLabel('Size aria')).toBeEditable();
  await expect(screen.getByTestId('editor')).toBeEditable();
  await expect(screen.getByLabel('Notes')).not.toBeEditable();
  await expect(screen.getByLabel('Total')).toBeEditable({ editable: false });
  // A fieldset disables the control inside it, though the control has no attribute.
  await expect(screen.getByLabel('Locked')).not.toBeEditable();
  await expect(screen.getByLabel('Secret')).not.toBeEditable();
  // Playwright parity: a native tag ignores aria-readonly, an ARIA role ignores
  // readonly and folds case, an element inside an editing host is editable.
  await expect(screen.getByLabel('Aria on input')).toBeEditable();
  await expect(screen.getByLabel('Upper case')).not.toBeEditable();
  await expect(screen.getByTestId('editor-line')).toBeEditable();
  await expect(screen.getByLabel('Pick')).not.toBeEditable();
  await expect(screen.getByLabel('Attribute on div')).toBeEditable();
  // An editing host with an aria-readonly role reads that attribute first.
  await expect(screen.getByLabel('Locked editor')).not.toBeEditable();
  // An editing host with no ARIA role ignores aria-readonly; a grid cell reads it.
  await expect(screen.getByTestId('plain-host')).toBeEditable();
  await expect(screen.getByTestId('grid-cell')).not.toBeEditable();
});

test('toBeEditable fails on a read-only field', async ({ screen }) => {
  await screen.navigate('/editable-matcher');
  await expect(screen.getByLabel('Notes')).toBeEditable({ timeout: 500 });
});

test('toBeEditable fails on a button, negated too', async ({ screen }) => {
  await screen.navigate('/editable-matcher');
  await expect(screen.getByRole('button', { name: 'Save' })).not.toBeEditable({ timeout: 300 });
});

test('secure fields refuse value reads', async ({ app, screen }) => {
  await app.open();
  await screen.getByLabel('Password').fill('hunter2');
  await screen.getByLabel('Password').inputValue();
});

test('toHaveValue never judges a secure field', async ({ app, screen }) => {
  await app.open();
  await screen.getByLabel('Password').fill('marker-9b1f');
  await expect(screen.getByLabel('Password')).toHaveValue('');
});

test('toHaveValue reads a plain field that holds the same marker', async ({ app, screen }) => {
  await app.open();
  await screen.getByLabel('Email').fill('marker-9b1f');
  await expect(screen.getByLabel('Email')).toHaveValue('', { timeout: 500 });
});

test('routes are attempt-scoped: registered before the first page, kept across restart and clearing storage', async ({ app, context, screen }) => {
  await context.route('**/api/flags', (route) => route.fulfill({ json: { betaBoard: true } }));
  await screen.navigate('/flags');
  await expect(screen.getByRole('status', { name: 'Flags' })).toHaveText('beta on');
  await app.open({ restart: true });
  await screen.navigate('/flags');
  await expect(screen.getByRole('status', { name: 'Flags' })).toHaveText('beta on');
  await context.storage.clear();
  await app.open();
  await screen.navigate('/flags');
  await expect(screen.getByRole('status', { name: 'Flags' })).toHaveText('beta on');
});

test('evaluate keeps a nested named binding the loader compiled', async ({ app, context, screen }) => {
  await app.open();
  // A nested named binding survives serialization whatever the loader
  // compiled it to (esbuild keepNames once wrapped it in a \`__name\` helper).
  const total = await screen.evaluate((input: { a: number; b: number }) => {
    const pick = (key: 'a' | 'b') => input[key];
    return pick('a') + pick('b');
  }, { a: 2, b: 40 });
  expect(total).toBe(42);
});

test('reads under an absent frame answer with no match', async ({ screen }) => {
  await screen.navigate('/frame');
  const absent = screen.frameLocator('#absent').getByRole('button');
  expect(await absent.count()).toBe(0);
  expect(await absent.all()).toEqual([]);
  expect(await absent.allTextContents()).toEqual([]);
  expect(await absent.isVisible()).toBe(false);
  expect(await absent.isHidden()).toBe(true);
});

test('a nested absent frame counts as zero matches at once', async ({ screen }) => {
  await screen.navigate('/frame-nested');
  const outer = screen.frameLocator('#outer');
  expect(outer).toBeDefined();
  expect(expect(outer)).not.toHaveProperty('toHaveScreenshot');
  expect(await outer.frameLocator('#absent').getByRole('button').count()).toBe(0);
});

test('absence matchers and waits under an absent frame pass at once', async ({ screen }) => {
  await screen.navigate('/frame');
  const absent = screen.frameLocator('#absent').getByRole('button');
  await expect(absent).toBeAttached({ attached: false, timeout: 3000 });
  await expect(absent).toBeVisible({ visible: false, timeout: 3000 });
  await expect(absent).toBeHidden({ timeout: 3000 });
  await absent.waitFor({ state: 'detached', timeout: 3000 });
  await absent.waitFor({ state: 'hidden', timeout: 3000 });
});

test('an action under an absent frame polls for the frame until its timeout', async ({ screen }) => {
  await screen.navigate('/frame');
  await screen.frameLocator('#absent').getByRole('button').tap({ timeout: 800 });
});

test('downloads are captured as artifacts', async ({ context, screen }) => {
  await screen.navigate('/downloads');
  const download = await context.waitForDownload(() => screen.locator('a[download]').tap());
  if (download.suggestedFilename !== 'report.csv') throw new Error(download.suggestedFilename);
  if (!download.path.endsWith('report.csv')) throw new Error(download.path);
});

test('clicks hold the modifiers they name', async ({ app, screen, context }) => {
  await app.open();
  await screen.evaluate(() => {
    document.body.innerHTML = '<button>Pick</button><p role="status"></p>';
    const button = document.querySelector('button')!;
    const status = document.querySelector('p')!;
    const held = (event: MouseEvent) =>
      [event.type, event.shiftKey && 'shift', event.altKey && 'alt', event.ctrlKey && 'ctrl', event.metaKey && 'meta']
        .filter(Boolean)
        .join(' ');
    button.addEventListener('click', (event) => { status.textContent = held(event); });
    button.addEventListener('dblclick', (event) => { status.textContent = held(event); });
    button.addEventListener('contextmenu', (event) => { event.preventDefault(); status.textContent = held(event); });
    return null;
  });
  const pick = screen.getByRole('button', { name: 'Pick' });
  const status = screen.getByRole('status');
  await pick.click({ modifiers: ['Shift'] });
  await expect(status).toHaveText('click shift');
  await pick.doubleTap({ modifiers: ['Alt'] });
  await expect(status).toHaveText('dblclick alt');
  await pick.secondaryTap({ modifiers: ['Shift', 'Control'] });
  await expect(status).toHaveText('contextmenu shift ctrl');
  await pick.tap();
  await expect(status).toHaveText('click');
});

test('a trigger that starts no download times out saying so', async ({ screen, context }) => {
  await screen.navigate('/downloads');
  await context.waitForDownload(() => new Promise((resolve) => setTimeout(resolve, 200)), { timeout: 500 });
});

test('a viewport set before the first navigation holds through app.open', async ({ app, context, screen }) => {
  const size = { width: 390, height: 600 };
  await context.setViewport(size);
  size.width = 1000;
  await app.open();
  const width = await screen.evaluate(() => window.innerWidth);
  if (width !== 390) throw new Error('innerWidth ' + width);
  await app.open({ restart: true });
  const restarted = await screen.evaluate(() => window.innerWidth);
  if (restarted !== 390) throw new Error('innerWidth after restart ' + restarted);
  await context.storage.clear();
  await app.open();
  const cleared = await screen.evaluate(() => window.innerWidth);
  if (cleared !== 390) throw new Error('innerWidth after clearing storage ' + cleared);
});

test('record the viewport after a successful resize', async ({ app, context, screen }) => {
  await context.setViewport({ width: 0, height: 480 });
  await context.setViewport({ width: 640, height: 480 });
  await expect(context.setViewport({ width: -1, height: 480 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await app.open();
  await expect(context.setViewport({ width: 20000000, height: 480 })).rejects.toThrow('setDeviceMetricsOverride');
  expect(await screen.evaluate(() => innerWidth)).toBe(640);
  await app.open({ restart: true });
  expect(await screen.evaluate(() => innerWidth)).toBe(640);
});

test('a viewport set before the first navigation opens no page', async ({ screen, context }) => {
  await context.setViewport({ width: 390, height: 600 });
  await screen.getByTestId('items').tap({ timeout: 200 });
});

test('a *css= capture is refused before the last selector part', async ({ app, screen }) => {
  await app.open();
  await expect(screen.locator('css=ul[data-testid="items"] >> *css=li')).toHaveCount(3);
  let capture = 'no error';
  try {
    await screen.locator('*css=ul[data-testid="items"] >> li').count();
  } catch (error) {
    capture = (error as Error).message;
  }
  expect(capture).toContain('a selector that captures with * (*css=article >> text=Hello) is not supported');
});

test('forbidden URL schemes are refused', async ({ app, screen }) => {
  await app.open();
  await screen.navigate('javascript:alert(1)');
});

test('a route handler assertion that no step follows', async ({ context, screen }) => {
  await context.route('**/api/flags.js', async (route) => {
    await route.fulfill({ body: '', contentType: 'text/javascript' });
    expect(route.request.method).toBe('POST');
  });
  await screen.navigate('/script-flags');
});

test('a dialog handler assertion that no step follows', async ({ context, screen }) => {
  await screen.navigate('/dialog');
  await context.onDialog(async (dialog) => {
    await dialog.accept();
    expect(dialog.message).toBe('Are you sure?');
  });
  await screen.getByRole('button', { name: 'Ask' }).tap();
});

`;

const LATE_HANDLER_THEN_TEARDOWN = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test.afterEach(async ({ screen }) => {
  await screen.navigate('/');
});

test('a route handler assertion that no step follows, then a teardown that navigates', async ({ context, screen }) => {
  await context.route('**/api/flags.js', async (route) => {
    await route.fulfill({ body: '', contentType: 'text/javascript' });
    expect(route.request.method).toBe('POST');
  });
  await screen.navigate('/script-flags');
});
`;

const WRAPPED_SCHEMES = `import { test } from '@e2e-dev/web';
const marker = new URL('../marker.txt', import.meta.url).href;
const leakCheck = async (screen) => {
  const text = String(await screen.evaluate(() => document.body?.innerText ?? ''));
  if (text.includes('marker-local-file')) throw new Error('LEAKED');
};
for (const url of ['view-source:' + marker, 'VIEW-SOURCE:' + marker, '  view-source:' + marker, 'blob:http://127.0.0.1/x', 'about:srcdoc']) {
  test('screen.navigate refuses ' + JSON.stringify(url), async ({ app, screen }) => {
    await app.open();
    await screen.navigate(url);
    await leakCheck(screen);
  });
}
test('screen.navigate admits about:blank', async ({ app, screen }) => {
  await app.open();
  await screen.navigate('about:blank');
  if ((await screen.url()) !== 'about:blank') throw new Error('not blank: ' + (await screen.url()));
});
test('setCookies refuses about:blank', async ({ app, context }) => {
  await app.open();
  await context.setCookies([{ name: 'flavor', value: 'oatmeal', url: 'about:blank' }]);
});
test('screen.navigate refuses view-source', async ({ app, screen }) => {
  await app.open();
  await screen.navigate('view-source:' + marker);
  await leakCheck(screen);
});
`;

const CLASSES = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('class assertions poll for a node that arrives late', async ({ context, screen }) => {
  await screen.navigate('/about');
  await Promise.all([
    expect(screen.locator('#late-card')).toHaveClass('card late', { timeout: 5_000 }),
    screen.evaluate(() => {
      setTimeout(() => {
        const card = document.createElement('div');
        card.id = 'late-card';
        card.className = 'card late';
        document.body.append(card);
      }, 600);
    }),
  ]);
});

test('reads wait for a node that arrives late', async ({ screen }) => {
  await screen.navigate('/classes');
  expect(await screen.locator('#late-card').getAttribute('class')).toBe('card late');
  expect(await screen.getByText('Late card').textContent()).toBe('Late card');
});

test('a read of a node that never arrives fails with LOCATOR_NOT_FOUND', async ({ screen }) => {
  await screen.navigate('/classes');
  await screen.getByText('Never card').textContent();
});

test('class assertions on an ambiguous locator fail at once', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen.locator('.dup')).toHaveClass('dup', { timeout: 1800 });
});

test('an empty class attribute is an empty class list', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen.locator('#blank-card')).toHaveClass('');
});

test('class assertions on a node that never arrives fail as assertions', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen.locator('#never-card')).toHaveClass('card', { timeout: 300 });
});

test('a missing class attribute is not an empty class list', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen.getByTestId('items')).toHaveClass('', { timeout: 300 });
});

test('toHaveURL ignoreCase folds the comparison', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen).toHaveURL('/CLASSES', { ignoreCase: true });
  await expect(screen).toHaveURL(/CLASSES$/, { ignoreCase: true });
  await expect(screen).not.toHaveURL('/CLASSES', { timeout: 300 });
});

test('a negated toHaveURL ignoreCase fails on a case-folded match', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen).not.toHaveURL('/CLASSES', { ignoreCase: true, timeout: 300 });
});

test('a relative toHaveURL prints the expected URL resolved', async ({ screen }) => {
  await screen.navigate('/classes');
  await expect(screen).toHaveURL('/about', { timeout: 300 });
});

test('waitForURL reads URL globs, and toHaveURL compares exactly, as in Playwright', async ({ screen }) => {
  await screen.navigate('/classes?tab=a');
  await screen.waitForURL('**/classes?tab=a');
  await screen.waitForURL('/class*?tab=*');
  await screen.waitForURL('**/{about,classes}?tab=a');
  // toHaveURL reads \`*\` and \`{\` as themselves, so a URL with braces in its query compares exactly.
  await expect(screen).not.toHaveURL('**/classes?tab=a', { timeout: 300 });
  await screen.navigate('/classes?filter={"a":1}');
  await expect(screen).toHaveURL('/classes?filter={"a":1}');
});

test('toHaveURL reads the URL without its text fragment directive, as in Playwright', async ({ screen }) => {
  await screen.navigate('/classes#cards:~:text=card');
  await expect(screen).toHaveURL('/classes#cards');
  await screen.navigate('/classes?tab=a#:~:text=card');
  await expect(screen).toHaveURL('/classes?tab=a');
});

test('a URL glob prints as written', async ({ context, screen }) => {
  await screen.navigate('/classes');
  await screen.waitForURL('**/checkout', { timeout: 300 });
});
`;

const URL_PATTERNS = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

const toOther: any = (url: URL) => url.pathname === '/other';
const flag = (name, value) => JSON.parse(JSON.stringify({ [name]: value, timeout: 300 }));

test('waitForResponse and waitForRequest with a predicate', async ({ app, context, screen }) => {
  await app.open();
  const [response, request] = await Promise.all([
    context.waitForResponse(async (candidate) => candidate.url.endsWith('/api/flags') && (await candidate.json()).betaBoard === false),
    context.waitForRequest((candidate) => candidate.url.endsWith('/api/flags') && candidate.method === 'GET'),
    screen.navigate('/flags'),
  ]);
  expect(response.status).toBe(200);
  expect(response.request.url).toBe(request.url);
});

test('a predicate that throws fails with its own error', async ({ app, context, screen }) => {
  await app.open();
  await Promise.all([
    context.waitForResponse(() => { throw new TypeError('predicate bug'); }),
    screen.navigate('/flags'),
  ]);
});

test('an expect in a predicate fails as an assertion', async ({ app, context, screen }) => {
  await app.open();
  await Promise.all([
    context.waitForRequest((candidate) => { expect(candidate.method).toBe('POST'); return true; }),
    screen.navigate('/flags'),
  ]);
});

test('route with a predicate', async ({ context, screen }) => {
  await context.route(toOther, (route) => route.abort());
  await screen.navigate('/flags');
  await expect(screen.getByRole('status', { name: 'Flags' })).toHaveText('beta off');
});

test('unroute with a predicate', async ({ app, context }) => {
  await app.open();
  await context.unroute(toOther);
});

test('string and RegExp URL patterns match what they name', async ({ context, screen }) => {
  await screen.navigate('/about');
  await expect(screen).toHaveURL('/about');
  await expect(screen).toHaveURL(/\\/about$/);
  await expect(screen).not.toHaveURL('/other', { timeout: 200 });
  await expect(screen).not.toHaveURL(/\\/other$/, { timeout: 200 });
  await screen.waitForURL(/\\/about$/);
  await context.route(/\\/other$/, (route) => route.abort());
  await context.route(/\\/api\\/flags$/, (route) => route.fulfill({ json: { betaBoard: true } }));
  const [response] = await Promise.all([context.waitForResponse(/\\/api\\/flags$/), screen.navigate('/flags')]);
  expect(response.url).toMatch(/\\/api\\/flags$/);
  expect(await response.json()).toEqual({ betaBoard: true });
  await expect(screen.getByRole('status', { name: 'Flags' })).toHaveText('beta on');
  await context.unroute(/\\/api\\/flags$/);
  const [real] = await Promise.all([context.waitForResponse('**/api/flags'), screen.reload()]);
  expect(await real.json()).toEqual({ betaBoard: false });
  await expect(screen.getByRole('status', { name: 'Flags' })).toHaveText('beta off');
});

test('an option toHaveTitle does not take is refused', async ({ app, screen }) => {
  await app.open();
  await expect(screen).toHaveTitle('', flag('ignoreCase', true));
});

test('an option waitForURL does not take is refused', async ({ app, context, screen }) => {
  await app.open();
  await screen.waitForURL('/', flag('waitUntil', 'load'));
});

test('an option waitForResponse does not take is refused', async ({ app, context }) => {
  await app.open();
  await context.waitForResponse('**/api/flags', flag('signal', null));
});

test('an option waitForRequest does not take is refused', async ({ app, context }) => {
  await app.open();
  await context.waitForRequest('**/api/flags', flag('signal', null));
});
`;

describe('web platform integration', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ outcome, project } = await runProjectWithConfigFile(
      {
        'tests/kitchen.e2e.ts': KITCHEN_SINK,
        'tests/late-handler.e2e.ts': LATE_HANDLER_THEN_TEARDOWN,
        'tests/schemes.e2e.ts': WRAPPED_SCHEMES,
        'tests/classes.e2e.ts': CLASSES,
        'tests/url-patterns.e2e.ts': URL_PATTERNS,
        'marker.txt': 'marker-local-file\n',
      },
      {
        appUrl: app.url,
        configSource: workerConfigSource(3, "\n  cache: 'off',\n  actionTimeout: 2_000,\n  assertionTimeout: 4_000,\n  timeout: 30_000,"),
      },
    ));
  }, 240_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it.each([
    'deterministic queries and reads',
    'class assertions report the observed class on failure',
    'a textarea value compares raw',
    'toHaveAttribute reads the value attribute of plain fields',
    'routes are attempt-scoped: registered before the first page, kept across restart and clearing storage',
    'reads under an absent frame answer with no match',
    'a nested absent frame counts as zero matches at once',
    'absence matchers and waits under an absent frame pass at once',
    'a *css= capture is refused before the last selector part',
    'downloads are captured as artifacts',
    'clicks hold the modifiers they name',
    'a viewport set before the first navigation holds through app.open',
    'an empty class attribute is an empty class list',
    'reads wait for a node that arrives late',
    'toHaveURL ignoreCase folds the comparison',
    'waitForURL reads URL globs, and toHaveURL compares exactly, as in Playwright',
    'toHaveURL reads the URL without its text fragment directive, as in Playwright',
    'string and RegExp URL patterns match what they name',
    'toHaveRole compares the role the tree reads',
    'toBeEmpty reads an input or textarea by value and anything else by text content',
    'toBeEditable reads readonly, aria-readonly, and the disabled state',
  ])('passes %s', (title) => {
    const result = resultByTitle(outcome, title);
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
  });

  it('decides absence under an absent frame without waiting out the deadline', () => {
    const result = resultByTitle(outcome, 'absence matchers and waits under an absent frame pass at once');
    const steps = result.attempts[0]!.steps.filter((step) => step.api.startsWith('expect.') || step.api === 'locator.waitFor');
    expect(steps).toHaveLength(5);
    for (const step of steps) expect(step.durationMs, step.api).toBeLessThan(3000);
  });

  it('fails an action under an absent frame with LOCATOR_NOT_FOUND once its timeout has run', () => {
    const result = resultByTitle(outcome, 'an action under an absent frame polls for the frame until its timeout');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('LOCATOR_NOT_FOUND');
    const tap = result.attempts[0]!.steps.find((step) => step.api === 'locator.tap');
    expect(tap?.status).toBe('failed');
    expect(tap?.durationMs).toBeGreaterThanOrEqual(800);
  });

  it('fails a download that never started with the wait and the trigger time, not a bare timeout', () => {
    const result = resultByTitle(outcome, 'a trigger that starts no download times out saying so');
    expect(result.status).toBe('failed');
    const error = result.attempts[0]!.error;
    expect(error?.code).toBe('ACTION_FAILED');
    const timing = /^no download started within (\d+)ms; the trigger resolved after (\d+)ms$/.exec(error?.message ?? '');
    expect(timing).not.toBeNull();
    const waitMs = Number(timing?.[1]);
    expect(waitMs).toBeGreaterThan(0);
    expect(waitMs).toBeLessThanOrEqual(500);
    const triggerMs = Number(timing?.[2]);
    expect(triggerMs).toBeGreaterThanOrEqual(190);
  });

  it('records the viewport only when the resize succeeds', () => {
    const result = resultByTitle(outcome, 'record the viewport after a successful resize');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    const resizes = result.attempts[0]!.steps.filter((step) => step.api === 'context.setViewport');
    expect(resizes.map(({ status, viewport }) => [status, viewport])).toEqual([
      ['passed', undefined],
      ['passed', { width: 640, height: 480, scale: 1 }],
      ['failed', undefined],
      ['failed', undefined],
    ]);
  });

  it('records the dimensions and device scale the page uses after a resize', async () => {
    const scaled = await runProjectWithConfigFile({
      'tests/resize.e2e.ts': `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('resize', async ({ app, context, screen }) => {
  await app.open();
  const size = { width: 640, height: 480 };
  const resize = context.setViewport(size);
  size.width = 800;
  await resize;
  expect(await screen.evaluate(() => [innerWidth, innerHeight, devicePixelRatio])).toEqual([640, 480, 2]);
  await expect(screen).toHaveScreenshot('css-1x.png');
  await expect(screen).toHaveScreenshot('device-2x.png', { scale: 'device' });
  await expect(screen).toHaveScreenshot('full-device-2x.png', { fullPage: true, scale: 'device' });
  await expect(context.setViewport(null as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});`,
    }, {
      appUrl: app.url,
      configSource: `import { web } from '@e2e-dev/web';
export default { targets: [{ name: 'scaled', engine: web({ deviceScaleFactor: 2, app: { url: process.env.APP_URL } }) }] };`,
      runOptions: { updateSnapshots: true },
    });
    try {
      const result = resultByTitle(scaled.outcome, 'resize');
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
      const resizes = result.attempts[0]!.steps.filter((step) => step.api === 'context.setViewport');
      expect(resizes.map(({ status, viewport }) => [status, viewport])).toEqual([
        ['passed', { width: 640, height: 480, scale: 2 }],
        ['failed', undefined],
      ]);
      const snapshotsDir = path.join(scaled.project.dir, 'tests', 'resize.e2e.ts-snapshots');
      const snapshotFiles = readdirSync(snapshotsDir);
      const pngSize = (prefix: string): [number, number] => {
        const file = snapshotFiles.find((entry) => entry.startsWith(`${prefix}-`) && entry.endsWith('.png'));
        expect(file, `missing snapshot ${prefix} in ${snapshotFiles.join(', ')}`).toBeDefined();
        const bytes = readFileSync(path.join(snapshotsDir, file!));
        return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      };
      expect(pngSize('css-1x')).toEqual([640, 480]);
      expect(pngSize('device-2x')).toEqual([1280, 960]);
      const [fullWidth, fullHeight] = pngSize('full-device-2x');
      expect(fullWidth).toBe(1280);
      expect(fullHeight).toBeGreaterThanOrEqual(960);
    } finally {
      scaled.project.cleanup();
    }
  });

  it('masks a canvas area that repaints every frame with maskRegions at CSS and device scale', async () => {
    const masked = await runProjectWithConfigFile({
      'tests/regions.e2e.ts': `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('regions', async ({ screen }) => {
  await screen.navigate('/about');
  await screen.evaluate(() => {
    document.documentElement.style.background = 'rgb(255, 255, 255)';
    document.body.style.margin = '0';
    document.body.innerHTML = '<canvas width="600" height="400" style="display: block; width: 300px; height: 200px"></canvas><div style="height: 1000px"></div><section data-testid="tall" style="width: 200px; height: 1500px; background: rgb(0, 0, 255)"></section>';
    const canvas = document.querySelector('canvas')!.getContext('2d')!;
    canvas.fillStyle = 'rgb(0, 0, 255)';
    canvas.fillRect(0, 0, 600, 400);
    let frame = 0;
    const paint = () => {
      frame += 1;
      canvas.fillStyle = frame % 2 === 0 ? 'rgb(255, 0, 0)' : 'rgb(255, 255, 0)';
      canvas.fillRect(44, 64, 90, 30);
      requestAnimationFrame(paint);
    };
    paint();
  });
  const options = { maskRegions: [{ x: 20.5, y: 30.5, width: 50, height: 20 }], maskColor: '#00ff00' };
  await expect(screen).toHaveScreenshot('css', options);
  await expect(screen).toHaveScreenshot('device', { ...options, scale: 'device' });
  await expect(screen).toHaveScreenshot('clip', { ...options, scale: 'device', clip: { x: 10, y: 10, width: 100, height: 100 } });
  await expect(screen).toHaveScreenshot('page', { ...options, scale: 'device', fullPage: true });
  await expect(screen.getByTestId('tall')).toHaveScreenshot('tall', { ...options, scale: 'device' });
});`,
    }, {
      appUrl: app.url,
      configSource: `import { web } from '@e2e-dev/web';
export default { targets: [{ name: 'scaled', engine: web({ browser: 'chromium', deviceScaleFactor: 2, viewport: { width: 640, height: 480 }, app: { url: process.env.APP_URL } }) }] };`,
      runOptions: { updateSnapshots: true },
    });
    try {
      const result = resultByTitle(masked.outcome, 'regions');
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
      const painted = (name: string) => {
        const file = path.join(masked.project.dir, 'tests', 'regions.e2e.ts-snapshots', `${name}-scaled-${process.platform}.png`);
        const { width, height, data } = decodeSync(readFileSync(file), { formats: ['png'] });
        const at: number[] = [];
        for (let index = 0; index < width * height; index += 1) {
          if (data[index * 4] === 0 && data[index * 4 + 1] === 255 && data[index * 4 + 2] === 0) at.push(index);
        }
        return { size: [width, height], corner: [at[0]! % width, Math.floor(at[0]! / width)], count: at.length };
      };
      expect(painted('css')).toEqual({ size: [640, 480], corner: [21, 31], count: 50 * 20 });
      expect(painted('device')).toEqual({ size: [1280, 960], corner: [41, 61], count: 100 * 40 });
      expect(painted('clip')).toEqual({ size: [200, 200], corner: [21, 41], count: 100 * 40 });
      expect(painted('page')).toEqual({ size: [1280, 5400], corner: [41, 61], count: 100 * 40 });
      expect(painted('tall')).toMatchObject({ size: [400, 3000], count: 100 * 40 });
    } finally {
      masked.project.cleanup();
    }
  }, 60_000);

  it('scrolls a locator screenshot into view again once later content pushes it out of the viewport', async () => {
    const pushed = await runProjectWithConfigFile({
      'tests/pushed.e2e.ts': `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('pushed', async ({ app, screen }) => {
  await app.open();
  await screen.evaluate(() => {
    document.documentElement.style.overflowAnchor = 'none';
    document.body.innerHTML = '<div id="spacer" style="height: 2000px"></div><section data-testid="card" style="width: 200px; height: 100px; background: rgb(0, 0, 255)"></section>';
    addEventListener('scroll', () => { document.getElementById('spacer')!.style.height = '4000px'; }, { once: true });
  });
  await expect(screen.getByTestId('card')).toHaveScreenshot('card.png');
});`,
    }, {
      appUrl: app.url,
      configSource: `import { web } from '@e2e-dev/web';
export default { assertionTimeout: 4_000, targets: [{ name: 'chromium', engine: web({ browser: 'chromium', app: { url: process.env.APP_URL } }) }] };`,
      runOptions: { updateSnapshots: true },
    });
    try {
      const result = resultByTitle(pushed.outcome, 'pushed');
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
      const snapshotsDir = path.join(pushed.project.dir, 'tests', 'pushed.e2e.ts-snapshots');
      const file = readdirSync(snapshotsDir).find((entry) => entry.startsWith('card-'));
      const bytes = readFileSync(path.join(snapshotsDir, file!));
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([200, 100]);
    } finally {
      pushed.project.cleanup();
    }
  });

  it('sets a viewport before the first navigation without opening a page', () => {
    const result = resultByTitle(outcome, 'a viewport set before the first navigation opens no page');
    expect(result.attempts[0]!.steps.map((step) => [step.api, step.status])).toEqual([
      ['context.setViewport', 'passed'],
      ['locator.tap', 'failed'],
    ]);
    expect(result.attempts[0]!.error?.code).toBe('APP_NOT_OPEN');
  });

  it('fails toHaveValue on a textarea against the raw value, and prints what it compared', () => {
    const result = resultByTitle(outcome, 'a textarea value is never normalized to match');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain('observed: value "line1\\n\\nline2  "');
  });

  it('denies toHaveAttribute on a password field that has a value attribute with POLICY_DENIED, negated too', () => {
    for (const title of ['toHaveAttribute never judges a secure field', 'a negated toHaveAttribute never judges a secure field']) {
      const result = resultByTitle(outcome, title);
      expect(result.status, title).toBe('failed');
      expect(result.attempts[0]!.error?.code, title).toBe('POLICY_DENIED');
      expect(result.attempts[0]!.error?.message, title).toContain('reading values from a secure field is denied');
      expect(JSON.stringify(result), title).not.toContain('marker-5e0c');
    }
    const control = resultByTitle(outcome, 'a negated toHaveAttribute fails on a plain field that holds the same marker');
    expect(control.status).toBe('failed');
    expect(control.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(control.attempts[0]!.error?.message).toContain('observed: attribute "value" "marker-5e0c"');
  });

  it('fails toHaveRole on a switch asked for a checkbox, naming both roles', () => {
    const result = resultByTitle(outcome, 'toHaveRole fails on another role');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain('expected: role "checkbox"\nobserved: role "switch"');
  });

  it('fails toHaveRole on a password field and keeps its value out of the result', () => {
    const result = resultByTitle(outcome, 'toHaveRole fails on a secure field without its value');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain('expected: role "searchbox"\nobserved: role "textbox"');
    expect(JSON.stringify(result)).not.toContain('marker-7c1f');
  });

  it('denies toBeEmpty on a password field and keeps its value out of the result', () => {
    const result = resultByTitle(outcome, 'toBeEmpty is denied on a secure field');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('POLICY_DENIED');
    expect(JSON.stringify(result)).not.toContain('marker-9d2a');
  });

  it('fails toBeEditable on a read-only textarea, naming why', () => {
    const result = resultByTitle(outcome, 'toBeEditable fails on a read-only field');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain('expected: editable\nobserved: read-only');
  });

  it('fails a negated toBeEditable on a button, naming its role', () => {
    const result = resultByTitle(outcome, 'toBeEditable fails on a button, negated too');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain(
      'expected: not editable\nobserved: role "button", no read-only state',
    );
  });

  it('denies secure value reads with POLICY_DENIED', () => {
    const result = resultByTitle(outcome, 'secure fields refuse value reads');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('POLICY_DENIED');
  });

  it('denies toHaveValue on a filled password field with POLICY_DENIED, never judging it empty', () => {
    const result = resultByTitle(outcome, 'toHaveValue never judges a secure field');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('POLICY_DENIED');
    expect(result.attempts[0]!.error?.message).toContain('reading values from a secure field is denied');
    expect(JSON.stringify(result)).not.toContain('marker-9b1f');
    const control = resultByTitle(outcome, 'toHaveValue reads a plain field that holds the same marker');
    expect(control.status).toBe('failed');
    expect(control.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(control.attempts[0]!.error?.message).toContain('observed: value "marker-9b1f"');
  });

  it.each([
    ['route', 'a route handler assertion that no step follows'],
    ['dialog', 'a dialog handler assertion that no step follows'],
  ])('fails a %s handler assertion at the attempt end when no step follows it', (_kind, title) => {
    const result = resultByTitle(outcome, title);
    expect(result.status).toBe('failed');
    const attempt = result.attempts[0]!;
    expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', phase: 'body' });
    expect(attempt.cleanup).toBe('complete');
    expect(outcome.report.run.errors.map((error) => error.code)).toEqual([]);
  });

  it('takes the failure evidence of a late handler assertion before a teardown navigates away', () => {
    const result = resultByTitle(outcome, 'a route handler assertion that no step follows, then a teardown that navigates');
    expect(result.status).toBe('failed');
    const attempt = result.attempts[0]!;
    expect(attempt.error).toMatchObject({ code: 'ASSERTION_FAILED', phase: 'body' });
    expect(attempt.steps.map((step) => step.api)).toEqual(['context.route', 'screen.navigate', 'screen.navigate']);
    const failure = attempt.failure!;
    expect(failure.url).toMatch(/\/script-flags$/);
    const screen = attempt.artifacts.find((artifact) => artifact.id === failure.screen)!;
    const text = readFileSync(path.join(project.dir, '.e2e', 'results', screen.path!), 'utf8');
    expect(text).toContain('heading "Flags"');
    expect(text).not.toContain('heading "Home"');
  });

  it('denies navigation to a forbidden scheme', () => {
    const result = resultByTitle(outcome, 'forbidden URL schemes are refused');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('POLICY_DENIED');
  });

  it('denies a wrapped or non-http(s) scheme on screen.navigate before it loads', () => {
    const titles = [
      'screen.navigate refuses "view-source:file://',
      'screen.navigate refuses "VIEW-SOURCE:file://',
      'screen.navigate refuses "  view-source:file://',
      'screen.navigate refuses "blob:http://127.0.0.1/x"',
      'screen.navigate refuses "about:srcdoc"',
      'screen.navigate refuses view-source',
    ];
    for (const title of titles) {
      const result = outcome.results.find((candidate) => candidate.test.title.startsWith(title));
      expect(result, title).toBeDefined();
      expect(result!.status, title).toBe('failed');
      expect(result!.attempts[0]!.error?.code, title).toBe('POLICY_DENIED');
      expect(result!.attempts[0]!.error?.message, title).toMatch(/^forbidden URL scheme: (view-source|blob|about):$/);
    }
    expect(resultByTitle(outcome, 'screen.navigate admits about:blank').status).toBe('passed');
    const cookie = resultByTitle(outcome, 'setCookies refuses about:blank');
    expect(cookie.status).toBe('failed');
    expect(cookie.attempts[0]!.error).toMatchObject({ code: 'POLICY_DENIED', message: 'cookie URL must be http(s): about:blank' });
  });

  it('exits with configuration precedence and writes report.json', () => {
    expect(outcome.exitCode).toBe(2);
    expect(outcome.status).toBe('error');
    expect(outcome.reportPath).toBeDefined();
    expect(existsSync(outcome.reportPath!)).toBe(true);
    const run = outcome.report['run'] as Record<string, unknown>;
    expect(outcome.report['schemaVersion']).toBe('report-1');
    const summary = run['summary'] as Record<string, number>;
    expect(summary['discovered']).toBe(outcome.results.length);
    expect(summary['failed']).toBeGreaterThan(0);
    expect(summary['passed']).toBeGreaterThan(0);
  });

  it('emits a schema-valid report-1 document', () => {
    assertValidReport(outcome.report);
    const written = JSON.parse(
      readFileSync(outcome.reportPath!, 'utf8'),
    ) as Record<string, unknown>;
    assertValidReport(written);
  });

  it('attributes a download to the fixture step that produced it, not the nested tap', () => {
    const result = resultByTitle(outcome, 'downloads are captured as artifacts');
    const attempt = result.attempts[0]!;
    const waitStep = attempt.steps.find((step) => step.api === 'context.waitForDownload');
    expect(waitStep?.artifacts).toHaveLength(1);
    const tapStep = attempt.steps.find((step) => step.api === 'locator.tap');
    expect(tapStep?.artifacts ?? []).toHaveLength(0);
    const download = attempt.artifacts.find((artifact) => artifact.kind === 'download');
    expect(download?.path).toContain('downloads/');
    expect(download).toMatchObject({ mediaType: 'text/csv', redaction: 'incomplete' });
  });

  it('keeps a class assertion polling while the node is missing and passes once it arrives', () => {
    const result = resultByTitle(outcome, 'class assertions poll for a node that arrives late');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    const step = result.attempts[0]!.steps.find((candidate) => candidate.api === 'expect.toHaveClass');
    expect(step?.durationMs).toBeGreaterThan(500);
  });

  it('fails a read of a node that never arrives with LOCATOR_NOT_FOUND once the action timeout has run', () => {
    const result = resultByTitle(outcome, 'a read of a node that never arrives fails with LOCATOR_NOT_FOUND');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('LOCATOR_NOT_FOUND');
    expect(result.attempts[0]!.error?.message).toContain('Never card');
    expect(result.attempts[0]!.durationMs).toBeGreaterThanOrEqual(2_000);
  });

  it('fails a class assertion on an ambiguous locator with LOCATOR_AMBIGUOUS before the deadline', () => {
    const result = resultByTitle(outcome, 'class assertions on an ambiguous locator fail at once');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('LOCATOR_AMBIGUOUS');
    const step = result.attempts[0]!.steps.find((candidate) => candidate.api === 'expect.toHaveClass');
    expect(step?.durationMs).toBeLessThan(1800);
  });

  it('fails a class assertion on a node that never arrives as ASSERTION_FAILED observing no node', () => {
    const result = resultByTitle(outcome, 'class assertions on a node that never arrives fail as assertions');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain('observed: no node');
    const step = result.attempts[0]!.steps.find((candidate) => candidate.api === 'expect.toHaveClass');
    expect(step?.durationMs).toBeLessThan(1_500);
  });

  it('matches an empty class string against no class attribute only when one is present', () => {
    const missing = resultByTitle(outcome, 'a missing class attribute is not an empty class list');
    expect(missing.status).toBe('failed');
    expect(missing.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(missing.attempts[0]!.error?.message).toContain('observed: no class attribute');
  });

  it('fails a negated toHaveURL ignoreCase on a case-folded match', () => {
    const negated = resultByTitle(outcome, 'a negated toHaveURL ignoreCase fails on a case-folded match');
    expect(negated.status).toBe('failed');
    expect(negated.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(negated.attempts[0]!.error?.message).toContain(`expected: not URL ${new URL('/CLASSES', app.url).href} (ignoring case)`);
  });

  it('prints a URL glob as written, not resolved into a URL nothing matches', () => {
    const result = resultByTitle(outcome, 'a URL glob prints as written');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain(
      `screen.waitForURL failed\nexpected: URL **/checkout\nobserved: URL ${new URL('/classes', app.url).href}`,
    );
  });

  it('prints a relative toHaveURL expectation resolved against the app URL, like the observed one', () => {
    const result = resultByTitle(outcome, 'a relative toHaveURL prints the expected URL resolved');
    expect(result.attempts[0]!.error?.code).toBe('ASSERTION_FAILED');
    expect(result.attempts[0]!.error?.message).toContain(
      `expected: URL ${new URL('/about', app.url).href}\nobserved: URL ${new URL('/classes', app.url).href}`,
    );
  });

  it('waits for a response and a request a predicate accepts, labeled as a predicate', () => {
    const result = resultByTitle(outcome, 'waitForResponse and waitForRequest with a predicate');
    expect(result.status).toBe('passed');
    const waits = result.attempts[0]!.steps.filter((step) => step.api === 'context.waitForResponse' || step.api === 'context.waitForRequest');
    expect(waits.map(({ api, label, status }) => ({ api, label, status }))).toEqual([
      { api: 'context.waitForResponse', label: 'predicate', status: 'passed' },
      { api: 'context.waitForRequest', label: 'predicate', status: 'passed' },
    ]);
  });

  it.each([
    ['a predicate that throws fails with its own error', 'context.waitForResponse', 'ERROR', 'predicate bug'],
    ['an expect in a predicate fails as an assertion', 'context.waitForRequest', 'ASSERTION_FAILED', 'POST'],
  ])('%s', (title, api, code, message) => {
    const result = resultByTitle(outcome, title);
    expect(result.status).toBe('failed');
    const attempt = result.attempts[0]!;
    expect(attempt.error).toMatchObject({ code, message: expect.stringContaining(message) });
    expect(attempt.steps.find((step) => step.status === 'failed')?.api).toBe(api);
  });

  it.each([
    ['route with a predicate', 'context.route'],
    ['unroute with a predicate', 'context.unroute'],
  ])('%s fails with INVALID_ARGUMENT at %s', (title, api) => {
    const result = resultByTitle(outcome, title);
    expect(result.status).toBe('failed');
    const attempt = result.attempts[0]!;
    expect(attempt.error?.code).toBe('INVALID_ARGUMENT');
    expect(attempt.error?.message).toContain('string, RegExp, or { method, url }');
    expect(attempt.steps.find((step) => step.status === 'failed')?.api).toBe(api);
  });

  it.each([
    ['an option toHaveTitle does not take is refused', 'expect.toHaveTitle options has no key "ignoreCase"'],
    ['an option waitForURL does not take is refused', 'screen.waitForURL options has no key "waitUntil"'],
    ['an option waitForResponse does not take is refused', 'context.waitForResponse options has no key "signal"'],
    ['an option waitForRequest does not take is refused', 'context.waitForRequest options has no key "signal"'],
  ])('%s', (title, message) => {
    const result = resultByTitle(outcome, title);
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(message) });
  });
});
