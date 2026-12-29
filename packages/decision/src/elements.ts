import type { ExecutorNode, ExecutorPixels, StepExecutorContext } from 'e2e';
import { fnv1a } from './hash.ts';

export type Operation =
  | 'tap'
  | 'type'
  | 'typeSecret'
  | 'submit'
  | 'select'
  | 'check'
  | 'hover'
  | 'secondary_tap'
  | 'double_tap'
  | 'long_press'
  | 'drag'
  | 'scroll_to'
  | 'upload'
  | 'tap_at'
  | 'type_at';
export type Control = 'scroll_up' | 'scroll_down' | 'back' | 'dismiss_keyboard';
export type Terminal = 'done' | 'failed' | 'blocked';

export interface Element {
  readonly index: string;
  readonly role: string;
  readonly label: string;
  readonly value?: string;
  readonly checked?: boolean;
  readonly expanded?: boolean;
  readonly selected?: boolean;
  readonly operations: readonly Operation[];
}

export interface Target {
  readonly id: string;
  readonly description: string;
  readonly optionLabel?: string;
  readonly checked?: boolean;
}

export interface Destination {
  readonly id: string;
  readonly label: string;
  readonly role: string;
}

export interface ActionSpace {
  readonly elements: readonly Element[];
  element(key: string): Element | undefined;
  readonly targets: ReadonlyMap<Operation, ReadonlyMap<string, Target>>;
  readonly controls: ReadonlySet<Control>;
  readonly keyboardVisible: boolean;
  operation(choice: string): Operation | undefined;
  control(choice: string): Control | undefined;
  readonly destinations: ReadonlyMap<string, Destination>;
  readonly tapAt: boolean;
  readonly typeAt: boolean;
  readonly omitted: number;
  readonly pageText: string;
  readonly statuses: readonly string[];
  readonly results: ReadonlyMap<string, { node: string; expected: string }>;
  readonly fingerprint: string;
}

const MAX_CHOICES = 255;
const MAX_TARGETS = MAX_CHOICES - 1;

const tappable = new Set([
  'button',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'treeitem',
]);
const typable = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);
const secretTypable = new Set(['textbox', 'searchbox', 'combobox']);
const checkable = new Set(['checkbox', 'radio', 'switch']);
const keyboardRoles = new Set(['keyboard', 'key']);
const liveRegions = new Set(['status', 'alert', 'log']);
const MAX_STATUSES = 20;
const MAX_STATUS_LENGTH = 300;
const MAX_RESULT_LENGTH = 240;
const MAX_SHOWN_RESULTS = 10;
const MAX_SHOWN_RESULT_LENGTH = 120;
const passiveRoles = new Set([
  '',
  'listitem',
  'article',
  'region',
  'group',
  'cell',
  'gridcell',
  'row',
  'img',
  'figure',
  'heading',
  'paragraph',
  'list',
  'section',
  'tabpanel',
]);

interface SpaceObservation {
  readonly path?: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly tree: ExecutorNode;
  readonly pixels?: ExecutorPixels;
  readonly locates?: boolean;
  readonly keyboardVisible?: boolean | undefined;
  readonly dismissalUncertain?: boolean;
}

