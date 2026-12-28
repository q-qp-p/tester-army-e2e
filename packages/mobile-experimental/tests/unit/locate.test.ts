import { describe, expect, it } from 'vitest';
import type { LocatorExpression, SemanticQuery, TextPattern } from '@e2e-dev/core/engine';
import { resolveExpression } from '../../src/locate.ts';
import { projectSnapshot } from '../../src/nodes.ts';
import type { MobilePlatform } from '../../src/options.ts';
import { ANDROID_APP_PACKAGE, ANDROID_ID_NODES, PHONE, rawNodes, SETTINGS_NODES, type NodeFixture } from '../helpers/screens.ts';

function project(nodes: readonly NodeFixture[]) {
  let counter = 0;
  return projectSnapshot(rawNodes(nodes), { mintId: () => `n${++counter}`, viewport: PHONE });
}

function exact(value: string): TextPattern {
  return { kind: 'string', value, exact: true };
}

function query(kind: 'role' | 'label' | 'placeholder' | 'text' | 'displayValue' | 'testId', value: string, extra: object = {}): LocatorExpression {
  return { kind: 'query', query: { kind, value: exact(value), ...extra } };
}

function finder(platform: MobilePlatform, nodes: readonly NodeFixture[]): (kind: Parameters<typeof query>[0], value: string) => (string | undefined)[] {
  const { index } = project(nodes);
  return (kind, value) => resolveExpression(query(kind, value), index, platform).map((entry) => entry.node.testId);
}

function names(expression: LocatorExpression): string[] {
  const { index } = project(SETTINGS_NODES);
  return resolveExpression(expression, index, 'ios').map((entry) => entry.node.name ?? '');
}

