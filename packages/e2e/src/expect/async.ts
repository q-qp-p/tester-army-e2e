import type { SemanticNode, ViewportIntersection } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import {
  isTextMatch,
  normalizeText,
  compareText,
  toTextPattern,
  describePattern,
  withIgnoreCase,
  type TextComparison,
  type TextPattern,
} from '@e2e-dev/core/lib/internal/text';
import { isValueControl } from '@e2e-dev/core/lib/internal/roles';
import { pollReads, type ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { SampleHistory } from '@e2e-dev/core/lib/expect/samples';
import { attributeOf, denySecureRead, isNodeVisible, readsFieldValue } from '@e2e-dev/core/lib/locator/engine';
import { canonicalRole, describeExpression } from '@e2e-dev/core/lib/locator/expression';
import type { LocatorInternals } from '@e2e-dev/core/lib/locator/screen';
import type { Role, RoleAlias, ScreenshotOptions, TextMatch } from '@e2e-dev/core/lib/types';
import { createClassMatcher } from '@e2e-dev/dom/testing';
import type { AsyncExpectation, TextMatcherOptions } from '../types/expect.ts';
import { labelAmbiguous, withMessage } from './heading.ts';
import { expectScreenshot } from './screenshot.ts';

const RATIO_TOLERANCE = 1e-9;

interface Sample {
  readonly count: number;
  readonly node: SemanticNode | null;
  readonly nodes: readonly SemanticNode[];
  readonly intersection?: ViewportIntersection;
  readonly stale?: boolean;
}

interface MatcherSpec {
  readonly name: string;
  readonly measuresViewport?: boolean;
  readonly wholeSet?: boolean | 'read';
  readonly evaluableWithoutNode?: boolean;
  readonly evaluableNode?: (node: SemanticNode) => boolean;
  readonly readsWithheld?: boolean;
  readonly predicate: (sample: Sample) => boolean;
  readonly describeExpected: string;
  readonly observed: (sample: Sample) => string;
}

type StateKey = 'disabled' | 'checked' | 'selected' | 'expanded' | 'focused';

interface StateMatcherDef {
  readonly key: StateKey;
  readonly expected: boolean;
  readonly describeExpected: string;
  readonly flag?: { readonly option: string; readonly describeExpected: string };
}

const STATE_MATCHERS = {
  toBeEnabled: {
    key: 'disabled',
    expected: false,
    describeExpected: 'enabled',
    flag: { option: 'enabled', describeExpected: 'disabled' },
  },
  toBeDisabled: { key: 'disabled', expected: true, describeExpected: 'disabled' },
  toBeChecked: {
    key: 'checked',
    expected: true,
    describeExpected: 'checked',
    flag: { option: 'checked', describeExpected: 'unchecked' },
  },
  toBeSelected: { key: 'selected', expected: true, describeExpected: 'selected' },
  toBeExpanded: { key: 'expanded', expected: true, describeExpected: 'expanded' },
  toBeFocused: { key: 'focused', expected: true, describeExpected: 'focused' },
} as const satisfies Record<string, StateMatcherDef>;

interface TextMatcherDef extends TextComparison {
  readonly field: 'text' | 'value' | 'name';
  readonly describeExpected: (pattern: string) => string;
  readonly takesIgnoreCase: boolean;
}

const TEXT_MATCHERS = {
  toHaveText: {
    field: 'text',
    mode: 'equals',
    normalize: true,
    describeExpected: (pattern) => `text ${pattern}`,
    takesIgnoreCase: true,
  },
  toContainText: {
    field: 'text',
    mode: 'contains',
    normalize: true,
    describeExpected: (pattern) => `text containing ${pattern}`,
    takesIgnoreCase: true,
  },
  toHaveValue: {
    field: 'value',
    mode: 'equals',
    normalize: false,
    describeExpected: (pattern) => `value ${pattern}`,
    takesIgnoreCase: false,
  },
  toHaveAccessibleName: {
    field: 'name',
    mode: 'equals',
    normalize: true,
    describeExpected: (pattern) => `accessible name ${pattern}`,
    takesIgnoreCase: true,
  },
} as const satisfies Record<string, TextMatcherDef>;

class AsyncExpectationImpl implements AsyncExpectation {
  constructor(
    private readonly internals: LocatorInternals,
    private readonly negated: boolean,
    private readonly message: string | undefined,
  ) {}

  get not(): AsyncExpectation {
    return new AsyncExpectationImpl(this.internals, !this.negated, this.message);
  }

  private get label(): string {
    return describeExpression(this.internals.expression);
  }

  private api(name: string): string {
    return `expect.${this.negated ? 'not.' : ''}${name}`;
  }

  private readOptions(name: string, options: object | undefined, flag?: string): boolean | undefined {
    const api = this.api(name);
    rejectUnknownOptions(api, options, flag === undefined ? ['timeout'] : [flag, 'timeout']);
    if (flag === undefined || options === undefined) return undefined;
    const value: unknown = Reflect.get(options, flag);
    if (value === undefined || typeof value === 'boolean') return value;
    throw new TestError('INVALID_ARGUMENT', `${api} option ${flag} must be a boolean`);
  }

  private async poll(spec: MatcherSpec, timeout: number | undefined): Promise<void> {
    const { engine } = this.internals.context;
    const api = this.api(spec.name);
    await this.internals.context.steps.run('assertion', api, this.label, async () => {
      if (spec.name === 'toHaveClass' && !engine.session.domClasses) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} requires a target that exposes DOM classes`);
      }
      const deadline = engine.deadline(timeout ?? engine.assertionTimeout);
      let lastSample: Sample = { count: 0, node: null, nodes: [] };
      const samples = new SampleHistory('expect', (text) => engine.redact(text));
      await samples.record(engine, () =>
        engine.session.verify(engine.operationWithin(deadline), ({ signal }) =>
          pollReads({
            deadline,
            reads: engine.reads(deadline),
            signal,
            negated: this.negated,
            evaluate: async (reads) => {
              const sample = await this.sample(spec, reads, signal).catch((error: unknown) => {
                throw labelAmbiguous(error, this.message);
              });
              lastSample = sample;
              if (spec.readsWithheld === true) {
                denySecureRead(sample.node === null ? sample.nodes : [sample.node], this.label);
              }
              samples.add(`${observedOf(spec, sample)} (${sample.count} ${sample.count === 1 ? 'match' : 'matches'})`);
              if (!this.conditionEvaluable(spec, sample)) return undefined;
              return spec.predicate(sample);
            },
            onTimeout: async (cause) => {
              const expected = `${this.negated ? 'not ' : ''}${spec.describeExpected}`;
              const observed = observedOf(spec, lastSample);
              const hint = lastSample.count === 0 ? await engine.missHint() : '';
              return new TestError(
                'ASSERTION_FAILED',
                [
                  withMessage(this.message, `${api} failed`),
                  `locator: ${this.label}`,
                  `expected: ${expected}`,
                  `observed: ${observed} (match count ${lastSample.count})`,
                  ...(hint === '' ? [] : [hint]),
                ].join('\n'),
                {
                  details: { locator: this.label, expected, observed, matches: lastSample.count },
                  ...(cause === undefined ? {} : { cause }),
                },
              );
            },
          }),
        ),
      );
    }, { verifies: true });
  }

  private conditionEvaluable(spec: MatcherSpec, sample: Sample): boolean {
    if (sample.stale === true) return false;
    if (spec.wholeSet !== undefined) return true;
    if (sample.node === null) return spec.evaluableWithoutNode === true;
    return spec.evaluableNode?.(sample.node) ?? true;
  }

  private async sample(spec: MatcherSpec, reads: ReadWindow, signal: AbortSignal): Promise<Sample> {
    const { engine } = this.internals.context;
    if (spec.measuresViewport === true) {
      const { node, count, stale, intersection } = await engine.readViewport(this.internals.expression, reads, signal);
      return { count, node, nodes: [], stale, ...(intersection === undefined ? {} : { intersection }) };
    }
    if (spec.wholeSet === 'read' || spec.wholeSet === true) {
      const nodes = await engine.readAllNow(this.internals.expression, reads, signal);
      return { count: nodes.length, node: null, nodes: spec.wholeSet === 'read' ? nodes : [] };
    }
    const missingFrame = spec.evaluableWithoutNode === true ? 'empty' : 'wait';
    const { node, count } = await engine.tryRead(this.internals.expression, reads, missingFrame, signal);
    return { count, node, nodes: [] };
  }

  private stateMatcher(name: keyof typeof STATE_MATCHERS, options: { timeout?: number } | undefined): Promise<void> {
    const def: StateMatcherDef = STATE_MATCHERS[name];
    const holds = this.readOptions(name, options, def.flag?.option) ?? true;
    const expected = holds ? def.expected : !def.expected;
    return this.poll(
      {
        name,
        predicate: (sample) =>
          sample.node !== null && (sample.node.states?.[def.key] === true) === expected,
        describeExpected: holds || def.flag === undefined ? def.describeExpected : def.flag.describeExpected,
        observed: observedState,
      },
      options?.timeout,
    );
  }

  private visibilityMatcher(
    name: 'toBeVisible' | 'toBeHidden',
    visible: boolean,
    timeout: number | undefined,
  ): Promise<void> {
    return this.poll(
      {
        name,
        evaluableWithoutNode: true,
        predicate: (sample) => isNodeVisible(sample.node) === visible,
        describeExpected: visible ? 'visible' : 'hidden or absent',
        observed: visible ? observedState : (sample) => (isNodeVisible(sample.node) ? 'visible' : 'hidden'),
      },
      timeout,
    );
  }

  private textMatcher(
    name: keyof typeof TEXT_MATCHERS,
    expected: TextMatch | readonly TextMatch[],
    options: TextMatcherOptions | undefined,
  ): Promise<void> {
    const def: TextMatcherDef = TEXT_MATCHERS[name];
    const ignoreCase = this.readOptions(name, options, def.takesIgnoreCase ? 'ignoreCase' : undefined);
    const comparison: TextComparison = { mode: def.mode, normalize: def.normalize, ignoreCase };
    if (isTextMatchList(expected)) return this.textListMatcher(name, expected, comparison, options?.timeout);
    const pattern = withIgnoreCase(toTextPattern(expected, { exact: true }), ignoreCase);
    return this.poll(
      {
        name,
        readsWithheld: def.field !== 'name',
        evaluableNode: (node) => readField(def, node) !== undefined,
        predicate: (sample) => {
          const actual = sample.node === null ? undefined : readField(def, sample.node);
          return actual !== undefined && compareText(actual, pattern, comparison);
        },
        describeExpected: def.describeExpected(describeText(pattern, ignoreCase)),
        observed: (sample) => {
          if (sample.node === null) return 'no node';
          const actual = readField(def, sample.node);
          if (actual === undefined) return `no ${def.field} (not a form control)`;
          return `${def.field} ${printField(def, actual)}`;
        },
      },
      options?.timeout,
    );
  }

  private textListMatcher(
    name: keyof typeof TEXT_MATCHERS,
    expected: readonly TextMatch[],
    comparison: TextComparison,
    timeout: number | undefined,
  ): Promise<void> {
    const def = TEXT_MATCHERS[name];
    const patterns = expected.map((entry) =>
      withIgnoreCase(toTextPattern(entry, { exact: true }), comparison.ignoreCase),
    );
    const printed = (node: SemanticNode): string => {
      const actual = readField(def, node);
      return actual === undefined ? `no ${def.field}` : printField(def, actual);
    };
    const satisfies = (node: SemanticNode, pattern: TextPattern): boolean => {
      const actual = readField(def, node);
      return actual !== undefined && compareText(actual, pattern, comparison);
    };
    const matchesList = def.mode === 'contains' ? matchesSubsequence : matchesPositionally;
    return this.poll(
      {
        name,
        readsWithheld: def.field !== 'name',
        wholeSet: 'read',
        predicate: (sample) => matchesList(sample.nodes, patterns, satisfies),
        describeExpected: def.describeExpected(
          `[${patterns.map((pattern) => describeText(pattern, comparison.ignoreCase)).join(', ')}]`,
        ),
        observed: (sample) => `${def.field} [${sample.nodes.map(printed).join(', ')}]`,
      },
      timeout,
    );
  }

  toBeVisible(options?: { visible?: boolean; timeout?: number }): Promise<void> {
    const visible = this.readOptions('toBeVisible', options, 'visible') ?? true;
    return this.visibilityMatcher('toBeVisible', visible, options?.timeout);
  }

  toBeHidden(options?: { timeout?: number }): Promise<void> {
    this.readOptions('toBeHidden', options);
    return this.visibilityMatcher('toBeHidden', false, options?.timeout);
  }

  toBeInViewport(options?: { ratio?: number; timeout?: number }): Promise<void> {
    const api = this.api('toBeInViewport');
    rejectUnknownOptions(api, options, ['ratio', 'timeout']);
    const ratio: unknown = options?.ratio;
    if (ratio !== undefined && !(typeof ratio === 'number' && ratio >= 0 && ratio <= 1)) {
      throw new TestError('INVALID_ARGUMENT', `${api} option ratio must be a number from 0 to 1`);
    }
    const minimum = ratio === 0 ? undefined : ratio;
    return this.poll(
      {
        name: 'toBeInViewport',
        measuresViewport: true,
        evaluableWithoutNode: true,
        predicate: ({ node, intersection }) => {
          if (node === null || intersection === undefined || !intersection.intersects) return false;
          if (minimum === undefined) return true;
          if (intersection.ratio === undefined) {
            throw new ConfigurationError(
              'UNSUPPORTED_CAPABILITY',
              `${api} option ratio needs the share of the box inside the viewport, and this target's engine reports only the part of a box that is visible; drop ratio to check that any of it is`,
            );
          }
          return intersection.ratio > minimum - RATIO_TOLERANCE;
        },
        describeExpected:
          minimum === undefined ? 'inside the viewport' : `at least ${minimum} of its box inside the viewport`,
        observed: ({ node, intersection }) => {
          if (node === null || intersection === undefined) return 'no node';
          if (!intersection.intersects) return 'outside the viewport';
          return intersection.ratio === undefined
            ? 'inside the viewport'
            : `${describeRatio(intersection.ratio, minimum)} of its box inside the viewport`;
        },
      },
      options?.timeout,
    );
  }

  toBeAttached(options?: { attached?: boolean; timeout?: number }): Promise<void> {
    const attached = this.readOptions('toBeAttached', options, 'attached') ?? true;
    return this.poll(
      {
        name: 'toBeAttached',
        evaluableWithoutNode: true,
        predicate: (sample) => (sample.node !== null) === attached,
        describeExpected: attached ? 'attached' : 'detached',
        observed: (sample) => (sample.node === null ? 'no node' : 'attached'),
      },
      options?.timeout,
    );
  }

  toBeEnabled(options?: { enabled?: boolean; timeout?: number }): Promise<void> {
    return this.stateMatcher('toBeEnabled', options);
  }

  toBeDisabled(options?: { timeout?: number }): Promise<void> {
    return this.stateMatcher('toBeDisabled', options);
  }

  toBeEditable(options?: { editable?: boolean; timeout?: number }): Promise<void> {
    const holds = this.readOptions('toBeEditable', options, 'editable') ?? true;
    return this.poll(
      {
        name: 'toBeEditable',
        evaluableNode: (node) => editState(node) !== undefined,
        predicate: (sample) => sample.node !== null && (editState(sample.node) === 'editable') === holds,
        describeExpected: holds ? 'editable' : 'read-only or disabled',
        observed: (sample) => {
          if (sample.node === null) return 'no node';
          const { node } = sample;
          const role = node.role === undefined ? 'no role' : `role ${JSON.stringify(node.role)}`;
          return editState(node) ?? `${role}, no read-only state`;
        },
      },
      options?.timeout,
    );
  }

  toBeChecked(options?: { checked?: boolean; timeout?: number }): Promise<void> {
    return this.stateMatcher('toBeChecked', options);
  }

  toBeSelected(options?: { timeout?: number }): Promise<void> {
    return this.stateMatcher('toBeSelected', options);
  }

  toBeExpanded(options?: { timeout?: number }): Promise<void> {
    return this.stateMatcher('toBeExpanded', options);
  }

  toBeFocused(options?: { timeout?: number }): Promise<void> {
    return this.stateMatcher('toBeFocused', options);
  }

  toBeEmpty(options?: { timeout?: number }): Promise<void> {
    this.readOptions('toBeEmpty', options);
    return this.poll(
      {
        name: 'toBeEmpty',
        readsWithheld: true,
        evaluableNode: (node) => node.states?.empty !== undefined,
        predicate: (sample) => sample.node?.states?.empty === true,
        describeExpected: 'empty',
        observed: (sample) => {
          if (sample.node === null) return 'no node';
          const empty = sample.node.states?.empty;
          if (empty === undefined) return 'no empty state, which this engine does not report';
          return empty ? 'empty' : 'not empty';
        },
      },
      options?.timeout,
    );
  }

  toHaveText(expected: TextMatch | readonly TextMatch[], options?: TextMatcherOptions): Promise<void> {
    return this.textMatcher('toHaveText', expected, options);
  }

  toContainText(expected: TextMatch | readonly TextMatch[], options?: TextMatcherOptions): Promise<void> {
    return this.textMatcher('toContainText', expected, options);
  }

  toHaveValue(expected: TextMatch, options?: { timeout?: number }): Promise<void> {
    return this.textMatcher('toHaveValue', expected, options);
  }

  toHaveAttribute(
    name: string,
    valueOrOptions?: TextMatch | { timeout?: number },
    options?: TextMatcherOptions,
  ): Promise<void> {
    const hasValue = isTextMatch(valueOrOptions);
    const bag = hasValue || valueOrOptions === undefined ? options : valueOrOptions;
    const ignoreCase = this.readOptions('toHaveAttribute', bag, hasValue ? 'ignoreCase' : undefined);
    const pattern = hasValue ? withIgnoreCase(toTextPattern(valueOrOptions, { exact: true }), ignoreCase) : undefined;
    const comparison: TextComparison = { mode: 'equals', normalize: true, ignoreCase };
    return this.poll(
      {
        name: 'toHaveAttribute',
        readsWithheld: readsFieldValue(name),
        predicate: (sample) => {
          if (sample.node === null) return false;
          const attribute = attributeOf(sample.node, name);
          return attribute !== null && (pattern === undefined || compareText(attribute, pattern, comparison));
        },
        describeExpected:
          pattern === undefined
            ? `attribute "${name}"`
            : `attribute "${name}" ${describeText(pattern, ignoreCase)}`,
        observed: (sample) => {
          if (sample.node === null) return 'no node';
          const attribute = attributeOf(sample.node, name);
          return attribute === null
            ? `attribute "${name}" absent`
            : `attribute "${name}" ${JSON.stringify(attribute)}`;
        },
      },
      bag?.timeout,
    );
  }

  toHaveClass(expected: TextMatch, options?: { readonly timeout?: number }): Promise<void> {
    this.readOptions('toHaveClass', options);
    const matcher = createClassMatcher(expected);
    return this.poll(
      {
        name: 'toHaveClass',
        predicate: (sample) => sample.node !== null && matcher.evaluate(attributeOf(sample.node, 'class')).matches,
        describeExpected: matcher.expected,
        observed: (sample) =>
          sample.node === null ? 'no node' : matcher.evaluate(attributeOf(sample.node, 'class')).observed,
      },
      options?.timeout,
    );
  }

  toHaveAccessibleName(expected: TextMatch, options?: TextMatcherOptions): Promise<void> {
    return this.textMatcher('toHaveAccessibleName', expected, options);
  }

  toHaveRole(role: Role | RoleAlias, options?: { timeout?: number }): Promise<void> {
    this.readOptions('toHaveRole', options);
    const given: unknown = role;
    if (typeof given !== 'string' || given === '') {
      throw new TestError('INVALID_ARGUMENT', `${this.api('toHaveRole')} role must be a non-empty string`);
    }
    const expected = canonicalRole(role);
    return this.poll(
      {
        name: 'toHaveRole',
        predicate: (sample) => sample.node?.role === expected,
        describeExpected: `role ${JSON.stringify(expected)}`,
        observed: (sample) => {
          if (sample.node === null) return 'no node';
          return sample.node.role === undefined ? 'no role' : `role ${JSON.stringify(sample.node.role)}`;
        },
      },
      options?.timeout,
    );
  }

  toHaveScreenshot(nameOrOptions?: string | ScreenshotOptions, options?: ScreenshotOptions): Promise<void> {
    return expectScreenshot(
      this.internals.context,
      this.internals.expression,
      this.negated,
      this.message,
      nameOrOptions,
      options,
    );
  }

  toHaveCount(expected: number, options?: { timeout?: number }): Promise<void> {
    this.readOptions('toHaveCount', options);
    if (!Number.isInteger(expected) || expected < 0) {
      throw new TestError('INVALID_ARGUMENT', `${this.api('toHaveCount')} count must be a non-negative integer`);
    }
    return this.poll(
      {
        name: 'toHaveCount',
        wholeSet: true,
        predicate: (sample) => sample.count === expected,
        describeExpected: `count ${expected}`,
        observed: (sample) => `count ${sample.count}`,
      },
      options?.timeout,
    );
  }
}