export function actionSpace(ctx: StepExecutorContext, observation: SpaceObservation, canType: boolean): ActionSpace {
  const verbs = ctx.target.verbs;
  interface Row {
    node: ExecutorNode;
    operations: Operation[];
    inViewport: boolean;
    passive: boolean;
  }
  const rows: Row[] = [];
  const pageText: string[] = [];
  const statuses: string[] = [];
  const results = new Map<string, { node: string; expected: string }>();
  const shown = new Map<string, string>();
  const collectText = (node: ExecutorNode, role: string, checkedRadio: boolean): void => {
    const line = pageLine(node);
    if (line !== '') pageText.push(checkedRadio ? `${line} (checked)` : line);
    const text = (node.text ?? '').replace(/\s+/g, ' ').trim();
    const recordable = ctx.recordChecks !== undefined && node.states?.secure !== true;
    if (liveRegions.has(role)) {
      if (text === '' || statuses.length >= MAX_STATUSES) return;
      statuses.push(clip(`${(node.name ?? '').trim() || role}: ${text}`, MAX_STATUS_LENGTH));
      if (recordable && text.length <= MAX_RESULT_LENGTH) {
        results.set(String(statuses.length), { node: node.id, expected: text });
      }
      return;
    }
    const label = role === 'heading' && text === '' ? (node.name ?? '').replace(/\s+/g, ' ').trim() : text;
    if (!recordable || (role !== 'heading' && node.testId === undefined)) return;
    if (/\p{L}/u.test(label) && label.length <= MAX_SHOWN_RESULT_LENGTH && !shown.has(label)) shown.set(label, node.id);
  };
  const visit = (node: ExecutorNode, underNativeSelect: boolean): void => {
    if (node.states?.disabled !== true && node.states?.hidden !== true) {
      const operations: Operation[] = [];
      const role = node.role ?? '';
      const password = node.inputPurpose === 'password' || node.states?.secure === true;
      const nativeSelect = role === 'combobox' && (node.children ?? []).some((child) => child.role === 'option');
      const childSelect = underNativeSelect || nativeSelect;
      const checkedRadio = role === 'radio' && node.states?.checked === true;
      const fileInput = node.attributes?.['type'] === 'file';
      const inViewport = intersects(node, observation.viewport);
      const pressable = tappable.has(role) && !checkable.has(role) && !(role === 'option' && childSelect) && !fileInput;
      const field = typable.has(role) && !nativeSelect;
      if (verbs.has('tap') && (pressable || field)) operations.push('tap');
      if (field) {
        if (!password && verbs.has('type') && canType) operations.push('type');
        if (verbs.has('typeSecret') && secretTypable.has(role) && ctx.step.secrets.length > 0) {
          operations.push('typeSecret');
        }
        if (!password && verbs.has('press')) operations.push('submit');
      }
      if (verbs.has('select') && nativeSelect) operations.push('select');
      if (verbs.has('check') && checkable.has(role) && !checkedRadio) operations.push('check');
      if (verbs.has('upload') && (fileInput || pressable) && canType) operations.push('upload');
      const interactive = operations.length > 0;
      if (pressable) {
        if (verbs.has('doubleTap')) operations.push('double_tap');
        if (verbs.has('longPress')) operations.push('long_press');
      }
      const pointable = (interactive || (passiveRoles.has(role) && !childSelect)) && nodeLabel(node) !== '' && node !== observation.tree;
      if (pointable) {
        if (verbs.has('hover')) operations.push('hover');
        if (verbs.has('secondaryTap')) operations.push('secondary_tap');
        if (verbs.has('drag')) operations.push('drag');
        if (verbs.has('scrollTo') && node.rect !== undefined && !inViewport) operations.push('scroll_to');
      }
      if (operations.length > 0) {
        rows.push({ node, operations, inViewport, passive: !interactive });
      }
      if (!interactive) collectText(node, role, checkedRadio);
    }
    for (const child of node.children ?? []) visit(child, underNativeSelect || node.role === 'combobox');
  };
  visit(observation.tree, false);
  const reportedTexts = new Set([...results.values()].map(({ expected }) => expected));
  const shownResults = [...shown].filter(([text]) => !reportedTexts.has(text)).slice(0, MAX_SHOWN_RESULTS);
  for (const [position, [expected, node]] of shownResults.entries()) {
    results.set(String(statuses.length + position + 1), { node, expected });
  }
  const ordered = rows.toSorted((a, b) =>
    Number(a.passive) - Number(b.passive) || Number(b.inViewport) - Number(a.inViewport),
  );
  const omitted = Math.max(0, ordered.length - MAX_TARGETS);
  const kept = ordered.slice(0, MAX_TARGETS);
  const destinations = new Map<string, Destination>();
  if (verbs.has('drag')) {
    for (const [position, row] of kept.entries()) {
      const role = row.node.role ?? '';
      const label = clip(nodeLabel(row.node), 120);
      if (row.operations.includes('drag')) destinations.set(String(position + 1), { id: row.node.id, label, role });
    }
    if (destinations.size < 2) destinations.clear();
  }
  const targets = new Map<Operation, Map<string, Target>>();
  const byIndex = new Map<string, Element>();
  const elements: Element[] = kept.map((row, position) => {
    const index = String(position + 1);
    const label = clip(nodeLabel(row.node), 120);
    const role = row.node.role ?? '';
    const operations = destinations.size === 0 ? row.operations.filter((operation) => operation !== 'drag') : row.operations;
    for (const operation of operations) {
      const group = targets.get(operation) ?? new Map<string, Target>();
      if (operation === 'select') {
        for (const [optionIndex, child] of (row.node.children ?? []).entries()) {
          if (group.size >= MAX_TARGETS) break;
          if (child.role !== 'option') continue;
          if (child.states?.hidden === true || child.states?.disabled === true) continue;
          const key = `${index}:${optionIndex}`;
          const optionLabel = child.name ?? child.text ?? '';
          group.set(key, { id: row.node.id, description: `select option ${JSON.stringify(optionLabel)} in ${named(role, label)}`, optionLabel });
        }
      } else {
        group.set(index, {
          id: row.node.id,
          description: `${VERBS[operation]} ${named(role, label)}`,
          ...(row.node.states?.checked === undefined ? {} : { checked: row.node.states.checked }),
        });
      }
      if (group.size > 0) targets.set(operation, group);
    }
    const element: Element = {
      index,
      role,
      label,
      ...(row.node.value === undefined ? {} : { value: row.node.value }),
      ...(row.node.states?.checked === undefined ? {} : { checked: row.node.states.checked }),
      ...(row.node.states?.expanded === undefined ? {} : { expanded: row.node.states.expanded }),
      ...(row.node.states?.selected === undefined ? {} : { selected: row.node.states.selected }),
      operations,
    };
    byIndex.set(index, element);
    return element;
  });
  const tapAt = observation.pixels !== undefined && observation.locates === true && verbs.has('tapAt');
  const typeAt = tapAt && verbs.has('typeText');
  const controls = new Set<Control>();
  if (verbs.has('scroll')) {
    controls.add('scroll_up');
    controls.add('scroll_down');
  }
  if (verbs.has('back')) controls.add('back');
  const keyboardVisible = observation.keyboardVisible ?? keyboardShowing(observation.tree);
  if (verbs.has('dismissKeyboard') && keyboardVisible && !observation.dismissalUncertain) controls.add('dismiss_keyboard');
  return {
    elements,
    element: (key) => byIndex.get(targetKeyIndex(key)),
    targets,
    controls,
    keyboardVisible,
    operation: (choice) => {
      const isPointOp = (tapAt && choice === 'tap_at') || (typeAt && choice === 'type_at');
      return targets.has(choice as Operation) || isPointOp ? (choice as Operation) : undefined;
    },
    control: (choice) => (controls.has(choice as Control) ? (choice as Control) : undefined),
    destinations,
    tapAt,
    typeAt,
    omitted,
    pageText: clip(pageText.join('\n'), 6000),
    statuses,
    results,
    fingerprint: fingerprint(observation),
  };
}
function named(role: string, label: string): string {
  return role === '' ? JSON.stringify(label) : `${role} ${JSON.stringify(label)}`;
}
const VERBS: Readonly<Record<Operation, string>> = {
  select: 'select',
  tap_at: 'tap at',
  type_at: 'type at',
  tap: 'tap',
  type: 'type into',
  typeSecret: 'typeSecret into',
  submit: 'submit',
  check: 'check',
  hover: 'hover',
  secondary_tap: 'right-click',
  double_tap: 'double-tap',
  long_press: 'long-press',
  scroll_to: 'scroll to',
  upload: 'upload to',
  drag: 'drag',
};
function targetKeyIndex(key: string): string {
  const at = key.indexOf(':');
  return at === -1 ? key : key.slice(0, at);
}

