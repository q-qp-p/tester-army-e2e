import { appLocation, appNavigation } from '../cache/route.ts';
import { OBSERVED_NAME_LIMIT, OBSERVED_TEXT_LIMIT } from '../engine/contract.ts';
import type { Observation, SemanticNode, ViewportSize } from '../engine/surface.ts';
import { CLOCK_TIME } from '../internal/dates.ts';
import { sha256Hex } from '../internal/ids.ts';
import type { SecretLedger } from '../internal/redact.ts';
import { collapseText } from '../internal/text.ts';
import { sleep } from '../internal/time.ts';
import type { ExecutorNode, ExecutorObservation, ExecutorPixels } from './executor.ts';
import { sizeForModel } from './pixels.ts';
import { TestError } from '../internal/errors.ts';

const TRUNCATION_MARKER = '[observation truncated at the resolved observation byte limit]';
const ENGINE_TRUNCATION_MARKER = '[observation truncated: the engine stopped listing nodes at its limit]';
const UNAVAILABLE_TREE_MARKER = '[semantic capture unavailable: no nodes were read; previous node ids are no longer valid. Use the screenshot, never infer absence from this listing]';

export type AgentObservation = AgentObservationMetadata & (
  | {
      readonly kind: 'semantic';
      readonly nodes: ReadonlyMap<string, RedactedNode>;
      readonly parents: ReadonlyMap<string, string>;
      readonly tree: RedactedNode;
      readonly truncated: boolean;
      readonly keyboardVisible?: boolean | undefined;
      readonly pixels?: ExecutorPixels | undefined;
    }
  | {
      readonly kind: 'pixels';
      readonly pixels: ExecutorPixels;
    }
);

export type SemanticAgentObservation = Extract<AgentObservation, { kind: 'semantic' }>;

interface AgentObservationMetadata {
  readonly location?: string;
  readonly path?: string;
  readonly judgedLocation?: JudgedLocation;
  readonly tabs?: { readonly count: number; readonly active: number };
  readonly revision: string;
  readonly text: string;
  readonly bytes: number;
  readonly viewport: ViewportSize;
}

export function prepareObservation(
  observation: Observation,
  options: {
    redact: (text: string) => string;
    redactCut: (text: string) => string;
    maxBytes: number;
    pixelsAllowed?: boolean;
    appOrigin?: string | undefined;
  },
): AgentObservation {
  const location = observation.location === undefined ? undefined : options.redact(observation.location);
  const path = location === undefined ? undefined : observationPath(location);
  const metadata = {
    revision: observation.revision,
    ...(location === undefined ? {} : { location, judgedLocation: judgeLocation(location, options.appOrigin) }),
    ...(path === undefined ? {} : { path }),
    ...(observation.tabs === undefined ? {} : { tabs: { count: observation.tabs.count, active: observation.tabs.active + 1 } }),
    viewport: observation.viewport,
  };
  if (observation.kind === 'pixels') {
    if (options.pixelsAllowed !== true) {
      throw new TestError('UNSUPPORTED_CAPABILITY', 'semantic capture is unavailable and no permitted screenshot can replace it');
    }
    return {
      ...metadata,
      kind: 'pixels',
      text: UNAVAILABLE_TREE_MARKER,
      bytes: Buffer.byteLength(UNAVAILABLE_TREE_MARKER),
      pixels: observation.pixels,
    };
  }
  const pixels = options.pixelsAllowed === false ? undefined : observation.pixels;
  const tree = redactNode(observation.tree, options);
  const nodes = new Map<string, RedactedNode>();
  const parents = new Map<string, string>();
  indexNodes(tree, nodes, parents);

  const lines: string[] = [];
  const markerFor = (cutByBudget: boolean): string | undefined => {
    if (cutByBudget) return TRUNCATION_MARKER;
    return observation.truncated === true ? ENGINE_TRUNCATION_MARKER : undefined;
  };
  const markerBytes = Buffer.byteLength(markerFor(false) ?? TRUNCATION_MARKER) + 1;
  const budget = Math.max(0, options.maxBytes - markerBytes);
  let bytes = 0;
  let cutByBudget = false;

  const emit = (node: RedactedNode, depth: number): void => {
    if (cutByBudget) return;
    const line = formatNode(node, depth, options.appOrigin);
    const size = Buffer.byteLength(line) + 1;
    if (lines.length > 0 && bytes + size > budget) {
      cutByBudget = true;
      return;
    }
    bytes += size;
    lines.push(line);
    for (const child of node.children ?? []) emit(child, depth + 1);
  };
  emit(tree, 0);
  const marker = markerFor(cutByBudget);
  if (marker !== undefined) lines.push(marker);
  const truncated = marker !== undefined;

  const text = lines.join('\n');
  const textBytes = marker === undefined ? bytes - 1 : bytes + Buffer.byteLength(marker);
  return {
    ...metadata,
    kind: 'semantic',
    text,
    bytes: textBytes,
    nodes,
    parents,
    tree,
    truncated,
    ...(observation.keyboardVisible === undefined ? {} : { keyboardVisible: observation.keyboardVisible }),
    ...(pixels === undefined ? {} : { pixels }),
  };
}

