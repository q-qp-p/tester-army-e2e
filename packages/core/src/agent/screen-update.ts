import type { ToolResultPart } from 'ai';
import type { ExecutorObservation, ExecutorPixels } from './executor.ts';
import { sha256Hex } from '../internal/ids.ts';
import { interactiveNodeCount } from './observation.ts';
import { foldListing } from './screen-fold.ts';
import type { VisionDegradation } from '../run/steps.ts';

const MAX_DIFF_LINES = 60;

const MAX_DIFF_SHARE = 0.5;

export const FULL_SCREEN_PATTERN = /Current screen \(revision /;

interface ShownScreen {
  readonly revision: string;
  readonly order: readonly string[];
  readonly byId: ReadonlyMap<string, string>;
  readonly nodes: number;
  readonly truncated: boolean;
  readonly keyboard: boolean;
  readonly tabs: ExecutorObservation['tabs'];
  readonly path: string | undefined;
}

const KEYBOARD_LINE = /^#\S+ keyboard\b/;

const KEYBOARD_CLOSED_NOTE =
  'The on-screen keyboard closed with this action. On a touch screen a tap made while the keyboard is up can be spent on closing it: if the control you acted on shows no effect above, act on it again now that the keyboard is down.';

export interface ScreenUpdateOptions {
  readonly lead?: string | undefined;
  readonly expectChange?: boolean | undefined;
  readonly keyboardNote?: boolean | undefined;
}

export interface ShownScreenshot {
  readonly pixels: ExecutorPixels;
  readonly viewport: ExecutorObservation['viewport'];
}

/**
 * A rendered screen: text alone, or text with the screenshot the model
 * receives alongside it. The image rides the tool result (or the opening
 * prompt) itself, so the model sees what its action did rather than a
 * description of it.
 */
export type ScreenOutput = string | { readonly text: string; readonly pixels: ExecutorPixels };

export function isScreenOutput(value: unknown): value is Exclude<ScreenOutput, string> {
  return typeof value === 'object' && value !== null && 'text' in value && 'pixels' in value;
}

export function toolResultTexts(output: ToolResultPart['output']): string[] {
  if (output.type === 'text' || output.type === 'error-text') return [output.value];
  if (output.type !== 'content') return [];
  return output.value.flatMap((item) => (item.type === 'text' ? [item.text] : []));
}

const CHANGED_SUBSTANTIALLY = 'The screen changed substantially since revision ';
const CHANGES_SINCE = 'Screen changes since revision ';
const NOTHING_LISTED_CHANGED = 'no listed node changed';
const TRUNCATED_ASSURANCE = 'The screen listing is truncated: nodes past the cut are not listed and none is reported removed; every listed node keeps the id you have.';
const TAB_OPENED = 'The app opened ';
const TABS_CLOSED = 'The other tab';
const TAB_SHOWN = 'The screen shows tab ';
const LOCATION_CHANGED = 'The location changed to ';
const CURRENT_SCREEN = 'Current screen (';
const NO_TREE = 'semantic capture unavailable';

const REFS = /\b(?:revision|observation) [\w-]+|#(?=\D)[\w-]+/g;

export function withoutRefs(text: string): string {
  return text.replace(REFS, '');
}

export function reportsScreenChange(text: string): boolean {
  const headline = text.split('\n').find((line) => line.trim() !== '' && line.trim() !== 'Observed.') ?? '';
  if ([CHANGED_SUBSTANTIALLY, TAB_OPENED, TABS_CLOSED, TAB_SHOWN, LOCATION_CHANGED].some((lead) => headline.startsWith(lead))) return true;
  if (headline.startsWith(CURRENT_SCREEN)) return !headline.endsWith(`, ${NO_TREE}):`);
  return headline.startsWith(CHANGES_SINCE) && !headline.endsWith(`): ${NOTHING_LISTED_CHANGED}. ${TRUNCATED_ASSURANCE}`);
}

export interface ScreenPresenterOptions {
  readonly fold?: { readonly more: string } | undefined;
}

const MAX_EARLIER_SCREENS = 7;

export class ScreenPresenter {
  private readonly fold: ScreenPresenterOptions['fold'];
  private shown: ShownScreen | undefined;
  private readonly earlier: ShownScreen[] = [];
  private screenshot: ShownScreenshot | undefined;
  private screenshotDigest: string | undefined;
  private pixelsDenied = false;
  private seen: { readonly tabs: ExecutorObservation['tabs']; readonly path: string | undefined } | undefined;

  constructor(options: ScreenPresenterOptions = {}) {
    this.fold = options.fold;
  }

  get showingPixels(): boolean {
    return this.screenshot !== undefined;
  }

  get latestScreenshot(): ShownScreenshot | undefined {
    return this.screenshot;
  }

  listedLine(id: string): string | undefined {
    const key = id.replace(/^#/, '');
    const current = this.shown?.byId.get(key);
    if (current !== undefined) return current;
    for (let index = this.earlier.length - 1; index >= 0; index -= 1) {
      const line = this.earlier[index]?.byId.get(key);
      if (line !== undefined) return line;
    }
    return undefined;
  }

  private setShown(next: ShownScreen | undefined): void {
    if (this.shown !== undefined) {
      this.earlier.push(this.shown);
      if (this.earlier.length > MAX_EARLIER_SCREENS) this.earlier.shift();
    }
    this.shown = next;
  }

  private movedSinceSeen(observation: ExecutorObservation): string {
    if (this.seen === undefined) return '';
    const tabs = tabNote(this.seen.tabs, observation.tabs);
    const moved = tabs?.moved !== true && this.newLocation(observation.path);
    return `${tabs === undefined ? '' : `${tabs.note} `}${moved ? `${LOCATION_CHANGED}${observation.path ?? 'none'}. ` : ''}`;
  }

  private newLocation(path: string | undefined): boolean {
    return path !== undefined && this.seen?.path !== undefined && path !== this.seen.path;
  }

  private hold(observation: ExecutorObservation): void {
    this.setShown(observation.treeUnavailable === true ? undefined : indexScreen(observation));
    this.seen = { tabs: observation.tabs, path: observation.path ?? this.seen?.path };
  }

  initial(observation: ExecutorObservation): string {
    this.hold(observation);
    return this.full(observation);
  }

  unlisted(observation: ExecutorObservation): string {
    this.hold(observation);
    return describeScreen(observation);
  }

  private full(observation: ExecutorObservation): string {
    const whole = `${CURRENT_SCREEN}${describeScreen(observation)}):\n${observation.text}`;
    if (this.fold === undefined || observation.treeUnavailable === true) return whole;
    const folded = foldListing(observation.text);
    if (folded.shown === folded.total) return whole;
    const shown = `${CURRENT_SCREEN}${describeScreen(observation)}, ${String(folded.shown)} shown):\n${folded.text}\n${this.fold.more}`;
    return folded.overLimit || shown.length < whole.length ? shown : whole;
  }

  update(observation: ExecutorObservation, options: ScreenUpdateOptions = {}): string {
    return this.render(observation, options, 'none');
  }

  private render(observation: ExecutorObservation, options: ScreenUpdateOptions, pixels: PixelEvidence): string {
    let lead = options.lead === undefined ? '' : `${options.lead}\n\n`;
    if (observation.treeUnavailable === true) {
      return `${lead}${this.movedSinceSeen(observation)}${this.initial(observation)}`;
    }
    const previous = this.shown;
    const next = indexScreen(observation);
    if (previous === undefined) {
      const notes = this.movedSinceSeen(observation);
      this.setShown(next);
      this.seen = { tabs: next.tabs, path: next.path ?? this.seen?.path };
      return `${lead}${notes}${this.full(observation)}`;
    }
    this.setShown(next);
    const located = this.newLocation(next.path);
    this.seen = { tabs: next.tabs, path: next.path ?? this.seen?.path };
    const closed = options.keyboardNote === false || options.lead === undefined ? '' : keyboardClosedNote(previous, next);
    const tabs = tabNote(previous.tabs, next.tabs);
    if (tabs?.moved === true) return `${lead}${tabs.note} ${this.full(observation)}${closed}`;
    const diff = diffScreens(previous, next);
    const changes = diff.length;
    const moved = changes === 0 && located;
    const expectChange = options.expectChange === true && tabs === undefined && !moved;
    if (tabs !== undefined) lead = `${lead}${tabs.note} `;
    if (moved) lead = `${lead}${LOCATION_CHANGED}${next.path ?? 'none'}. `;
    if (changes === 0 && !observation.truncated) {
      return `${lead}${renderUnchanged(previous.revision, observation, expectChange, pixels)}${closed}`;
    }
    if (changes >= MAX_DIFF_LINES || changes > MAX_DIFF_SHARE * next.order.length) {
      return `${lead}${CHANGED_SUBSTANTIALLY}${previous.revision}. ${this.full(observation)}${closed}`;
    }
    const assurance = observation.truncated
      ? TRUNCATED_ASSURANCE
      : 'Every node not listed as removed is still on screen under the id you have.';
    return [
      `${lead}${CHANGES_SINCE}${previous.revision} (now revision ${observation.revision}${describeLocation(observation)}, ${String(next.nodes)} nodes): ${describeCounts(diff)}. ${assurance}`,
      ...diff,
    ].join('\n') + closed;
  }

  open(observation: ExecutorObservation): ScreenOutput {
    this.attach(observation);
    return this.withScreenshot(observation, this.initial(observation));
  }

  present(observation: ExecutorObservation, options: ScreenUpdateOptions = {}): ScreenOutput {
    const compared = this.attach(observation);
    const pixels = compared === 'none' && this.pixelsDenied ? 'unavailable' : compared;
    const text = this.render(
      observation,
      {
        ...options,
        expectChange: this.showingPixels && interactiveNodeCount(observation) === 0 ? false : options.expectChange,
      },
      pixels,
    );
    return this.withScreenshot(observation, text);
  }

  private attach(observation: ExecutorObservation): PixelEvidence {
    if (observation.pixelsWithheld === 'UNSUPPORTED_CAPABILITY') this.pixelsDenied = true;
    if (observation.pixels === undefined) return 'none';
    const digest = sha256Hex(observation.pixels.data);
    const previous = this.screenshotDigest;
    this.screenshot = { pixels: observation.pixels, viewport: observation.viewport };
    this.screenshotDigest = digest;
    if (previous === undefined) return 'none';
    return digest === previous ? 'unchanged' : 'changed';
  }

  private withScreenshot(observation: ExecutorObservation, text: string): ScreenOutput {
    const { pixels } = observation;
    if (pixels !== undefined) return { text: `${text}\n\n${screenshotNote(pixels)}`, pixels };
    if (observation.pixelsWithheld === undefined) return text;
    return `${text}\n\nNo screenshot: ${withheldAdvice(observation.pixelsWithheld)}`;
  }
}

function screenshotNote(pixels: Pick<ExecutorPixels, 'width' | 'height' | 'scale'>): string {
  return `Screenshot attached: ${String(pixels.width)} by ${String(pixels.height)} pixels${
    pixels.scale === 1 ? '' : ` (${String(pixels.scale)} per CSS pixel)`
  }. Point coordinates (tap_at and the other _at verbs) are pixels of this image: x from the left edge, y from the top edge.`;
}

function withheldAdvice(code: VisionDegradation): string {
  switch (code) {
    case 'MASKING_UNPROVEN':
      return 'the engine could not prove every secure field on screen masked (MASKING_UNPROVEN). Work from the tree and tap listed nodes by id.';
    case 'UNSUPPORTED_CAPABILITY':
      return 'this engine captures no pixels (UNSUPPORTED_CAPABILITY). Work from the tree and tap listed nodes by id.';
  }
}

function describeCounts(diff: readonly string[]): string {
  const count = (kind: string): number => diff.filter((line) => line.startsWith(`${kind} `)).length;
  const counts = (['added', 'changed', 'removed'] as const)
    .map((kind) => [count(kind), kind] as const)
    .filter(([n]) => n > 0)
    .map(([n, kind]) => `${String(n)} ${kind}`)
    .join(', ');
  return counts === '' ? NOTHING_LISTED_CHANGED : counts;
}

function describeScreen(observation: ExecutorObservation): string {
  const listed = observation.treeUnavailable === true ? NO_TREE : `${String(indexScreen(observation).nodes)} nodes`;
  return `revision ${observation.revision}${describeLocation(observation)}, ${listed}`;
}

type PixelEvidence = 'changed' | 'unchanged' | 'none' | 'unavailable';

const SCREEN_DID_NOT_CHANGE = 'The screen did not change within the wait after this action';
const NO_LISTED_NODE_CHANGED = 'No listed node changed within the wait after this action';

function renderUnchanged(since: string, observation: ExecutorObservation, expectedChange: boolean, pixels: PixelEvidence): string {
  const looked = `re-observed as revision ${observation.revision}${describeLocation(observation)}`;
  if (pixels === 'changed') {
    return `Since revision ${since} (${looked}): listed nodes unchanged; the screenshot changed. Read the effect off the image (a focus ring alone is no effect); the ids you have stay valid.`;
  }
  if (!expectedChange) return `Screen unchanged since revision ${since} (${looked}); the ids you have stay valid.`;
  switch (pixels) {
    case 'unchanged':
      return `${SCREEN_DID_NOT_CHANGE} (${looked}); the ids you have stay valid. If a change was expected and the control commits something (a save, a submit), it may still have gone through: check before you commit again by any route. Otherwise, if a change was expected, the control had no visible effect here: look for another way rather than repeating it.`;
    case 'unavailable':
      return `${NO_LISTED_NODE_CHANGED} (${looked}); the ids you have stay valid. No screenshot can be taken in this step, so the listing is the only evidence. If a change was expected and the control commits something (a save, a submit), it may still have gone through: check before you commit again by any route. Otherwise, if a change was expected, look for another way rather than repeating it.`;
    case 'none':
      return `${NO_LISTED_NODE_CHANGED} (${looked}); the ids you have stay valid. The listing shows only what the tree describes: a drawn change needs a screenshot to see.`;
  }
}

export function reportsNoEffect(text: string): boolean {
  return text.split('\n\n').some((paragraph) =>
    paragraph.startsWith(`${SCREEN_DID_NOT_CHANGE} (`) || paragraph.startsWith(`${NO_LISTED_NODE_CHANGED} (`));
}

function keyboardClosedNote(previous: ShownScreen, next: ShownScreen): string {
  if (!previous.keyboard || next.keyboard || next.truncated) return '';
  return `\n\n${KEYBOARD_CLOSED_NOTE}`;
}

function describeLocation(observation: ExecutorObservation): string {
  const path = observation.path === undefined ? '' : `, path ${observation.path.replace(/[\r\n]+/g, ' ')}`;
  const tabs = observation.tabs === undefined ? '' : `, tab ${String(observation.tabs.active)} of ${String(observation.tabs.count)}`;
  return `${path}${tabs}`;
}

function tabNote(previous: ShownScreen['tabs'], next: ShownScreen['tabs']): { readonly note: string; readonly moved: boolean } | undefined {
  const before = previous ?? { count: 1, active: 1 };
  const after = next ?? { count: 1, active: 1 };
  if (before.count === after.count && before.active === after.active) return undefined;
  if (after.count > before.count && after.active === before.active) {
    const added = after.count - before.count;
    const total = String(after.count);
    const opened = added === 1
      ? `a new tab (tab ${total} of ${total})`
      : `${String(added)} new tabs (tabs ${String(before.count + 1)} to ${total} of ${total})`;
    return { note: `${TAB_OPENED}${opened}. The screen still shows tab ${String(after.active)}; use switch_tab to see ${added === 1 ? 'it' : 'one'}.`, moved: false };
  }
  if (next === undefined) return { note: `${TABS_CLOSED}${before.count > 2 ? 's' : ''} closed; the screen shows the one tab still open.`, moved: true };
  return { note: `${TAB_SHOWN}${String(after.active)} of ${String(after.count)} now.`, moved: true };
}

function lineId(line: string): string | undefined {
  return /^\s*#(\S+)/.exec(line)?.[1];
}

function withoutFocus(line: string): string {
  return line.replace(/ \[([^\]]*)\]$/, (_match, states: string) => {
    const kept = states.split(' ').filter((state) => state !== 'focused');
    return kept.length === 0 ? '' : ` [${kept.join(' ')}]`;
  });
}

function indexScreen(observation: ExecutorObservation): ShownScreen {
  const order: string[] = [];
  const byId = new Map<string, string>();
  for (const raw of observation.text.split('\n')) {
    const id = lineId(raw);
    if (id === undefined) continue;
    const line = withoutFocus(raw).trimStart();
    order.push(line);
    byId.set(id, line);
  }
  return {
    revision: observation.revision,
    order,
    byId,
    nodes: byId.size,
    truncated: observation.truncated,
    keyboard: order.some((line) => KEYBOARD_LINE.test(line)),
    tabs: observation.tabs,
    path: observation.path,
  };
}

function diffScreens(previous: ShownScreen, next: ShownScreen): string[] {
  const lines: string[] = [];
  for (const line of next.order) {
    const id = lineId(line);
    if (id === undefined) continue;
    const before = previous.byId.get(id);
    if (before === undefined) {
      lines.push(`added ${line}`);
    } else if (before !== line) {
      lines.push(`changed ${line} (was: ${before})`);
    }
  }
  if (next.truncated) return lines;
  for (const line of previous.order) {
    const id = lineId(line);
    if (id !== undefined && !next.byId.has(id)) lines.push(`removed ${line}`);
  }
  return lines;
}
