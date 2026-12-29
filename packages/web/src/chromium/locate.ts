import {
  EngineError,
  resolveExpression,
  TestError,
  type CustomLocatorExpression,
  type EngineSnapshot,
  type LocatorExpression,
  type QueryKind,
  type SemanticNode,
  type TextPattern,
} from '@e2e-dev/core/engine';
import type { AllCandidateFilter } from '@e2e-dev/dom';
import { querySelectorAllDeep, queryXPath, REGISTRY_KEY } from '@e2e-dev/dom';
import { frameProbe } from '../frame-probe.ts';
import { stale, unsupported } from './errors.ts';
import type { CdpPage } from './page.ts';
import { readDocument, readThroughNavigation, ROOT_NODE_ID, walkFrames, type CdpRefRegistry, type PageTextPattern, type ReadSettings, type RefHome, type ScopedKeep, type SelectorNarrowStep, type WalkStep } from './read.ts';

const MAX_LOCATE_NODES = 50_000;

const MARK = '\u0000mark:';

const TEXT_FILTER = '\u0000text';

type WebNode = { readonly kind: 'selector'; readonly selector: string; readonly scope?: LocatorExpression } | { readonly kind: 'frame'; readonly selector: string; readonly source: LocatorExpression };

function webNode(expression: CustomLocatorExpression): WebNode {
  const { type, value } = expression;
  if (type !== 'selector' && type !== 'frame') throw unsupported(`the web engine has no locator node of type ${JSON.stringify(type)}`);
  if (typeof value !== 'string' || value === '') throw new TestError('INVALID_LOCATOR', `a ${type} locator node takes a nonempty selector string`);
  if (type === 'selector') {
    if (expression.source !== undefined) throw new TestError('INVALID_LOCATOR', 'a selector locator node wraps no source expression');
    return { kind: 'selector', selector: value, ...(expression.scope === undefined ? {} : { scope: expression.scope }) };
  }
  if (expression.source === undefined) throw new TestError('INVALID_LOCATOR', 'a frame locator node needs the source expression it resolves inside the frame');
  if (expression.scope !== undefined) throw unsupported('a frame locator node runs from the page, never within a scope');
  return { kind: 'frame', selector: value, source: expression.source };
}

function selectorNode(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: 'selector', value: selector };
}

function pagePattern(pattern: TextPattern, exact = false, innermost = false): PageTextPattern {
  return pattern.kind === 'regexp'
    ? { kind: 'regexp', source: pattern.source, flags: pattern.flags, innermost }
    : { kind: 'string', value: pattern.value, exact, innermost };
}

function partsOf(expression: LocatorExpression): readonly LocatorExpression[] {
  switch (expression.kind) {
    case 'custom': {
      const node = webNode(expression);
      if (node.kind === 'frame') return [node.source];
      return node.scope === undefined ? [] : [node.scope];
    }
    case 'query':
      return expression.scope === undefined ? [] : [expression.scope];
    case 'filter':
      return [expression.source, ...(expression.has === undefined ? [] : [expression.has]), ...(expression.hasNot === undefined ? [] : [expression.hasNot])];
    case 'index':
      return [expression.source];
    case 'union':
      return [expression.left, expression.right];
  }
}

function allParts(expression: LocatorExpression): LocatorExpression[] {
  return [expression, ...partsOf(expression).flatMap(allParts)];
}

function webNodesOf(expression: LocatorExpression): WebNode[] {
  return allParts(expression).flatMap((part) => (part.kind === 'custom' ? [webNode(part)] : []));
}

function textPatternsOf(expression: LocatorExpression): Map<string, PageTextPattern> {
  const patterns = new Map<string, PageTextPattern>();
  for (const part of allParts(expression)) {
    if (part.kind === 'filter') {
      for (const pattern of [part.hasText, part.hasNotText]) {
        if (pattern === undefined) continue;
        const read = pagePattern(pattern, false, false);
        patterns.set(JSON.stringify(read), read);
      }
    } else if (part.kind === 'query' && part.query.kind === 'text') {
      const read = pagePattern(part.query.value, part.query.value.kind === 'string' && part.query.value.exact, true);
      patterns.set(JSON.stringify(read), read);
    }
  }
  return patterns;
}

function labelPatternsOf(expression: LocatorExpression): Map<string, PageTextPattern> {
  const patterns = new Map<string, PageTextPattern>();
  for (const part of allParts(expression)) {
    if (part.kind === 'query' && part.query.kind === 'label' && !(part.query.value.kind === 'string' && part.query.value.exact)) {
      const read = pagePattern(part.query.value, false, false);
      patterns.set(JSON.stringify(read), read);
    }
  }
  return patterns;
}

const MARKUP_QUERY_KINDS: ReadonlySet<QueryKind> = new Set(['testId', 'placeholder', 'text']);

