import { readFileSync } from 'node:fs';
import { resolveExpression, type SemanticNode } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import type { AXNode } from '../../src/fields.ts';
import { DomSnapshot, type SnapshotDocument } from '../../src/snapshot.ts';
import { projectTree, type ProjectionMode } from '../../src/tree.ts';

/**
 * One read of the testbed's sign-in window, captured from Electron 45 with
 * the username and password filled and the page scrolled by 59.5 CSS pixels
 * on a 2x display: the accessibility tree, the DOM snapshot, and the layout
 * metrics, as the surface reads them.
 */
const captured = JSON.parse(readFileSync(new URL('../fixtures/sign-in.json', import.meta.url), 'utf8')) as {
  ax: AXNode[];
  snapshot: { documents: SnapshotDocument[]; strings: string[] };
  metrics: { layoutViewport: { clientWidth: number }; cssLayoutViewport: { clientWidth: number }; cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } };
};

function project(mode: ProjectionMode, extra: { maxNodes?: number; keep?: ReadonlySet<number> } = {}, ax: AXNode[] = captured.ax) {
  const { metrics } = captured;
  return projectTree(
    ax,
    new DomSnapshot(captured.snapshot.documents[0]!, captured.snapshot.strings),
    {
      scale: metrics.layoutViewport.clientWidth / metrics.cssLayoutViewport.clientWidth,
      scrollX: metrics.cssVisualViewport.pageX,
      scrollY: metrics.cssVisualViewport.pageY,
      width: metrics.cssVisualViewport.clientWidth,
      height: metrics.cssVisualViewport.clientHeight,
    },
    { mode, testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window', title: 'Sign In', ...extra },
  );
}

function all(root: SemanticNode): SemanticNode[] {
  return [root, ...(root.children ?? []).flatMap(all)];
}

function find(root: SemanticNode, predicate: (node: SemanticNode) => boolean): SemanticNode {
  const node = all(root).find(predicate);
  if (node === undefined) throw new Error('no such node');
  return node;
}

describe('projectTree', () => {
  it('names the root after the document and sizes it to the viewport', () => {
    const { root } = project('tree');
    expect(root.ref).toEqual({ id: 'window', revision: '' });
    expect(root.role).toBe('document');
    expect(root.name).toBe('Sign In');
    expect(root.rect).toEqual({ x: 0, y: 0, width: 640, height: 688 });
  });

  it('reports a password field as secure, with no value and no text', () => {
    const { root } = project('node');
    const password = find(root, (node) => node.testId === 'password');
    expect(password.states?.secure).toBe(true);
    expect(password.value).toBeUndefined();
    expect(password.text).toBeUndefined();
    expect(password.children).toBeUndefined();
    expect(password.inputPurpose).toBe('password');
    expect(JSON.stringify(root)).not.toContain('hunter2');
    expect(JSON.stringify(root)).not.toContain('•');
  });

  it('reads a text field value from the DOM and a select from its chosen option', () => {
    const { root } = project('tree');
    const username = find(root, (node) => node.testId === 'username');
    expect(username).toMatchObject({ role: 'textbox', name: 'Username', value: 'ada', inputPurpose: 'username', attributes: { placeholder: 'ada', autocomplete: 'username' } });
    expect(find(root, (node) => node.testId === 'plan')).toMatchObject({ role: 'combobox', name: 'Plan', value: 'Pro' });
  });

  it('reports empty for a locator only: a field by its value, anything else by its text', () => {
    const node = project('node').root;
    expect(find(node, (candidate) => candidate.testId === 'username').states?.empty).toBe(false);
    expect(find(node, (candidate) => candidate.testId === 'status').states?.empty).toBe(false);
    expect(find(node, (candidate) => candidate.testId === 'password').states?.empty).toBeUndefined();
    expect(find(project('tree').root, (candidate) => candidate.testId === 'username').states?.empty).toBeUndefined();
  });

  it('reads a checkbox value for a locator only, as the value attribute or on', () => {
    expect(find(project('node').root, (node) => node.role === 'checkbox').value).toBe('on');
    expect(find(project('tree').root, (node) => node.role === 'checkbox').value).toBeUndefined();
  });

  it('maps boxes from device pixels in the document to CSS pixels in the viewport', () => {
    const { root } = project('tree');
    const add = find(root, (node) => node.role === 'button' && node.name === 'Add one');
    // Playwright measured the same button at x 24, y 339.1171875, 65.6640625 by 21.5 in this scroll position.
    expect(add.rect).toEqual({ x: 24, y: 339.1171875, width: 65.6640625, height: 21.5 });
  });

  it('folds a text run that is the only content into its node, and keeps runs beside other children as nodes', () => {
    const { root } = project('tree');
    const signIn = find(root, (node) => node.role === 'button' && node.name === 'Sign in');
    expect(signIn.text).toBe('Sign in');
    expect(signIn.children).toBeUndefined();
    const form = find(root, (node) => node.role === 'form');
    expect(form.text).toBeUndefined();
    expect(form.children?.filter((child) => child.role === undefined).map((child) => child.text)).toEqual(['Username', 'Password', 'Remember me', 'Plan']);
  });

  it('gives a locator the text of a node with its descendants', () => {
    const { root } = project('node');
    const counter = find(root, (node) => node.role === 'region' && node.name === 'Counter');
    expect(counter.text).toBe('Counter Add one 0');
  });

  it('shows a link as the web engine does: origin and path, the rest elided', () => {
    const hrefs = ['https://example.com/p?token=abc#f', 'data:text/csv;base64,U0VDUkVU', 'javascript:run("secret")', 'mailto:ada@example.com', 'settings.html?tab=2'];
    const strings = ['#document', 'BODY', 'A', 'href', ...hrefs];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, ...hrefs.map((_, at) => 10 + at)], nodeName: [0, 1, ...hrefs.map(() => 2)], parentIndex: [-1, 0, ...hrefs.map(() => 1)], attributes: [[], [], ...hrefs.map((_, at) => [3, 4 + at])] },
      layout: { nodeIndex: hrefs.map((_, at) => 2 + at), bounds: hrefs.map(() => [0, 0, 10, 10]) },
    };
    const ax: AXNode[] = [
      { nodeId: 'root', ignored: false, role: { value: 'RootWebArea' }, childIds: hrefs.map((_, at) => String(at)), backendDOMNodeId: 1 },
      ...hrefs.map((_, at) => ({ nodeId: String(at), ignored: false, role: { value: 'link' }, name: { value: `Link ${at}` }, parentId: 'root', backendDOMNodeId: 10 + at })),
    ];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'tree', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window', baseUrl: 'https://app.example/index.html' });
    expect(root.children?.map((link) => link.attributes?.['href'])).toEqual(['https://example.com/p?…#…', 'data:…', 'javascript:…', 'mailto:ada@example.com', 'https://app.example/settings.html?…']);
  });

  it('keeps attribute values whole for the harness to redact, however long', () => {
    const long = `${'x'.repeat(500)}secret-value-crossing-the-limit`;
    const strings = ['#document', 'BODY', 'INPUT', 'placeholder', long];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, 3], nodeName: [0, 1, 2], parentIndex: [-1, 0, 1], attributes: [[], [], [3, 4]] },
      layout: { nodeIndex: [2], bounds: [[0, 0, 100, 20]] },
    };
    const ax: AXNode[] = [
      { nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, childIds: ['3'], backendDOMNodeId: 1 },
      { nodeId: '3', ignored: false, role: { value: 'textbox' }, name: { value: 'Field' }, parentId: '1', backendDOMNodeId: 3 },
    ];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'tree', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(root.children?.[0]?.attributes?.['placeholder']).toBe(long);
  });

  it('keeps every attribute for a locator and only the model-facing ones in an observation', () => {
    const tree = find(project('tree').root, (node) => node.testId === 'username');
    const node = find(project('node').root, (candidate) => candidate.testId === 'username');
    expect(Object.keys(tree.attributes ?? {}).toSorted()).toEqual(['autocomplete', 'placeholder']);
    expect(node.attributes).toMatchObject({ name: 'username', 'data-testid': 'username', placeholder: 'ada' });
  });

  it('reads headings with their level and checkbox states', () => {
    const { root } = project('tree');
    expect(find(root, (node) => node.role === 'heading' && node.name === 'Counter').level).toBe(2);
    expect(find(root, (node) => node.role === 'checkbox').states).toMatchObject({ checked: false });
  });

  it('marks nodes with no box hidden, such as the options of a closed select, which read their labels as text', () => {
    const { root } = project('node');
    const option = find(root, (node) => node.role === 'option' && node.name === 'Team');
    expect(option.states?.hidden).toBe(true);
    expect(option.text).toBe('Team');
  });

  it('answers the contract locator semantics through resolveExpression', () => {
    const { root } = project('node');
    const byRole = resolveExpression({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Sign in', exact: true } } }, [root]);
    expect(byRole.map((node) => node.testId)).toEqual(['sign-in']);
    const byText = resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Not signed in', exact: true } } }, [root]);
    expect(byText.map((node) => node.testId)).toEqual(['status']);
    const byPlaceholder = resolveExpression({ kind: 'query', query: { kind: 'placeholder', value: { kind: 'string', value: 'ada', exact: true } } }, [root]);
    expect(byPlaceholder.map((node) => node.testId)).toEqual(['username']);
  });

  it('keeps a container a locator selected, which the tree would leave out', () => {
    const label = captured.ax.find((node) => node.role?.value === 'LabelText')!;
    const id = `1.${label.backendDOMNodeId}`;
    expect(all(project('tree').root).some((node) => node.ref.id === id)).toBe(false);
    const kept = find(project('node', { keep: new Set([label.backendDOMNodeId!]) }).root, (node) => node.ref.id === id);
    expect(kept).toMatchObject({ role: 'generic', text: 'Username' });
    expect(kept.children?.map((child) => child.testId ?? child.text)).toEqual(['Username', 'username']);
  });

  it('keeps, for a locator, a container with text of its own beside other content: the whole sentence is found on it', () => {
    const label = captured.ax.find((node) => node.role?.value === 'LabelText')!;
    const kept = find(project('node').root, (node) => node.ref.id === `1.${label.backendDOMNodeId}`);
    expect(kept).toMatchObject({ role: 'generic', text: 'Username' });
  });

  it('reads the text of a label that names a checkbox, which Chromium leaves out of its tree', () => {
    expect(captured.ax.some((node) => node.role?.value === 'StaticText' && node.name?.value === 'Remember me')).toBe(false);
    const run = find(project('tree').root, (node) => node.text === 'Remember me');
    expect(run.states?.hidden).toBeUndefined();
    expect(run.rect?.width).toBeGreaterThan(0);
  });

  it('reads an element the tree leaves out by the rules every element reads by', () => {
    const strings = ['#document', 'BODY', 'SELECT', 'OPTION', 'INPUT', 'data-testid', 'pick', 'value', 'a', 'b', 'user', 'autocomplete', 'username'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6],
        nodeName: [0, 1, 2, 3, 3, 4],
        parentIndex: [-1, 0, 1, 2, 2, 1],
        attributes: [[], [], [5, 6], [7, 8], [7, 9], [5, 10, 11, 12]],
        optionSelected: { index: [4] },
        inputValue: { index: [5], value: [8] },
      },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'pick')).toMatchObject({ role: 'generic', value: 'b', states: { hidden: true, readonly: false } });
    expect(find(root, (node) => node.testId === 'user')).toMatchObject({ value: 'a', inputPurpose: 'username', states: { hidden: true, empty: false } });
  });

  it('takes a control the tree leaves out as disabled inside a disabled fieldset, outside its first legend', () => {
    const strings = ['#document', 'BODY', 'FIELDSET', 'LEGEND', 'INPUT', 'disabled', '', 'hidden', 'data-testid', 'in-legend', 'inside'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6],
        nodeName: [0, 1, 2, 3, 4, 4],
        parentIndex: [-1, 0, 1, 2, 3, 2],
        attributes: [[], [], [5, 6, 7, 6], [], [8, 9], [8, 10]],
      },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'inside').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'in-legend').states?.disabled).toBe(false);
  });

  it('shows a checkbox with no box through a label that draws it, but not through an invisible label or one in another tree', () => {
    // As Chromium captures it: no node for a shadow root, every node inside one marked with its type, and the root's
    // children parented to the host.
    // #document > BODY > [LABEL for=shown (box), INPUT#shown, LABEL for=ghost (box, visibility hidden), INPUT#ghost,
    //   LABEL for=inner (box), DIV host > {INPUT#inner}, DIV host > {DIV > LABEL for=pair (box), DIV > INPUT#pair}]
    const strings = ['#document', 'BODY', 'LABEL', 'INPUT', 'DIV', 'for', 'shown', 'ghost', 'inner', 'id', 'type', 'checkbox', 'data-testid', 'hidden', 'visible', 'open', 'pair'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
        nodeName: [0, 1, 2, 3, 2, 3, 2, 4, 3, 4, 4, 2, 4, 3],
        parentIndex: [-1, 0, 1, 1, 1, 1, 1, 1, 7, 1, 9, 10, 9, 12],
        attributes: [[], [], [5, 6], [9, 6, 10, 11, 12, 6], [5, 7], [9, 7, 10, 11, 12, 7], [5, 8], [], [9, 8, 10, 11, 12, 8], [], [], [5, 16], [], [9, 16, 10, 11, 12, 16]],
        shadowRootType: { index: [8, 10, 11, 12, 13], value: [15, 15, 15, 15, 15] },
      },
      layout: { nodeIndex: [2, 4, 6, 11], bounds: [[0, 0, 50, 10], [0, 20, 50, 10], [0, 40, 50, 10], [0, 60, 50, 10]], styles: [[14], [13], [14], [14]] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'shown').states?.hidden).toBeUndefined();
    expect(find(root, (node) => node.testId === 'ghost').states?.hidden).toBe(true);
    // A document label names no element inside a shadow tree.
    expect(find(root, (node) => node.testId === 'inner').states?.hidden).toBe(true);
    // A label and a checkbox in one shadow tree, under different parents, are in the same tree.
    expect(find(root, (node) => node.testId === 'pair').states?.hidden).toBeUndefined();
  });

  it('reads a native checkbox as checked by its own state, though Chromium\'s tree says mixed for an indeterminate one', () => {
    const strings = ['#document', 'BODY', 'INPUT', 'type', 'checkbox', 'data-testid', 'indeterminate'];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, 3], nodeName: [0, 1, 2], parentIndex: [-1, 0, 1], attributes: [[], [], [3, 4, 5, 6]], inputChecked: { index: [2] } },
      layout: { nodeIndex: [2], bounds: [[0, 0, 10, 10]] },
    };
    const ax: AXNode[] = [
      { nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1, childIds: ['3'] },
      { nodeId: '3', ignored: false, role: { value: 'checkbox' }, backendDOMNodeId: 3, properties: [{ name: 'checked', value: { value: 'mixed' } }] },
    ];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'indeterminate').states?.checked).toBe(true);
  });

  it('takes a control the tree leaves out as disabled under aria-disabled, and an option in a disabled optgroup', () => {
    const strings = ['#document', 'BODY', 'DIV', 'BUTTON', 'SELECT', 'OPTGROUP', 'OPTION', 'aria-disabled', 'true', 'false', 'data-testid', 'marked', 'unmarked', 'disabled', '', 'grouped'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        nodeName: [0, 1, 2, 3, 2, 3, 4, 5, 6],
        parentIndex: [-1, 0, 1, 2, 2, 4, 1, 6, 7],
        attributes: [[], [], [7, 8], [10, 11], [7, 9], [10, 12], [], [13, 14], [10, 15]],
      },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'marked').states?.disabled).toBe(true);
    // A nearer aria-disabled="false" enables it again.
    expect(find(root, (node) => node.testId === 'unmarked').states?.disabled).toBe(false);
    expect(find(root, (node) => node.testId === 'grouped').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'grouped').states?.selected).toBe(false);
  });

  it('reads a hidden option the tree leaves out as selected by its own state', () => {
    const strings = ['#document', 'BODY', 'SELECT', 'OPTION', 'data-testid', 'first', 'second'];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, 3, 4, 5], nodeName: [0, 1, 2, 3, 3], parentIndex: [-1, 0, 1, 2, 2], attributes: [[], [], [], [4, 5], [4, 6]], optionSelected: { index: [3] } },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'first').states?.selected).toBe(true);
    expect(find(root, (node) => node.testId === 'second').states?.selected).toBe(false);
  });

  it('takes a widget of the app\'s own the tree leaves out as disabled by its aria-disabled', () => {
    const strings = ['#document', 'BODY', 'DIV', 'role', 'button', 'aria-disabled', 'true', 'data-testid', 'save'];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, 3], nodeName: [0, 1, 2], parentIndex: [-1, 0, 1], attributes: [[], [], [3, 4, 5, 6, 7, 8]] },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'save').states?.disabled).toBe(true);
  });

  it('takes an element the tree leaves out as disabled by its own aria-disabled, and a link by one above it', () => {
    // #document > BODY > [A href aria-disabled=true #own, SPAN aria-disabled=true #plain, DIV aria-disabled=true > [A href #inherited, SPAN #text]]
    const strings = ['#document', 'BODY', 'A', 'SPAN', 'DIV', 'href', '/next', 'aria-disabled', 'true', 'data-testid', 'own', 'plain', 'inherited', 'text'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6, 7],
        nodeName: [0, 1, 2, 3, 4, 2, 3],
        parentIndex: [-1, 0, 1, 1, 1, 4, 4],
        attributes: [[], [], [5, 6, 7, 8, 9, 10], [7, 8, 9, 11], [7, 8], [5, 6, 9, 12], [9, 13]],
      },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'own').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'plain').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'inherited').states?.disabled).toBe(true);
    // aria-disabled above it reaches a widget only: text takes no disabled state.
    expect(find(root, (node) => node.testId === 'text').states?.disabled).toBeUndefined();
  });

  it('takes the aria-disabled above an element the tree leaves out only for a role it applies to, as the web reads it', () => {
    // #document > BODY > DIV aria-disabled=true > [DIV role=heading, DIV role=none, DIV role=button, TABLE > TBODY > TR, HR]
    const strings = ['#document', 'BODY', 'DIV', 'TABLE', 'TBODY', 'TR', 'HR', 'aria-disabled', 'true', 'role', 'heading', 'none', 'button', 'data-testid', 'title', 'plain', 'widget', 'row', 'rule'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        nodeName: [0, 1, 2, 2, 2, 2, 3, 4, 5, 6],
        parentIndex: [-1, 0, 1, 2, 2, 2, 2, 6, 7, 2],
        attributes: [[], [], [7, 8], [9, 10, 13, 14], [9, 11, 13, 15], [9, 12, 13, 16], [], [], [13, 17], [13, 18]],
      },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'title').states?.disabled).toBeUndefined();
    expect(find(root, (node) => node.testId === 'plain').states?.disabled).toBeUndefined();
    expect(find(root, (node) => node.testId === 'widget').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'row').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'rule').states?.disabled).toBe(true);
  });

  it('reads the role an inherited aria-disabled needs as the web does: the first valid role token, and a cell\'s role from its table', () => {
    // #document > BODY > DIV aria-disabled=true > [
    //   DIV role="x-foo button" #listed,
    //   TABLE role=grid > TBODY > TR > TD #gridcell,
    //   TABLE > TBODY > TR > TD #cell,
    //   TABLE > TR > TH #lone,
    //   TABLE > TBODY > [TR > TH #header, TR > TD],
    // ]
    const strings = ['#document', 'BODY', 'DIV', 'TABLE', 'TBODY', 'TR', 'TD', 'TH', 'aria-disabled', 'true', 'role', 'x-foo button', 'grid', 'data-testid', 'listed', 'gridcell', 'cell', 'lone', 'header'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: Array.from({ length: 21 }, (_, at) => at + 1),
        nodeName: [0, 1, 2, 2, 3, 4, 5, 6, 3, 4, 5, 6, 3, 5, 7, 3, 4, 5, 7, 5, 6],
        nodeType: [9, ...Array.from({ length: 20 }, () => 1)],
        parentIndex: [-1, 0, 1, 2, 2, 4, 5, 6, 2, 8, 9, 10, 2, 12, 13, 2, 15, 16, 17, 16, 19],
        attributes: [[], [], [8, 9], [10, 11, 13, 14], [10, 12], [], [], [13, 15], [], [], [], [13, 16], [], [], [13, 17], [], [], [], [13, 18], [], []],
      },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    // `x-foo` is no WAI-ARIA role: the element is a button.
    expect(find(root, (node) => node.testId === 'listed').states?.disabled).toBe(true);
    // A grid's cell is a gridcell, which aria-disabled reaches; a plain table's is a cell, which it does not.
    expect(find(root, (node) => node.testId === 'gridcell').states?.disabled).toBe(true);
    expect(find(root, (node) => node.testId === 'cell').states?.disabled).toBeUndefined();
    // A header alone in a table of one row has no role; in a table of two rows it is a column header.
    expect(find(root, (node) => node.testId === 'lone').states?.disabled).toBeUndefined();
    expect(find(root, (node) => node.testId === 'header').states?.disabled).toBe(true);
  });

  it('reads a hidden treeitem and option the tree leaves out as checked by their aria-checked, as check() does', () => {
    const strings = ['#document', 'BODY', 'DIV', 'role', 'treeitem', 'option', 'aria-checked', 'true', 'false', 'data-testid', 'item', 'choice'];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, 3, 4], nodeName: [0, 1, 2, 2], parentIndex: [-1, 0, 1, 1], attributes: [[], [], [3, 4, 6, 7, 9, 10], [3, 5, 6, 8, 9, 11]] },
      layout: { nodeIndex: [], bounds: [] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'item').states?.checked).toBe(true);
    expect(find(root, (node) => node.testId === 'choice').states?.checked).toBe(false);
  });

  it('reads a hidden editing host the tree leaves out by its text, and an invisible one as empty, as innerText does', () => {
    // #document > BODY > [DIV contenteditable #hidden > [#text "Hello ", B > #text "world"], DIV contenteditable #invisible (box, visibility hidden) > #text "Hi"]
    const strings = ['#document', 'BODY', 'DIV', 'B', '#text', 'contenteditable', '', 'data-testid', 'hidden', 'invisible', 'Hello ', 'world', 'Hi'];
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6, 7, 8],
        nodeName: [0, 1, 2, 4, 3, 4, 2, 4],
        nodeType: [9, 1, 1, 3, 1, 3, 1, 3],
        nodeValue: [-1, -1, -1, 10, -1, 11, -1, 12],
        parentIndex: [-1, 0, 1, 2, 2, 4, 1, 6],
        attributes: [[], [], [5, 6, 7, 8], [], [], [], [5, 6, 7, 9], []],
      },
      layout: { nodeIndex: [6, 7], bounds: [[0, 0, 50, 10], [0, 0, 20, 10]], styles: [[13], [13]] },
    };
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }];
    const { root } = projectTree(ax, new DomSnapshot(document, [...strings, 'hidden']), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'node', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(find(root, (node) => node.testId === 'hidden').value).toBe('Hello world');
    expect(find(root, (node) => node.testId === 'invisible').value).toBe('');
  });

  it('shows an element with no box of its own while something inside it is rendered, and hides one whose box has no size', () => {
    const strings = ['#document', 'BODY', 'UL', 'LI', 'DIV', 'P'];
    const document: SnapshotDocument = {
      nodes: { backendNodeId: [1, 2, 3, 4, 5, 6, 7], nodeName: [0, 1, 2, 3, 4, 5, 2], parentIndex: [-1, 0, 1, 2, 1, 4, 1] },
      layout: { nodeIndex: [3, 4, 5], bounds: [[0, 0, 100, 20], [0, 20, 100, 0], [0, 20, 100, 20]] },
    };
    const list = (id: number, name: string): AXNode => ({ nodeId: String(id), ignored: false, role: { value: 'list' }, name: { value: name }, parentId: '1', backendDOMNodeId: id });
    const ax: AXNode[] = [
      { nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, childIds: ['3', '5', '7'], backendDOMNodeId: 1 },
      list(3, 'Contents'),
      { nodeId: '5', ignored: false, role: { value: 'group' }, name: { value: 'Collapsed' }, parentId: '1', backendDOMNodeId: 5 },
      list(7, 'Empty'),
    ];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'tree', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(root.children?.map((node) => [node.name, node.states?.hidden === true])).toEqual([['Contents', false], ['Collapsed', true], ['Empty', true]]);
  });

  it('shows a checkbox with no box while a label of its own draws it, as the web does', () => {
    const strings = ['#document', 'BODY', 'LABEL', 'INPUT', 'BUTTON', 'type', 'checkbox', 'for', 'far', 'id'];
    // Four checkboxes: inside a shown label, inside a label that holds a button too, named by `for`, and with no label.
    const document: SnapshotDocument = {
      nodes: {
        backendNodeId: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        nodeName: [0, 1, 2, 3, 2, 3, 4, 2, 3, 3],
        parentIndex: [-1, 0, 1, 2, 1, 4, 4, 1, 1, 1],
        attributes: [[], [], [], [5, 6], [], [5, 6], [], [7, 8], [5, 6, 9, 8], [5, 6]],
      },
      layout: { nodeIndex: [2, 3, 4, 5, 6, 7, 8, 9], bounds: [[0, 0, 80, 20], [0, 0, 0, 0], [0, 20, 80, 20], [0, 20, 0, 0], [40, 20, 40, 20], [0, 40, 80, 20], [0, 60, 0, 0], [0, 80, 0, 0]] },
    };
    const box = (id: number, name: string): AXNode => ({ nodeId: String(id), ignored: false, role: { value: 'checkbox' }, name: { value: name }, parentId: '1', backendDOMNodeId: id });
    const ax: AXNode[] = [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, childIds: ['4', '6', '9', '10'], backendDOMNodeId: 1 }, box(4, 'Wrapped'), box(6, 'Beside a button'), box(9, 'Named by for'), box(10, 'Bare')];
    const { root } = projectTree(ax, new DomSnapshot(document, strings), { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 }, { mode: 'tree', testIdAttribute: 'data-testid', idOf: (id) => `1.${id}`, rootId: 'window' });
    expect(root.children?.map((node) => [node.name, node.states?.hidden === true])).toEqual([['Wrapped', false], ['Beside a button', true], ['Named by for', false], ['Bare', true]]);
  });

  it('caps an observation and never a locator read', () => {
    const buttons = Array.from({ length: 6000 }, (_, at) => at + 2);
    const ax: AXNode[] = [
      { nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, childIds: buttons.map(String), backendDOMNodeId: 1 },
      ...buttons.map((id) => ({ nodeId: String(id), ignored: false, role: { value: 'button' }, name: { value: `Button ${id}` }, parentId: '1', backendDOMNodeId: id })),
    ];
    const empty: SnapshotDocument = { nodes: {}, layout: { nodeIndex: [], bounds: [] } };
    const geometry = { scale: 1, scrollX: 0, scrollY: 0, width: 640, height: 480 };
    const options = { testIdAttribute: 'data-testid', idOf: (id: number) => `1.${id}`, rootId: 'window' };
    const observed = projectTree(ax, new DomSnapshot(empty, []), geometry, { ...options, mode: 'tree' });
    expect(observed.truncated).toBe(true);
    expect(observed.root.children).toHaveLength(5000);
    const located = projectTree(ax, new DomSnapshot(empty, []), geometry, { ...options, mode: 'node' });
    expect(located.truncated).toBe(false);
    expect(located.root.children).toHaveLength(6000);
  });

  it('stops at the node cap and says the tree is incomplete', () => {
    const capped = project('tree', { maxNodes: 10 });
    expect(capped.truncated).toBe(true);
    expect(all(capped.root).length).toBeLessThanOrEqual(11);
    expect(project('tree').truncated).toBe(false);
  });
});

