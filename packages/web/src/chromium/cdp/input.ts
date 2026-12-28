import type { Protocol } from 'devtools-protocol';
import { sleep, TestError, type KeyModifier } from '@e2e-dev/core/engine';
import { KEY_LAYOUT, MAC_EDITING_COMMANDS, type KeyDescription } from '@e2e-dev/dom/cdp';
import type { Session } from './connection.ts';

type Modifier = Exclude<KeyModifier, 'ControlOrMeta'>;
export type MouseButton = 'left' | 'right' | 'middle';
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MODIFIER_ORDER: readonly Modifier[] = ['Alt', 'Control', 'Meta', 'Shift'];
const BUTTONS = { left: 1, right: 2, middle: 4 };
const IS_MAC = process.platform === 'darwin';

interface Gesture {
  readonly delay?: number;
  readonly signal?: AbortSignal;
  readonly check?: () => void;
}

function proceed({ signal, check }: Gesture): void {
  signal?.throwIfAborted();
  check?.();
}

interface ButtonOptions {
  readonly button?: MouseButton;
  readonly clickCount?: number;
}

interface ClickOptions extends Gesture, ButtonOptions {
  readonly modifiers?: readonly KeyModifier[];
}

function platformKey(key: string): string {
  if (key !== 'ControlOrMeta') return key;
  return IS_MAC ? 'Meta' : 'Control';
}

function splitChord(key: string): string[] {
  const parts: string[] = [];
  let part = '';
  for (const char of key) {
    if (char === '+' && part !== '') {
      parts.push(part);
      part = '';
    } else {
      part += char;
    }
  }
  parts.push(part);
  return parts;
}

function modifierOf(key: string): Modifier | undefined {
  const name = KEY_LAYOUT.get(platformKey(key))?.key;
  return name !== undefined && Object.hasOwn(MODIFIERS, name) ? name as Modifier : undefined;
}

function requireModifier(name: string): Modifier {
  const modifier = modifierOf(name);
  if (modifier === undefined) throw new TestError('INVALID_ARGUMENT', `Unknown modifier ${JSON.stringify(name)}`);
  return modifier;
}

export class HeldInput {
  readonly keyboards = new Set<Keyboard>();
  readonly mice = new Set<Mouse>();

  async release(): Promise<void> {
    for (const mouse of [...this.mice].toReversed()) {
      for (const button of mouse.pressed().toReversed()) await mouse.up({ button }).catch(() => undefined);
    }
    for (const keyboard of [...this.keyboards].toReversed()) {
      await keyboard.releaseAll();
    }
  }
}

export class Keyboard {
  private readonly heldKeys = new Map<string, { name: string; order: number }>();
  private keyOrder = 0;
  private cancelDrag: (() => Promise<boolean>) | undefined;

  constructor(
    private readonly session: Session,
    readonly held = new HeldInput(),
    private readonly macEditingCommands = IS_MAC,
  ) {}

  modifiers(): ReadonlySet<Modifier> {
    const result = new Set<Modifier>();
    for (const { name } of this.heldKeys.values()) {
      const modifier = modifierOf(name);
      if (modifier !== undefined) result.add(modifier);
    }
    return result;
  }

  mask(): number {
    let bits = 0;
    for (const modifier of this.modifiers()) bits |= MODIFIERS[modifier];
    return bits;
  }

  reset(): void {
    this.heldKeys.clear();
    this.held.keyboards.delete(this);
  }

  async releaseAll(): Promise<void> {
    for (const { name } of [...this.heldKeys.values()].toReversed()) await this.up(name).catch(() => undefined);
    this.held.keyboards.delete(this);
  }

  cancelsDrag(cancel: () => Promise<boolean>): void {
    this.cancelDrag = cancel;
  }

