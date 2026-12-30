/**
 * Adapted from microsoft/playwright tests/page/page-keyboard.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `page.type(selector, text)` is a locator pressSequentially, and an
 * element press of a key `locator.press` does not name (a code like `Digit5`) is a focus and a keyboard press.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content, CROSS } from './helpers.ts';

const captureLastKeydown = `() => {
  const lastEvent = { repeat: false, location: -1, code: '', key: '', metaKey: false, keyIdentifier: 'unsupported' };
  window.lastEvent = lastEvent;
  document.addEventListener('keydown', (e) => {
    lastEvent.repeat = e.repeat;
    lastEvent.location = e.location;
    lastEvent.key = e.key;
    lastEvent.code = e.code;
    lastEvent.metaKey = e.metaKey;
    lastEvent.keyIdentifier = 'keyIdentifier' in e && typeof e.keyIdentifier === 'string' && e.keyIdentifier;
  }, true);
}`;

const isMac = process.platform === 'darwin';

test.describe('page keyboard', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should type into a textarea', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.evaluate("() => { const textarea = document.createElement('textarea'); document.body.appendChild(textarea); textarea.focus(); }");
    const text = 'Hello world. I am the text that was typed!';
    await screen.keyboard.type(text);
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe(text);
  });

  test('should move with the arrow keys', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').pressSequentially('Hello World!');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('Hello World!');
    for (let i = 0; i < 'World!'.length; i++) await screen.keyboard.press('ArrowLeft');
    await screen.keyboard.type('inserted ');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('Hello inserted World!');
    await screen.keyboard.down('Shift');
    for (let i = 0; i < 'inserted '.length; i++) await screen.keyboard.press('ArrowLeft');
    await screen.keyboard.up('Shift');
    await screen.keyboard.press('Backspace');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('Hello World!');
  });

  test('should send a character with ElementHandle.press', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    const textarea = screen.locator('textarea');
    await textarea.press('a');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('a');

    await screen.evaluate("() => window.addEventListener('keydown', (e) => e.preventDefault(), true)");

    await textarea.press('b');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('a');
  });

  test('should send a character with insertText', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').focus();
    await screen.keyboard.insertText('嗨');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('嗨');
    await screen.evaluate("() => window.addEventListener('keydown', (e) => e.preventDefault(), true)");
    await screen.keyboard.insertText('a');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('嗨a');
  });

  test('insertText should only emit input event', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').focus();
    await screen.evaluate(`() => {
      window.events = [];
      for (const type of ['keydown', 'keyup', 'keypress', 'input'])
        document.addEventListener(type, (e) => window.events.push(e.type));
    }`);
    await screen.keyboard.insertText('hello world');
    expect(await screen.evaluate('events')).toEqual(['input']);
  });

  test('should not type text with Alt modifier', async ({ screen }) => {
    await screen.navigate(content('<input><textarea></textarea><div contenteditable></div>'));
    for (const locator of [screen.locator('input'), screen.locator('textarea'), screen.locator('div')]) {
      await locator.focus();
      await screen.keyboard.press('Alt+KeyA');
      await screen.keyboard.press('Alt+Digit1');
      await screen.keyboard.press('Alt+Shift+KeyA');
      await screen.keyboard.down('Alt');
      await screen.keyboard.press('b');
      await screen.keyboard.up('Alt');
      await locator.press('c');
    }
    await expect(screen.locator('input')).toHaveValue('c');
    await expect(screen.locator('textarea')).toHaveValue('c');
    await expect(screen.locator('div')).toHaveText('c');
  });

  test('should emit keydown, keypress, textInput and input when typing a character', async ({ screen }) => {
    await screen.navigate(content('<input>'));
    await screen.evaluate(`() => {
      window.events = [];
      for (const type of ['keydown', 'keypress', 'textInput', 'input', 'keyup'])
        document.querySelector('input').addEventListener(type, () => window.events.push(type));
    }`);
    await screen.locator('input').focus();
    await screen.keyboard.press('f');
    expect(await screen.evaluate('events')).toEqual(['keydown', 'keypress', 'textInput', 'input', 'keyup']);
  });

  test('should dispatch key events in separate tasks', async ({ screen }) => {
    await screen.navigate(content('<input>'));
    await screen.evaluate(`() => {
      window.log = [];
      const input = document.querySelector('input');
      for (const type of ['keydown', 'keypress'])
        input.addEventListener(type, () => { window.log.push(type); queueMicrotask(() => window.log.push('microtask-' + type)); });
      input.focus();
    }`);
    await screen.keyboard.press('a');
    expect(await screen.evaluate('log')).toEqual(['keydown', 'microtask-keydown', 'keypress', 'microtask-keypress']);
  });

  test('should report shiftKey', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    const keyboard = screen.keyboard;
    const codeForKey = { 'Shift': 16, 'Alt': 18, 'Control': 17 };
    for (const modifierKey in codeForKey) {
      await keyboard.down(modifierKey);
      expect(await screen.evaluate('getResult()')).toBe('Keydown: ' + modifierKey + ' ' + modifierKey + 'Left LEFT [' + modifierKey + ']');
      await keyboard.down('!');
      if (modifierKey === 'Shift') expect(await screen.evaluate('getResult()')).toBe('Keydown: ! Digit1 STANDARD [' + modifierKey + ']\nKeypress: ! Digit1 STANDARD 33 [' + modifierKey + ']');
      else expect(await screen.evaluate('getResult()')).toBe('Keydown: ! Digit1 STANDARD [' + modifierKey + ']');

      await keyboard.up('!');
      expect(await screen.evaluate('getResult()')).toBe('Keyup: ! Digit1 STANDARD [' + modifierKey + ']');
      await keyboard.up(modifierKey);
      expect(await screen.evaluate('getResult()')).toBe('Keyup: ' + modifierKey + ' ' + modifierKey + 'Left LEFT []');
    }
  });

  test('should report multiple modifiers', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    const keyboard = screen.keyboard;
    await keyboard.down('Control');
    expect(await screen.evaluate('getResult()')).toBe('Keydown: Control ControlLeft LEFT [Control]');
    await keyboard.down('Alt');
    expect(await screen.evaluate('getResult()')).toBe('Keydown: Alt AltLeft LEFT [Alt Control]');
    await keyboard.down(';');
    expect(await screen.evaluate('getResult()')).toBe('Keydown: ; Semicolon STANDARD [Alt Control]');
    await keyboard.up(';');
    expect(await screen.evaluate('getResult()')).toBe('Keyup: ; Semicolon STANDARD [Alt Control]');
    await keyboard.up('Control');
    expect(await screen.evaluate('getResult()')).toBe('Keyup: Control ControlLeft LEFT [Alt]');
    await keyboard.up('Alt');
    expect(await screen.evaluate('getResult()')).toBe('Keyup: Alt AltLeft LEFT []');
  });

  test('should send proper codes while typing', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.type('!');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: ! Digit1 STANDARD []',
        'Keypress: ! Digit1 STANDARD 33 []',
        'Keyup: ! Digit1 STANDARD []'].join('\n'));
    await screen.keyboard.type('^');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: ^ Digit6 STANDARD []',
        'Keypress: ^ Digit6 STANDARD 94 []',
        'Keyup: ^ Digit6 STANDARD []'].join('\n'));
  });

  test('should send proper codes while typing with shift', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    const keyboard = screen.keyboard;
    await keyboard.down('Shift');
    await screen.keyboard.type('~');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: Shift ShiftLeft LEFT [Shift]',
        'Keydown: ~ Backquote STANDARD [Shift]',
        'Keypress: ~ Backquote STANDARD 126 [Shift]',
        'Keyup: ~ Backquote STANDARD [Shift]'].join('\n'));
    await keyboard.up('Shift');
  });

  test('should not type canceled events', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').focus();
    await screen.evaluate(`() => {
      window.addEventListener('keydown', (event) => {
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (event.key === 'l')
          event.preventDefault();
        if (event.key === 'o')
          event.preventDefault();
      }, false);
    }`);
    await screen.keyboard.type('Hello World!');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('He Wrd!');
  });

  test('should press plus', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('+');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: + Equal STANDARD []',
        'Keypress: + Equal STANDARD 43 []',
        'Keyup: + Equal STANDARD []'].join('\n'));
  });

  test('should press shift plus', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('Shift++');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: Shift ShiftLeft LEFT [Shift]',
        'Keydown: + Equal STANDARD [Shift]',
        'Keypress: + Equal STANDARD 43 [Shift]',
        'Keyup: + Equal STANDARD [Shift]',
        'Keyup: Shift ShiftLeft LEFT []'].join('\n'));
  });

  test('should support plus-separated modifiers', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('Shift+~');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: Shift ShiftLeft LEFT [Shift]',
        'Keydown: ~ Backquote STANDARD [Shift]',
        'Keypress: ~ Backquote STANDARD 126 [Shift]',
        'Keyup: ~ Backquote STANDARD [Shift]',
        'Keyup: Shift ShiftLeft LEFT []'].join('\n'));
  });

  test('should support multiple plus-separated modifiers', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('Control+Shift+~');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: Control ControlLeft LEFT [Control]',
        'Keydown: Shift ShiftLeft LEFT [Control Shift]',
        'Keydown: ~ Backquote STANDARD [Control Shift]',
        'Keyup: ~ Backquote STANDARD [Control Shift]',
        'Keyup: Shift ShiftLeft LEFT [Control]',
        'Keyup: Control ControlLeft LEFT []'].join('\n'));
  });

  test('should shift raw codes', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('Shift+Digit3');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: Shift ShiftLeft LEFT [Shift]',
        'Keydown: # Digit3 STANDARD [Shift]',
        'Keypress: # Digit3 STANDARD 35 [Shift]',
        'Keyup: # Digit3 STANDARD [Shift]',
        'Keyup: Shift ShiftLeft LEFT []'].join('\n'));
  });

  test('should specify repeat property', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').focus();
    await screen.evaluate(captureLastKeydown);
    await screen.keyboard.down('a');
    expect(await screen.evaluate('lastEvent.repeat')).toBe(false);
    await screen.keyboard.press('a');
    expect(await screen.evaluate('lastEvent.repeat')).toBe(true);

    await screen.keyboard.down('b');
    expect(await screen.evaluate('lastEvent.repeat')).toBe(false);
    await screen.keyboard.down('b');
    expect(await screen.evaluate('lastEvent.repeat')).toBe(true);

    await screen.keyboard.up('a');
    await screen.keyboard.down('a');
    expect(await screen.evaluate('lastEvent.repeat')).toBe(false);
  });

  test('should type all kinds of characters', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').focus();
    const text = 'This text goes onto two lines.\nThis character is 嗨.';
    await screen.keyboard.type(text);
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe(text);
  });

  test('should specify location', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.evaluate(captureLastKeydown);
    const textarea = screen.locator('textarea');

    await textarea.focus();
    await screen.keyboard.press('Digit5');
    expect.soft(await screen.evaluate('lastEvent.location')).toBe(0);
    expect.soft(await screen.evaluate('lastEvent.key')).toBe('5');
    expect.soft(await screen.evaluate('lastEvent.code')).toBe('Digit5');

    await textarea.focus();
    await screen.keyboard.press('ControlLeft');
    expect.soft(await screen.evaluate('lastEvent.location')).toBe(1);
    expect.soft(await screen.evaluate('lastEvent.key')).toBe('Control');
    expect.soft(await screen.evaluate('lastEvent.code')).toBe('ControlLeft');

    await textarea.focus();
    await screen.keyboard.press('ControlRight');
    expect.soft(await screen.evaluate('lastEvent.location')).toBe(2);
    expect.soft(await screen.evaluate('lastEvent.key')).toBe('Control');
    expect.soft(await screen.evaluate('lastEvent.code')).toBe('ControlRight');

    await textarea.focus();
    await screen.keyboard.press('NumpadSubtract');
    expect.soft(await screen.evaluate('lastEvent.location')).toBe(3);
    expect.soft(await screen.evaluate('lastEvent.key')).toBe('-');
    expect.soft(await screen.evaluate('lastEvent.code')).toBe('NumpadSubtract');
  });

  test('should specify numpad location on keyup', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('NumpadSubtract');
    expect(await screen.evaluate('getResult()')).toBe(
      ['Keydown: - NumpadSubtract NUMPAD []',
        'Keypress: - NumpadSubtract NUMPAD 45 []',
        'Keyup: - NumpadSubtract NUMPAD []'].join('\n'));
  });

  test('should press NumpadDecimal as Delete', async ({ screen }) => {
    await screen.navigate(content('<textarea></textarea>'));
    await screen.evaluate(captureLastKeydown);
    const textarea = screen.locator('textarea');

    await textarea.focus();
    await screen.keyboard.press('NumpadDecimal');
    expect(await screen.evaluate('lastEvent.key')).toBe('Delete');
    expect(await screen.evaluate('lastEvent.code')).toBe('NumpadDecimal');
    expect(await screen.evaluate('lastEvent.location')).toBe(3);
    await expect(textarea).toHaveValue('');
  });

  test('should type numpad digits with Shift', async ({ screen }) => {
    await screen.navigate(content('<textarea></textarea>'));
    const textarea = screen.locator('textarea');
    await textarea.focus();
    await screen.keyboard.press('Shift+Numpad1');
    await screen.keyboard.press('Shift+NumpadDecimal');
    await screen.keyboard.press('Shift+Numpad9');
    await expect(textarea).toHaveValue('1.9');
  });

  test('should press Enter', async ({ screen }) => {
    await screen.navigate(content('<textarea></textarea>'));
    await screen.locator('textarea').focus();
    await screen.evaluate(captureLastKeydown);
    for (const [key, expectedKey, expectedCode] of [
      ['Enter', 'Enter', 'Enter'],
      ['NumpadEnter', 'Enter', 'NumpadEnter'],
      ['\n', 'Enter', 'Enter'],
      ['\r', 'Enter', 'Enter'],
    ] as const) {
      await screen.keyboard.press(key);
      expect(await screen.evaluate('lastEvent.key')).toBe(expectedKey);
      expect(await screen.evaluate('lastEvent.code')).toBe(expectedCode);
      expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('\n');
      await screen.evaluate("() => { document.querySelector('textarea').value = ''; }");
    }
  });

  test('should press audio and media control keys', async ({ screen }) => {
    await screen.navigate(content('<input autofocus>'));
    await screen.locator('input').focus();
    await screen.evaluate(captureLastKeydown);
    const mediaKeys = [
      { key: 'AudioVolumeMute', code: 'AudioVolumeMute' },
      { key: 'AudioVolumeDown', code: 'AudioVolumeDown' },
      { key: 'AudioVolumeUp', code: 'AudioVolumeUp' },
      { key: 'MediaTrackNext', code: 'MediaTrackNext' },
      { key: 'MediaTrackPrevious', code: 'MediaTrackPrevious' },
      { key: 'MediaPlayPause', code: 'MediaPlayPause' },
    ];
    for (const mediaKey of mediaKeys) {
      await screen.keyboard.press(mediaKey.key);
      expect.soft(await screen.evaluate('lastEvent.key')).toBe(mediaKey.key);
      expect.soft(await screen.evaluate('lastEvent.code')).toBe(mediaKey.code);
      expect.soft(await screen.evaluate('lastEvent.location')).toBe(0);
    }
  });

  test('should throw on unknown keys, and press a character no US key types', async ({ screen }) => {
    await screen.navigate('/empty.html');
    const error = await screen.keyboard.press('NotARealKey').catch((caught: Error) => caught);
    expect((error as Error).message).toContain('Unknown key');
    expect((error as Error).message).not.toContain('NotARealKey');
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });

    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').tap();
    await screen.keyboard.press('ё');
    await screen.keyboard.press('😊');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('ё😊');
  });

  test('should type emoji', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').pressSequentially('👹 Tokyo street Japan 🇯🇵');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('👹 Tokyo street Japan 🇯🇵');
  });

  test('should type emoji into an iframe', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.evaluate(`() => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.id = 'emoji-test';
      frame.src = '/input/textarea.html';
      frame.onload = () => resolve();
      document.body.appendChild(frame);
    })`);
    await screen.frameLocator('#emoji-test').locator('textarea').pressSequentially('👹 Tokyo street Japan 🇯🇵');
    expect(await screen.evaluate("() => document.querySelector('#emoji-test').contentDocument.querySelector('textarea').value")).toBe('👹 Tokyo street Japan 🇯🇵');
  });

  test('should handle selectAll', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').pressSequentially('some text');
    await screen.keyboard.down('ControlOrMeta');
    await screen.keyboard.press('a');
    await screen.keyboard.up('ControlOrMeta');
    await screen.keyboard.press('Backspace');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('');
  });

  test('pressing Meta should not result in any text insertion on any platform', async ({ screen }) => {
    await screen.navigate(content('<input type="text" value="hello world">'));
    const input = screen.locator('input');
    await expect(input).toHaveValue('hello world');
    await input.focus();
    await screen.keyboard.press('Meta');
    await expect(input).toHaveValue('hello world');
  });

  test('should be able to prevent selectAll', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').pressSequentially('some text');
    await screen.evaluate(`() => {
      document.querySelector('textarea').addEventListener('keydown', (event) => {
        if (event.key === 'a' && (event.metaKey || event.ctrlKey))
          event.preventDefault();
      }, false);
    }`);
    await screen.keyboard.down('ControlOrMeta');
    await screen.keyboard.press('a');
    await screen.keyboard.up('ControlOrMeta');
    await screen.keyboard.press('Backspace');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('some tex');
  });

  test('should support MacOS shortcuts', async ({ screen }) => {
    test.skip(!isMac);
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').pressSequentially('some text');
    await screen.keyboard.press('Shift+Control+Alt+KeyB');
    await screen.keyboard.press('Backspace');
    expect(await screen.evaluate("() => document.querySelector('textarea').value")).toBe('some ');
  });

  test('should press the meta key', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.evaluate(captureLastKeydown);
    await screen.keyboard.press('Meta');
    const { key, code, metaKey } = await screen.evaluate<{ key: string; code: string; metaKey: boolean }>('lastEvent');
    expect(key).toBe('Meta');
    expect(code).toBe('MetaLeft');
    expect(metaKey).toBe(true);
  });

  test('should work with keyboard events with empty.html', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.evaluate(captureLastKeydown);
    await screen.keyboard.press('a');
    expect(await screen.evaluate('lastEvent.key')).toBe('a');
  });

  test('should work after a cross origin navigation', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.navigate(`${CROSS}/empty.html`);
    await screen.evaluate(captureLastKeydown);
    await screen.keyboard.press('a');
    expect(await screen.evaluate('lastEvent.key')).toBe('a');
  });

  test('should scroll with PageDown', async ({ screen }) => {
    await screen.navigate('/input/scrollable.html');
    await screen.locator('body').tap();
    await screen.keyboard.press('PageDown');
    await expect.poll(() => screen.evaluate('scrollY > 0')).toBe(true);
  });

  test('should move around the selection in a contenteditable', async ({ screen }) => {
    await screen.navigate(content('<div contenteditable></div>'));
    await screen.locator('div').focus();
    const modifier = isMac ? 'Alt' : 'Control';
    await screen.keyboard.type('Hello World');
    await screen.keyboard.down(modifier);
    await screen.keyboard.down('Shift');
    await screen.keyboard.press('ArrowLeft');
    await screen.keyboard.up('Shift');
    await screen.keyboard.up(modifier);
    expect(await screen.evaluate('() => window.getSelection().toString()')).toBe('World');
  });

  test('should move to the start of the document', async ({ screen }) => {
    test.skip(!isMac);
    await screen.navigate(content('<div contenteditable></div>'));
    await screen.locator('div').focus();
    await screen.keyboard.type('1\n2\n3\n');
    await screen.keyboard.press('Shift+Meta+ArrowUp');
    expect(await screen.evaluate('() => window.getSelection().toString()')).toBe('1\n2\n3\n');
  });

  test('should dispatch a click event on a button when Space gets pressed', async ({ screen }) => {
    await screen.navigate(content('<button type="button">a11y</button>'));
    await screen.evaluate("() => { window.actual = { clicked: false }; document.querySelector('button').addEventListener('click', () => (window.actual.clicked = true)); }");
    await screen.locator('button').focus();
    await screen.keyboard.press('Space');
    expect(await screen.evaluate('actual.clicked')).toBe(true);
  });

  test('should dispatch a click event on a button when Enter gets pressed', async ({ screen }) => {
    await screen.navigate(content('<button type="button">a11y</button>'));
    await screen.evaluate("() => { window.actual = { clicked: false }; document.querySelector('button').addEventListener('click', () => (window.actual.clicked = true)); }");
    await screen.locator('button').focus();
    await screen.keyboard.press('Enter');
    expect(await screen.evaluate('actual.clicked')).toBe(true);
  });

  test('should support simple copy-pasting', async ({ screen }) => {
    await screen.navigate(content('<div contenteditable>123</div>'));
    await screen.locator('div').focus();
    await screen.keyboard.press('ControlOrMeta+KeyA');
    await screen.keyboard.press('ControlOrMeta+KeyC');
    await screen.keyboard.press('ControlOrMeta+KeyV');
    await screen.keyboard.press('ControlOrMeta+KeyV');
    expect(await screen.evaluate("() => document.querySelector('div').textContent")).toBe('123123');
  });

  test('should support simple cut-pasting', async ({ screen }) => {
    await screen.navigate(content('<div contenteditable>123</div>'));
    await screen.locator('div').focus();
    await screen.keyboard.press('ControlOrMeta+KeyA');
    await screen.keyboard.press('ControlOrMeta+KeyX');
    await screen.keyboard.press('ControlOrMeta+KeyV');
    await screen.keyboard.press('ControlOrMeta+KeyV');
    expect(await screen.evaluate("() => document.querySelector('div').textContent")).toBe('123123');
  });

  test('should support undo-redo', async ({ screen }) => {
    await screen.navigate(content('<div contenteditable></div>'));
    const div = screen.locator('div');
    await expect(div).toHaveText('');
    await div.pressSequentially('123');
    await expect(div).toHaveText('123');
    await screen.keyboard.press('ControlOrMeta+KeyZ');
    await expect(div).toHaveText('');
    await screen.keyboard.press('Shift+ControlOrMeta+KeyZ');
    await expect(div).toHaveText('123');
  });

  test('should type repeatedly in contenteditable in shadow dom', async ({ screen }) => {
    await screen.navigate(content(`
      <html>
        <body>
          <shadow-element></shadow-element>
          <script>
            customElements.define('shadow-element', class extends HTMLElement {
              constructor() {
                super();
                this.attachShadow({ mode: 'open' });
              }

              connectedCallback() {
                this.shadowRoot.innerHTML = \`
                  <style>
                    .editor { padding: 1rem; margin: 1rem; border: 1px solid #ccc; }
                  </style>
                  <div class=editor contenteditable id=foo></div>
                  <hr>
                  <section>
                    <div class=editor contenteditable id=bar></div>
                  </section>
                \`;
              }
            });
          </script>
        </body>
      </html>
    `));

    const editor = screen.locator('shadow-element > .editor').first();
    await editor.pressSequentially('This is the first box.');

    const sectionEditor = screen.locator('section .editor');
    await sectionEditor.pressSequentially('This is the second box.');

    expect(await editor.textContent()).toBe('This is the first box.');
    expect(await sectionEditor.textContent()).toBe('This is the second box.');
  });

  test('should type repeatedly in contenteditable in shadow dom with nested elements', async ({ screen }) => {
    await screen.navigate(content(`
      <html>
        <body>
          <shadow-element></shadow-element>
          <script>
            customElements.define('shadow-element', class extends HTMLElement {
              constructor() {
                super();
                this.attachShadow({ mode: 'open' });
              }

              connectedCallback() {
                this.shadowRoot.innerHTML = \`
                  <style>
                    .editor { padding: 1rem; margin: 1rem; border: 1px solid #ccc; }
                  </style>
                  <div class=editor contenteditable id=foo><p>hello</p></div>
                  <hr>
                  <section>
                    <div class=editor contenteditable id=bar><p>world</p></div>
                  </section>
                \`;
              }
            });
          </script>
        </body>
      </html>
    `));

    const editor = screen.locator('shadow-element > .editor').first();
    await editor.pressSequentially(' This is the first box');

    const sectionEditor = screen.locator('section .editor');
    await sectionEditor.pressSequentially(' This is the second box');

    expect(await editor.textContent()).toBe('hello This is the first box');
    expect(await sectionEditor.textContent()).toBe('world This is the second box');
  });

  test('should type repeatedly in input in shadow dom', async ({ screen }) => {
    await screen.navigate(content(`
      <html>
        <body>
          <shadow-element></shadow-element>
          <script>
            customElements.define('shadow-element', class extends HTMLElement {
              constructor() {
                super();
                this.attachShadow({ mode: 'open' });
              }

              connectedCallback() {
                this.shadowRoot.innerHTML = \`
                  <style>
                    .editor { padding: 1rem; margin: 1rem; border: 1px solid #ccc; }
                  </style>
                  <input class=editor id=foo>
                  <hr>
                  <section>
                    <input class=editor id=bar>
                  </section>
                \`;
              }
            });
          </script>
        </body>
      </html>
    `));

    const editor = screen.locator('shadow-element > .editor').first();
    await editor.pressSequentially('This is the first box.');

    const sectionEditor = screen.locator('section .editor');
    await sectionEditor.pressSequentially('This is the second box.');

    expect(await editor.inputValue()).toBe('This is the first box.');
    expect(await sectionEditor.inputValue()).toBe('This is the second box.');
  });

  test('type to non-focusable element should maintain old focus', async ({ screen }) => {
    await screen.navigate(content(`
      <div id="focusable" tabindex="0">focusable div</div>
      <div id="non-focusable-and-non-editable">non-editable, non-focusable</div>
    `));

    await screen.locator('#focusable').focus();
    expect(await screen.evaluate('() => document.activeElement?.id')).toBe('focusable');
    await screen.locator('#non-focusable-and-non-editable').pressSequentially('foo');
    expect(await screen.evaluate('() => document.activeElement?.id')).toBe('focusable');
  });

  test('should have correct Keydown/Keyup order when pressing Escape key', async ({ screen }) => {
    await screen.navigate('/input/keyboard.html');
    await screen.keyboard.press('Escape');
    expect(await screen.evaluate('getResult()')).toBe(`
Keydown: Escape Escape STANDARD []
Keyup: Escape Escape STANDARD []
`.trim());
  });

  test('should close dialog on Escape key press in contenteditable', async ({ screen }) => {
    await screen.navigate(content(`
      <dialog>
        <div contenteditable>Edit Me</div>
      </dialog>
    `));
    const widget = screen.locator('dialog [contenteditable]');
    await screen.evaluate("() => document.querySelector('dialog').showModal()");
    await expect.poll(() => screen.evaluate("() => document.querySelector('dialog').open")).toBe(true);
    await expect(widget).toBeVisible();

    await widget.press('Escape');
    await expect.poll(() => screen.evaluate("() => document.querySelector('dialog').open")).toBe(false);
    await expect(widget).not.toBeVisible();
  });
});