export type NodeRedaction = Pick<SecretLedger, 'redact' | 'redactCut'>;

declare const REDACTED: unique symbol;

export interface RedactedNode extends Omit<SemanticNode, 'children'> {
  readonly [REDACTED]: true;
  readonly children?: readonly RedactedNode[];
}

type NodeField = Exclude<keyof SemanticNode, 'children'>;

type FieldRedaction<Field extends NodeField> = (
  value: NonNullable<SemanticNode[Field]>,
  node: SemanticNode,
  redaction: NodeRedaction,
) => SemanticNode[Field] | undefined;

const keep = <Value>(value: Value): Value => value;

const NODE_FIELDS: { readonly [Field in NodeField]-?: FieldRedaction<Field> } = {
  ref: keep,
  role: (role, _node, redaction) => redactText(role, redaction),
  name: (name, _node, redaction) => redactText(name, redaction, OBSERVED_NAME_LIMIT),
  text: (text, _node, redaction) => redactText(text, redaction, OBSERVED_TEXT_LIMIT),
  value: (value, node, redaction) => (node.states?.secure === true ? undefined : redactText(value, redaction, OBSERVED_TEXT_LIMIT)),
  selection: (selection, node, redaction) =>
    node.states?.secure === true || selectionMayHoldSecret(node, selection, redaction)
      ? undefined
      : redactText(selection, redaction, OBSERVED_TEXT_LIMIT),
  testId: (testId, _node, redaction) => redactText(testId, redaction),
  inputPurpose: keep,
  states: keep,
  level: keep,
  attributes: (attributes, _node, redaction) =>
    Object.fromEntries(Object.entries(attributes).map(([key, value]) => [redactText(key, redaction), redactText(value, redaction)])),
  rect: keep,
  origin: keep,
  selector: (selector, _node, redaction) => redactText(selector, redaction),
  framePath: (framePath, _node, redaction) => framePath.map((selector) => redactText(selector, redaction)),
  childrenOutOfView: keep,
};

export function redactNode(node: SemanticNode, redaction: NodeRedaction): RedactedNode {
  const redacted: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(node)) {
    if (field === 'children' || value === undefined || !Object.hasOwn(NODE_FIELDS, field)) continue;
    const redactValue = NODE_FIELDS[field as NodeField] as FieldRedaction<NodeField>;
    const result = redactValue(value as never, node, redaction);
    if (result !== undefined) redacted[field] = result;
  }
  if (node.children !== undefined) redacted['children'] = node.children.map((child) => redactNode(child, redaction));
  // oxlint-disable-next-line e2e/no-chained-type-assertions -- mints the phantom REDACTED brand once every field passed NODE_FIELDS
  return redacted as unknown as RedactedNode;
}