describe('locator expressions over a device snapshot', () => {
  it('answers role queries with name filters and skips hidden nodes', () => {
    expect(names(query('role', 'button'))).toEqual(['Back']);
    expect(names(query('role', 'button', { name: exact('Back') }))).toEqual(['Back']);
    expect(names(query('role', 'button', { name: { kind: 'regexp', source: '^ba', flags: 'i' } }))).toEqual(['Back']);
    expect(names(query('role', 'switch', { states: { checked: true } }))).toEqual([]);
    expect(names(query('role', 'switch', { states: { checked: false } }))).toEqual(['Airplane Mode']);
  });

  it('reads a SwiftUI DisclosureGroup as a button that is open or closed', () => {
    const group = (expanded: boolean, y: number): NodeFixture[] => [
      { depth: 1, role: 'DisclosureTriangle', label: 'Advanced', expanded, rect: { x: 0, y, width: 390, height: 28 } },
      { depth: 2, role: 'StaticText', label: 'Advanced', rect: { x: 0, y, width: 390, height: 28 } },
    ];
    const { index } = project([{ depth: 0, role: 'Application', label: 'Lab' }, ...group(true, 100), ...group(false, 200)]);
    const groups = resolveExpression(query('role', 'button', { name: exact('Advanced') }), index, 'ios');
    expect(groups.map((entry) => entry.node.states)).toEqual([{ expanded: true }, { expanded: false }]);
  });

  it('matches expanded: false on a collapsed node only, not on one that cannot expand', () => {
    const nodes: NodeFixture[] = [
      { depth: 0, role: 'application', label: 'Shop', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 1, role: 'Other', label: 'Size', value: 'combo box, collapsed', roleDescription: 'combo box', rect: { x: 0, y: 100, width: 390, height: 44 } },
      { depth: 1, role: 'Other', label: 'Color', value: 'combo box, expanded', roleDescription: 'combo box', rect: { x: 0, y: 150, width: 390, height: 44 } },
      { depth: 1, role: 'Other', label: 'Store', value: 'combo box', roleDescription: 'combo box', rect: { x: 0, y: 200, width: 390, height: 44 } },
    ];
    const { index } = project(nodes);
    const combos = (states: SemanticQuery['states']): string[] =>
      resolveExpression(query('role', 'combobox', { states }), index, 'ios').map((entry) => entry.node.name ?? '');
    expect(combos({ expanded: false })).toEqual(['Size']);
    expect(combos({ expanded: true })).toEqual(['Color']);
    expect(combos({})).toEqual(['Size', 'Color', 'Store']);
    expect(combos({ pressed: false })).toEqual(['Size', 'Color', 'Store']);
  });

  it('matches a mixed checkbox on neither checked state', () => {
    const nodes: NodeFixture[] = [
      { depth: 0, role: 'application', label: 'Shop', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 1, role: 'checkbox', label: 'All', checked: 'mixed', rect: { x: 0, y: 100, width: 390, height: 44 } },
      { depth: 1, role: 'checkbox', label: 'Milk', checked: false, rect: { x: 0, y: 150, width: 390, height: 44 } },
      { depth: 1, role: 'Other', label: 'Some', value: 'checkbox, mixed', roleDescription: 'checkbox', checked: 'mixed', rect: { x: 0, y: 200, width: 390, height: 44 } },
    ];
    const { index } = project(nodes);
    const boxes = (states: SemanticQuery['states']): string[] =>
      resolveExpression(query('role', 'checkbox', { states }), index, 'ios').map((entry) => entry.node.name ?? '');
    expect(boxes({ checked: false })).toEqual(['Milk']);
    expect(boxes({ checked: true })).toEqual([]);
    expect(boxes({})).toEqual(['All', 'Milk', 'Some']);
  });

  it('drops hidden nodes from any query kind when it says visible', () => {
    expect(names(query('text', 'Hidden'))).toEqual(['Hidden']);
    expect(names(query('text', 'Hidden', { visible: true }))).toEqual([]);
    expect(names(query('role', 'button', { states: { hidden: true }, visible: true }))).toEqual(['Back']);
    expect(names(query('label', 'Search', { visible: true }))).toEqual(['Search']);
    expect(names({ kind: 'index', source: query('text', 'About', { visible: true }), index: 'last' })).toEqual(['About']);
  });

  it('answers label, text, display value, and test id queries', () => {
    expect(names(query('label', 'Search'))).toEqual(['Search']);
    expect(names(query('text', 'About'))).toEqual(['About']);
    expect(names({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'abo', exact: false } } })).toEqual([
      'About',
    ]);
    expect(names(query('displayValue', 'wifi'))).toEqual(['Search']);
    expect(names(query('displayValue', 'hunter2'))).toEqual([]);
    expect(names(query('testId', 'ABOUT'))).toEqual(['About']);
    expect(names(query('placeholder', 'anything'))).toEqual([]);
  });

  it('finds a described Android node by the text it shows, and by its description only as a label', () => {
    const found = finder('android', [
      { role: 'android.view.View', identifier: 'inventory-header', label: 'Plain controls, every state exposed', contentDescription: 'Inventory heading', heading: true },
      { role: 'android.widget.EditText', identifier: 'name-input', label: 'Ada Lovelace', value: 'Ada Lovelace', contentDescription: 'Name field', placeholder: 'Type your name', editable: true },
      { role: 'android.widget.EditText', identifier: 'key-input', label: 'Key echo', contentDescription: 'Key echo field', placeholder: 'Key echo', editable: true, hintShowing: true },
    ]);
    expect(found('text', 'Plain controls, every state exposed')).toEqual(['inventory-header']);
    expect(found('text', 'Inventory heading')).toEqual([]);
    expect(found('label', 'Inventory heading')).toEqual(['inventory-header']);
    expect(found('text', 'Ada Lovelace')).toEqual(['name-input']);
    expect(found('text', 'Name field')).toEqual([]);
    expect(found('label', 'Name field')).toEqual(['name-input']);
    expect(found('text', 'Key echo')).toEqual(['key-input']);
    expect(found('text', 'Key echo field')).toEqual([]);
    expect(found('label', 'Key echo field')).toEqual(['key-input']);
    expect(found('placeholder', 'Key echo')).toEqual(['key-input']);
  });

  it('finds an iOS node by its one label as text and as label', () => {
    const found = finder('ios', [{ role: 'TextField', identifier: 'name-input', label: 'Name field', value: 'Ada Lovelace', placeholder: 'Type your name', editable: true }]);
    expect(found('text', 'Name field')).toEqual(['name-input']);
    expect(found('label', 'Name field')).toEqual(['name-input']);
    expect(found('text', 'Ada Lovelace')).toEqual([]);
    expect(found('displayValue', 'Ada Lovelace')).toEqual(['name-input']);
  });

  it('finds a node that shows no text by its name', () => {
    const { index } = project([{ depth: 0, role: 'android.widget.ImageButton', contentDescription: 'Close' }]);
    expect(index[0]?.node).toMatchObject({ name: 'Close' });
    expect(index[0]?.node.text).toBeUndefined();
    expect(resolveExpression(query('text', 'Close'), index, 'android')).toHaveLength(1);
  });

  it('keeps separate matching siblings and scopes a filter to its own subtree, even with nested scopes', () => {
    const { index } = project([
      { depth: 0, role: 'Cell', identifier: 'outer', label: 'Offer' },
      { depth: 1, role: 'Cell', identifier: 'inner', label: 'Offer' },
      { depth: 2, role: 'Other' },
      { depth: 3, role: 'StaticText', identifier: 'leaf', label: 'Offer' },
      { depth: 1, role: 'StaticText', identifier: 'price', label: 'Free' },
      { depth: 0, role: 'Cell', identifier: 'next', label: 'Offer' },
    ]);
    const cells = query('role', 'listitem');
    const ids = (expression: LocatorExpression) => resolveExpression(expression, index, 'ios').map((entry) => entry.node.testId);
    expect(ids(query('label', 'Offer'))).toEqual(['leaf', 'next']);
    expect(ids({ kind: 'query', query: { kind: 'role', value: exact('text') }, scope: cells })).toEqual(['leaf', 'price']);
    expect(ids({ kind: 'filter', source: cells, hasText: exact('Offer'), hasNot: query('text', 'Free') })).toEqual(['inner', 'next']);
    expect(ids({ kind: 'filter', source: cells, has: query('text', 'Offer'), hasNotText: exact('Free') })).toEqual(['inner']);
  });

  it('answers text and label queries with the innermost match when an ancestor echoes the text', () => {
    const { index } = project(SETTINGS_NODES);
    const matches = resolveExpression(query('text', 'About'), index, 'ios');
    expect(matches.map((entry) => entry.node.role)).toEqual(['text']);
    expect(resolveExpression(query('label', 'About'), index, 'ios').map((entry) => entry.node.role)).toEqual(['text']);
    expect(names(query('role', 'listitem', { name: exact('About') }))).toEqual(['About']);
    expect(names({ kind: 'filter', source: query('role', 'listitem'), hasText: exact('About') })).toEqual(['About']);
  });

  it('resolves a label query to the text field inside the host view iOS wraps a React Native input in', () => {
    const { index } = project(
      [
        { depth: 0, role: 'Application', label: 'Benchmark' },
        { depth: 1, role: 'Other', label: 'Name field' },
        { depth: 2, role: 'TextField', label: 'Name field', value: 'Ada', identifier: 'name-input' },
        { depth: 1, role: 'Other', label: 'Passphrase field' },
        { depth: 2, role: 'SecureTextField', label: 'Passphrase field' },
      ],
    );
    const field = resolveExpression(query('label', 'Name field'), index, 'ios');
    expect(field.map((entry) => [entry.node.role, entry.node.testId])).toEqual([['textbox', 'name-input']]);
    const pattern: LocatorExpression = { kind: 'query', query: { kind: 'label', value: { kind: 'regexp', source: 'field$', flags: '' } } };
    expect(resolveExpression(pattern, index, 'ios').map((entry) => entry.node.role)).toEqual(['textbox', 'textbox']);
    expect(resolveExpression(query('role', 'textbox'), index, 'ios')).toHaveLength(2);
  });

  it('scopes, filters, and indexes', () => {
    const inBar: LocatorExpression = {
      kind: 'query',
      query: { kind: 'role', value: exact('button') },
      scope: query('role', 'navigation'),
    };
    expect(names(inBar)).toEqual(['Back']);
    const cellsWithAbout: LocatorExpression = { kind: 'filter', source: query('role', 'listitem'), hasText: exact('About') };
    expect(names(cellsWithAbout)).toEqual(['About']);
    const cellsHavingText: LocatorExpression = { kind: 'filter', source: query('role', 'listitem'), has: query('role', 'text') };
    expect(names(cellsHavingText)).toEqual(['About']);
    const cellsWithoutText: LocatorExpression = { kind: 'filter', source: query('role', 'listitem'), hasNot: query('role', 'text') };
    expect(names(cellsWithoutText)).toEqual(['Scroller']);
    expect(names({ kind: 'index', source: query('role', 'listitem'), index: 'last' })).toEqual(['Scroller']);
    expect(names({ kind: 'index', source: query('role', 'listitem'), index: 5 })).toEqual([]);
  });

  it('excludes by subtree text with hasNotText, a string as a substring and a RegExp as written', () => {
    const cells = query('role', 'listitem');
    expect(names({ kind: 'filter', source: cells, hasNotText: { kind: 'string', value: 'abo', exact: false } })).toEqual(['Scroller']);
    expect(names({ kind: 'filter', source: cells, hasNotText: { kind: 'regexp', source: '^About$', flags: 'i' } })).toEqual(['Scroller']);
    expect(names({ kind: 'filter', source: cells, hasText: exact('About'), hasNotText: exact('About') })).toEqual([]);
  });

  it('excludes an unnamed container by its descendant text with hasNotText', () => {
    const { index } = project(
      [
        { depth: 0, role: 'Application', label: 'Fixture' },
        { depth: 1, role: 'Cell', label: '', identifier: 'child-match' },
        { depth: 2, role: 'StaticText', label: 'About' },
        { depth: 1, role: 'Cell', label: '', identifier: 'child-other' },
        { depth: 2, role: 'StaticText', label: 'Other' },
        { depth: 1, role: 'Cell', label: '', identifier: 'empty' },
      ],
    );
    const source = query('role', 'listitem');
    expect(resolveExpression(source, index, 'ios').map((entry) => entry.node.name ?? '')).toEqual(['', '', '']);
    const ids = (pattern: TextPattern) =>
      resolveExpression({ kind: 'filter', source, hasNotText: pattern }, index, 'ios').map((entry) => entry.node.testId);
    expect(ids(exact('About'))).toEqual(['child-other', 'empty']);
    expect(ids({ kind: 'regexp', source: '^about$', flags: 'i' })).toEqual(['child-other', 'empty']);
    expect(ids(exact('Missing'))).toEqual(['child-match', 'child-other', 'empty']);
  });

  it('unions matches in traversal order without duplicates', () => {
    const back = query('role', 'button');
    const search = query('label', 'Search');
    expect(names({ kind: 'union', left: search, right: back })).toEqual(['Back', 'Search']);
    expect(names({ kind: 'union', left: back, right: back })).toEqual(['Back']);
    expect(names({ kind: 'index', source: { kind: 'union', left: search, right: back }, index: 'first' })).toEqual(['Back']);
  });

  it('routes selectors to the selector matcher, and rejects any other custom locator', () => {
    expect(names({ kind: 'custom', type: 'selector', value: 'id=ABOUT' })).toEqual(['About']);
    expect(names({ kind: 'custom', type: 'selector', value: 'id=NOPE || label="Airplane Mode"' })).toEqual(['Airplane Mode']);
    expect(() => names({ kind: 'custom', type: 'selector', value: '@e3' })).toThrow(/invalid selector/);
    const bar = query('testId', 'General');
    expect(names({ kind: 'custom', type: 'selector', value: 'label="Back"', scope: bar })).toEqual(['Back']);
    expect(names({ kind: 'custom', type: 'selector', value: 'id=ABOUT', scope: bar })).toEqual([]);
    expect(names({ kind: 'custom', type: 'selector', value: 'id=General', scope: bar })).toEqual([]);
    expect(() => names({ kind: 'custom', type: 'selector', value: '@e3', scope: query('testId', 'NOPE') })).toThrow(/invalid selector/);
    expect(() => names({ kind: 'custom', type: 'frame', value: 'iframe', source: query('role', 'button') })).toThrowError(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
    );
  });
});

