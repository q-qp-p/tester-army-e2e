import type { ParamTemplate } from '../cache/template.ts';
import type { ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { enclosingRow, firstLeafText, ownLabel, rowLabel, rowTitle, sectionHeading } from './container-label.ts';
import { redactNode, type RedactedNode } from './observation.ts';
import { normalizeReading } from './reading.ts';
import {
  isNodeAction,
  MAX_TRACE_DESCRIPTOR_CHARS,
  MAX_TRACE_SUMMARY_CHARS,
  targetLabel,
  type NodeActionName,
  type PointActionName,
  type PointPathActionName,
  type TraceTargetDescriptor,
  type TracePosition,
} from '../cache/trace.ts';
import { sanitizeText } from '../internal/errors.ts';
import type { KeyModifier } from '../engine/contract.ts';
import { bound, collapseText } from '../internal/text.ts';
import type { ActionDetails, ActionEvent, ScrollDirection, Secret } from '../types.ts';

export const DISMISS_KEYBOARD_SUMMARY = 'dismiss the keyboard';

type TextFill = { readonly kind: 'literal'; readonly value: string } | ({ readonly kind: 'param' } & ParamTemplate);
export type FillSource = TextFill | { readonly kind: 'secret'; readonly secret: Secret };

export type RecordableAction =
  | ({ readonly name: NodeActionName; readonly node: RedactedNode; readonly modifiers?: readonly KeyModifier[] } & Placement)
  | ({ readonly name: 'type'; readonly node: RedactedNode; readonly source: TextFill } & Placement)
  | ({ readonly name: 'typeSecret'; readonly node: RedactedNode; readonly secret: string } & Placement)
  | ({ readonly name: 'press'; readonly node: RedactedNode; readonly key: string } & Placement)
  | ({ readonly name: 'select'; readonly node: RedactedNode; readonly value: string } & Placement)
  | ({ readonly name: 'check'; readonly node: RedactedNode; readonly checked: boolean } & Placement)
  | ({ readonly name: 'upload'; readonly node: RedactedNode; readonly paths: readonly string[] } & Placement)
  | ({
      readonly name: 'drag';
      readonly node: RedactedNode;
      readonly destination: { readonly node: RedactedNode } & Placement;
    } & Placement)
  | ({
      readonly name: 'scroll';
      readonly direction: ScrollDirection;
      readonly node?: RedactedNode;
      readonly spans?: number;
    } & Placement)
  | ({
      readonly name: 'scrollUntil';
      readonly text: string;
      readonly direction: ScrollDirection;
      readonly node?: RedactedNode;
      readonly spans?: number;
      readonly screens: number;
    } & Placement)
  | { readonly name: 'navigate'; readonly url: string }
  | { readonly name: 'back' }
  | { readonly name: 'resize'; readonly size: ViewportSize }
  | { readonly name: 'switchTab'; readonly tab: number }
  | { readonly name: 'closeTab'; readonly tab: number }
  | { readonly name: 'typeText'; readonly value: string; readonly replace: boolean }
  | { readonly name: 'pressKey'; readonly key: string }
  | { readonly name: 'dismissKeyboard' }
  | ({ readonly name: PointActionName; readonly viewport: ViewportSize } & PlacedPoint)
  | { readonly name: PointPathActionName; readonly from: PlacedPoint; readonly to: PlacedPoint; readonly viewport: ViewportSize };

export interface Placement {
  readonly idScope?: Pick<TraceTargetDescriptor, 'within' | 'withinTestId'> | 'ambiguous';
  readonly within?: string;
  readonly position?: TracePosition;
  readonly twinsWithoutTestId?: true;
  readonly countedOnEarlierLook?: true;
}

export interface PlacedPoint extends Placement {
  readonly point: ViewportPoint;
  readonly under?: RedactedNode;
}


const CONTAINER_ROLES: ReadonlySet<string> = new Set(['row', 'listitem', 'article', 'group', 'region', 'dialog', 'alert', 'alertdialog', 'tabpanel']);

export function containerKey(
  id: string,
  nodes: ReadonlyMap<string, RedactedNode>,
  parents: ReadonlyMap<string, string>,
): string | undefined {
  const node = nodes.get(id);
  const own = node === undefined ? '' : normalizeReading(node.name ?? node.text ?? '');
  const record = enclosingRow(id, nodes, parents);
  const groups: string[] = [];
  let came = id;
  let cursor = parents.get(id);
  while (cursor !== undefined) {
    const container = nodes.get(cursor);
    if (record && container?.role === 'group') {
      const group = ownLabel(container);
      if (group) groups.push(group);
    }
    if (container !== undefined && (!record || container === record) && CONTAINER_ROLES.has(container.role ?? '')) {
      const row = container.role === 'row' || container.role === 'listitem' || container.role === 'article';
      const title = row ? rowTitle(container) : firstLeafText(container, container.role === 'dialog');
      const leaf = namedAfterTwinOf(container, nodes.get(came)) ? undefined : title;
      const alert = container.role === 'alert' || container.role === 'alertdialog';
      const label = ownLabel(container);
      if (row) {
        if (!groups.length && leaf && normalizeReading(leaf) === own) return undefined;
        return rowLabel(container, id, leaf, groups);
      }
      const section = container.role === 'region' || container.role === 'group';
      if (section) {
        const heading = sectionHeading(container) ?? (label && firstLeafText(container, true, id));
        if (heading) return collapseText(label && label !== heading ? JSON.stringify([label, heading]) : heading);
      }
      const key = alert || (section && label) ? label : leaf ?? label;
      const clean = key === undefined ? '' : collapseText(key);
      return clean === '' || normalizeReading(clean) === own ? undefined : clean;
    }
    came = cursor;
    cursor = parents.get(cursor);
  }
  return undefined;
}

function namedAfterTwinOf(container: RedactedNode, branch: RedactedNode | undefined): boolean {
  if (branch === undefined || !CONTAINER_ROLES.has(branch.role ?? '')) return false;
  for (const child of container.children ?? []) {
    const own = (child.children?.length ?? 0) === 0 ? (child.text ?? child.name ?? '').trim() : '';
    if (own === '' && firstLeafText(child) === undefined) continue;
    return child.ref.id !== branch.ref.id && child.role === branch.role;
  }
  return false;
}

export function parentsOf(nodes: ReadonlyMap<string, RedactedNode>): ReadonlyMap<string, string> {
  const parents = new Map<string, string>();
  for (const node of nodes.values()) {
    for (const child of node.children ?? []) parents.set(child.ref.id, node.ref.id);
  }
  return parents;
}

export interface DescribedAction {
  readonly target: TraceTargetDescriptor | undefined;
  readonly summary: string;
  readonly destination?: TraceTargetDescriptor;
  readonly unsafeTarget?: true;
}

const NODE_ACTION_PROSE: Readonly<Record<NodeActionName, (where: string) => string>> = {
  tap: (where) => `tap ${where}`,
  doubleTap: (where) => `double-tap ${where}`,
  longPress: (where) => `long-press ${where}`,
  secondaryTap: (where) => `secondary-tap ${where}`,
  hover: (where) => `hover over ${where}`,
  scrollTo: (where) => `scroll ${where} into view`,
};

const POINT_ACTION_PROSE: Readonly<Record<PointActionName, string>> = { tapAt: 'tap', hoverAt: 'hover over' };

type ActionEventFields = Pick<ActionEvent, 'index' | 'summary' | 'source'>;

const DETAILED_EVENTS: {
  readonly [A in keyof ActionDetails]: (
    action: RecordableAction & { readonly name: A },
    fields: ActionEventFields,
  ) => Extract<ActionEvent, { readonly action: A }>;
} = {
  tapAt: (action, fields) => ({ ...fields, action: action.name, point: { ...action.point } }),
  hoverAt: (action, fields) => ({ ...fields, action: action.name, point: { ...action.point } }),
  dragAt: (action, fields) => ({ ...fields, action: action.name, from: { ...action.from.point }, to: { ...action.to.point } }),
  swipeAt: (action, fields) => ({ ...fields, action: action.name, from: { ...action.from.point }, to: { ...action.to.point } }),
};

function isDetailed(action: RecordableAction): action is RecordableAction & { readonly name: keyof ActionDetails } {
  return Object.hasOwn(DETAILED_EVENTS, action.name);
}

function detailedEvent<A extends keyof ActionDetails>(
  name: A,
  action: RecordableAction & { readonly name: A },
  fields: ActionEventFields,
): ActionEvent {
  return DETAILED_EVENTS[name](action, fields);
}

export function actionEvent(action: RecordableAction, fields: ActionEventFields): ActionEvent {
  return isDetailed(action) ? detailedEvent(action.name, action, fields) : { ...fields, action: action.name };
}

type ActionEnd = PlacedPoint | (Placement & { readonly node?: RedactedNode });

function actionEnds(action: RecordableAction): { target?: ActionEnd; destination?: ActionEnd } {
  if (action.name === 'drag') return { target: action, destination: action.destination };
  if ('from' in action) return { target: action.from, destination: action.to };
  if ('node' in action || 'point' in action) return { target: action };
  return {};
}

export function describeAction(action: RecordableAction, redact: (text: string) => string): DescribedAction {
  const { target: targetPlace, destination: destinationPlace } = actionEnds(action);
  const target = describePlaced(targetPlace, redact);
  const destination = describePlaced(destinationPlace, redact);
  const recorded = recordingTarget(target, targetPlace?.idScope, redact);
  const drop = recordingTarget(destination, destinationPlace?.idScope, redact);
  const unsafeTarget = [targetPlace, destinationPlace].some((place) => {
    if (place?.idScope === 'ambiguous') return true;
    const parent = place?.idScope?.withinTestId;
    if (parent !== undefined && redact(parent) !== parent) return true;
    return place?.within !== undefined && redact(place.within) !== place.within;
  }) || [recorded, drop].some((end) => end?.within !== undefined && end.within.length > MAX_TRACE_DESCRIPTOR_CHARS);
  const where = describeForSummary(target);
  const safe = (value: string) => quote(redact(sanitizeText(value)));
  const prose = (() => {
    if (isNodeAction(action)) {
      const said = NODE_ACTION_PROSE[action.name](where);
      const held = 'modifiers' in action ? action.modifiers : undefined;
      return held === undefined || held.length === 0 ? said : `${said} with ${held.join('+')} held`;
    }
    switch (action.name) {
      case 'type':
        return action.source.kind === 'literal'
          ? `type ${safe(action.source.value)} into ${where}`
          : `type param ${safe(action.source.pointer)} into ${where}`;
      case 'typeSecret':
        return `fill secret ${quote(action.secret)} into ${where}`;
      case 'press':
        return `press ${safe(action.key)} on ${where}`;
      case 'select':
        return `select ${safe(action.value)} in ${where}`;
      case 'check':
        return `${action.checked ? 'check' : 'uncheck'} ${where}`;
      case 'upload':
        return `upload ${action.paths.map(safe).join(', ')} to ${where}`;
      case 'drag':
        return `drag ${where} to ${describeForSummary(destination)}`;
      case 'scroll':
        return target === undefined ? `scroll ${action.direction}` : `scroll ${action.direction} on ${where}`;
      case 'scrollUntil': {
        const pages = action.screens === 0 ? 'already there' : `${String(action.screens)} ${action.screens === 1 ? 'screen' : 'screens'}`;
        return target === undefined
          ? `scroll ${action.direction} until ${safe(action.text)} shows (${pages})`
          : `scroll ${action.direction} on ${where} until ${safe(action.text)} shows (${pages})`;
      }
      case 'navigate':
        return `navigate to ${safe(action.url)}`;
      case 'back':
        return 'navigate back';
      case 'resize':
        return `resize the viewport to ${String(action.size.width)}x${String(action.size.height)}`;
      case 'switchTab':
        return `switch to tab ${String(action.tab + 1)}`;
      case 'closeTab':
        return `close tab ${String(action.tab + 1)}`;
      case 'typeText':
        return `type ${safe(action.value)} into the focused field${action.replace ? ', replacing its value' : ''}`;
      case 'pressKey':
        return `press ${safe(action.key)} on the focused field`;
      case 'dismissKeyboard':
        return DISMISS_KEYBOARD_SUMMARY;
      case 'tapAt':
      case 'hoverAt': {
        const at = `${POINT_ACTION_PROSE[action.name]} the point (${String(action.point.x)}, ${String(action.point.y)})`;
        return target === undefined ? at : `${at} on ${where}`;
      }
      case 'dragAt':
      case 'swipeAt': {
        const { point: start } = action.from;
        const { point: end } = action.to;
        const from = `${action.name === 'dragAt' ? 'drag' : 'swipe'} from the point (${String(start.x)}, ${String(start.y)})${target === undefined ? '' : ` on ${where}`}`;
        const to = `the point (${String(end.x)}, ${String(end.y)})${destination === undefined ? '' : ` on ${describeForSummary(destination)}`}`;
        return `${from} to ${to}`;
      }
    }
  })();
  return {
    target: recorded,
    summary: bound(prose, MAX_TRACE_SUMMARY_CHARS),
    ...(drop === undefined ? {} : { destination: drop }),
    ...(unsafeTarget ? { unsafeTarget } : {}),
  };
}

export function recordingTarget(
  target: TraceTargetDescriptor | undefined,
  scope: Placement['idScope'],
  redact: (text: string) => string,
): TraceTargetDescriptor | undefined {
  if (scope === undefined || scope === 'ambiguous' || !target || target.testId?.includes('<secret:')) return target;
  const { role, testId, placeholder, inputPurpose, within } = target;
  const actionLabel = target.name ?? target.text;
  return {
    ...(actionLabel === undefined ? {} : { actionLabel }),
    ...(role === undefined ? {} : { role }),
    ...(testId === undefined ? {} : { testId }),
    ...(placeholder === undefined ? {} : { placeholder }),
    ...(inputPurpose === undefined ? {} : { inputPurpose }),
    ...(scope.within === undefined || within === undefined ? {} : { within }),
    ...(scope.withinTestId === undefined ? {} : { withinTestId: redact(scope.withinTestId) }),
  };
}

function describePlaced(placement: ActionEnd | undefined, redact: (text: string) => string): TraceTargetDescriptor | undefined {
  if (placement === undefined) return undefined;
  const node = 'point' in placement ? placement.under : placement.node;
  if (node === undefined) return undefined;
  const { children: _children, ...fields } = node;
  const described = describeTarget(redactNode(fields, redact));
  if (described === undefined) return undefined;
  return {
    ...described,
    ...(placement.within === undefined ? {} : { within: redact(placement.within) }),
    ...(placement.position === undefined ? {} : { position: placement.position }),
    ...(placement.twinsWithoutTestId === undefined ? {} : { twinsWithoutTestId: placement.twinsWithoutTestId }),
    ...(placement.countedOnEarlierLook === undefined ? {} : { countedOnEarlierLook: placement.countedOnEarlierLook }),
  };
}

export function describeTarget(node: RedactedNode): TraceTargetDescriptor | undefined {
  const field = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const collapsed = collapseText(value);
    return collapsed === '' ? undefined : bound(collapsed, MAX_TRACE_DESCRIPTOR_CHARS);
  };
  const role = field(node.role);
  const name = field(node.name);
  const text = field(node.text);
  const testId = field(node.testId);
  const placeholder = field(node.attributes?.['placeholder']);
  const selector = node.selector === undefined ? undefined : bound(node.selector, MAX_TRACE_DESCRIPTOR_CHARS);
  const inputPurpose =
    node.inputPurpose === undefined || node.inputPurpose === 'none' ? undefined : node.inputPurpose;
  const descriptor: TraceTargetDescriptor = {
    ...(role === undefined ? {} : { role }),
    ...(name === undefined ? {} : { name }),
    ...(text === undefined || text === name ? {} : { text }),
    ...(testId === undefined ? {} : { testId }),
    ...(placeholder === undefined ? {} : { placeholder }),
    ...(selector === undefined ? {} : { selector }),
    ...(inputPurpose === undefined ? {} : { inputPurpose }),
  };
  return Object.keys(descriptor).length === 0 ? undefined : descriptor;
}

function describeForSummary(target: TraceTargetDescriptor | undefined): string {
  const where = target === undefined ? 'the screen' : targetLabel(target);
  const placed = target?.within === undefined ? where : `${where} in ${JSON.stringify(bound(target.within, 40))}`;
  return target?.position === undefined
    ? placed
    : `${placed} (${target.position.index + 1} of ${target.position.of})`;
}

function quote(value: string): string {
  return JSON.stringify(bound(value, 40));
}
