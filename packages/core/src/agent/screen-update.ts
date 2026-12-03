/**
 * What the built-in agent tells the model about the screen, and how much.
 *
 * The first look at a screen goes out whole, unless the reader asks for
 * listings itself (`unlisted`). Every look after it is compared with that
 * screen and rendered as the difference:
 * the lines that appeared, the lines that changed, the lines that went away.
 * Node ids are stable for as long as an element exists, so a line the model
 * saw earlier still names the same element, and a diff is a complete update
 * rather than a hint. A screen that changed mostly goes out whole again.
 * A presenter made with `fold` shows a whole screen folded (`screen-fold.ts`)
 * for a reader that reads what folding leaves out in code; the diffs still
 * compare every node.
 *
 * A screen may carry its pixels too. The presenter is where a screenshot
 * joins the text: it notes the image's size and coordinate space under the
 * screen, remembers that the model now holds pixels (from then on the step is
 * in pixel mode, and an unchanged tree under a screenshot that moved is
 * reported as that rather than as a failed action), and explains once why
 * pixels the step asked for were withheld. The transcript-side
 * elision of superseded screens and screenshots lives in
 * `transcript-compaction.ts`.
 */

import type { ToolResultPart } from 'ai';
import type { ExecutorObservation, ExecutorPixels } from './executor.ts';
import { interactiveNodeCount, pixelDigest } from './observation.ts';
import { foldListing } from './screen-fold.ts';
import type { VisionDegradation } from '../run/steps.ts';

/** A diff past this many lines goes out as the full screen instead. */
const MAX_DIFF_LINES = 60;

/** A diff touching more than this share of the new screen goes out whole. */
const MAX_DIFF_SHARE = 0.5;