it('keeps the role a selector gives a node when a scope leaves out the ancestors that decide it, and matches none of them', () => {
  const rect = { x: 0, y: 100, width: 100, height: 44 };
  const { index } = project([
    { depth: 0, role: 'Application', label: 'Shop', rect },
    { depth: 1, role: 'TabBar', identifier: 'tabs', rect },
    { depth: 2, role: 'Other', rect },
    { depth: 3, role: 'Button', label: 'Home', rect },
    { depth: 1, role: 'Cell', identifier: 'row', rect },
    { depth: 2, role: 'Button', label: 'Buy', rect },
  ]);
  const within = (value: string, ...scopes: readonly [string, string?]): (string | undefined)[] => {
    const [first, second] = scopes.map((id) => query('testId', id!));
    const scope: LocatorExpression = second === undefined ? first! : { kind: 'union', left: first!, right: second };
    return resolveExpression({ kind: 'custom', type: 'selector', value, scope }, index, 'ios').map((entry) => entry.node.name);
  };
  expect(within('role=tab', 'tabs')).toEqual(['Home']);
  expect(within('role=tab', 'tabs', 'row')).toEqual(['Home']);
  expect(within('role=tab-bar || role=application || label=Home', 'tabs')).toEqual(['Home']);
});

function testIds(
  expression: LocatorExpression,
  options: { readonly platform?: MobilePlatform; readonly nodes?: readonly NodeFixture[] } = {},
): string[] {
  const { index } = project(options.nodes ?? ANDROID_ID_NODES);
  return resolveExpression(expression, index, options.platform ?? 'android').map((entry) => entry.node.testId ?? '');
}

