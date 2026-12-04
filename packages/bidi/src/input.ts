/**
 * Trusted input through WebDriver BiDi's `input.performActions`: a mouse and
 * a keyboard per tab. The protocol keeps what is held (a button, a modifier)
 * between calls, as a person's hands do; each class mirrors it so a release
 * is sent for exactly what went down.
 */

import { parseKey } from '@e2e-dev/core/engine';
import type { BidiConnection } from './protocol/connection.ts';

/** A mouse button by name. */
export type MouseButton = 'left' | 'middle' | 'right';

const BUTTONS: Readonly<Record<MouseButton, number>> = { left: 0, middle: 1, right: 2 };

/**
 * The keys the keyboard presses by name, as the WebDriver key codes the
 * protocol takes (WebDriver, "Keyboard actions"): the named keys of the
 * contract grammar, the modifiers, and the key names `@e2e-dev/web` takes
 * beside them (Playwright's: `Meta`, the numpad, the left and right
 * modifiers). `Enter` is the main Enter key (`\uE006`, code `Enter`), not the
 * numpad's (`\uE007`, code `NumpadEnter`).
 */
const KEY_CODES: Readonly<Record<string, string>> = {
  Enter: '\uE006',
  NumpadEnter: '\uE007',
  Escape: '\uE00C',
  Tab: '\uE004',
  Backspace: '\uE003',
  Delete: '\uE017',
  Insert: '\uE016',
  Space: ' ',
  ArrowUp: '\uE013',
  ArrowDown: '\uE015',
  ArrowLeft: '\uE012',
  ArrowRight: '\uE014',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  Pause: '\uE00B',
  Help: '\uE002',
  Cancel: '\uE001',
  F1: '\uE031',
  F2: '\uE032',
  F3: '\uE033',
  F4: '\uE034',
  F5: '\uE035',
  F6: '\uE036',
  F7: '\uE037',
  F8: '\uE038',
  F9: '\uE039',
  F10: '\uE03A',
  F11: '\uE03B',
  F12: '\uE03C',
  Shift: '\uE008',
  ShiftLeft: '\uE008',
  ShiftRight: '\uE050',
  Control: '\uE009',
  ControlLeft: '\uE009',
  ControlRight: '\uE051',
  Alt: '\uE00A',
  AltLeft: '\uE00A',
  AltRight: '\uE052',
  Meta: '\uE03D',
  MetaLeft: '\uE03D',
  MetaRight: '\uE053',
  Numpad0: '\uE01A',
  Numpad1: '\uE01B',
  Numpad2: '\uE01C',
  Numpad3: '\uE01D',
  Numpad4: '\uE01E',
  Numpad5: '\uE01F',
  Numpad6: '\uE020',
  Numpad7: '\uE021',
  Numpad8: '\uE022',
  Numpad9: '\uE023',
  NumpadMultiply: '\uE024',
  NumpadAdd: '\uE025',
  NumpadSubtract: '\uE027',
  NumpadDecimal: '\uE028',
  NumpadDivide: '\uE029',
};

/**
 * The physical keys of a US keyboard named by their code, as the character
 * each types and the character it types with Shift held, as Playwright's
 * layout names them (`KeyA`, `Digit3`, `Backquote`).
 */
const CODE_KEYS: Readonly<Record<string, readonly [string, string]>> = {
  ...Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((letter) => [`Key${letter.toUpperCase()}`, [letter, letter.toUpperCase()] as const])),
  ...Object.fromEntries([...')!@#$%^&*('].map((shifted, digit) => [`Digit${digit}`, [String(digit), shifted] as const])),
  Backquote: ['`', '~'],
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
};

/** The modifiers a chord may hold before its key. */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'ControlOrMeta']);

/** The right-hand key of each modifier, by the left-hand key code its plain name sends. */
const RIGHT_MODIFIERS: Readonly<Record<string, string>> = { '\uE008': '\uE050', '\uE009': '\uE051', '\uE00A': '\uE052', '\uE03D': '\uE053' };

/** `ControlOrMeta` as the platform reads it: Meta on macOS, Control elsewhere. */
function platformModifier(name: string): string {
  if (name !== 'ControlOrMeta') return name;
  return process.platform === 'darwin' ? 'Meta' : 'Control';
}

/**
 * Whether the keyboard has a key of this name: a named key, a modifier, a key
 * code, a line break (the Enter key), or a single character the contract's
 * key grammar takes. A control or private-use character is refused, since the
 * protocol would read a private-use one as a raw WebDriver key code.
 */
export function hasKey(name: string): boolean {
  if (own(KEY_CODES, platformModifier(name)) !== undefined || own(CODE_KEYS, name) !== undefined || name === '\n' || name === '\r') return true;
  return [...name].length === 1 && parseKey(name)?.key.kind === 'char';
}

/** The value a key action sends for a key name or a character. */
function keyValue(name: string): string {
  // A line break is the Enter key, as a person types it.
  if (name === '\n' || name === '\r') return KEY_CODES.Enter!;
  const resolved = platformModifier(name);
  return own(KEY_CODES, resolved) ?? own(CODE_KEYS, resolved)?.[0] ?? resolved;
}