function describeRatio(ratio: number, minimum: number | undefined): string {
  const rounded = Number(ratio.toFixed(3));
  if (minimum === undefined) return String(rounded);
  const met = ratio > minimum - RATIO_TOLERANCE;
  return rounded >= minimum === met ? String(rounded) : String(ratio);
}

function isTextMatchList(expected: TextMatch | readonly TextMatch[]): expected is readonly TextMatch[] {
  return Array.isArray(expected);
}

type NodeSatisfies = (node: SemanticNode, pattern: TextPattern) => boolean;

function matchesPositionally(
  nodes: readonly SemanticNode[],
  patterns: readonly TextPattern[],
  satisfies: NodeSatisfies,
): boolean {
  return nodes.length === patterns.length && patterns.every((pattern, index) => satisfies(nodes[index]!, pattern));
}

function matchesSubsequence(
  nodes: readonly SemanticNode[],
  patterns: readonly TextPattern[],
  satisfies: NodeSatisfies,
): boolean {
  let next = 0;
  for (const node of nodes) {
    if (next === patterns.length) break;
    if (satisfies(node, patterns[next]!)) next += 1;
  }
  return next === patterns.length;
}

function readField(def: TextMatcherDef, node: SemanticNode): string | undefined {
  const raw = node[def.field];
  if (raw !== undefined) return raw;
  if (def.field !== 'value') return '';
  return isValueControl(node) ? '' : undefined;
}