describe('Android resource ids without their package', () => {
  const app = ANDROID_APP_PACKAGE;

  it('finds a view by its id without the package prefix', () => {
    expect(testIds(query('testId', 'greet'))).toEqual([`${app}:id/greet`]);
  });

  it('still finds a view by its full resource id', () => {
    expect(testIds(query('testId', `${app}:id/greet`))).toEqual([`${app}:id/greet`]);
  });

  it('answers an id the app set without a prefix as before', () => {
    expect(testIds(query('testId', 'greeting'))).toEqual(['greeting']);
  });

  it('leaves the prefix off any package but the framework', () => {
    expect(testIds(query('testId', 'banner'))).toEqual(['com.example.other:id/banner']);
    expect(testIds(query('testId', 'content'))).toEqual([]);
    expect(testIds(query('testId', 'android:id/content'))).toEqual(['android:id/content']);
  });

  it('prefers a full match, so a bare id wins over a prefixed one with the same name', () => {
    const nodes: readonly NodeFixture[] = [
      ...ANDROID_ID_NODES,
      { depth: 1, role: 'android.widget.Button', identifier: 'greet', label: 'Greet again' },
    ];
    expect(testIds(query('testId', 'greet'), { nodes })).toEqual(['greet']);
  });

  it('answers every prefixed id with the name when none matches in full, for the runner to refuse as ambiguous', () => {
    const nodes: readonly NodeFixture[] = [
      ...ANDROID_ID_NODES,
      { depth: 1, role: 'android.widget.TextView', identifier: `${app}:id/clock`, label: '12:00' },
      { depth: 1, role: 'android.widget.TextView', identifier: 'com.android.systemui:id/clock', label: '9:41' },
    ];
    expect(testIds(query('testId', 'clock'), { nodes })).toEqual([`${app}:id/clock`, 'com.android.systemui:id/clock']);
  });

  it('tests a RegExp against the id without the prefix too', () => {
    const regexp = (source: string): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'regexp', source, flags: '' } },
    });
    expect(testIds(regexp('^greet$'))).toEqual([`${app}:id/greet`]);
    expect(testIds(regexp('^dev\\.e2e\\.examples\\.maui:id/gr'))).toEqual([`${app}:id/greet`]);
  });

  it('applies to scopes and has filters', () => {
    const form = query('testId', 'form');
    const scoped: LocatorExpression = { kind: 'query', query: { kind: 'testId', value: exact('greet') }, scope: form };
    expect(testIds(scoped)).toEqual([`${app}:id/greet`]);
    expect(testIds({ kind: 'filter', source: form, has: query('testId', 'name') })).toEqual([`${app}:id/form`]);
  });

  it('leaves iOS identifiers as they are, whatever they spell', () => {
    expect(testIds(query('testId', 'greet'), { platform: 'ios' })).toEqual([]);
  });
});