export function redactNodesAgain(
  nodes: ReadonlyMap<string, RedactedNode>,
  redaction: NodeRedaction,
): ReadonlyMap<string, RedactedNode> {
  const again = new Map<string, { children?: readonly RedactedNode[] } & RedactedNode>();
  for (const [id, { children: _children, ...fields }] of nodes) again.set(id, redactNode(fields, redaction));
  for (const [id, { children }] of nodes) {
    const node = again.get(id);
    if (node === undefined || children === undefined) continue;
    node.children = children.map((child) => again.get(child.ref.id)).filter((child) => child !== undefined);
  }
  return again;
}

function redactText(text: string, redaction: NodeRedaction, limit?: number): string {
  const pass = text.length === limit ? redaction.redactCut : redaction.redact;
  const redacted = pass(text);
  const collapsed = collapseText(redacted);
  if (collapsed === redacted) return redacted;
  const read = pass(collapsed);
  return read === collapsed ? redacted : read;
}

function selectionMayHoldSecret(node: SemanticNode, selection: string, redaction: NodeRedaction): boolean {
  const fields = [node.value, node.text].filter((text) => text !== undefined);
  const cut = (text: string): boolean => text.length === OBSERVED_TEXT_LIMIT;
  if (fields.some((text) => redactText(text, redaction, OBSERVED_TEXT_LIMIT) !== text)) return true;
  return fields.some(cut) && !fields.some((text) => text.includes(selection));
}

function observationPath(location: string): string {
  if (!URL.canParse(location)) return location;
  const url = new URL(location);
  return `${url.pathname}${url.search}${url.hash}`;
}

interface JudgedLocation {
  readonly text: string;
  readonly url: boolean;
}

function judgeLocation(location: string, appOrigin: string | undefined): JudgedLocation {
  if (!isHttpUrl(location)) return { text: boundHref(location), url: false };
  const url = new URL(location);
  url.username = '';
  url.password = '';
  return { text: boundHref(appLocation(url.href, appOrigin)), url: true };
}

export function judgmentShape(observation: AgentObservation, options: { readonly treeWithheld: boolean }): string | undefined {
  const shape = observationShape(observation);
  const location = observation.judgedLocation;
  if (options.treeWithheld || location === undefined) return shape;
  const where = location.url ? location.text : location.text.replaceAll(CLOCK_PATTERN, '<time>');
  return `${shape ?? ''}\n<location ${where}>`;
}

function isHttpUrl(location: string): boolean {
  if (!URL.canParse(location)) return false;
  const { protocol } = new URL(location);
  return protocol === 'http:' || protocol === 'https:';
}

export function observationDetail(observation: AgentObservation): { count?: number; bytes: number } {
  return { bytes: observation.bytes, ...(observation.kind === 'semantic' ? { count: observation.nodes.size } : {}) };
}

export async function pixelsForModel(
  observation: AgentObservation,
): Promise<{ readonly pixels: ExecutorPixels } | { readonly withheld: 'UNSUPPORTED_CAPABILITY' }> {
  if (observation.pixels === undefined) return { withheld: 'UNSUPPORTED_CAPABILITY' };
  return { pixels: await sizeForModel(observation.pixels) };
}

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'treeitem',
]);

export function interactiveNodeCount(observation: Pick<ExecutorObservation, 'text'>): number {
  let count = 0;
  for (const line of observation.text.split('\n')) {
    const role = /^\s*#\S+ (\S+)/.exec(line)?.[1];
    if (role !== undefined && INTERACTIVE_ROLES.has(role)) count += 1;
  }
  return count;
}