function describeText(pattern: TextPattern, ignoreCase: boolean | undefined): string {
  const described = describePattern(pattern);
  return pattern.kind === 'string' && ignoreCase === true ? `${described} (ignoring case)` : described;
}

function printField(def: TextMatcherDef, actual: string): string {
  return JSON.stringify(def.normalize ? normalizeText(actual) : actual);
}

function editState(node: SemanticNode): 'disabled' | 'read-only' | 'editable' | undefined {
  const readonly = node.states?.readonly;
  if (readonly === undefined) return undefined;
  if (node.states?.disabled === true) return 'disabled';
  return readonly ? 'read-only' : 'editable';
}

function observedOf(spec: MatcherSpec, sample: Sample): string {
  if (sample.stale !== true) return spec.observed(sample);
  return 'a node that went stale before it was measured';
}

function observedState(sample: Sample): string {
  if (sample.node === null) return 'no node';
  const states = sample.node.states ?? {};
  const active = Object.entries(states)
    .filter(([key, value]) => value === true && key !== 'empty')
    .map(([key]) => key);
  return active.length === 0 ? 'default states' : `states: ${active.join(', ')}`;
}

export function createAsyncExpectation(internals: LocatorInternals, message?: string): AsyncExpectation {
  return new AsyncExpectationImpl(internals, false, message);
}