/** Every full screen is introduced by this phrase; the transcript elision looks for it. */
export const FULL_SCREEN_PATTERN = /Current screen \(revision /;

/** The screen later updates are compared with: the last one sent, or the one `unlisted` named. */
interface ShownScreen {
  readonly revision: string;
  /** Node lines in document order, without indentation or focus; the truncation marker is not a node. */
  readonly order: readonly string[];
  readonly byId: ReadonlyMap<string, string>;
  readonly nodes: number;
  /** The listing is cut short (byte limit or engine cap): nodes beyond it exist but are not listed. */
  readonly truncated: boolean;
  /** An on-screen keyboard is among the nodes. */
  readonly keyboard: boolean;
  /** The open tabs when there was more than one, the shown one numbered from 1. */
  readonly tabs: ExecutorObservation['tabs'];
  /** Where the surface was, as the update reports it. */
  readonly path: string | undefined;
}

/** A node line whose role is the on-screen keyboard, as device trees list it. */
const KEYBOARD_LINE = /^#\S+ keyboard\b/;

/**
 * What the model needs to hear when an action closed the keyboard: on a
 * touch screen the tap that closes it is often spent on closing it, so the
 * control under the finger may not have reacted.
 */
const KEYBOARD_CLOSED_NOTE =
  'The on-screen keyboard closed with this action. On a touch screen a tap made while the keyboard is up can be spent on closing it: if the control you acted on shows no effect above, act on it again now that the keyboard is down.';

/** How a screen update reads: the lead line names the action it follows. */
export interface ScreenUpdateOptions {
  /** Prose placed before the screen, such as `Tapped #n16.`. */
  readonly lead?: string | undefined;
  /**
   * Whether the update follows an action that should have changed the
   * screen. An unchanged screen is then reported as the action having had no
   * visible effect, which is what the model needs to stop repeating it.
   */
  readonly expectChange?: boolean | undefined;
  /**
   * Whether an on-screen keyboard leaving with the action is pointed out,
   * since on a touch screen the tap that closes it may have done nothing
   * else. Default on; off for the dismissal whose whole point that was, and
   * for a plain look, which acted on nothing.
   */
  readonly keyboardNote?: boolean | undefined;
}

/** The screenshot the model holds newest, and the viewport it was taken of. */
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

/** True for a rendered screen that carries its screenshot. */
export function isScreenOutput(value: unknown): value is Exclude<ScreenOutput, string> {
  return typeof value === 'object' && value !== null && 'text' in value && 'pixels' in value;
}

/**
 * The text of a tool result as the model reads it: a text result's value,
 * the message of a call the SDK refused before dispatch, or the text items
 * of a result with a screenshot attached, lead first. A structured result
 * carries none. Every reader of the transcript goes through this, so a
 * screen that arrived with pixels is never taken for no text.
 */
export function toolResultTexts(output: ToolResultPart['output']): string[] {
  if (output.type === 'text' || output.type === 'error-text') return [output.value];
  if (output.type !== 'content') return [];
  return output.value.flatMap((item) => (item.type === 'text' ? [item.text] : []));
}

/** Leads of an update that changed the listing or the tabs; the loop guard reads them. */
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

/**
 * True when a tool result's first line, which this module writes, reports a
 * change to the listing or to the open tabs. Only that line is read: node
 * text comes after it, so app content can never pass for a change. A
 * truncated listing with no line changed, a screen with no tree, and a
 * change in pixels alone (an animated spinner) report no change here.
 */
export function reportsScreenChange(text: string): boolean {
  const headline = text.split('\n').find((line) => line.trim() !== '' && line.trim() !== 'Observed.') ?? '';
  // Match renderer-owned leads and endings because the location comes from the app.
  if ([CHANGED_SUBSTANTIALLY, TAB_OPENED, TABS_CLOSED, TAB_SHOWN, LOCATION_CHANGED].some((lead) => headline.startsWith(lead))) return true;
  // A whole screen after an update is the listing coming back once semantic capture recovers.
  if (headline.startsWith(CURRENT_SCREEN)) return !headline.endsWith(`, ${NO_TREE}):`);
  return headline.startsWith(CHANGES_SINCE) && !headline.endsWith(`): ${NOTHING_LISTED_CHANGED}. ${TRUNCATED_ASSURANCE}`);
}

/** How a presenter shows a whole screen. */
export interface ScreenPresenterOptions {
  /**
   * Fold every whole screen (`screen-fold.ts`), and say under a folded one
   * how to read what it leaves out (`more`). Only for a reader that has a
   * way to read it, such as `run_code`.
   */
  readonly fold?: { readonly more: string } | undefined;
}

/** Renders one step's screens for the model and remembers what it has seen. */
export class ScreenPresenter {
  private readonly fold: ScreenPresenterOptions['fold'];
  private shown: ShownScreen | undefined;
  private screenshot: ShownScreenshot | undefined;
  private screenshotDigest: string | undefined;
  /** True once the engine said it captures no screenshots at all. */
  private pixelsDenied = false;
  /**
   * The tabs and location of the last screen sent, kept even when that screen
   * had no tree; undefined until the first screen, so a presenter that was
   * never opened reports no change on its first result.
   */
  private seen: { readonly tabs: ExecutorObservation['tabs']; readonly path: string | undefined } | undefined;

  constructor(options: ScreenPresenterOptions = {}) {
    this.fold = options.fold;
  }

  /** True once a screenshot went to the model in this step. */
  get showingPixels(): boolean {
    return this.screenshot !== undefined;
  }

  /** The newest screenshot the model holds; the coordinate space of `tap_at`. */
  get latestScreenshot(): ShownScreenshot | undefined {
    return this.screenshot;
  }

  /** What the tabs and location say changed since the last screen sent, for a screen with no tree to compare. */
  private movedSinceSeen(observation: ExecutorObservation): string {
    if (this.seen === undefined) return '';
    const tabs = tabNote(this.seen.tabs, observation.tabs);
    const moved = tabs?.moved !== true && this.newLocation(observation.path);
    return `${tabs === undefined ? '' : `${tabs.note} `}${moved ? `${LOCATION_CHANGED}${observation.path ?? 'none'}. ` : ''}`;
  }

  /**
   * True when the screen reports a location and it differs from the last
   * one reported: an engine that leaves the location out of one capture has
   * not navigated, and neither has it when the location comes back.
   */
  private newLocation(path: string | undefined): boolean {
    return path !== undefined && this.seen?.path !== undefined && path !== this.seen.path;
  }

  /** Takes a screen as the one later updates are compared with. */
  private hold(observation: ExecutorObservation): void {
    this.shown = observation.treeUnavailable === true ? undefined : indexScreen(observation);
    this.seen = { tabs: observation.tabs, path: observation.path ?? this.seen?.path };
  }

  /** The step's first screen, whole. */
  initial(observation: ExecutorObservation): string {
    this.hold(observation);
    return this.full(observation);
  }

  /**
   * The step's first screen by revision, location, and size only, for a
   * reader that asks for the listing when it wants one. Later updates report
   * against it all the same, so the caller has to say it was not listed.
   */
  unlisted(observation: ExecutorObservation): string {
    this.hold(observation);
    return describeScreen(observation);
  }

  /**
   * One whole screen, headed so the elision can find it later: every node,
   * or folded when the presenter folds, with how many nodes it shows and how
   * to read the rest. A screen whose folded listing and note would be no
   * shorter (a hidden splitter on a small screen) goes out whole, unless it
   * passes the limits the folded listing keeps to: such a screen never goes
   * out whole.
   */
  private full(observation: ExecutorObservation): string {
    const whole = `${CURRENT_SCREEN}${describeScreen(observation)}):\n${observation.text}`;
    if (this.fold === undefined || observation.treeUnavailable === true) return whole;
    const folded = foldListing(observation.text);
    if (folded.shown === folded.total) return whole;
    const shown = `${CURRENT_SCREEN}${describeScreen(observation)}, ${String(folded.shown)} shown):\n${folded.text}\n${this.fold.more}`;
    return folded.overLimit || shown.length < whole.length ? shown : whole;
  }

  /**
   * A later screen, as the difference from the one the model holds: nothing,
   * the changed lines, or the whole screen when most of it changed.
   */
  update(observation: ExecutorObservation, options: ScreenUpdateOptions = {}): string {
    return this.render(observation, options, 'none');
  }

  /** The update, told what the screenshot going out with it says against the one the model held. */
  private render(observation: ExecutorObservation, options: ScreenUpdateOptions, pixels: PixelEvidence): string {
    let lead = options.lead === undefined ? '' : `${options.lead}\n\n`;
    if (observation.treeUnavailable === true) {
      // No tree to compare, but the tabs and the location still say what happened.
      return `${lead}${this.movedSinceSeen(observation)}${this.initial(observation)}`;
    }
    const previous = this.shown;
    const next = indexScreen(observation);
    if (previous === undefined) {
      const notes = this.movedSinceSeen(observation);
      this.shown = next;
      this.seen = { tabs: next.tabs, path: next.path ?? this.seen?.path };
      return `${lead}${notes}${this.full(observation)}`;
    }
    this.shown = next;
    const located = this.newLocation(next.path);
    this.seen = { tabs: next.tabs, path: next.path ?? this.seen?.path };
    const closed = options.keyboardNote === false || options.lead === undefined ? '' : keyboardClosedNote(previous, next);
    const tabs = tabNote(previous.tabs, next.tabs);
    // Another tab is another document: its ids say nothing about the tab the model held.
    if (tabs?.moved === true) return `${lead}${tabs.note} ${this.full(observation)}${closed}`;
    const diff = diffScreens(previous, next);
    const changes = diff.length;
    // A new location with nothing listed changed (a save that only moved the URL) is said, not hidden.
    const moved = changes === 0 && located;
    // A tab opened or a new location is the action's effect, so an unchanged screen blames no control.
    const expectChange = options.expectChange === true && tabs === undefined && !moved;
    if (tabs !== undefined) lead = `${lead}${tabs.note} `;
    if (moved) lead = `${lead}${LOCATION_CHANGED}${next.path ?? 'none'}. `;
    // A truncated screen is never called unchanged: what it left out is unknown.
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

  /** The step's first screen, whole, with its screenshot when the observation carries one. */
  open(observation: ExecutorObservation): ScreenOutput {
    this.attach(observation);
    return this.withScreenshot(observation, this.initial(observation));
  }

  /**
   * A later screen as the model reads it: the changes since the screen it
   * holds and, once the step is showing pixels, the screenshot too. On a
   * screen the tree cannot describe (nothing interactive listed) an unchanged
   * tree is not a failed action: what the action did may be drawn, not
   * listed, so the screenshot is the evidence and no action is blamed. On a
   * screen the tree does describe, an unchanged tree after an action means
   * the control had no visible effect only when an identical screenshot says
   * so too. A moved screenshot means what changed is drawn, not listed, and
   * the model is told to read the image; with no screenshot to compare, the
   * model is told only that no listed node changed.
   */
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

  /**
   * Records that a screenshot is going to the model; from here on the step is
   * in pixel mode. Returns what it says against the screenshot the model
   * held, which is how an unchanged tree is kept from being read as no effect.
   */
  private attach(observation: ExecutorObservation): PixelEvidence {
    // Masking can be proven again on the next screen; an engine without capture never captures.
    if (observation.pixelsWithheld === 'UNSUPPORTED_CAPABILITY') this.pixelsDenied = true;
    if (observation.pixels === undefined) return 'none';
    const digest = pixelDigest(observation.pixels.data);
    const previous = this.screenshotDigest;
    this.screenshot = { pixels: observation.pixels, viewport: observation.viewport };
    this.screenshotDigest = digest;
    if (previous === undefined) return 'none';
    return digest === previous ? 'unchanged' : 'changed';
  }

  /**
   * The rendered screen with its screenshot and the coordinate note, or with
   * the reason the pixels the step asked for did not come, or as is when no
   * pixels were asked for.
   */
  private withScreenshot(observation: ExecutorObservation, text: string): ScreenOutput {
    const { pixels } = observation;
    if (pixels !== undefined) return { text: `${text}\n\n${screenshotNote(pixels)}`, pixels };
    if (observation.pixelsWithheld === undefined) return text;
    return `${text}\n\nNo screenshot: ${withheldAdvice(observation.pixelsWithheld)}`;
  }
}

/** The line under a screenshot: its pixel size and the coordinate space the point verbs read. */
function screenshotNote(pixels: Pick<ExecutorPixels, 'width' | 'height' | 'scale'>): string {
  return `Screenshot attached: ${String(pixels.width)} by ${String(pixels.height)} pixels${
    pixels.scale === 1 ? '' : ` (${String(pixels.scale)} per CSS pixel)`
  }. Point coordinates (tap_at and the other _at verbs) are pixels of this image: x from the left edge, y from the top edge.`;
}

/** Why pixels did not reach the model, and what to do instead. */
function withheldAdvice(code: VisionDegradation): string {
  switch (code) {
    case 'MASKING_UNPROVEN':
      return 'the engine could not prove every secure field on screen masked (MASKING_UNPROVEN). Work from the tree and tap listed nodes by id.';
    case 'UNSUPPORTED_CAPABILITY':
      return 'this engine captures no pixels (UNSUPPORTED_CAPABILITY). Work from the tree and tap listed nodes by id.';
  }
}

/** `2 added, 1 changed, 5 removed`, omitting the kinds that did not happen. */
function describeCounts(diff: readonly string[]): string {
  const count = (kind: string): number => diff.filter((line) => line.startsWith(`${kind} `)).length;
  const counts = (['added', 'changed', 'removed'] as const)
    .map((kind) => [count(kind), kind] as const)
    .filter(([n]) => n > 0)
    .map(([n, kind]) => `${String(n)} ${kind}`)
    .join(', ');
  return counts === '' ? NOTHING_LISTED_CHANGED : counts;
}

/** A screen by its revision, where it is, and how much it lists. */
function describeScreen(observation: ExecutorObservation): string {
  const listed = observation.treeUnavailable === true ? NO_TREE : `${String(indexScreen(observation).nodes)} nodes`;
  return `revision ${observation.revision}${describeLocation(observation)}, ${listed}`;
}

/**
 * What the screenshot going out with an update says against the one the
 * model held: `none` when there is no pair to compare (no screenshot, or the
 * step's first), `unavailable` when the step can get no screenshot at all.
 */
type PixelEvidence = 'changed' | 'unchanged' | 'none' | 'unavailable';

/**
 * How each update that reports an action as having no visible effect opens
 * its paragraph; `reportsNoEffect` looks for them there and nowhere else.
 */
const SCREEN_DID_NOT_CHANGE = 'The screen did not change within the wait after this action';
const NO_LISTED_NODE_CHANGED = 'No listed node changed within the wait after this action';

/**
 * An update with no listed line changed. A screenshot that moved while the
 * listing stood still is said so, whatever was expected: the effect is drawn,
 * and blaming the control would send the model looking for another way to do
 * what it just did. For the same reason the control is blamed only when an
 * identical screenshot backs the tree: the tree alone cannot tell a drawn
 * effect (a filled dot, a color) from none.
 */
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

/**
 * Whether an action's result reports that the action had no visible effect:
 * the screen, or at least its listing, stayed as it was though a change was
 * expected. A screen update with a moved screenshot, or after an action that
 * expected no change, never says so. Only a paragraph that opens with the
 * report counts, so app text quoted in a listing of changes, which sits on
 * lines inside one paragraph, never reads as one.
 */
export function reportsNoEffect(text: string): boolean {
  return text.split('\n\n').some((paragraph) =>
    paragraph.startsWith(`${SCREEN_DID_NOT_CHANGE} (`) || paragraph.startsWith(`${NO_LISTED_NODE_CHANGED} (`));
}

/** The keyboard note when the action took the keyboard off the screen. */
function keyboardClosedNote(previous: ShownScreen, next: ShownScreen): string {
  // A truncated listing may have cut the keyboard off, not closed it.
  if (!previous.keyboard || next.keyboard || next.truncated) return '';
  return `\n\n${KEYBOARD_CLOSED_NOTE}`;
}

function describeLocation(observation: ExecutorObservation): string {
  const path = observation.path === undefined ? '' : `, path ${observation.path.replace(/[\r\n]+/g, ' ')}`;
  const tabs = observation.tabs === undefined ? '' : `, tab ${String(observation.tabs.active)} of ${String(observation.tabs.count)}`;
  return `${path}${tabs}`;
}

/**
 * What the model hears when the open tabs changed, or undefined when they
 * did not. A tab the app opens joins at the end and stays in the
 * background, so the screen is on the same tab (`moved` false). Any other
 * change may have put the screen on another tab (`moved` true): one that
 * closed hands the screen back to another.
 */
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

/** Node id at the head of one rendered line, or undefined for a marker line. */
function lineId(line: string): string | undefined {
  return /^\s*#(\S+)/.exec(line)?.[1];
}

/**
 * The line without its focus state. Focus moves with every action and on its
 * own, so a diff that reported it would drown the changes that matter and
 * make a control that did nothing look like it did something. The states
 * bracket is always the last token of a line. The full screen keeps focus.
 */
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
    // Without indentation: a node that only moved to another depth reads the
    // same, and reporting it as changed would show identical text twice.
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

/**
 * The lines that differ between two screens, keyed by node id: additions and
 * changes in the new screen's document order, then removals in the old one's.
 * A changed line is rendered whole with what it read before, so a value that
 * was typed, a state that toggled, or a label that moved reads at a glance.
 * Each line is prefixed with a word, not a symbol: a model read `- #n19
 * button "Delete"` as a button that was there and tapped it twice more.
 */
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
  // A truncated screen stopped listing nodes before the end; the ones it
  // left out may well still exist, so nothing is called removed on its word.
  if (next.truncated) return lines;
  for (const line of previous.order) {
    const id = lineId(line);
    if (id !== undefined && !next.byId.has(id)) lines.push(`removed ${line}`);
  }
  return lines;
}