export function projectTree(node: RedactedNode, appOrigin?: string): ExecutorNode {
  const attributes =
    node.attributes === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(node.attributes).map(([key, value]) => [key, key === 'href' ? treeHref(value, appOrigin) : value]),
        );
  return {
    id: node.ref.id,
    ...(node.role === undefined ? {} : { role: node.role }),
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(node.value === undefined ? {} : { value: node.value }),
    ...(node.selection === undefined ? {} : { selection: node.selection }),
    ...(node.inputPurpose === undefined ? {} : { inputPurpose: node.inputPurpose }),
    ...(node.states === undefined ? {} : { states: node.states }),
    ...(attributes === undefined ? {} : { attributes }),
    ...(node.testId === undefined ? {} : { testId: node.testId }),
    ...(node.rect === undefined ? {} : { rect: node.rect }),
    ...(node.framePath === undefined ? {} : { framePath: node.framePath }),
    ...(node.childrenOutOfView === undefined ? {} : { childrenOutOfView: node.childrenOutOfView }),
    ...(node.children === undefined ? {} : { children: node.children.map((child) => projectTree(child, appOrigin)) }),
  };
}

const MAX_INDENT_DEPTH = 10;

const MAX_HREF_LENGTH = 256;

export function formatNode(node: RedactedNode, depth: number, appOrigin?: string): string {
  const description = describeNode(node, appOrigin);
  return `${' '.repeat(Math.min(depth, MAX_INDENT_DEPTH))}#${node.ref.id}${description === '' ? '' : ` ${description}`}`;
}

export function describeNode(node: RedactedNode, appOrigin?: string, ignoreStates: ReadonlySet<string> = new Set()): string {
  const parts: string[] = [];
  if (node.role !== undefined && node.role !== '') parts.push(node.role);
  if (node.name !== undefined && node.name !== '') parts.push(JSON.stringify(node.name));
  const text = node.text === undefined ? '' : collapseText(node.text);
  if (text !== '' && text !== node.name) parts.push(`text=${JSON.stringify(text)}`);
  if (node.testId !== undefined && node.testId !== '') parts.push(`testid=${JSON.stringify(node.testId)}`);
  const href = node.attributes?.['href'];
  if (href !== undefined && href !== '') parts.push(`href=${JSON.stringify(renderHref(href, appOrigin))}`);
  const placeholder = node.attributes?.['placeholder'];
  if (placeholder !== undefined && placeholder !== '' && (node.name ?? '') === '') {
    parts.push(`placeholder=${JSON.stringify(placeholder)}`);
  }
  if (node.states?.secure === true) {
    parts.push('value=<secure>');
  } else if (node.value !== undefined && node.value !== '') {
    parts.push(`value=${JSON.stringify(node.value)}`);
  }
  if (node.selection !== undefined && node.selection !== '') {
    parts.push(`selection=${JSON.stringify(node.selection)}`);
  }
  if (node.inputPurpose !== undefined && node.inputPurpose !== 'none') {
    parts.push(`purpose=${node.inputPurpose}`);
  }
  if (node.childrenOutOfView !== undefined && node.childrenOutOfView > 0) {
    parts.push(`(${node.childrenOutOfView} more out of view)`);
  }
  const states = Object.entries(node.states ?? {})
    .filter(([key, value]) => value === true && !ignoreStates.has(key))
    .map(([key]) => key);
  if (states.length > 0) parts.push(`[${states.join(' ')}]`);
  return parts.join(' ');
}

function renderHref(href: string, appOrigin: string | undefined): string {
  return boundHref(appNavigation(href, appOrigin));
}

function treeHref(href: string, appOrigin: string | undefined): string {
  const path = appNavigation(href, appOrigin);
  return appOrigin === undefined || path === href ? boundHref(href) : `${appOrigin}${boundHref(path)}`;
}

function boundHref(href: string): string {
  if (href.length <= MAX_HREF_LENGTH) return href;
  const end = /[\uD800-\uDBFF]/.test(href.charAt(MAX_HREF_LENGTH - 1)) ? MAX_HREF_LENGTH - 1 : MAX_HREF_LENGTH;
  return `${href.slice(0, end)}…`;
}