  async down(name: string, order = ++this.keyOrder): Promise<void> {
    const key = this.describe(name);
    if (key.code === 'Escape' && this.cancelDrag !== undefined && await this.cancelDrag()) return;
    const id = key.code || key.key;
    const previous = this.heldKeys.get(id);
    const hold = { name, order };
    this.heldKeys.set(id, hold);
    this.held.keyboards.add(this);
    const modifiers = this.modifiers();
    const chord = [...(['Shift', 'Control', 'Alt', 'Meta'] as const).filter((mod) => modifiers.has(mod)), key.code].join('+');
    const commands = this.macEditingCommands ? (MAC_EDITING_COMMANDS[chord] ?? []).filter((command) => !command.startsWith('insert')) : [];
    try {
      await this.session.send('Input.dispatchKeyEvent', {
        type: key.text === '' && key.code !== '' ? 'rawKeyDown' : 'keyDown',
        modifiers: this.mask(), windowsVirtualKeyCode: key.keyCodeWithoutLocation,
        code: key.code, key: key.key, text: key.text, unmodifiedText: key.text, commands,
        autoRepeat: previous !== undefined, location: key.location, isKeypad: key.location === 3,
      });
    } catch (cause) {
      if (this.heldKeys.get(id) === hold) {
        if (previous === undefined) this.heldKeys.delete(id);
        else this.heldKeys.set(id, previous);
      }
      if (this.heldKeys.size === 0) this.held.keyboards.delete(this);
      throw cause;
    }
  }