function isMarkupSelector(selector: string): boolean {
  return !selector.includes(':') && !selector.includes('>>') && !/^\s*(?:\*?[a-z][a-z-]*=|["'/(]|\.(?:\.|\/|\s*$))/i.test(selector);
}

function readsOnlyMarkup(expression: LocatorExpression): boolean {
  return allParts(expression).every((part) => {
    if (part.kind === 'query') return MARKUP_QUERY_KINDS.has(part.query.kind) && part.query.visible !== true;
    if (part.kind === 'custom') {
      const node = webNode(part);
      return node.kind === 'selector' && isMarkupSelector(node.selector);
    }
    return true;
  });
}

function hasFrame(expression: LocatorExpression): boolean {
  return webNodesOf(expression).some((node) => node.kind === 'frame');
}

function selectorsOf(expression: LocatorExpression, into: Set<string>, frameInto?: Set<string>): Set<string> {
  for (const node of webNodesOf(expression)) {
    into.add(node.selector);
    if (node.kind === 'frame') frameInto?.add(node.selector);
  }
  return into;
}

function framesAlong(expression: LocatorExpression): readonly string[] {
  switch (expression.kind) {
    case 'union': {
      const left = framesAlong(expression.left);
      const right = framesAlong(expression.right);
      if (left.length !== right.length || left.some((selector, index) => selector !== right[index])) throw unsupported('locator.or requires both branches in the same document');
      return left;
    }
    case 'query':
      return expression.scope === undefined ? [] : framesAlong(expression.scope);
    case 'filter':
    case 'index':
      return framesAlong(expression.source);
    case 'custom': {
      const node = webNode(expression);
      if (node.kind === 'frame') return [node.selector, ...framesAlong(node.source)];
      return node.scope === undefined ? [] : framesAlong(node.scope);
    }
  }
}

function insideFrames(expression: LocatorExpression, path: readonly string[]): LocatorExpression | undefined {
  if (path.length === 0) return hasFrame(expression) ? undefined : expression;
  switch (expression.kind) {
    case 'custom': {
      const node = webNode(expression);
      if (node.kind === 'frame') return node.selector === path[0] ? insideFrames(node.source, path.slice(1)) : undefined;
      if (node.scope === undefined) return undefined;
      const scope = insideFrames(node.scope, path);
      return scope === undefined ? undefined : { ...expression, scope };
    }
    case 'query': {
      if (expression.scope === undefined) return undefined;
      const scope = insideFrames(expression.scope, path);
      return scope === undefined ? undefined : { ...expression, scope };
    }
    case 'index': {
      const source = insideFrames(expression.source, path);
      return source === undefined ? undefined : { ...expression, source };
    }
    case 'filter': {
      const source = insideFrames(expression.source, path);
      const has = expression.has === undefined ? undefined : relativeTo(expression.has, path);
      const hasNot = expression.hasNot === undefined ? undefined : relativeTo(expression.hasNot, path);
      const branchLost = (expression.has !== undefined && has === undefined) || (expression.hasNot !== undefined && hasNot === undefined);
      if (source === undefined || branchLost) return undefined;
      return { ...expression, source, ...(has === undefined ? {} : { has }), ...(hasNot === undefined ? {} : { hasNot }) };
    }
    case 'union': {
      const left = insideFrames(expression.left, path);
      const right = insideFrames(expression.right, path);
      return left === undefined || right === undefined ? undefined : { ...expression, left, right };
    }
  }
}

function relativeTo(branch: LocatorExpression, path: readonly string[]): LocatorExpression | undefined {
  return hasFrame(branch) ? insideFrames(branch, path) : branch;
}

const SCOPED_QUERY = `function (ids, selector) {
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const scopes = [];
  for (const id of ids) {
    const element = registry?.get(id)?.deref();
    if (element === undefined || !element.isConnected) return null;
    scopes.push(element);
  }
  return querySelectorAllDeep(scopes, selector, queryXPath).map((element) => (typeof element[REF_KEY] === 'string' ? element[REF_KEY] : null));
}`;

const CANDIDATE_SCOPED_QUERY = `function (ids, selectors) {
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const out = Object.create(null);
  for (const id of ids) {
    const element = registry?.get(id)?.deref();
    if (element === undefined || !element.isConnected) return null;
    const per = Object.create(null);
    for (const selector of selectors) {
      per[selector] = querySelectorAllDeep(element, selector, queryXPath).map((matched) => (typeof matched[REF_KEY] === 'string' ? matched[REF_KEY] : null));
    }
    out[id] = per;
  }
  return out;
}`;

function detachedScope(): EngineError {
  return stale('the page changed while it was read: an element the locator searches within left the document');
}

function readsLightTree(selector: string): boolean {
  return /^\s*\*?css:light=/i.test(selector) || /:light\(/i.test(selector);
}

function readsCandidate(selector: string): boolean {
  if (readsLightTree(selector)) return true;
  if (/:scope(?![a-z0-9_-])/i.test(selector) || selector.includes('>>') || /:nth-match\(/i.test(selector) || /:(?:left-of|right-of|above|below|near)\(/i.test(selector)) return true;
  const trimmed = selector.trim();
  if (/(?:^|,)\s*(?:\/\*[\s\S]*?\*\/\s*)*[>+~]/.test(trimmed.replace(/^\*?css=/i, ''))) return true;
  return /^(?:xpath=|text(?::light)?=|["']|\/\/|\.\.|(?:\(+\s*\/))/i.test(trimmed) || /^\.(?:\.|\/|$)/.test(trimmed);
}

function needsCandidateScope(selector: string): boolean {
  if (readsCandidate(selector)) return true;
  let quote = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index]!;
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (quote !== '') {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {quote = char;}
    else if (char === '[') {bracketDepth += 1;}
    else if (char === ']') {bracketDepth -= 1;}
    else if (char === '(') {parenDepth += 1;}
    else if (char === ')') {parenDepth -= 1;}
    else if (bracketDepth === 0) {
      const isCombinator = char === '>' || char === '+' || char === '~' || char === ',' || (parenDepth === 0 && /\s/.test(char));
      if (isCombinator) return true;
      if (parenDepth > 0 && /\s/.test(char) && /:(?:is|where|not|has)\(/i.test(selector)) return true;
    }
  }
  return false;
}

function hasScopedSelector(expression: LocatorExpression): boolean {
  return webNodesOf(expression).some((node) => node.kind === 'selector' && node.scope !== undefined);
}

function unwrapIndex(expression: LocatorExpression): LocatorExpression {
  let current = expression;
  while (current.kind === 'index') current = current.source;
  return current;
}

function directFilter(expression: LocatorExpression): AllCandidateFilter | undefined {
  const filters: AllCandidateFilter[] = [];
  const seen = new Set<string>();
  const add = (candidate: AllCandidateFilter): void => {
    const key = JSON.stringify(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    filters.push(candidate);
  };
  const isSelectorOnly = (part: LocatorExpression): boolean => {
    switch (part.kind) {
      case 'custom': {
        const node = webNode(part);
        return node.kind === 'selector' && (node.scope === undefined || isSelectorOnly(node.scope));
      }
      case 'index':
        return isSelectorOnly(part.source);
      case 'filter':
        return isSelectorOnly(part.source);
      case 'union':
        return isSelectorOnly(part.left) && isSelectorOnly(part.right);
      case 'query':
        return false;
    }
  };
  const visit = (part: LocatorExpression, inHas: boolean, underHas: boolean, scoping: boolean): boolean => {
    switch (part.kind) {
      case 'index':
        return visit(part.source, inHas, underHas, scoping);
      case 'union':
        return visit(part.left, inHas, underHas, scoping) && visit(part.right, inHas, underHas, scoping);
      case 'filter':
        return (
          visit(part.source, inHas, underHas, scoping) &&
          (part.has === undefined || visit(part.has, true, true, false)) &&
          (part.hasNot === undefined || visit(part.hasNot, true, true, false))
        );
      case 'query': {
        if (part.scope !== undefined && !visit(part.scope, inHas, underHas, true)) return false;
        switch (part.query.kind) {
          case 'role':
            if (part.query.value.kind !== 'string') return false;
            add({ kind: 'role', role: part.query.value.value });
            return true;
          case 'label':
            add({ kind: 'label' });
            return true;
          case 'testId':
            add({
              kind: 'testId',
              pattern:
                part.query.value.kind === 'regexp'
                  ? { kind: 'regexp', source: part.query.value.source, flags: part.query.value.flags }
                  : { kind: 'string', value: part.query.value.value, exact: true },
            });
            return true;
          case 'placeholder':
            add({ kind: 'placeholder' });
            return true;
          case 'displayValue':
            add({ kind: 'displayValue' });
            return true;
          case 'text':
            add({ kind: 'keep' });
            return true;
        }
      }
      case 'custom': {
        const node = webNode(part);
        if (node.kind === 'frame') return false;
        if (node.scope !== undefined) {
          if (!isSelectorOnly(node.scope)) return false;
          const chained = !underHas && readsLightTree(node.selector) && scopeSelectors(node.scope) !== undefined;
          if (needsCandidateScope(node.selector) && !chained) return false;
          if (!visit(node.scope, inHas, underHas, true)) return false;
        } else if ((inHas && (scoping ? readsCandidate(node.selector) : needsCandidateScope(node.selector))) || (underHas && readsLightTree(node.selector))) {
          return false;
        }
        add({ kind: 'keep' });
        return true;
      }
    }
  };
  if (!visit(expression, false, false, false) || filters.length === 0) return undefined;
  return filters.length === 1 ? filters[0] : { kind: 'any', filters };
}

function frameChainSteps(expression: LocatorExpression): readonly WalkStep[] | undefined {
  const steps: WalkStep[] = [];
  let current = unwrapIndex(expression);
  while (current.kind === 'custom') {
    const node = webNode(current);
    if (node.kind !== 'frame') break;
    steps.push({ selectors: [node.selector], filter: { kind: 'keep' }, enterFrames: true, frameSelectors: [node.selector] });
    current = unwrapIndex(node.source);
  }
  if (steps.length === 0 || hasFrame(current)) return undefined;
  const innerFilter = directFilter(current);
  steps.push({ selectors: [...selectorsOf(current, new Set())], ...(innerFilter === undefined ? {} : { filter: innerFilter }), enterFrames: false });
  return steps;
}

const DISPLAY_VALUE_COMPOSITION_MESSAGE =
  'displayValue queries cannot scope child queries or serve as a has or hasNot filter in this engine';

const ARIA_CHECKED_ROLES: ReadonlySet<string> = new Set(['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']);
const ARIA_PRESSED_ROLES: ReadonlySet<string> = new Set(['button']);
const ARIA_SELECTED_ROLES: ReadonlySet<string> = new Set(['gridcell', 'option', 'row', 'tab', 'rowheader', 'columnheader', 'treeitem']);
const ARIA_EXPANDED_ROLES: ReadonlySet<string> = new Set([
  'application', 'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem',
  'row', 'rowheader', 'tab', 'treeitem', 'columnheader', 'menuitemcheckbox', 'menuitemradio', 'switch',
]);
const ARIA_LEVEL_ROLES: ReadonlySet<string> = new Set(['heading', 'listitem', 'row', 'treeitem']);

function isDisplayValueExpression(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'query':
      return expression.query.kind === 'displayValue';
    case 'filter':
    case 'index':
      return isDisplayValueExpression(expression.source);
    case 'custom':
      return expression.type === 'frame' && expression.source !== undefined && isDisplayValueExpression(expression.source);
    case 'union':
      return isDisplayValueExpression(expression.left) || isDisplayValueExpression(expression.right);
  }
}

function validateWebExpression(expression: LocatorExpression): void {
  for (const part of allParts(expression)) {
    if (part.kind === 'query') {
      if (part.scope !== undefined && isDisplayValueExpression(part.scope)) throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      if (part.query.kind === 'role') {
        if (part.query.value.kind !== 'string') {
          throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
        }
        const role = part.query.value.value === 'image' ? 'img' : part.query.value.value;
        const states = part.query.states ?? {};
        const requireRole = (attr: string, supported: ReadonlySet<string>): void => {
          if (!supported.has(role)) {
            const listed = [...supported].toSorted().map((r) => `"${r}"`).join(', ');
            throw new EngineError('ENGINE_FAILURE', `"${attr}" attribute is only supported for roles: ${listed}`, { retryable: false });
          }
        };
        if (states.checked !== undefined) requireRole('checked', ARIA_CHECKED_ROLES);
        if (states.pressed !== undefined) requireRole('pressed', ARIA_PRESSED_ROLES);
        if (states.selected !== undefined) requireRole('selected', ARIA_SELECTED_ROLES);
        if (states.expanded !== undefined) requireRole('expanded', ARIA_EXPANDED_ROLES);
        if (part.query.level !== undefined) requireRole('level', ARIA_LEVEL_ROLES);
      }
    } else if (part.kind === 'custom') {
      const node = webNode(part);
      if (node.kind === 'selector' && node.scope !== undefined && isDisplayValueExpression(node.scope)) {
        throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      }
    } else if (part.kind === 'filter') {
      if ((part.has !== undefined && isDisplayValueExpression(part.has)) || (part.hasNot !== undefined && isDisplayValueExpression(part.hasNot))) {
        throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      }
    } else if (part.kind === 'union') {
      if (isDisplayValueExpression(part.left) || isDisplayValueExpression(part.right)) {
        throw unsupported(DISPLAY_VALUE_COMPOSITION_MESSAGE);
      }
    }
  }
}

function compilePlaceholderMatcher(pattern: TextPattern): (raw: string) => boolean {
  if (pattern.kind === 'regexp') {
    const re = new RegExp(pattern.source, pattern.flags);
    return (raw) => {
      re.lastIndex = 0;
      return re.test(raw);
    };
  }
  const body = pattern.value
    .trim()
    .split(/\s+/u)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join('\\s+');
  const re = pattern.exact
    ? new RegExp(body === '' ? '^\\s*$' : `^\\s*${body}\\s*$`, 'u')
    : new RegExp(body, 'iu');
  return (raw) => re.test(raw);
}

function normalizeWebRoleName(raw: string): string {
  return raw.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
}

function compileWebRoleNameMatcher(pattern: TextPattern): (raw: string) => boolean {
  if (pattern.kind === 'regexp') {
    const re = new RegExp(pattern.source, pattern.flags);
    return (raw) => {
      re.lastIndex = 0;
      return re.test(normalizeWebRoleName(raw));
    };
  }
  const gap = '[\\s\\p{Co}]';
  const query = pattern.exact ? pattern.value : pattern.value.toUpperCase();
  const body = normalizeWebRoleName(query)
    .split(' ')
    .map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join(`${gap}+`);
  if (!pattern.exact) {
    const re = new RegExp(body, 'u');
    return (raw) => re.test(normalizeWebRoleName(raw).toUpperCase());
  }
  const re = new RegExp(body === '' ? `^${gap}*$` : `^${gap}*${body}${gap}*$`, 'u');
  return (raw) => re.test(normalizeWebRoleName(raw));
}

function scopeSelectors(scope: LocatorExpression | undefined): readonly string[] | undefined {
  if (scope === undefined) return [];
  if (scope.kind !== 'custom') return undefined;
  const node = webNode(scope);
  if (node.kind !== 'selector') return undefined;
  const outer = scopeSelectors(node.scope);
  return outer === undefined ? undefined : [...outer, node.selector];
}

function scopeChainsOf(expression: LocatorExpression): string[][] {
  return webNodesOf(expression).flatMap((node) => {
    if (node.kind !== 'selector' || node.scope === undefined) return [];
    const within = scopeSelectors(node.scope);
    return within === undefined ? [] : [[...within, node.selector]];
  });
}

function selectorNarrowPlan(expression: LocatorExpression): { readonly selector: string; readonly within: readonly string[]; readonly steps: readonly SelectorNarrowStep[] } | undefined {
  const reversed: SelectorNarrowStep[] = [];
  let current: LocatorExpression = expression;
  for (;;) {
    if (current.kind === 'index') {
      reversed.push({ kind: 'index', index: current.index });
      current = current.source;
      continue;
    }
    if (current.kind === 'filter' && current.has === undefined && current.hasNot === undefined) {
      if (current.hasNotText !== undefined) reversed.push({ kind: 'text', pattern: pagePattern(current.hasNotText, false, false), negate: true });
      if (current.hasText !== undefined) reversed.push({ kind: 'text', pattern: pagePattern(current.hasText, false, false), negate: false });
      current = current.source;
      continue;
    }
    if (current.kind === 'custom') {
      const node = webNode(current);
      const within = node.kind === 'selector' ? scopeSelectors(node.scope) : undefined;
      if (within !== undefined && reversed.length > 0) {
        return { selector: node.selector, within, steps: reversed.toReversed() };
      }
    }
    return undefined;
  }
}

function compileTestIdMatcher(pattern: TextPattern): (raw: string) => boolean {
  if (pattern.kind === 'regexp') {
    const re = new RegExp(pattern.source, pattern.flags);
    return (raw) => {
      re.lastIndex = 0;
      return re.test(raw);
    };
  }
  return (raw) => raw === pattern.value;
}

export interface Located {
  readonly nodes: readonly SemanticNode[];
  readonly screen?: EngineSnapshot;
  readonly homes?: readonly (RefHome | undefined)[];
}

export interface LocateOptions {
  readonly registry: CdpRefRegistry;
  readonly settings: ReadSettings;
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly store?: boolean;
}

export async function locate(page: CdpPage, requested: LocatorExpression, options: LocateOptions): Promise<Located> {
  const { registry, settings, deadline, signal } = options;
  const probe = frameProbe(requested);
  const observedFrames = probe === undefined ? undefined : registry.observedFrames(probe.id, probe.path);
  if (probe !== undefined && observedFrames === undefined) return { nodes: [] };
  const expression = probe === undefined ? requested : probe.selectors.reduceRight<LocatorExpression>(
    (source, value) => ({ kind: 'custom', type: 'frame', value, source }), probe.source,
  );
  validateWebExpression(expression);
  const framed = hasFrame(expression);
  if (framed) framesAlong(expression);
  const narrowPlan = framed ? undefined : selectorNarrowPlan(expression);
  const scopedSelector = hasScopedSelector(expression);
  const scopeChains = framed || narrowPlan !== undefined ? [] : scopeChainsOf(expression);
  const patterns = narrowPlan === undefined ? textPatternsOf(expression) : new Map<string, PageTextPattern>();
  const patternEntries = [...patterns.entries()];
  const labelPatterns = labelPatternsOf(expression);
  const labelPatternEntries = [...labelPatterns.entries()];
  const steps = framed ? frameChainSteps(expression) : undefined;
  const narrowFilter: AllCandidateFilter | undefined = narrowPlan === undefined ? undefined : { kind: 'keep' };
  const filter = framed ? undefined : (narrowFilter ?? directFilter(expression));
  const filtered = filter !== undefined || steps !== undefined;
  const displayValueQueried = filter?.kind !== 'displayValue' && allParts(expression).some((part) => part.kind === 'query' && part.query.kind === 'displayValue');
  const frameSelectors = framed && steps === undefined ? new Set<string>() : undefined;
  const listed = narrowPlan === undefined ? selectorsOf(expression, new Set(), frameSelectors) : new Set([narrowPlan.selector]);
  const selectors = steps === undefined ? [...listed] : [];
  const watch = framed || probe !== undefined || options.store === false || !readsOnlyMarkup(expression) ? undefined : registry.reserveIds(1);
  const attempt = async (keepWithin: readonly ScopedKeep[]): Promise<Located> => {
    const main = page.mainFrame;
    const missed: ScopedKeep[] = [];
    const keeps = (scopes: readonly string[], selector: string): boolean =>
      keepWithin.some((each) => each.selector === selector && each.scopes.length === scopes.length && each.scopes.every((id, at) => id === scopes[at]));
    const read = await walkFrames(
      {
        page,
        registry,
        settings,
        mode: 'all',
        enterFrames: framed,
        ...(frameSelectors === undefined ? {} : { frameSelectors: [...frameSelectors] }),
        selectors,
        ...(filter === undefined ? {} : { filter }),
        ...(patternEntries.length === 0 ? {} : { textPatterns: patternEntries.map(([, pattern]) => pattern) }),
        ...(labelPatternEntries.length === 0 ? {} : { labelPatterns: labelPatternEntries.map(([, pattern]) => pattern) }),
        ...(displayValueQueried ? { valued: true } : {}),
        ...(steps === undefined ? {} : { steps }),
        ...(observedFrames === undefined ? {} : { observedFrames }),
        ...(narrowPlan === undefined ? {} : { narrow: narrowPlan.steps, narrowWithin: narrowPlan.within }),
        ...(watch === undefined ? {} : { watch }),
        ...(scopeChains.length === 0 ? {} : { scopeChains }),
        ...(keepWithin.length === 0 ? {} : { keepWithin }),
        deadline,
        signal,
      },
      main,
      [],
      MAX_LOCATE_NODES,
    );
    if (observedFrames !== undefined) {
      if (read.frameDocuments.size !== observedFrames.length) return { nodes: [] };
      for (const { frameId, loaderId, mainWorldId } of observedFrames) {
        const current = page.frame(frameId);
        if (current?.loaderId !== loaderId || current.mainWorldId !== mainWorldId) return { nodes: [] };
      }
    }
    const order = new Map<string, number>();
    const byId = new Map<string, SemanticNode>();
    const index = (node: SemanticNode): void => {
      order.set(node.ref.id, order.size);
      byId.set(node.ref.id, node);
      for (const child of node.children ?? []) index(child);
    };
    index(read.tree);
    const roleQueried = read.ariaReads.size > 0 && allParts(expression).some((part) => part.kind === 'query' && part.query.kind === 'role');
    const valuedIds = read.valued;
    const offTree = (node: SemanticNode): boolean => read.ariaHidden.has(node.ref.id);
    const mixed = (node: SemanticNode): boolean => read.mixed.has(node.ref.id);
    const labels = (node: SemanticNode): readonly string[] | undefined => read.labels.get(node.ref.id);
    const answers = new Map<string, ReadonlySet<string>>(read.selected);
    const selectedOrder = new Map<string, ReadonlyMap<string, number>>(
      [...read.selected.entries()].map(([sel, set]) => [sel, new Map([...set].map((id, at) => [id, at]))]),
    );
    const position = (node: SemanticNode): number => order.get(node.ref.id) ?? Number.MAX_SAFE_INTEGER;
    const answerIn = (scope: string) => (part: CustomLocatorExpression, candidates: readonly SemanticNode[], resolve: (expression: LocatorExpression) => readonly SemanticNode[]): readonly SemanticNode[] => {
      if (part.type === TEXT_FILTER) {
        const passes = textFilters.get(part.value as string);
        return part.source === undefined || passes === undefined ? [] : resolve(part.source).filter((node) => passes(node.ref.id));
      }
      const node = webNode(part);
      if (node.kind === 'frame') throw unsupported('a frame locator resolves only through the frames it names');
      const ids = answers.get(node.selector);
      if (ids === undefined) return [];
      const marked = node.selector.startsWith(MARK);
      const found = candidates.filter((each) => ids.has(each.ref.id) && (marked || read.documentOf.get(each.ref.id) === scope));
      const placed = marked ? markOrder.get(node.selector) : selectedOrder.get(node.selector);
      return placed === undefined
        ? found.toSorted((a, b) => position(a) - position(b))
        : found.toSorted((a, b) => (placed.get(a.ref.id) ?? 0) - (placed.get(b.ref.id) ?? 0));
    };
    const markOrder = new Map<string, ReadonlyMap<string, number>>();
    const locatorOrder = (nodes: readonly SemanticNode[]): SemanticNode[] => {
      if (read.shadowOrder.size === 0) return [...nodes];
      const rank = (node: SemanticNode): number => read.shadowOrder.get(node.ref.id) ?? 0;
      return nodes.map((node, at) => ({ node, at })).toSorted((a, b) => rank(a.node) - rank(b.node) || a.at - b.at).map(({ node }) => node);
    };
    let marks = 0;
    const pruned = new Map<string, readonly SemanticNode[]>();
    const documentRoots = (scope: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
      const known = pruned.get(scope);
      if (known !== undefined) return known;
      const prune = (node: SemanticNode): SemanticNode => {
        const children = node.children?.filter((child) => read.documentOf.get(child.ref.id) === scope).map(prune);
        return children === undefined ? node : { ...node, children };
      };
      const made = roots.map(prune);
      pruned.set(scope, made);
      return made;
    };
    const markDocuments = new Map<string, string>();
    const markOf = (matched: readonly SemanticNode[], document: string): CustomLocatorExpression => {
      marks += 1;
      const mark = `${MARK}${marks}`;
      answers.set(mark, new Set(matched.map((node) => node.ref.id)));
      markOrder.set(mark, new Map(matched.map((node, at) => [node.ref.id, at])));
      markDocuments.set(mark, document);
      return selectorNode(mark);
    };
    const scopedMatches = async (selector: string, scopes: readonly SemanticNode[], document: string): Promise<SemanticNode[]> => {
      const ids: string[] = [];
      for (const each of scopes) {
        const home = each.ref.id === ROOT_NODE_ID ? registry.lookup(each.ref) : read.homes.get(each.ref.id);
        if (home !== undefined && home.frameId === document) ids.push(home.registryId);
      }
      if (ids.length === 0) return [];
      const rootRegistryId = registry.lookup(read.tree.ref).registryId;
      const answer = await page.callFunction(document, SCOPED_QUERY, [{ value: ids }, { value: selector }]);
      if (answer.value === null) throw detachedScope();
      const found = Array.isArray(answer.value) ? (answer.value as unknown[]) : [];
      const nodes = found.map((id) => (typeof id === 'string' ? byId.get(id === rootRegistryId ? ROOT_NODE_ID : id) : undefined));
      if (!framed && document === main && nodes.includes(undefined) && !keeps(ids, selector)) missed.push({ scopes: ids, selector });
      return nodes.flatMap((node) => (node === undefined || read.documentOf.get(node.ref.id) !== document ? [] : [node]));
    };
    const documentIn = (part: LocatorExpression): string | undefined => {
      switch (part.kind) {
        case 'custom':
          if (part.type === TEXT_FILTER) return part.source === undefined ? undefined : documentIn(part.source);
          return typeof part.value === 'string' ? markDocuments.get(part.value) : undefined;
        case 'filter':
        case 'index':
          return documentIn(part.source);
        case 'union': {
          const left = documentIn(part.left);
          return left === documentIn(part.right) ? left : undefined;
        }
        default:
          return undefined;
      }
    };
    const spansDocuments = (part: LocatorExpression, scope: string): boolean => {
      switch (part.kind) {
        case 'union':
          return (documentIn(part.left) ?? scope) !== (documentIn(part.right) ?? scope) || spansDocuments(part.left, scope) || spansDocuments(part.right, scope);
        case 'filter':
        case 'index':
          return spansDocuments(part.source, scope);
        case 'custom':
          return part.type === TEXT_FILTER && part.source !== undefined && spansDocuments(part.source, scope);
        default:
          return false;
      }
    };
    const oneDocument = (part: LocatorExpression, scope: string): void => {
      if (spansDocuments(part, scope)) throw unsupported('a locator chained from or() of locators in different frames cannot be resolved: build it in each frame');
    };
    const resolveOptions = (document: string) => ({ textQuery: 'text' as const, roleHidden: offTree, mixed, labels, custom: answerIn(document) });
    const textMatches = new Map<string, Set<string>>(patternEntries.map(([key], at) => [key, read.textMatches[at] ?? new Set<string>()]));
    const labelMatches = new Map<string, Set<string>>(labelPatternEntries.map(([key], at) => [key, read.labelMatches[at] ?? new Set<string>()]));
    const textFilters = new Map<string, (id: string) => boolean>();
    const textFilterOf = (source: LocatorExpression, hasText: TextPattern | undefined, hasNotText: TextPattern | undefined): LocatorExpression => {
      const has = hasText === undefined ? undefined : textMatches.get(JSON.stringify(pagePattern(hasText)));
      const hasNot = hasNotText === undefined ? undefined : textMatches.get(JSON.stringify(pagePattern(hasNotText)));
      const key = String(textFilters.size);
      textFilters.set(key, (id) => (hasText === undefined || has?.has(id) === true) && hasNot?.has(id) !== true);
      return { kind: 'custom', type: TEXT_FILTER, value: key, source };
    };
    const roleTreeCache = new Map<string, readonly SemanticNode[]>();
    const roleDocumentRoots = (document: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
      if (!roleQueried) return roots;
      const cached = roleTreeCache.get(document);
      if (cached !== undefined) return cached;
      const adjust = (node: SemanticNode): SemanticNode => {
        const aria = read.ariaReads.get(node.ref.id);
        const children = node.children?.map(adjust);
        if (aria !== undefined) {
          const { role: _oldRole, name: _oldName, level: _oldLevel, ...rest } = node;
          return {
            ...rest,
            ...(aria.role === null ? {} : { role: aria.role }),
            ...(aria.name === null ? {} : { name: aria.name }),
            ...(aria.level === null ? {} : { level: aria.level }),
            ...(aria.states === undefined ? {} : { states: { ...node.states, ...aria.states } }),
            ...(children === undefined ? {} : { children }),
          };
        }
        return children === undefined ? node : { ...node, children };
      };
      const built = roots.map(adjust);
      roleTreeCache.set(document, built);
      return built;
    };
    type QueryPart = Extract<LocatorExpression, { kind: 'query' }>;
    const pagePredicate = (query: QueryPart['query']): ((node: SemanticNode) => boolean) | undefined => {
      if (query.kind === 'text') {
        const key = JSON.stringify(pagePattern(query.value, query.value.kind === 'string' && query.value.exact, true));
        const ids = textMatches.get(key);
        return (node) => ids?.has(node.ref.id) === true;
      }
      if (query.kind === 'label' && !(query.value.kind === 'string' && query.value.exact)) {
        const ids = labelMatches.get(JSON.stringify(pagePattern(query.value, false, false)));
        return (node) => ids?.has(node.ref.id) === true;
      }
      if (query.kind === 'placeholder' || query.kind === 'testId') {
        const test = query.kind === 'placeholder' ? compilePlaceholderMatcher(query.value) : compileTestIdMatcher(query.value);
        return (node) => {
          const raw = query.kind === 'placeholder' ? node.attributes?.['placeholder'] : node.testId;
          return raw !== undefined && test(raw);
        };
      }
      return undefined;
    };
    const pageMatcher = (query: QueryPart['query']) => {
      const matches = pagePredicate(query);
      if (matches === undefined) return undefined;
      return (roots: readonly SemanticNode[], scoped: boolean, document?: string): SemanticNode[] => {
        const found: SemanticNode[] = [];
        const visit = (node: SemanticNode): void => {
          const inDocument = document === undefined || read.documentOf.get(node.ref.id) === document;
          if (inDocument && (query.visible !== true || node.states?.hidden !== true) && matches(node)) found.push(node);
          for (const child of node.children ?? []) visit(child);
        };
        for (const root of roots) {
          if (!scoped || query.kind === 'text') {
            visit(root);
          } else {
            for (const child of root.children ?? []) visit(child);
          }
        }
        return locatorOrder(found);
      };
    };
    const inScopeOrder = (scopes: readonly SemanticNode[], find: (scope: SemanticNode) => readonly SemanticNode[]): SemanticNode[] => {
      const ordered = new Map<string, SemanticNode>();
      for (const scope of scopes) {
        for (const node of find(scope)) {
          if (!ordered.has(node.ref.id)) ordered.set(node.ref.id, node);
        }
      }
      return [...ordered.values()];
    };
    const prepareQuery = (part: QueryPart) => {
      if (part.query.kind !== 'role') {
        const restore = (nodes: readonly SemanticNode[]) => {
          if (part.query.kind !== 'displayValue' || !displayValueQueried) return nodes;
          return nodes.filter((node) => valuedIds.has(node.ref.id));
        };
        return { query: part, restore };
      }
      const { name, ...withoutName } = part.query;
      const matcher = name === undefined ? undefined : compileWebRoleNameMatcher(name);
      const roleName = (node: SemanticNode): string => {
        const aria = read.ariaReads.get(node.ref.id);
        if (aria === undefined) return node.name ?? '';
        const raw = aria.rawName !== undefined ? aria.rawName : aria.name;
        return raw ?? '';
      };
      const restore = (nodes: readonly SemanticNode[]) => {
        const found = matcher === undefined ? nodes : nodes.filter((node) => matcher(roleName(node)));
        return roleQueried ? found.map((node) => byId.get(node.ref.id) ?? node) : found;
      };
      return { query: { ...part, query: withoutName }, restore };
    };
    const scopeRoots = new Map<string, readonly SemanticNode[]>([[main, [read.tree]]]);
    const filterCandidates = async (
      part: Extract<LocatorExpression, { kind: 'filter' }>,
      source: LocatorExpression,
      scope: string,
    ): Promise<LocatorExpression> => {
      if (part.has !== undefined || part.hasNot !== undefined) oneDocument(source, scope);
      const inside = documentIn(source) ?? scope;
      const { hasText, hasNotText } = part;
      const kept = hasText === undefined && hasNotText === undefined ? source : textFilterOf(source, hasText, hasNotText);
      if (part.has === undefined && part.hasNot === undefined) return kept;
      const path = framesAlong(part.source);
      const relative = (branch: LocatorExpression | undefined): LocatorExpression | undefined => {
        if (branch === undefined) return undefined;
        const found = relativeTo(branch, path);
        if (found === undefined) throw unsupported("a filter's has or hasNot locator must be in the same frame as the locator it filters");
        return found;
      };
      const has = relative(part.has);
      const hasNot = relative(part.hasNot);
      const baseRoots = documentRoots(inside, scopeRoots.get(inside) ?? []);
      const candidates = resolveExpression(kept, baseRoots, resolveOptions(inside));
      if (candidates.length === 0) return markOf([], inside);
      const roleById = new Map<string, SemanticNode>();
      if (roleQueried) {
        const indexRole = (node: SemanticNode): void => {
          roleById.set(node.ref.id, node);
          for (const child of node.children ?? []) indexRole(child);
        };
        for (const root of roleDocumentRoots(inside, baseRoots)) indexRole(root);
      }
      const candidateSelectors = new Set<string>();
      const collectDirectSelectors = (expr: LocatorExpression | undefined): void => {
        if (expr === undefined) return;
        switch (expr.kind) {
          case 'custom': {
            const node = webNode(expr);
            if (node.kind === 'selector' && node.scope === undefined && !node.selector.startsWith(MARK) && needsCandidateScope(node.selector)) {
              candidateSelectors.add(node.selector);
            }
            break;
          }
          case 'index':
            collectDirectSelectors(expr.source);
            break;
          case 'union':
            collectDirectSelectors(expr.left);
            collectDirectSelectors(expr.right);
            break;
          case 'filter':
            collectDirectSelectors(expr.source);
            break;
          case 'query':
            if (expr.scope !== undefined) collectDirectSelectors(expr.scope);
            break;
        }
      };
      collectDirectSelectors(has);
      collectDirectSelectors(hasNot);
      const rootRegistryId = registry.lookup(read.tree.ref).registryId;
      const idByNode = new Map<string, string>();
      const registryIds: string[] = [];
      if (candidateSelectors.size > 0) {
        for (const candidate of candidates) {
          const home = candidate.ref.id === ROOT_NODE_ID ? registry.lookup(candidate.ref) : read.homes.get(candidate.ref.id);
          if (home !== undefined && home.frameId === inside) {
            idByNode.set(candidate.ref.id, home.registryId);
            registryIds.push(home.registryId);
          }
        }
      }
      const answer: unknown = registryIds.length === 0
        ? {}
        : (await page.callFunction(inside, CANDIDATE_SCOPED_QUERY, [{ value: registryIds }, { value: [...candidateSelectors] }])).value;
      if (answer === null) throw detachedScope();
      const table = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, Record<string, unknown>>;
      if (!framed && inside === main) {
        for (const id of registryIds) {
          for (const selector of candidateSelectors) {
            const raw = table[id]?.[selector];
            const unread = Array.isArray(raw) && raw.some((item) => item !== rootRegistryId && (typeof item !== 'string' || !byId.has(item)));
            if (unread && !keeps([id], selector)) missed.push({ scopes: [id], selector });
          }
        }
      }
      const selectorMatches = (root: SemanticNode, ids: ReadonlySet<string>): SemanticNode[] => {
        const out: SemanticNode[] = [];
        const visit = (node: SemanticNode): void => {
          if (ids.has(node.ref.id) && read.documentOf.get(node.ref.id) === inside) out.push(node);
          for (const child of node.children ?? []) visit(child);
        };
        for (const child of root.children ?? []) visit(child);
        return locatorOrder(out);
      };
      const evalInSubtree = async (
        expr: LocatorExpression,
        subRoot: SemanticNode,
        override?: ReadonlyMap<string, ReadonlySet<string>>,
      ): Promise<SemanticNode[]> => {
        switch (expr.kind) {
          case 'query': {
            if (expr.scope !== undefined) {
              const scopes = await evalInSubtree(expr.scope, subRoot, override);
              const seen = new Set<string>();
              const ordered: SemanticNode[] = [];
              const unscoped: LocatorExpression = { kind: 'query', query: expr.query };
              for (const each of scopes) {
                for (const node of await evalInSubtree(unscoped, each)) {
                  if (seen.has(node.ref.id)) continue;
                  seen.add(node.ref.id);
                  ordered.push(node);
                }
              }
              return ordered;
            }
            const collect = pageMatcher(expr.query);
            if (collect !== undefined) {
              const sameDocument = expr.query.kind === 'text' || expr.query.kind === 'label';
              return collect([subRoot], true, sameDocument ? inside : undefined);
            }
            const root = expr.query.kind === 'role' ? (roleById.get(subRoot.ref.id) ?? subRoot) : subRoot;
            const { query, restore } = prepareQuery(expr);
            return locatorOrder(restore(resolveExpression(query, root.children ?? [], resolveOptions(inside))));
          }
          case 'custom': {
            const node = webNode(expr);
            if (node.kind === 'frame') throw unsupported("a filter's has or hasNot locator must be in the same frame as the locator it filters");
            if (node.scope !== undefined) {
              const scopes = await evalInSubtree(node.scope, subRoot, override);
              return scopedMatches(node.selector, scopes, inside);
            }
            const precomputed = override?.get(node.selector);
            if (precomputed !== undefined) {
              const found: SemanticNode[] = [];
              for (const id of precomputed) {
                const matchedNode = byId.get(id);
                if (matchedNode !== undefined) found.push(matchedNode);
              }
              return found;
            }
            if (needsCandidateScope(node.selector)) {
              return scopedMatches(node.selector, [subRoot], inside);
            }
            const ids = answers.get(node.selector);
            if (ids === undefined) return [];
            return selectorMatches(subRoot, ids);
          }
          case 'index': {
            const items = await evalInSubtree(expr.source, subRoot, override);
            if (expr.index === 'first') return items.slice(0, 1);
            if (expr.index === 'last') return items.slice(-1);
            const picked = items[expr.index];
            return picked === undefined ? [] : [picked];
          }
          case 'filter': {
            let items = await evalInSubtree(expr.source, subRoot, override);
            if (expr.hasText !== undefined) {
              const hasIds = textMatches.get(JSON.stringify(pagePattern(expr.hasText, false, false)));
              items = items.filter((item) => hasIds?.has(item.ref.id) === true);
            }
            if (expr.hasNotText !== undefined) {
              const hasNotIds = textMatches.get(JSON.stringify(pagePattern(expr.hasNotText, false, false)));
              items = items.filter((item) => hasNotIds?.has(item.ref.id) !== true);
            }
            if (expr.has === undefined && expr.hasNot === undefined) return items;
            const surviving: SemanticNode[] = [];
            for (const item of items) {
              if (expr.has !== undefined && (await evalInSubtree(expr.has, item)).length === 0) continue;
              if (expr.hasNot !== undefined && (await evalInSubtree(expr.hasNot, item)).length > 0) continue;
              surviving.push(item);
            }
            return surviving;
          }
          case 'union': {
            const left = await evalInSubtree(expr.left, subRoot, override);
            const right = await evalInSubtree(expr.right, subRoot, override);
            const merged = new Map<string, SemanticNode>();
            for (const item of [...left, ...right]) merged.set(item.ref.id, item);
            return [...merged.values()].toSorted((a, b) => position(a) - position(b));
          }
        }
      };
      const overridesFor = (candidate: SemanticNode): Map<string, Set<string>> => {
        const regId = idByNode.get(candidate.ref.id);
        const per = regId === undefined ? undefined : table[regId];
        const override = new Map<string, Set<string>>();
        for (const selector of candidateSelectors) {
          const raw = per?.[selector];
          const set = new Set<string>();
          if (Array.isArray(raw)) {
            for (const item of raw) {
              const normalized: unknown = inside === main && item === rootRegistryId ? ROOT_NODE_ID : item;
              if (typeof normalized === 'string') set.add(normalized);
            }
          }
          override.set(selector, set);
        }
        return override;
      };
      const keptCandidates: SemanticNode[] = [];
      for (const candidate of candidates) {
        const override = overridesFor(candidate);
        if (has !== undefined && (await evalInSubtree(has, candidate, override)).length === 0) continue;
        if (hasNot !== undefined && (await evalInSubtree(hasNot, candidate, override)).length > 0) continue;
        keptCandidates.push(candidate);
      }
      return markOf(keptCandidates, inside);
    };
    const rewrite = async (part: LocatorExpression, scope: string): Promise<LocatorExpression> => {
      switch (part.kind) {
        case 'custom': {
          const node = webNode(part);
          if (node.kind === 'selector') {
            if (node.scope === undefined) {
              if (read.shadowOrder.size === 0 || node.selector.startsWith(MARK)) return part;
              const roots = documentRoots(scope, scopeRoots.get(scope) ?? []);
              return markOf(resolveExpression(part, roots, resolveOptions(scope)), scope);
            }
            if (node.scope.kind === 'query' && node.scope.query.kind === 'displayValue') throw unsupported('a selector cannot be scoped under a display-value query: the page has no element query for a field\'s current value');
            const within = await rewrite(node.scope, scope);
            oneDocument(within, scope);
            const document = documentIn(within) ?? scope;
            const scopes = resolveExpression(within, documentRoots(document, scopeRoots.get(document) ?? []), resolveOptions(document));
            return markOf(await scopedMatches(node.selector, scopes, document), document);
          }
          const matched = [...(answers.get(node.selector) ?? [])].filter((id) => read.documentOf.get(id) === scope);
          if (matched.length === 0) throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${JSON.stringify(node.selector)}`, { retryable: true });
          if (matched.length > 1) throw new EngineError('FRAME_AMBIGUOUS', `${matched.length} frames match ${JSON.stringify(node.selector)}`, { retryable: false });
          const element = matched[0]!;
          if (!read.frameElements.has(element)) throw new TestError('INVALID_LOCATOR', `the frame selector ${JSON.stringify(node.selector)} matches an element that is not an <iframe>`);
          if (read.crashedFrames.has(element)) {
            throw new EngineError('ENGINE_FAILURE', `the frame ${JSON.stringify(node.selector)} crashed: reload the page, or load a new document in the frame`, { retryable: false });
          }
          const iframe = byId.get(element);
          const inner = read.frameDocuments.get(element);
          if (read.loadingFrames.has(element)) throw stale(`the frame ${JSON.stringify(node.selector)} is still loading its first document`);
          const documents = (iframe?.children ?? []).filter((child) => inner !== undefined && read.documentOf.get(child.ref.id) === inner);
          if (inner === undefined || documents.length === 0) throw new EngineError('FRAME_NOT_FOUND', `the frame ${JSON.stringify(node.selector)} has no document to read yet`, { retryable: true });
          scopeRoots.set(inner, documents);
          const source = await rewrite(node.source, inner);
          const within = documentIn(source) ?? inner;
          return markOf(resolveExpression(source, documents, resolveOptions(within)), within);
        }
        case 'query': {
          const within = part.scope === undefined ? undefined : await rewrite(part.scope, scope);
          if (within !== undefined) oneDocument(within, scope);
          const document = (within === undefined ? undefined : documentIn(within)) ?? scope;
          const baseRoots = documentRoots(document, scopeRoots.get(document) ?? []);
          const collect = pageMatcher(part.query);
          if (collect !== undefined) {
            if (within === undefined) return markOf(collect(baseRoots, false), document);
            const scopes = resolveExpression(within, baseRoots, resolveOptions(document));
            return markOf(inScopeOrder(scopes, (each) => collect([each], true)), document);
          }
          const roots = part.query.kind === 'role' ? roleDocumentRoots(document, baseRoots) : baseRoots;
          const { query, restore } = prepareQuery(part);
          const find = (expr: LocatorExpression) => locatorOrder(restore(resolveExpression(expr, roots, resolveOptions(document))));
          if (within !== undefined && read.shadowOrder.size > 0) {
            const scopes = resolveExpression(within, baseRoots, resolveOptions(document));
            return markOf(inScopeOrder(scopes, (each) => find({ ...query, scope: markOf([each], document) })), document);
          }
          return markOf(find(within === undefined ? query : { ...query, scope: within }), document);
        }
        case 'filter':
          return filterCandidates(part, await rewrite(part.source, scope), scope);
        case 'index': {
          const source = await rewrite(part.source, scope);
          if (read.shadowOrder.size === 0) return { ...part, source };
          const document = documentIn(source) ?? scope;
          const roots = documentRoots(document, scopeRoots.get(document) ?? []);
          return markOf(resolveExpression({ ...part, source }, roots, resolveOptions(document)), document);
        }
        case 'union': {
          const left = await rewrite(part.left, scope);
          const right = await rewrite(part.right, scope);
          if (read.shadowOrder.size === 0) return { ...part, left, right };
          const document = documentIn(left) ?? documentIn(right) ?? scope;
          const roots = documentRoots(document, scopeRoots.get(document) ?? []);
          return markOf(resolveExpression({ ...part, left, right }, roots, resolveOptions(document)), document);
        }
      }
    };
    if (read.truncatedByDeadline && !read.truncatedByLimit) {
      throw new EngineError('OPERATION_TIMEOUT', 'reading the page timed out', { retryable: false });
    }
    let resolved: LocatorExpression;
    const hasFilter = allParts(expression).some((part) => part.kind === 'filter' && (part.has !== undefined || part.hasNot !== undefined));
    const hasWebRawQuery = allParts(expression).some((part) =>
      part.kind === 'query' && (part.query.kind === 'placeholder' || part.query.kind === 'testId' || (part.query.kind === 'role' && part.query.name !== undefined)),
    );
    const needsPageMatches = roleQueried || displayValueQueried || hasWebRawQuery || patterns.size > 0 || labelPatterns.size > 0;
    const needsScope = framed || scopedSelector || read.shadowOrder.size > 0 || hasFilter;
    const rewrote = narrowPlan === undefined && (needsPageMatches || needsScope);
    try {
      if (narrowPlan !== undefined) resolved = selectorNode(narrowPlan.selector);
      else resolved = rewrote ? await rewrite(expression, main) : expression;
    } catch (cause) {
      if (steps !== undefined && cause instanceof EngineError && (cause.code === 'FRAME_NOT_FOUND' || cause.code === 'FRAME_AMBIGUOUS')) await validateSelectors(page, settings, registry, steps);
      throw cause;
    }
    if (missed.length > 0) return attempt([...keepWithin, ...missed]);
    const rawMatched = resolveExpression(resolved, [read.tree], resolveOptions(documentIn(resolved) ?? main));
    const matched = rewrote || narrowPlan !== undefined ? rawMatched : locatorOrder(rawMatched);
    if (read.truncatedByLimit) {
      throw new EngineError('ENGINE_FAILURE', `the locator collected more than ${MAX_LOCATE_NODES} candidate elements; narrow the query to at most ${MAX_LOCATE_NODES} candidates`, { retryable: false });
    }
    if (read.truncated) {
      throw stale(`the page was read only in part (a frame changed under the read), so its matches may not be all of them`);
    }
    if (probe !== undefined && !matched.some((node) => node.ref.id === probe.id)) return { nodes: [] };
    if (options.store === false) {
      return { nodes: [], homes: matched.map((node) => (node.ref.id === ROOT_NODE_ID ? registry.lookup(node.ref) : read.homes.get(node.ref.id))) };
    }
    const unique = matched.length === 1 ? { expression: requested, settings, ...(watch === undefined ? {} : { watch }) } : undefined;
    const nodes = matched.map((node) => {
      const { children: _children, ...rest } = node;
      if (node.ref.id === ROOT_NODE_ID) return rest;
      const home = read.homes.get(node.ref.id);
      if (home === undefined) return rest;
      const id = `n${registry.reserveIds(1)}`;
      registry.storeLocated(id, unique === undefined ? home : { ...home, unique });
      return { ...rest, ref: { ...node.ref, id } };
    });
    if (filtered) return { nodes };
    const screen: EngineSnapshot = { location: read.location, root: read.tree, viewport: read.main.viewport };
    return { nodes, screen };
  };
  return readThroughNavigation(page, deadline, signal, () => attempt([]));
}

async function validateSelectors(page: CdpPage, settings: ReadSettings, registry: CdpRefRegistry, steps: readonly WalkStep[]): Promise<void> {
  const unvalidated = [...new Set(steps.slice(1).flatMap((step) => step.selectors))];
  if (unvalidated.length === 0) return;
  const check = await readDocument(page, page.mainFrame, { ...settings }, {
    mode: { kind: 'all', maxNodes: 1, idSeed: registry.reserveIds(1), filter: { kind: 'role', role: '' } },
    selectors: unvalidated,
  });
  const invalid = Object.entries(check.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a selector the page can read: ${invalid[1]}`);
}
