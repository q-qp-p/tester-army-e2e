/** The contract's `press` grammar spelled as a native driver key combo. */

import { EngineError, parseKey, type KeyModifier, type KeyName } from '@e2e-dev/core/engine';

/**
 * The driver's name for each contract key. Its `delete` is the key that
 * deletes backwards, as a Mac labels it, so the forward Delete is
 * `forwarddelete`. Insert has no key on a Mac keyboard and no name there.
 */
const KEY_NAMES: Readonly<Record<KeyName, string | undefined>> = {
  Enter: 'return',
  Escape: 'escape',
  Tab: 'tab',
  Backspace: 'backspace',
  Delete: 'forwarddelete',
  Insert: undefined,
  Space: 'space',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  F1: 'f1',
  F2: 'f2',
  F3: 'f3',
  F4: 'f4',
  F5: 'f5',
  F6: 'f6',
  F7: 'f7',
  F8: 'f8',
  F9: 'f9',
  F10: 'f10',
  F11: 'f11',
  F12: 'f12',
};

/**
 * The characters the driver's macOS key map presses besides letters and
 * digits. Any other one (`!`, `é`) has no key of its own there, and is
 * refused before a locator's press focuses its control. `+` is not one: the
 * combo syntax uses it as the separator.
 */
const PUNCTUATION = new Set([',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`']);

function modifierName(modifier: KeyModifier): string {
  switch (modifier) {
    case 'Shift':
      return 'shift';
    case 'Control':
      return 'ctrl';
    case 'Alt':
      return 'alt';
    case 'Meta':
    case 'ControlOrMeta':
      return 'cmd';
  }
}

/**
 * The shortcuts the engine refuses to press: on macOS they quit, log out,
 * force-quit, or lock the session. It refuses any combo with one's key and
 * at least its modifiers, so `cmd+q` stands for `cmd+shift+q` and
 * `ctrl+cmd+q` too.
 */
const REFUSED_SHORTCUTS: readonly { readonly key: string; readonly modifiers: readonly string[] }[] = [
  { key: 'q', modifiers: ['cmd'] },
  { key: 'escape', modifiers: ['cmd', 'alt'] },
  { key: 'backspace', modifiers: ['cmd', 'shift'] },
];

/**
 * The combo the driver's `press` takes for one contract key: `Enter` is
 * `return`, `ControlOrMeta+a` is `cmd+a`.
 * A key the driver has no name for is `UNSUPPORTED_CAPABILITY`, and so is
 * `+`, which its combo syntax uses as the separator, and a shortcut it
 * refuses (`REFUSED_SHORTCUTS`).
 */
export function toCombo(key: string): string {
  const parsed = parseKey(key);
  if (parsed === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `"${key}" is not a key in the press grammar`, { retryable: false });
  let name: string | undefined;
  if (parsed.key.kind === 'named') {
    name = KEY_NAMES[parsed.key.name];
  } else if (parsed.key.char === ' ') {
    name = 'space';
  } else if (/^[A-Za-z0-9]$/.test(parsed.key.char) || PUNCTUATION.has(parsed.key.char)) {
    // The driver adds Shift for a lone capital letter, so a capital needs no help.
    name = parsed.key.char;
  }
  if (name === undefined) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `the desktop engine cannot press "${key}" on macOS`, { retryable: false });
  }
  // A capital letter under Command, Control, or Option is its key alone, as on the web: `ControlOrMeta+A` is Select All.
  // The driver adds Shift only for a capital with no such modifier.
  const modifiers = parsed.modifiers.map(modifierName);
  const pressed = name.toLowerCase();
  if (REFUSED_SHORTCUTS.some((shortcut) => shortcut.key === pressed && shortcut.modifiers.every((modifier) => modifiers.includes(modifier)))) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `the desktop engine refuses to press "${key}", a shortcut that quits, logs out, force-quits, or locks the session; end the app with desktop.closeApp()`, { retryable: false });
  }
  return [...modifiers, name].join('+');
}