  async up(name: string, releaseThrough = this.keyOrder): Promise<void> {
    const key = this.describe(name);
    const id = key.code || key.key;
    if ((this.heldKeys.get(id)?.order ?? 0) > releaseThrough) return;
    this.heldKeys.delete(id);
    if (platformKey(name) === modifierOf(name)) {
      for (const [heldId, held] of this.heldKeys) {
        if (held.order <= releaseThrough && modifierOf(held.name) === key.key) this.heldKeys.delete(heldId);
      }
    }
    if (this.heldKeys.size === 0) this.held.keyboards.delete(this);
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: this.mask(), key: key.key, windowsVirtualKeyCode: key.keyCodeWithoutLocation,
      code: key.code, location: key.location, isKeypad: key.location === 3,
    });
  }

  async withModifiers(modifiers: readonly string[], gesture: Gesture, action: () => Promise<void>, replace = false): Promise<void> {
    const wanted = new Map<Modifier, string>();
    for (const name of modifiers) {
      const modifier = requireModifier(name);
      if (!wanted.has(modifier)) wanted.set(modifier, name);
    }
    const applied: { readonly name: string; readonly down: boolean }[] = [];
    const failures: unknown[] = [];
    const changes = replace
      ? MODIFIER_ORDER.flatMap((modifier) => {
        const name = wanted.get(modifier);
        if (name !== undefined) return [{ name, down: true }];
        return [...this.heldKeys.values()].filter((held) => modifierOf(held.name) === modifier).map((held) => ({ name: held.name, down: false }));
      })
      : modifiers.map((name) => ({ name, down: true }));
    try {
      for (const { name, down } of changes) {
        proceed(gesture);
        if (down && this.modifiers().has(requireModifier(name))) continue;
        await (down ? this.down(name) : this.up(name));
        applied.push({ name, down });
      }
      proceed(gesture);
      await action();
    } catch (cause) {
      failures.push(cause);
    } finally {
      for (const { name, down } of replace ? applied : applied.toReversed()) {
        await (down ? this.up(name) : this.down(name)).catch((error: unknown) => failures.push(error));
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  async press(key: string, options: Gesture = {}): Promise<void> {
    const parts = splitChord(key);
    if (parts.length > 1) {
      for (const part of parts) this.describe(part);
    }
    const order = ++this.keyOrder;
    const pressed: string[] = [];
    const failures: unknown[] = [];
    try {
      for (const part of parts) {
        proceed(options);
        await this.down(part, order);
        pressed.push(part);
      }
      if (options.delay) await sleep(options.delay, options.signal);
      options.signal?.throwIfAborted();
    } catch (cause) {
      failures.push(cause);
    } finally {
      for (const part of pressed.toReversed()) await this.up(part, order).catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) throw failures[0];
  }

  async type(text: string, options: Gesture = {}): Promise<void> {
    for (const character of text) {
      proceed(options);
      if (KEY_LAYOUT.has(character)) {
        await this.press(character, options);
        continue;
      }
      if (options.delay) {
        await sleep(options.delay, options.signal);
        proceed(options);
      }
      await this.insertText(character);
    }
  }

  async insertText(text: string): Promise<void> {
    await this.session.send('Input.insertText', { text });
  }

  private describe(name: string): KeyDescription {
    const key = platformKey(name);
    let description = KEY_LAYOUT.get(key);
    if (description === undefined) {
      const chars = [...key];
      const codePoint = chars.length === 1 ? chars[0]!.codePointAt(0) : undefined;
      if (codePoint === undefined || codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
        throw new TestError('INVALID_ARGUMENT', 'Unknown key name');
      }
      description = { key, code: '', keyCode: 0, keyCodeWithoutLocation: 0, text: key, location: 0 };
    }
    const modifiers = this.modifiers();
    if (modifiers.has('Shift') && description.shifted !== undefined) description = description.shifted;
    return (this.mask() & 7) === 0 ? description : { ...description, text: '' };
  }
}

export interface DragProbe {
  arm(): Promise<void>;
  finish(): Promise<boolean>;
  cancel(): Promise<void>;
}

const DRAG_INTERCEPT_WAIT_MS = 1_000;

function waitForDragIntercepted(
  intercepted: Promise<Protocol.Input.DragData>,
  signal: AbortSignal | undefined,
): Promise<Protocol.Input.DragData | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise<Protocol.Input.DragData | undefined>((resolve) => {
    const finish = (value: Protocol.Input.DragData | undefined): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    const timer = setTimeout(() => finish(undefined), DRAG_INTERCEPT_WAIT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    void intercepted.then(finish);
  });
}

export class Mouse {
  private x = 0;
  private y = 0;
  private placed = false;
  private moveSeq = 0;
  private dragData: Protocol.Input.DragData | undefined;
  private readonly buttons: MouseButton[] = [];
  pressInputsSent = 0;
  pressInputsSettled = 0;

  constructor(
    private readonly session: Session,
    private readonly keyboard: Keyboard,
    private readonly held = keyboard.held,
    private readonly dragProbe?: DragProbe,
  ) {
    keyboard.cancelsDrag(() => this.cancelDrag());
  }

  async sendPressInput(send: () => Promise<unknown>): Promise<void> {
    this.pressInputsSent += 1;
    try {
      await send();
    } finally {
      this.pressInputsSettled += 1;
    }
  }

  pressed(): readonly MouseButton[] {
    return [...this.buttons];
  }

  holds(button: MouseButton): boolean {
    return this.buttons.includes(button);
  }

  dragging(): boolean {
    return this.dragData !== undefined;
  }

  isAt(x: number, y: number): boolean {
    return this.placed && this.x === x && this.y === y;
  }

  clearPlaced(): void {
    this.moveSeq += 1;
    this.placed = false;
  }

  reset(): void {
    this.placed = false;
    this.buttons.length = 0;
    this.held.mice.delete(this);
    this.dragData = undefined;
  }

  private state(releasing?: MouseButton) {
    let buttons = 0;
    for (const button of this.buttons) if (button !== releasing) buttons |= BUTTONS[button];
    return { x: this.x, y: this.y, buttons, modifiers: this.keyboard.mask(), force: buttons === 0 ? 0 : 0.5 };
  }

  async move(x: number, y: number, options: Pick<Gesture, 'signal' | 'check'> & { steps?: number } = {}): Promise<void> {
    const steps = options.steps ?? 1;
    if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('mouse.move steps must be a positive integer');
    const start = this.state();
    const dispatchMove = async (nextX: number, nextY: number, send: (state: ReturnType<Mouse['state']>) => Promise<void>): Promise<void> => {
      const seq = ++this.moveSeq;
      const rest = { x: this.x, y: this.y, placed: this.placed };
      this.x = nextX;
      this.y = nextY;
      this.placed = false;
      const state = this.state();
      try {
        await send(state);
        if (this.moveSeq === seq) this.placed = true;
      } catch (cause) {
        if (this.moveSeq === seq) ({ x: this.x, y: this.y, placed: this.placed } = rest);
        throw cause;
      }
    };
    for (let i = 1; i <= steps; i += 1) {
      proceed(options);
      const nextX = start.x + (x - start.x) * i / steps;
      const nextY = start.y + (y - start.y) * i / steps;
      const button = this.buttons.at(-1) ?? 'none';
      if (this.dragData !== undefined) {
        const data = this.dragData;
        await dispatchMove(nextX, nextY, (state) => this.session.send('Input.dispatchDragEvent', { type: 'dragOver', x: state.x, y: state.y, data, modifiers: state.modifiers }).then(() => undefined));
        continue;
      }
      if (!this.holds('left')) {
        await dispatchMove(nextX, nextY, (state) => this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, ...state }).then(() => undefined));
        continue;
      }
      await this.moveMaybeDragging(button, nextX, nextY, dispatchMove, options);
    }
  }

  private async moveMaybeDragging(
    button: MouseButton | 'none',
    nextX: number,
    nextY: number,
    dispatchMove: (nextX: number, nextY: number, send: (state: ReturnType<Mouse['state']>) => Promise<void>) => Promise<void>,
    options: Pick<Gesture, 'signal' | 'check'>,
  ): Promise<void> {
    let intercepted: Protocol.Input.DragData | undefined;
    let resolveIntercepted: ((data: Protocol.Input.DragData) => void) | undefined;
    const interceptedPromise = new Promise<Protocol.Input.DragData>((resolve) => {
      resolveIntercepted = resolve;
    });
    let intercepting = false;
    let armed = false;
    const off = this.session.on('Input.dragIntercepted', ({ data }) => {
      intercepted = data;
      resolveIntercepted?.(data);
    });
    let sentState: ReturnType<Mouse['state']> | undefined;
    try {
      intercepting = await this.session.send('Input.setInterceptDrags', { enabled: true }).then(() => true, () => false);
      proceed(options);
      if (intercepting && this.dragProbe !== undefined) {
        await this.dragProbe.arm();
        armed = true;
        proceed(options);
      }
      await dispatchMove(nextX, nextY, (state) => {
        sentState = state;
        return this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, ...state }).then(() => undefined);
      });
      if (!intercepting) return;
      if (armed && this.dragProbe !== undefined) {
        const expectingDrag = await this.dragProbe.finish();
        armed = false;
        if (expectingDrag && intercepted === undefined) {
          intercepted = await waitForDragIntercepted(interceptedPromise, options.signal);
        }
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      if (armed && this.dragProbe !== undefined) await this.dragProbe.cancel().catch(() => undefined);
      if (intercepting) await this.session.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
      off();
    }
    if (intercepted === undefined || sentState === undefined || !this.holds('left')) return;
    this.dragData = intercepted;
    await this.session.send('Input.dispatchDragEvent', { type: 'dragEnter', x: sentState.x, y: sentState.y, data: intercepted, modifiers: sentState.modifiers });
  }

  async down({ button = 'left', clickCount = 1 }: ButtonOptions = {}): Promise<void> {
    const previous = this.holds(button);
    if (!previous) this.buttons.push(button);
    this.held.mice.add(this);
    try {
      await this.sendPressInput(() => this.session.send('Input.dispatchMouseEvent', { type: 'mousePressed', button, clickCount, ...this.state() }));
    } catch (cause) {
      if (!previous && this.holds(button)) {
        this.drop(button);
      }
      throw cause;
    }
  }

  private drop(button: MouseButton): void {
    const index = this.buttons.indexOf(button);
    if (index !== -1) this.buttons.splice(index, 1);
    if (this.buttons.length === 0) this.held.mice.delete(this);
  }

  async downAt(x: number, y: number, options: ButtonOptions = {}): Promise<void> {
    if (this.buttons.length > 0) {
      await this.move(x, y);
      return this.down(options);
    }
    try {
      await Promise.all([this.move(x, y), this.down(options)]);
    } catch (cause) {
      if (this.holds(options.button ?? 'left')) await this.up(options).catch(() => undefined);
      throw cause;
    }
  }

  async up({ button = 'left', clickCount = 1, cancel = false }: ButtonOptions & { readonly cancel?: boolean } = {}): Promise<void> {
    const data = button === 'left' ? this.dragData : undefined;
    const state = this.state(button);
    if (data !== undefined) {
      this.dragData = undefined;
      await this.sendPressInput(() => this.session.send('Input.dispatchDragEvent', { type: cancel ? 'dragCancel' : 'drop', x: state.x, y: state.y, data, modifiers: state.modifiers }));
    } else if (cancel) {
      await this.sendPressInput(() => this.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount, ...state, x: -1, y: -1 }));
      this.clearPlaced();
    } else {
      await this.sendPressInput(() => this.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount, ...state }));
    }
    this.drop(button);
  }

  private async cancelDrag(): Promise<boolean> {
    const data = this.dragData;
    if (data === undefined) return false;
    this.dragData = undefined;
    const { x, y, modifiers } = this.state();
    await this.session.send('Input.dispatchDragEvent', { type: 'dragCancel', x, y, data, modifiers });
    return true;
  }

  async click(x: number, y: number, options: ClickOptions = {}): Promise<void> {
    const { signal, delay, button = 'left' } = options;
    const modifiers = options.modifiers ?? [];
    await this.keyboard.withModifiers(modifiers, options, async () => {
      const count = options.clickCount ?? 1;
      const resting = this.isAt(x, y);
      if (!delay && this.buttons.length === 0) {
        const sent = resting ? [] : [this.move(x, y)];
        for (let clickCount = 1; clickCount <= count; clickCount += 1) sent.push(this.down({ button, clickCount }), this.up({ button, clickCount }));
        const settled = await Promise.allSettled(sent);
        const failed = settled.find((result) => result.status === 'rejected');
        if (failed !== undefined) throw failed.reason;
        signal?.throwIfAborted();
        return;
      }
      for (let clickCount = 1; clickCount <= count; clickCount += 1) {
        proceed(options);
        if (clickCount === 1 && !resting) await this.downAt(x, y, { button });
        else await this.down({ button, clickCount });
        try {
          if (delay) await sleep(delay, signal);
          signal?.throwIfAborted();
        } finally {
          await this.up({ button, clickCount });
        }
      }
    }, modifiers.length > 0);
  }

  async wheelAt(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    if (x === this.x && y === this.y) return this.wheel(deltaX, deltaY);
    if (this.buttons.length > 0) {
      await this.move(x, y);
      return this.wheel(deltaX, deltaY);
    }
    await Promise.all([this.move(x, y), this.wheel(deltaX, deltaY)]);
  }

  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', deltaX, deltaY, ...this.state() });
  }
}