export function observationShape(observation: AgentObservation): string | undefined {
  if (observation.kind === 'pixels') return undefined;
  const text = observation.text
    .replaceAll(/(^|\n)(\s*)#\S+/g, '$1$2')
    .replaceAll(/ \[([^\]]*)\]/g, (_match, states: string) => {
      const stable = states.split(' ').filter((state) => state !== 'focused');
      return stable.length === 0 ? '' : ` [${stable.join(' ')}]`;
    })
    .replaceAll(CLOCK_PATTERN, CLOCK_MASK);
  const pixels = observation.pixels;
  return pixels === undefined ? text : `${text}\n<pixels ${sha256Hex(pixels.data)}>`;
}

const CLOCK_PATTERN = new RegExp(CLOCK_TIME.source, `${CLOCK_TIME.flags}g`);
const CLOCK_MASK = '<time>';

export function maskClocks(text: string): string {
  return text.replaceAll(CLOCK_PATTERN, CLOCK_MASK);
}

export function changeShape(observation: AgentObservation): string | undefined {
  if (observation.kind === 'pixels') return undefined;
  if (interactiveNodeCount(observation) > 0) return observationShape({ ...observation, pixels: undefined });
  return observationShape(observation);
}

export const SETTLE_POLL_MS = 75;

export interface SettleClock {
  remainingMs(): number;
  readonly signal: AbortSignal;
}

export type ConfirmsChange<T> = (previous: T, current: T, firstPair: boolean) => boolean;

export interface PendingChange<T> {
  readonly shape: string;
  readonly deadlineMs: number;
  readonly confirmsChange?: ConfirmsChange<T> | undefined;
}

export interface SettleOptions<T> {
  readonly changedFrom?: PendingChange<T> | undefined;
  readonly changeShapeOf?: ((value: T) => string | undefined) | undefined;
  readonly transitional?: ((value: T) => boolean) | undefined;
  readonly stableWaitMs: number;
  readonly settledWhen?: ((value: T) => boolean) | undefined;
  readonly pollMs?: number | undefined;
}

export async function settleObservation<T>(
  capture: () => Promise<T>,
  shapeOf: (value: T) => string | undefined,
  clock: SettleClock,
  options: SettleOptions<T>,
): Promise<T> {
  const pollMs = options.pollMs ?? SETTLE_POLL_MS;
  const transitional = options.transitional ?? (() => false);
  let value = await capture();
  let shape = shapeOf(value);
  if (shape === undefined) return value;
  let held = false;
  if (options.changedFrom !== undefined) {
    const changeShapeOf = options.changeShapeOf ?? shapeOf;
    let firstPair = true;
    while (
      (changeShapeOf(value) === options.changedFrom.shape || transitional(value)) &&
      Date.now() < options.changedFrom.deadlineMs &&
      clock.remainingMs() > pollMs
    ) {
      await sleep(pollMs, clock.signal);
      const previous = value;
      value = await capture();
      const next = shapeOf(value);
      if (next === undefined) return value;
      held = next === shape && !transitional(value);
      if (held && options.changedFrom.confirmsChange?.(previous, value, firstPair) === true) return value;
      firstPair = false;
      shape = next;
    }
  }
  if (held || options.settledWhen?.(value) === true) return value;
  const deadlineMs = Date.now() + options.stableWaitMs;
  while (Date.now() < deadlineMs && clock.remainingMs() > pollMs) {
    await sleep(pollMs, clock.signal);
    value = await capture();
    const next = shapeOf(value);
    if (next === undefined) return value;
    const stable = next === shape;
    shape = next;
    if (stable && (options.changedFrom === undefined || !transitional(value))) break;
  }
  return value;
}

export function isTransitionalObservation(observation: AgentObservation): boolean {
  return observation.kind === 'semantic' &&
    observation.pixels === undefined &&
    (observation.tree.role === 'document' || observation.tree.role === 'screen' || observation.tree.role === 'window') &&
    observation.nodes.size <= 1;
}

function indexNodes(
  node: RedactedNode,
  into: Map<string, RedactedNode>,
  parents: Map<string, string>,
): void {
  into.set(node.ref.id, node);
  for (const child of node.children ?? []) {
    parents.set(child.ref.id, node.ref.id);
    indexNodes(child, into, parents);
  }
}