describe('unmaskableCount', () => {
  // strings: 0 '#document', 1 'BODY', 2 'DIV', 3 'INPUT', 4 'type', 5 'password', 6 'closed', 7 'open', 8 'IFRAME', 9 'text'
  const strings = ['#document', 'BODY', 'DIV', 'INPUT', 'type', 'password', 'closed', 'open', 'IFRAME', 'text'];

  /** A document of `#document > BODY > DIV(host) > child`, the child inside a shadow root of the given type, laid out or not. */
  function documentWith(child: { name: number; attributes?: number[]; shadow?: number; rendered?: boolean; nested?: number }): SnapshotDocument {
    const names = [0, 1, 2, child.name];
    const parents = [-1, 0, 1, 2];
    const shadow = { index: [] as number[], value: [] as number[] };
    if (child.nested === undefined) {
      if (child.shadow !== undefined) {
        shadow.index.push(3);
        shadow.value.push(child.shadow);
      }
    } else {
      // The child sits in a shadow root of its own (`nested`), under a host that is itself inside a `shadow` root.
      names.splice(3, 0, 2);
      parents.push(3);
      shadow.index.push(3, 4);
      shadow.value.push(child.shadow!, child.nested);
    }
    const last = names.length - 1;
    return {
      nodes: { nodeName: names, parentIndex: parents, attributes: names.map((_, at) => (at === last ? (child.attributes ?? []) : [])), shadowRootType: shadow },
      layout: { nodeIndex: child.rendered === false ? [0, 1, 2] : names.map((_, at) => at), bounds: [] },
    };
  }

  it('counts a rendered password field or nested document inside a closed shadow root', () => {
    expect(new DomSnapshot(documentWith({ name: 3, attributes: [4, 5], shadow: 6 }), strings).unmaskableCount()).toBe(1);
    expect(new DomSnapshot(documentWith({ name: 8, shadow: 6 }), strings).unmaskableCount()).toBe(1);
  });

  it('counts one inside an open shadow root that a closed one holds', () => {
    expect(new DomSnapshot(documentWith({ name: 3, attributes: [4, 5], shadow: 6, nested: 7 }), strings).unmaskableCount()).toBe(1);
  });

  it('leaves out what a selector reaches, what is not rendered, and what holds no secret', () => {
    expect(new DomSnapshot(documentWith({ name: 3, attributes: [4, 5], shadow: 7 }), strings).unmaskableCount()).toBe(0);
    expect(new DomSnapshot(documentWith({ name: 3, attributes: [4, 5] }), strings).unmaskableCount()).toBe(0);
    expect(new DomSnapshot(documentWith({ name: 3, attributes: [4, 5], shadow: 6, rendered: false }), strings).unmaskableCount()).toBe(0);
    expect(new DomSnapshot(documentWith({ name: 3, attributes: [4, 9], shadow: 6 }), strings).unmaskableCount()).toBe(0);
  });

  it('names a control by its text, not its icon font\'s glyph, and keeps a name of glyphs alone', () => {
    const renamed = (from: string, to: string): AXNode[] => captured.ax.map((node) => (node.name?.value === from && node.role?.value === 'button' ? { ...node, name: { ...node.name, value: to } } : node));
    for (const mode of ['tree', 'node'] as const) {
      expect(all(project(mode, {}, renamed('Sign in', '\uf090 Sign in')).root).filter((node) => node.role === 'button').map((node) => node.name)).toContain('Sign in');
      expect(all(project(mode, {}, renamed('Sign in', 'Save\uf00c  all')).root).filter((node) => node.role === 'button').map((node) => node.name)).toContain('Save all');
      expect(all(project(mode, {}, renamed('Sign in', '\uf1f8')).root).filter((node) => node.role === 'button').map((node) => node.name)).toContain('\uf1f8');
    }
  });
});