const LIFT_MS = 1;

export class Touchscreen {
  private active: symbol | undefined;
  private lastAt: number | undefined;

  constructor(
    private readonly session: Session,
    private readonly keyboard: Keyboard,
    private readonly mouse: Mouse,
    private readonly remote: boolean,
  ) {}

  async start(x: number, y: number, id: symbol, at?: number): Promise<void> {
    this.active = id;
    this.lastAt = at;
    this.mouse.clearPlaced();
    await this.send('touchStart', [{ x, y }], at);
  }

  async move(x: number, y: number, id: symbol, at?: number): Promise<void> {
    if (this.active !== id) return;
    this.lastAt = at;
    await this.send('touchMove', [{ x, y }], at);
  }

  async end(id: symbol): Promise<void> {
    if (this.active !== id) return;
    await this.send('touchEnd', [], this.lastAt === undefined ? undefined : this.lastAt + LIFT_MS);
    if (this.active === id) this.active = undefined;
  }

  async cancel(id: symbol): Promise<void> {
    if (this.active !== id) return;
    this.active = undefined;
    await this.send('touchCancel', []);
  }

  private async send(type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', touchPoints: Protocol.Input.TouchPoint[], at?: number): Promise<void> {
    await this.mouse.sendPressInput(() => this.session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints,
      modifiers: this.keyboard.mask(),
      ...(at === undefined || this.remote ? {} : { timestamp: at / 1_000 }),
    }));
  }
}