function keyboardShowing(node: ExecutorNode): boolean {
  if (node.states?.hidden === true) return false;
  if (keyboardRoles.has(node.role ?? '')) return true;
  return (node.children ?? []).some(keyboardShowing);
}

function nodeLabel(node: ExecutorNode): string {
  return node.name ?? node.attributes?.['placeholder'] ?? node.text ?? '';
}

function pageLine(node: ExecutorNode): string {
  const name = (node.name ?? '').trim();
  const text = (node.text ?? '').replace(/\s+/g, ' ').trim();
  if (name === '') return text === '' ? (node.attributes?.['placeholder'] ?? '').trim() : text;
  return text === '' || text === name ? name : `${name} text=${JSON.stringify(text)}`;
}

function intersects(node: ExecutorNode, viewport: { width: number; height: number }): boolean {
  const rect = node.rect;
  if (rect === undefined) return false;
  return rect.x < viewport.width && rect.y < viewport.height && rect.x + rect.width > 0 && rect.y + rect.height > 0;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

function fingerprint({ path, tree, viewport, keyboardVisible, pixels }: SpaceObservation): string {
  const parts: (string | Uint8Array)[] = [path ?? '', keyboardVisible === undefined ? 'unmeasured' : String(keyboardVisible)];
  if (pixels !== undefined) parts.push(pixels.data);
  const visit = (node: ExecutorNode): void => {
    parts.push(node.role ?? '', node.name ?? '', node.text ?? '', node.value ?? '', JSON.stringify(node.states ?? null), JSON.stringify(node.attributes ?? null), intersects(node, viewport) ? 'v' : '-');
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return fnv1a(parts);
}