/** A table's own entry for a name: `constructor` and the other names every object inherits are no key. */
function own<T>(table: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

/**
 * Parses a chord such as `Shift+Tab`, `ControlOrMeta+KeyA`, or `+`: the
 * modifiers held, outermost first, and the key pressed under them. A key
 * named by its code is pressed as the character it types with those
 * modifiers (`Shift+Digit3` types `#`). Undefined for a chord with an
 * unknown modifier or key.
 */
export function parseChord(chord: string): { readonly key: string; readonly modifiers: readonly string[] } | undefined {
  if (chord === '') return undefined;
  // The `+` key itself, alone (`+`) or after modifiers (`Shift++`).
  const parts = chord === '+' ? ['+'] : chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  const last = parts.pop();
  if (last === undefined || last === '') return undefined;
  const modifiers: string[] = [];
  for (const part of parts) {
    if (!MODIFIERS.has(part) || modifiers.includes(part)) return undefined;
    modifiers.push(part);
  }
  if (!hasKey(last)) return undefined;
  const code = own(CODE_KEYS, last);
  const key = code === undefined ? last : modifiers.includes('Shift') ? code[1] : code[0];
  return { key, modifiers };
}

type KeyAction = { type: 'keyDown' | 'keyUp'; value: string } | { type: 'pause'; duration: number };
type PointerStep =
  | { type: 'pointerMove'; x: number; y: number; origin: 'viewport'; duration?: number; pressure?: number }
  | { type: 'pointerDown'; button: number; pressure?: number }
  | { type: 'pointerUp'; button: number }
  | { type: 'pause'; duration: number };

/** The keyboard of one tab. */
export class Keyboard {
  private readonly held = new Set<string>();

  constructor(
    private readonly connection: BidiConnection,
    private readonly context: () => string,
  ) {}

  /** Whether a key (by name) is held down; a plain modifier name is held when either side of it is. */
  holds(name: string): boolean {
    const value = keyValue(name);
    if (this.held.has(value)) return true;
    const right = MODIFIERS.has(name) ? RIGHT_MODIFIERS[value] : undefined;
    return right !== undefined && this.held.has(right);
  }

  async down(name: string): Promise<void> {
    const value = keyValue(name);
    await this.send([{ type: 'keyDown', value }]);
    this.held.add(value);
  }

  async up(name: string): Promise<void> {
    const value = keyValue(name);
    this.held.delete(value);
    await this.send([{ type: 'keyUp', value }]);
  }

  /** Presses and releases one key. */
  async press(name: string): Promise<void> {
    const value = keyValue(name);
    await this.send([
      { type: 'keyDown', value },
      { type: 'keyUp', value },
    ]);
    // The keyUp released it in the protocol even when the test held it down before.
    this.held.delete(value);
  }

  /** Types `text` as key presses, one per character, in one call. */
  async type(text: string): Promise<void> {
    const values = [...text].map(keyValue);
    if (values.length === 0) return;
    await this.send(values.flatMap((value): KeyAction[] => [{ type: 'keyDown', value }, { type: 'keyUp', value }]));
    // Each keyUp released its key in the protocol, as a press does, even one the test held down before.
    for (const value of values) this.held.delete(value);
  }

  /** Forgets what was held: the protocol forgets it too when the tab's document is replaced. */
  reset(): void {
    this.held.clear();
  }

  private async send(actions: KeyAction[]): Promise<void> {
    await this.connection.send('input.performActions', { context: this.context(), actions: [{ type: 'key', id: 'e2e-keyboard', actions }] });
  }
}

/** The pressure a mouse reports while a button is down. */
const PRESSED = 0.5;

/** The mouse of one tab. */
export class Mouse {
  private x = 0;
  private y = 0;
  private readonly pressed = new Set<number>();

  constructor(
    private readonly connection: BidiConnection,
    private readonly context: () => string,
  ) {}

  /** Where the pointer is, in the tab's viewport: where the last move left it, the top left corner before any. */
  get position(): { readonly x: number; readonly y: number } {
    return { x: this.x, y: this.y };
  }

  async move(x: number, y: number, durationMs = 0): Promise<void> {
    const to = { x: Math.round(x), y: Math.round(y) };
    // A move with a button down carries the pressure a pressed mouse reports, as browsers give one: 0.5.
    await this.pointer([{ type: 'pointerMove', ...to, origin: 'viewport', ...(durationMs > 0 ? { duration: Math.round(durationMs) } : {}), ...(this.pressed.size > 0 ? { pressure: PRESSED } : {}) }]);
    this.x = to.x;
    this.y = to.y;
  }

  async down(button: MouseButton = 'left'): Promise<void> {
    const code = BUTTONS[button];
    await this.pointer([{ type: 'pointerDown', button: code, pressure: PRESSED }]);
    this.pressed.add(code);
  }

  async up(button: MouseButton = 'left'): Promise<void> {
    const code = BUTTONS[button];
    this.pressed.delete(code);
    await this.pointer([{ type: 'pointerUp', button: code }]);
  }

  /** Moves to the point and clicks `count` times in a row, in one call, so the browser counts them as one multi-click. */
  async click(x: number, y: number, button: MouseButton = 'left', count = 1): Promise<void> {
    const code = BUTTONS[button];
    const to = { x: Math.round(x), y: Math.round(y) };
    const steps: PointerStep[] = [{ type: 'pointerMove', ...to, origin: 'viewport' }];
    for (let index = 0; index < count; index += 1) steps.push({ type: 'pointerDown', button: code, pressure: PRESSED }, { type: 'pointerUp', button: code });
    await this.pointer(steps);
    this.x = to.x;
    this.y = to.y;
  }

  /** Scrolls the wheel by a delta with the pointer at its current point. */
  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.connection.send('input.performActions', {
      context: this.context(),
      actions: [{ type: 'wheel', id: 'e2e-wheel', actions: [{ type: 'scroll', x: this.x, y: this.y, deltaX: Math.round(deltaX), deltaY: Math.round(deltaY), origin: 'viewport' }] }],
    });
  }

  /** Forgets what was held: the protocol forgets it too when the tab's document is replaced. */
  reset(): void {
    this.pressed.clear();
  }

  private async pointer(actions: PointerStep[]): Promise<void> {
    await this.connection.send('input.performActions', {
      context: this.context(),
      actions: [{ type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions }],
    });
  }
}
