import { readFileSync } from 'node:fs';
import { resolveExpression, type SemanticNode } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { projectSnapshot, withStatusItems, type RawSnapshot } from '../../src/nodes.ts';

function load(name: string): RawSnapshot {
  return JSON.parse(readFileSync(new URL(`../fixtures/snapshots/${name}.json`, import.meta.url), 'utf8')) as RawSnapshot;
}

function minter(): (identity: string | undefined) => string {
  const ids = new Map<string, string>();
  let fresh = 0;
  return (identity) => {
    if (identity === undefined) return `fresh${(fresh += 1)}`;
    if (!ids.has(identity)) ids.set(identity, `n${ids.size + 1}`);
    return ids.get(identity)!;
  };
}

function project(name: string) {
  return projectSnapshot(load(name), minter());
}

function all(node: SemanticNode): SemanticNode[] {
  return [node, ...(node.children ?? []).flatMap(all)];
}

function byTestId(root: SemanticNode, testId: string): SemanticNode | undefined {
  return all(root).find((node) => node.testId === testId);
}

describe('projectSnapshot', () => {
  it('maps an AppKit form onto the contract vocabulary', () => {
    const { root, bindings } = project('macos/appkit-form');
    expect(root).toMatchObject({ ref: { id: 'root' }, role: 'window', name: 'Spike Form' });
    expect(byTestId(root, 'username')).toMatchObject({ role: 'textbox', name: 'Username', value: 'bob', states: { focused: true } });
    expect(byTestId(root, 'remember')).toMatchObject({ role: 'checkbox', name: 'Remember me', states: { checked: false } });
    expect(byTestId(root, 'remember')?.value).toBeUndefined();
    expect(byTestId(root, 'plan')).toMatchObject({ role: 'combobox', name: 'Plan', value: 'Pro', states: { expanded: false } });
    expect(byTestId(root, 'sign-in')).toMatchObject({ role: 'button', name: 'Sign in' });
    const signIn = byTestId(root, 'sign-in')!;
    expect(bindings.get(signIn.ref.id)).toMatchObject({ ref: '@s1y1hxmo5pexrl:e5', actions: ['Click', 'SetFocus'] });
  });

  it("reads a heading's level from the app, else from its description", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'heading', name: 'Summary', level: 2 },
            { role: 'heading', name: 'Notes', description: 'heading level 3' },
            { role: 'heading', name: 'Plain' },
          ],
        },
      },
      minter(),
    );
    expect(all(root).filter((node) => node.role === 'heading').map((node) => [node.name, node.level])).toEqual([
      ['Summary', 2],
      ['Notes', 3],
      ['Plain', undefined],
    ]);
    const heading = (level: number) =>
      resolveExpression(
        { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, name: { kind: 'string', value: 'Summary', exact: true }, level } },
        [root],
      );
    expect(heading(2)).toHaveLength(1);
    expect(heading(1)).toEqual([]);
  });

  it('drops anonymous wrappers and keeps the controls', () => {
    const { root } = project('macos/sign-in-form');
    const nodes = all(root);
    expect(nodes.filter((node) => node.role === 'group' && node.name === undefined)).toEqual([]);
    expect(byTestId(root, 'username')).toMatchObject({ role: 'textbox', name: 'Username' });
    expect(byTestId(root, 'password')).toMatchObject({ inputPurpose: 'password', states: { secure: true } });
  });

  it("keeps every Close button the driver reports: it leaves the window's own out by their subrole", () => {
    const { root } = project('macos/sign-in-form');
    expect(all(root).filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Sign in']);
    const small = { width: 16, height: 16 };
    const panel = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Panel',
          bounds: { x: 100, y: 200, width: 400, height: 300 },
          children: [
            { role: 'button', name: 'Close', ref_id: '@s:e1', bounds: { x: 108, y: 208, ...small } },
            { role: 'button', name: 'Minimize', ref_id: '@s:e3', bounds: { x: 131, y: 208, ...small } },
          ],
        },
      },
      minter(),
    );
    expect(all(panel.root).filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Close', 'Minimize']);
  });

  it('marks no id stable that sits inside a look-alike, whose own id is new every snapshot', () => {
    const row = { role: 'row', children: [{ role: 'textfield', name: 'Name', ref_id: '@s:e1' }] };
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [row, row, { role: 'textfield', name: 'Search', ref_id: '@s:e2' }] } }, minter());
    const stable = (name: string) => [...screen.bindings.values()].filter((binding) => binding.name === name).map((binding) => binding.stable);
    expect(stable('Name')).toEqual([false, false]);
    expect(stable('Search')).toEqual([true]);
  });

  it("reads an empty text field's value as the empty string, so getByDisplayValue('') finds it, and a password field's never", () => {
    const { root } = project('macos/sign-in-form');
    const empty = resolveExpression({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: '', exact: true } } }, [root]);
    expect(empty.map((node) => node.testId)).toEqual(['username']);
    expect(byTestId(root, 'password')?.value).toBeUndefined();
  });

  it('gives a control the same identity in every snapshot, its value aside', () => {
    const mint = minter();
    const before = projectSnapshot(load('macos/appkit-form'), mint);
    const after = projectSnapshot(load('macos/sign-in-form'), mint);
    expect(byTestId(after.root, 'username')?.ref.id).toBe(byTestId(before.root, 'username')?.ref.id);
    expect(byTestId(after.root, 'sign-in')?.ref.id).toBe(byTestId(before.root, 'sign-in')?.ref.id);
    const ids = [...after.bindings.keys()];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives look-alike siblings new ids every snapshot, so one never takes over another', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's1',
      tree: {
        role: 'window',
        name: 'List',
        children: [
          { role: 'button', name: 'Delete', ref_id: '@s1:e1' },
          { role: 'button', name: 'Delete', ref_id: '@s1:e2' },
          { role: 'button', name: 'Done', ref_id: '@s1:e3' },
        ],
      },
    };
    const mint = minter();
    const before = projectSnapshot(raw, mint);
    const after = projectSnapshot({ ...raw, tree: { ...raw.tree, children: raw.tree.children!.slice(1) } }, mint);
    const ids = (screen: typeof before, name: string) => (screen.root.children ?? []).filter((node) => node.name === name).map((node) => node.ref.id);
    expect(ids(after, 'Delete').some((id) => ids(before, 'Delete').includes(id))).toBe(false);
    expect(ids(after, 'Done')).toEqual(ids(before, 'Done'));
  });

  it('gives a row read without its content no identity, so it never takes the id of another row that scrolled out', () => {
    const mint = minter();
    const row = (name: string, unread: boolean) => ({ role: 'row', ref_id: `@s:${name}`, states: unread ? ['offscreen', 'unread'] : [], ...(unread ? {} : { name, children: [{ role: 'statictext', value: name }] }) });
    const list = (a: boolean, b: boolean): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'List', children: [{ role: 'table', name: 'Items', children: [row('A', a), row('B', b)] }] } });
    const rows = (screen: ReturnType<typeof projectSnapshot>) => screen.root.children?.[0]?.children ?? [];
    const [shownA, unreadB] = rows(projectSnapshot(list(false, true), mint));
    const [unreadA, shownB] = rows(projectSnapshot(list(true, false), mint));
    expect(unreadA?.ref.id).not.toBe(unreadB?.ref.id);
    expect(unreadA?.states?.hidden).toBe(true);
    expect(rows(projectSnapshot(list(false, false), mint)).map((node) => node.ref.id)).toEqual([shownA?.ref.id, shownB?.ref.id]);
  });

  it('keeps a row read without its content among its look-alikes, so a sibling never takes over their shared id', () => {
    const mint = minter();
    const row = (ref: string, unread: boolean) => ({ role: 'row', ref_id: `@s:${ref}`, native_id: { kind: 'ax_identifier', value: 'item' }, states: unread ? ['offscreen', 'unread'] : [] });
    const list = (...rows: ReturnType<typeof row>[]): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'List', children: [{ role: 'table', name: 'Items', children: rows }] } });
    const ids = (screen: ReturnType<typeof projectSnapshot>) => (screen.root.children?.[0]?.children ?? []).map((node) => node.ref.id);
    const [alone] = ids(projectSnapshot(list(row('a', false)), mint));
    const [, shown] = ids(projectSnapshot(list(row('a', true), row('b', false)), mint));
    expect(shown).not.toBe(alone);
  });

  it('reports the read-only state toBeEditable reads: of a text field always, of a combo box only when it takes text', () => {
    const form = project('macos/sign-in-form').root;
    expect(byTestId(form, 'username')?.states).toMatchObject({ readonly: false });
    expect(byTestId(form, 'password')?.states).toMatchObject({ readonly: false });
    expect(byTestId(form, 'plan')?.states).not.toHaveProperty('readonly');
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Form',
          children: [
            { role: 'textfield', name: 'Order id', ref_id: '@s:e1', states: ['readonly'], available_actions: ['Click'] },
            { role: 'combobox', name: 'City', ref_id: '@s:e2', available_actions: ['Click', 'SetValue'] },
            { role: 'textfield', name: 'Unknown', ref_id: '@s:e3', available_actions: ['Click'] },
          ],
        },
      },
      minter(),
    );
    expect(root.children?.map((node) => node.states?.readonly)).toEqual([true, false, undefined]);
  });

  it('reads a control collapsed to no width or height as hidden, but not a container with children, listed or cut off', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Form',
          bounds: { x: 0, y: 0, width: 200, height: 200 },
          children: [
            { role: 'button', name: 'Collapsed', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 0, height: 20 } },
            { role: 'button', name: 'Shown', ref_id: '@s:e2', bounds: { x: 10, y: 40, width: 80, height: 20 } },
            { role: 'group', name: 'Wrapper', bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [{ role: 'button', name: 'Inside', ref_id: '@s:e3', bounds: { x: 10, y: 70, width: 80, height: 20 } }] },
            { role: 'group', name: 'Deep', bounds: { x: 0, y: 0, width: 0, height: 0 }, children_count: 3 },
          ],
        },
      },
      minter(),
    );
    const byName = (name: string) => all(root).find((node) => node.name === name);
    expect(byName('Collapsed')?.states?.hidden).toBe(true);
    expect(byName('Shown')?.states?.hidden).toBeUndefined();
    expect(byName('Wrapper')?.states?.hidden).toBeUndefined();
    expect(byName('Deep')?.states?.hidden).toBeUndefined();
    expect(byName('Inside')?.states?.hidden).toBeUndefined();
  });

  it('reads everything under a hidden node as hidden, under a wrapper it leaves out too, and swipes none of it', () => {
    const pane = (name: string, ref: string) => ({ role: 'scrollarea', name, ref_id: ref, available_actions: ['Scroll'], scroll_axes: ['vertical'], children: [{ role: 'button', name: `${name} item`, ref_id: `${ref}b` }] });
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Panes',
          children: [
            { role: 'group', states: ['hidden'], children: [pane('Drawer', '@s:e1')] },
            { role: 'group', name: 'Panel', states: ['hidden'], children: [{ role: 'button', name: 'Panel item', ref_id: '@s:e3' }] },
            pane('Main', '@s:e2'),
          ],
        },
      },
      minter(),
    );
    const byName = (name: string) => all(screen.root).find((node) => node.name === name);
    for (const name of ['Drawer', 'Drawer item', 'Panel', 'Panel item']) expect(byName(name)?.states?.hidden).toBe(true);
    expect(byName('Main')?.states?.hidden).toBeUndefined();
    expect(byName('Main item')?.states?.hidden).toBeUndefined();
    expect(screen.scrollTargets?.vertical).toBe(byName('Main')?.ref.id);
  });

  it('reads every node of a minimized window as hidden, the window itself too', () => {
    const { root } = projectSnapshot(load('macos/sign-in-form'), minter(), { minimized: true });
    expect(resolveExpression({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'window', exact: true }, visible: true } }, [root])).toEqual([]);
    expect(all(root).every((node) => node.states?.hidden === true)).toBe(true);
  });

  it("reads an app's status items with no window: under the menubar role, each box where it is on the screen", () => {
    const item = { ref_id: '@s:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], bounds: { x: 1409, y: 3, width: 59, height: 24 } };
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'application', children: [{ role: 'menubar', children: [item] }] } }, minter());
    expect(screen.windowId).toBeUndefined();
    expect(screen.viewport).toEqual({ width: 0, height: 0 });
    expect(screen.root).toMatchObject({
      role: 'application',
      children: [{ role: 'menubar', children: [{ role: 'menuitem', name: 'Focus', states: { expanded: true }, rect: { x: 1409, y: 3, width: 59, height: 24 } }] }],
    });
    expect([...screen.bindings.values()].every((binding) => binding.windowId === undefined)).toBe(true);
  });

  it("takes the window's title from its accessibility root, not the window list's app name", () => {
    const screen = projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'SignInForm' }, tree: { role: 'window', name: 'Sign In', children: [] } }, minter());
    expect(screen.title).toBe('Sign In');
    expect(projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'Untitled' }, tree: { role: 'window', children: [] } }, minter()).title).toBe('Untitled');
  });

  it('swipes the first visible, enabled node the driver offers Scroll, past a list or table that cannot scroll', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Feed',
          children: [
            { role: 'table', name: 'Filters', ref_id: '@s:e1', available_actions: ['Select'] },
            { role: 'list', name: 'Sidebar', ref_id: '@s:e2', available_actions: ['Select'] },
            { role: 'scrollarea', name: 'Drawer', ref_id: '@s:e3', states: ['offscreen'], available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
            { role: 'scrollarea', name: 'Archive', ref_id: '@s:e4', states: ['disabled'], available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
            { role: 'group', name: 'Posts', ref_id: '@s:e5', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
          ],
        },
      },
      minter(),
    );
    expect(screen.scrollTargets).toEqual({ vertical: screen.root.children?.[4]?.ref.id, horizontal: screen.root.children?.[4]?.ref.id });
  });

  it('swipes each way the first node that scrolls that way, past a carousel for a swipe down', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Store',
          children: [
            { role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] },
            { role: 'scrollarea', name: 'List', ref_id: '@s:e2', available_actions: ['Scroll'], scroll_axes: ['vertical'] },
          ],
        },
      },
      minter(),
    );
    const [carousel, list] = screen.root.children ?? [];
    expect(screen.scrollTargets).toEqual({ vertical: list?.ref.id, horizontal: carousel?.ref.id });
  });

  it("swipes a status item's popover on an axis the window has nothing to scroll on, and the window's node on the other", () => {
    const mint = minter();
    const window = projectSnapshot(
      {
        snapshot_id: 's',
        window: { id: 'w-1', title: 'Store' },
        tree: { role: 'window', name: 'Store', children: [{ role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] }] },
      },
      mint,
    );
    const popover = { role: 'scrollarea', name: 'Timers', ref_id: '@t:e2', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] };
    const items = projectSnapshot(
      { snapshot_id: 't', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@t:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [popover] }] }] } },
      mint,
    );
    const merged = withStatusItems(window, items);
    expect(merged.scrollTargets).toEqual({ vertical: items.scrollTargets?.vertical, horizontal: window.scrollTargets?.horizontal });
    expect(merged.scrollTargets?.vertical).not.toBe(merged.scrollTargets?.horizontal);
    expect(merged.bindings.get(merged.scrollTargets!.vertical!)).toMatchObject({ ref: '@t:e2', name: 'Timers' });
    expect(merged.bindings.get(merged.scrollTargets!.vertical!)?.windowId).toBeUndefined();
    expect(merged.bindings.get(merged.scrollTargets!.horizontal!)).toMatchObject({ ref: '@s:e1', name: 'Carousel', windowId: 'w-1' });
  });

  it("keeps a status popover's list with items left out of view as a screen that left some out, beside a window that left none out", () => {
    const mint = minter();
    const window = projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'Store' }, tree: { role: 'window', name: 'Store', children: [] } }, mint);
    const list = { role: 'table', name: 'Timers', ref_id: '@t:e2', elided: 80, children: [{ role: 'row', name: 'Timer 1', ref_id: '@t:e3' }] };
    const items = projectSnapshot(
      { snapshot_id: 't', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@t:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [list] }] }] } },
      mint,
    );
    expect(window.elided).toBe(false);
    expect(items.elided).toBe(true);
    expect(withStatusItems(window, items).elided).toBe(true);
    expect(withStatusItems(window, { ...items, elided: false }).elided).toBe(false);
  });

  it('counts a node with children it did not list as a cut-short tree', () => {
    const screen = projectSnapshot({ snapshot_id: 's', complete: true, tree: { role: 'window', name: 'W', children: [{ role: 'group', name: 'Deep', children_count: 3 }] } }, minter());
    expect(screen.truncated).toBe(true);
  });

  it("reads a placeholder from its own field, not from a hint, and a node's name and developer id as its label and identifier", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'textfield', name: 'Email', placeholder: 'Email address', hint: 'column 1 of 2', ref_id: '@s:e1' },
            { role: 'button', name: 'Delete', native_id: { kind: 'ax_identifier', value: 'delete' }, ref_id: '@s:e2' },
          ],
        },
      },
      minter(),
    );
    expect(root.children?.[0]?.attributes).toMatchObject({ placeholder: 'Email address', hint: 'column 1 of 2' });
    expect(root.children?.[1]?.attributes).toMatchObject({ label: 'Delete', identifier: 'delete' });
  });

  it('gives a text node, and a name longer than any control has, no label, so no paragraph rides along whole in an observation', () => {
    const paragraph = 'word '.repeat(20_000);
    const { root } = projectSnapshot(
      { snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'statictext', value: paragraph }, { role: 'button', name: paragraph, ref_id: '@s:e1' }, { role: 'statictext', value: 'Signed in' }] } },
      minter(),
    );
    expect(root.children?.map((child) => child.attributes?.label)).toEqual([undefined, undefined, undefined]);
  });

  it('keeps ids for siblings that share a developer id but not a name', () => {
    const mint = minter();
    const ids = (screen: ReturnType<typeof projectSnapshot>) => all(screen.root).filter((node) => node.role === 'menuitem').map((node) => node.ref.id);
    const item = (name: string, index: number) => ({ role: 'menuitem', name, native_id: { kind: 'ax_identifier', value: 'menuItemSelected:' }, ref_id: `@m:e${index}`, available_actions: ['Click'] });
    const menu: RawSnapshot = { snapshot_id: 'm', tree: { role: 'menu', children: [item('Free', 1), item('Pro', 2), item('Team', 3)] } };
    const first = ids(projectSnapshot(menu, mint));
    const second = ids(projectSnapshot(menu, mint));
    expect(new Set(first).size).toBe(3);
    expect(second).toEqual(first);
  });

  it('keeps the id of an unnamed field while it is typed into, and of a status with a developer id while its text changes', () => {
    const mint = minter();
    const field = (value: string): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'Form', children: [{ role: 'textfield', ref_id: '@s:e1', value }] } });
    const ids = ['', 'a', 'ab'].map((value) => projectSnapshot(field(value), mint).root.children?.[0]?.ref.id);
    expect(new Set(ids).size).toBe(1);
    const status = (text: string): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'statictext', value: text, native_id: { kind: 'ax_identifier', value: 'status' } }] } });
    expect(projectSnapshot(status('Not signed in'), mint).root.children?.[0]?.ref.id).toBe(projectSnapshot(status('Signed in'), mint).root.children?.[0]?.ref.id);
  });

  it('never lets a developer id and a name spell another control\'s identity', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's',
      tree: {
        role: 'window',
        name: 'W',
        children: [
          { role: 'button', name: 'Edit:', native_id: { kind: 'ax_identifier', value: 'shared' }, ref_id: '@s:e1' },
          { role: 'button', name: 'Copy', native_id: { kind: 'ax_identifier', value: 'shared' }, ref_id: '@s:e2' },
          { role: 'button', name: 'Archived', native_id: { kind: 'ax_identifier', value: 'shared:Edit' }, ref_id: '@s:e3' },
        ],
      },
    };
    const ids = projectSnapshot(raw, minter()).root.children!.map((node) => node.ref.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('gives a control its title as its text, and an input none', () => {
    const { root } = project('macos/sign-in-form');
    expect(byTestId(root, 'sign-in')).toMatchObject({ name: 'Sign in', text: 'Sign in' });
    expect(byTestId(root, 'username')?.text).toBeUndefined();
  });

  it("finds a value by its text and by its label, and the label's text only once", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'statictext', value: 'Words' },
            { role: 'statictext', name: 'Words', value: '5' },
          ],
        },
      },
      minter(),
    );
    const find = (kind: 'text' | 'label', value: string) => resolveExpression({ kind: 'query', query: { kind, value: { kind: 'string', value, exact: true } } }, [root]).map((node) => node.text);
    expect(root.children?.[1]).toMatchObject({ role: 'text', name: 'Words', text: '5' });
    expect(find('text', 'Words')).toEqual(['Words']);
    expect(find('text', '5')).toEqual(['5']);
    expect(find('label', 'Words')).toEqual(['Words', '5']);
  });

  it('reads a row and a cell by the text inside them, where the driver names them by the names inside', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'statictext', value: 'Words' },
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  name: 'Words Total',
                  children: [
                    { role: 'cell', name: 'Words', children: [{ role: 'statictext', name: 'Words', value: '5' }] },
                    { role: 'cell', name: 'Total', children: [{ role: 'group', children: [{ role: 'statictext', value: ' Total ' }] }] },
                    { role: 'cell', name: 'Delete', children: [{ role: 'button', name: 'Delete' }] },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (kind: 'text' | 'label', value: string) => resolveExpression({ kind: 'query', query: { kind, value: { kind: 'string', value, exact: true } } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('text', 'Words')).toEqual(['text Words']);
    expect(find('text', '5')).toEqual(['text 5']);
    expect(find('text', '5 Total')).toEqual(['row 5 Total']);
    expect(find('label', 'Words')).toEqual(['text Words', 'text 5']);
    expect(find('text', 'Delete')).toEqual(['button Delete']);
  });

  it('leaves text that is off screen out of the text of a row that is on screen', () => {
    const offscreen = { states: ['offscreen'] };
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  name: 'Inventory Archived Old Gone',
                  children: [
                    { role: 'cell', name: 'Inventory', children: [{ role: 'statictext', value: 'Inventory' }] },
                    { role: 'cell', name: 'Archived', ...offscreen, children: [{ role: 'statictext', value: 'Archived', ...offscreen }] },
                    { role: 'group', ...offscreen, children: [{ role: 'statictext', value: 'Old' }] },
                    { role: 'statictext', value: 'Gone', bounds: { x: 0, y: 0, width: 0, height: 12 } },
                  ],
                },
                { role: 'row', name: 'Stock', children: [{ role: 'statictext', value: 'Sold out', ...offscreen }] },
                { role: 'row', name: 'Orders Shipped', ...offscreen, children: [{ role: 'statictext', name: 'Orders', value: '7', ...offscreen }, { role: 'statictext', value: 'Shipped', ...offscreen }] },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (value: string, visible?: true) =>
      resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: false }, ...(visible === true ? { visible } : {}) } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('Inventory', true)).toEqual(['text Inventory']);
    for (const hidden of ['Archived', 'Old', 'Gone', 'Sold out']) expect(find(hidden, true)).toEqual([]);
    expect(find('Archived')).toEqual(['text Archived']);
    expect(find('Stock', true)).toEqual(['row Stock']);
    expect(find('7 Shipped')).toEqual(['row 7 Shipped']);
    expect(find('7 Shipped', true)).toEqual([]);
  });

  it('reads the text under a heading that has none of its own into its row and cell', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'cell', children: [{ role: 'heading', level: 2, children: [{ role: 'statictext', value: 'Settings' }] }, { role: 'statictext', value: 'Badge' }] },
                    { role: 'cell', children: [{ role: 'heading', name: 'Billing', level: 2, children: [{ role: 'statictext', value: 'Billing' }] }, { role: 'statictext', value: 'New' }] },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (value: string) => resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('Settings Badge')).toEqual(['cell Settings Badge']);
    expect(find('Billing New')).toEqual(['cell Billing New']);
    expect(find('Settings Badge Billing New')).toEqual(['row Settings Badge Billing New']);
  });

  it('measures every rect from the window on a real capture', () => {
    const screen = project('macos/sign-in-form');
    expect(screen.viewport).toEqual({ width: 420, height: 352 });
    expect(byTestId(screen.root, 'status')).toMatchObject({ role: 'text', name: 'Not signed in', text: 'Not signed in', rect: { x: 19, y: 230 } });
  });

  it('sets expanded on expandable treeitem rows and omits it on leaf rows', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'treeitem', name: 'Collapsed', available_actions: ['Expand', 'Collapse'], ref_id: '@s:e1' },
            { role: 'treeitem', name: 'Expanded', states: ['expanded'], available_actions: ['Expand', 'Collapse'], ref_id: '@s:e2' },
            { role: 'treeitem', name: 'Leaf', ref_id: '@s:e3' },
          ],
        },
      },
      minter(),
    );
    const items = all(screen.root).filter((node) => node.role === 'treeitem');
    expect(items.map((node) => [node.name, node.states?.expanded])).toEqual([
      ['Collapsed', false],
      ['Expanded', true],
      ['Leaf', undefined],
    ]);
  });

  it('keeps ids stable for unnamed ruler markers (TextEdit) across unchanged reads and typing', () => {
    const textEdit = (snap: string, body: string, markerCount = 15): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Untitled',
        bounds: { x: 0, y: 0, width: 640, height: 480 },
        children: [
          {
            role: 'group',
            name: 'Ruler',
            children: Array.from({ length: markerCount }, (_, index) => ({
              role: 'unknown',
              ref_id: `@${snap}:m${index}`,
              available_actions: ['ScrollTo'],
              bounds: { x: 28 * (index + 1), y: 60, width: 8, height: 10 },
            })),
          },
          {
            role: 'scrollarea',
            ref_id: `@${snap}:s1`,
            available_actions: ['Scroll'],
            scroll_axes: ['vertical'],
            children: [{ role: 'textfield', name: 'Document', ref_id: `@${snap}:doc`, value: body, available_actions: ['SetValue', 'TypeText'] }],
          },
        ],
      },
    });
    const mint = minter();
    const first = projectSnapshot(textEdit('s1', 'hello'), mint);
    const second = projectSnapshot(textEdit('s2', 'hello'), mint);
    const typed = projectSnapshot(textEdit('s3', 'hello world'), mint);
    const ids = (screen: typeof first) => all(screen.root).map((node) => node.ref.id);
    expect(ids(second)).toEqual(ids(first));
    expect(ids(typed)).toEqual(ids(first));
    const doc = (screen: typeof first) => all(screen.root).find((node) => node.name === 'Document');
    expect(doc(typed)?.ref.id).toBe(doc(first)?.ref.id);
    expect(doc(typed)?.value).toBe('hello world');
    const removed = projectSnapshot(textEdit('s4', 'hello world', 14), mint);
    const rulerIds = (screen: typeof first) => (screen.root.children?.[0]?.children ?? []).map((node) => node.ref.id);
    expect(rulerIds(first)).toHaveLength(15);
    expect(rulerIds(removed)).toHaveLength(14);
    expect(rulerIds(removed).some((id) => rulerIds(first).includes(id))).toBe(false);
    expect(doc(removed)?.ref.id).toBe(doc(first)?.ref.id);
  });

  it('keeps ids stable across sibling unnamed scrollareas and nested groups (System Settings)', () => {
    const settings = (snap: string, query: string, includeSidebar = true): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'System Settings',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: [
          {
            role: 'group',
            children: [
              ...(includeSidebar
                ? [
                    {
                      role: 'scrollarea',
                      ref_id: `@${snap}:sb`,
                      available_actions: ['Scroll'],
                      scroll_axes: ['vertical'],
                      children: [
                        {
                          role: 'outline',
                          ref_id: `@${snap}:out`,
                          children: [
                            { role: 'treeitem', name: 'Wi-Fi', ref_id: `@${snap}:r1` },
                            { role: 'treeitem', name: 'Bluetooth', ref_id: `@${snap}:r2` },
                            { role: 'treeitem', name: 'Appearance', ref_id: `@${snap}:r3` },
                          ],
                        },
                      ],
                    },
                  ]
                : []),
              {
                role: 'scrollarea',
                ref_id: `@${snap}:ct`,
                available_actions: ['Scroll'],
                scroll_axes: ['vertical'],
                children: [
                  {
                    role: 'group',
                    ref_id: `@${snap}:g1`,
                    children: [
                      { role: 'heading', name: 'Appearance', level: 1 },
                      { role: 'textfield', name: 'Filter', ref_id: `@${snap}:f`, value: query, available_actions: ['SetValue', 'TypeText'] },
                      { role: 'statictext', value: `${query.length} chars` },
                    ],
                  },
                  {
                    role: 'group',
                    ref_id: `@${snap}:g2`,
                    children: [
                      { role: 'radiobutton', name: 'Light', ref_id: `@${snap}:b1` },
                      { role: 'radiobutton', name: 'Dark', ref_id: `@${snap}:b2` },
                    ],
                  },
                  { role: 'scrollbar', ref_id: `@${snap}:vbar` },
                  { role: 'scrollbar', ref_id: `@${snap}:hbar` },
                ],
              },
            ],
          },
        ],
      },
    });
    const mint = minter();
    const first = projectSnapshot(settings('s1', ''), mint);
    const second = projectSnapshot(settings('s2', ''), mint);
    const typed = projectSnapshot(settings('s3', 'dark'), mint);
    const ids = (screen: typeof first) => all(screen.root).map((node) => node.ref.id);
    expect(ids(second)).toEqual(ids(first));
    const byName = (screen: typeof first, name: string) => all(screen.root).find((node) => node.name === name);
    for (const name of ['Wi-Fi', 'Bluetooth', 'Appearance', 'Filter', 'Light', 'Dark']) {
      expect(byName(typed, name)?.ref.id).toBe(byName(first, name)?.ref.id);
    }
    expect(byName(typed, 'Filter')?.value).toBe('dark');
    expect(first.bindings.get(byName(first, 'Dark')!.ref.id)?.stable).toBe(false);
    const collapsed = projectSnapshot(settings('s4', 'dark', false), mint);
    expect(collapsed.root.children?.[0]?.ref.id).not.toBe(first.root.children?.[0]?.ref.id);
    expect(collapsed.root.children?.[0]?.ref.id).not.toBe(first.root.children?.[1]?.ref.id);
  });

  it('keeps Finder Icon View item ids stable across reads and across item insertion, removal, reordering, named images, and singleton filtering', () => {
    const names = Array.from({ length: 36 }, (_, index) => `File ${String(index + 1).padStart(2, '0')}`);
    const finder = (snap: string, files: readonly string[], search = '', namedImages = false): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Documents',
        bounds: { x: 0, y: 0, width: 900, height: 600 },
        children: [
          { role: 'textfield', name: 'Search', ref_id: `@${snap}:search`, value: search, available_actions: ['SetValue', 'TypeText'] },
          {
            role: 'scrollarea',
            ref_id: `@${snap}:sidebar`,
            available_actions: ['Scroll'],
            scroll_axes: ['vertical'],
            children: [{ role: 'outline', ref_id: `@${snap}:out`, children: [{ role: 'treeitem', name: 'Desktop', ref_id: `@${snap}:sb1` }] }],
          },
          {
            role: 'scrollarea',
            ref_id: `@${snap}:icons`,
            available_actions: ['Scroll'],
            scroll_axes: ['vertical'],
            children: [
              {
                role: 'group',
                ref_id: `@${snap}:grid`,
                children: files.map((file, index) => ({
                  role: 'group',
                  ref_id: `@${snap}:item${index}`,
                  bounds: { x: 20 + (index % 6) * 100, y: 20 + Math.floor(index / 6) * 100, width: 80, height: 80 },
                  children: [
                    { role: 'image', ...(namedImages ? { name: file } : {}), ref_id: `@${snap}:img${index}` },
                    { role: 'statictext', value: file },
                  ],
                })),
              },
            ],
          },
        ],
      },
    });
    const run = (namedImages: boolean) => {
      const store = new Map<string, string>();
      let fresh = 0;
      const idFor = (identity: string | undefined) => {
        if (identity === undefined) return `fresh${(fresh += 1)}`;
        if (!store.has(identity)) store.set(identity, `n${store.size + 1}`);
        return store.get(identity)!;
      };
      const priorIdOf = (identity: string) => store.get(identity);
      const first = projectSnapshot(finder('s1', names, '', namedImages), idFor, { priorIdOf });
      const second = projectSnapshot(finder('s2', names, '', namedImages), idFor, { priorIdOf });
      const searched = projectSnapshot(finder('s3', names, 'File', namedImages), idFor, { priorIdOf });
      const ids = (screen: typeof first) => all(screen.root).map((node) => node.ref.id);
      expect(ids(second)).toEqual(ids(first));
      expect(ids(searched)).toEqual(ids(first));
      const itemIdByFile = (screen: typeof first) => {
        const grid = screen.root.children?.[2]?.children?.[0];
        return new Map((grid?.children ?? []).map((item) => [item.children?.[1]?.text ?? '', item.ref.id]));
      };
      const firstMap = itemIdByFile(first);
      const mutated = projectSnapshot(finder('s4', [...names.slice(1), 'File 37'], '', namedImages), idFor, { priorIdOf });
      const mutatedMap = itemIdByFile(mutated);
      for (const file of names.slice(1)) expect(mutatedMap.get(file)).toBe(firstMap.get(file));
      expect(mutatedMap.get('File 37')).not.toBe(firstMap.get('File 01'));
      const reversed = projectSnapshot(finder('s5', names.toReversed(), '', namedImages), idFor, { priorIdOf });
      const reversedMap = itemIdByFile(reversed);
      for (const file of names) expect(reversedMap.get(file)).toBe(firstMap.get(file));
      const filtered = projectSnapshot(finder('s6', ['File 02'], '02', namedImages), idFor, { priorIdOf });
      const filteredId = itemIdByFile(filtered).get('File 02')!;
      expect(filteredId).toBe(firstMap.get('File 02'));
      expect(filtered.bindings.get(filteredId)?.stable).toBe(false);
      const restored = projectSnapshot(finder('s7', ['File 03', 'File 02'], '', namedImages), idFor, { priorIdOf });
      expect(itemIdByFile(restored).get('File 02')).toBe(firstMap.get('File 02'));
    };
    run(false);
    run(true);
  });

  it('keeps standalone unnamed display-only singletons stable across in-place text edits', () => {
    const status = (snap: string, progress: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Sync',
        children: [
          {
            role: 'group',
            ref_id: `@${snap}:tile`,
            available_actions: ['Click'],
            children: [
              { role: 'image', name: 'Sync', ref_id: `@${snap}:img` },
              { role: 'statictext', value: progress },
            ],
          },
        ],
      },
    });
    const store = new Map<string, string>();
    const idFor = (identity: string | undefined) => {
      if (identity === undefined) return 'fresh';
      if (!store.has(identity)) store.set(identity, `n${store.size + 1}`);
      return store.get(identity)!;
    };
    const priorIdOf = (identity: string) => store.get(identity);
    const first = projectSnapshot(status('s1', '1 of 3'), idFor, { priorIdOf });
    const next = projectSnapshot(status('s2', '2 of 3'), idFor, { priorIdOf });
    expect(next.root.children?.[0]?.ref.id).toBe(first.root.children?.[0]?.ref.id);
  });

  it('includes image names in display labels so clickable tiles never swap or inherit ids when status text matches', () => {
    const contacts = (snap: string, pairs: readonly [string, string][]): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Contacts',
        children: pairs.map(([person, state], index) => ({
          role: 'group',
          ref_id: `@${snap}:t${index}`,
          available_actions: ['Click'],
          children: [
            { role: 'image', name: person, ref_id: `@${snap}:img${index}` },
            { role: 'statictext', value: state },
          ],
        })),
      },
    });
    const mint = minter();
    const first = projectSnapshot(contacts('s1', [['Alice', 'Available'], ['Bob', 'Busy']]), mint);
    const swapped = projectSnapshot(contacts('s2', [['Alice', 'Busy'], ['Bob', 'Available']]), mint);
    const tileIds = (screen: typeof first) => (screen.root.children ?? []).map((node) => node.ref.id);
    expect(tileIds(swapped).some((id) => tileIds(first).includes(id))).toBe(false);
    const replaced = projectSnapshot(contacts('s3', [['Invoice C', 'Open'], ['Preview', 'Ready']]), mint);
    const beforeReplace = projectSnapshot(contacts('s4', [['Invoice A', 'Open'], ['Preview', 'Ready']]), mint);
    expect(replaced.root.children?.[0]?.ref.id).not.toBe(beforeReplace.root.children?.[0]?.ref.id);
  });

  it('keeps fresh ids on bare interactive look-alike controls so same-count replacement never steals an id', () => {
    const buttons = (snap: string, count: number): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'List',
        children: [
          ...Array.from({ length: count }, (_, index) => ({ role: 'button', name: 'Delete', ref_id: `@${snap}:d${index}` })),
          { role: 'button', name: 'Done', ref_id: `@${snap}:done` },
        ],
      },
    });
    const mint = minter();
    const first = projectSnapshot(buttons('s1', 2), mint);
    const second = projectSnapshot(buttons('s2', 2), mint);
    const deleteIds = (screen: typeof first) => (screen.root.children ?? []).filter((node) => node.name === 'Delete').map((node) => node.ref.id);
    const doneId = (screen: typeof first) => (screen.root.children ?? []).find((node) => node.name === 'Done')?.ref.id;
    expect(deleteIds(second).some((id) => deleteIds(first).includes(id))).toBe(false);
    expect(doneId(second)).toBe(doneId(first));
  });

  it('preserves interactive card ids on reorder and retires them on same-count replacement', () => {
    const cards = (snap: string, items: readonly { readonly title: string; readonly action?: string }[]): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Tasks',
        children: items.map((item, index) => ({
          role: 'group',
          name: 'Card',
          ref_id: `@${snap}:card${index}`,
          children: [
            { role: 'statictext', value: item.title },
            ...(item.action === undefined ? [] : [{ role: 'button', name: item.action, ref_id: `@${snap}:act${index}`, available_actions: ['Click'] }]),
            { role: 'button', name: 'Delete', ref_id: `@${snap}:del${index}`, available_actions: ['Click'] },
          ],
        })),
      },
    });
    const deleteIdByTitle = (screen: ReturnType<typeof projectSnapshot>) =>
      new Map(
        (screen.root.children ?? []).map((card) => [
          card.children?.[0]?.text ?? '',
          card.children?.find((child) => child.name === 'Delete')?.ref.id ?? '',
        ]),
      );
    const mint = minter();
    const first = projectSnapshot(cards('s1', [{ title: 'Buy milk' }, { title: 'Call mom' }]), mint);
    const reordered = projectSnapshot(cards('s2', [{ title: 'Call mom' }, { title: 'Buy milk' }]), mint);
    expect(deleteIdByTitle(reordered).get('Buy milk')).toBe(deleteIdByTitle(first).get('Buy milk'));
    expect(deleteIdByTitle(reordered).get('Call mom')).toBe(deleteIdByTitle(first).get('Call mom'));
    const replaced = projectSnapshot(cards('s3', [{ title: 'Call mom' }, { title: 'Walk dog' }]), mint);
    expect(deleteIdByTitle(replaced).get('Call mom')).toBe(deleteIdByTitle(first).get('Call mom'));
    expect(deleteIdByTitle(replaced).get('Walk dog')).not.toBe(deleteIdByTitle(first).get('Buy milk'));
    const mint2 = minter();
    const hetero1 = projectSnapshot(
      cards('h1', [
        { title: 'Draft 1', action: 'Publish' },
        { title: 'Pub 2', action: 'Unpublish' },
      ]),
      mint2,
    );
    const hetero2 = projectSnapshot(
      cards('h2', [
        { title: 'Draft 3', action: 'Publish' },
        { title: 'Pub 2', action: 'Unpublish' },
      ]),
      mint2,
    );
    expect(deleteIdByTitle(hetero2).get('Pub 2')).toBe(deleteIdByTitle(hetero1).get('Pub 2'));
    expect(deleteIdByTitle(hetero2).get('Draft 3')).not.toBe(deleteIdByTitle(hetero1).get('Draft 1'));
    const mint3 = minter();
    const dup1 = projectSnapshot(cards('d1', [{ title: 'Same' }, { title: 'Same' }]), mint3);
    const dup2 = projectSnapshot(cards('d2', [{ title: 'Same' }, { title: 'Same' }]), mint3);
    const dupIds = (screen: typeof dup1) => (screen.root.children ?? []).map((card) => card.children?.[1]?.ref.id);
    expect(dupIds(dup2).some((id) => dupIds(dup1).includes(id))).toBe(false);
    const editable = (snap: string, firstTitle: string, withHeading = false, cardName?: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Orders',
        children: [
          {
            role: 'group',
            ...(cardName === undefined ? {} : { name: cardName }),
            ref_id: `@${snap}:c1`,
            children: [
              ...(withHeading ? [{ role: 'heading', name: 'Task', level: 2 }] : []),
              { role: 'statictext', value: firstTitle },
              { role: 'textfield', name: 'Quantity', ref_id: `@${snap}:q1`, value: '1', available_actions: ['SetValue'] },
              { role: 'button', name: 'Publish', ref_id: `@${snap}:p1`, available_actions: ['Click'] },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d1`, available_actions: ['Click'] },
            ],
          },
          {
            role: 'group',
            ...(cardName === undefined ? {} : { name: cardName }),
            ref_id: `@${snap}:c2`,
            children: [
              ...(withHeading ? [{ role: 'heading', name: 'Task', level: 2 }] : []),
              { role: 'statictext', value: 'Pub B' },
              { role: 'textfield', name: 'Quantity', ref_id: `@${snap}:q2`, value: '2', available_actions: ['SetValue'] },
              { role: 'button', name: 'Unpublish', ref_id: `@${snap}:u2`, available_actions: ['Click'] },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d2`, available_actions: ['Click'] },
            ],
          },
        ],
      },
    });
    for (const [withHeading, cardName] of [
      [false, 'Card'],
      [false, undefined],
      [true, 'Card'],
      [true, undefined],
    ] as const) {
      const m = minter();
      const before = projectSnapshot(editable('e1', 'Draft A', withHeading, cardName), m);
      const after = projectSnapshot(editable('e2', 'Draft C', withHeading, cardName), m);
      const firstDelete = (screen: typeof before) => screen.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id;
      const secondDelete = (screen: typeof before) => screen.root.children?.[1]?.children?.find((node) => node.name === 'Delete')?.ref.id;
      expect(firstDelete(after)).not.toBe(firstDelete(before));
      expect(secondDelete(after)).toBe(secondDelete(before));
    }
    const textless = (snap: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Textless',
        children: [
          {
            role: 'group',
            name: 'Card',
            ref_id: `@${snap}:c1`,
            children: [
              { role: 'button', name: 'Edit', ref_id: `@${snap}:e1`, available_actions: ['Click'] },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d1`, available_actions: ['Click'] },
            ],
          },
          {
            role: 'group',
            name: 'Card',
            ref_id: `@${snap}:c2`,
            children: [{ role: 'button', name: 'Delete', ref_id: `@${snap}:d2`, available_actions: ['Click'] }],
          },
        ],
      },
    });
    const mint4 = minter();
    const tl1 = projectSnapshot(textless('t1'), mint4);
    const tl2 = projectSnapshot(textless('t2'), mint4);
    expect(tl2.root.children?.[1]?.children?.[0]?.ref.id).not.toBe(tl1.root.children?.[1]?.children?.[0]?.ref.id);
    const imageCards = (snap: string, firstContact: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Contacts',
        children: [
          {
            role: 'group',
            ref_id: `@${snap}:c1`,
            children: [
              { role: 'image', name: firstContact, ref_id: `@${snap}:i1` },
              { role: 'button', name: 'Archive', ref_id: `@${snap}:a1`, available_actions: ['Click'] },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d1`, available_actions: ['Click'] },
            ],
          },
          {
            role: 'group',
            ref_id: `@${snap}:c2`,
            children: [
              { role: 'image', name: 'Bob', ref_id: `@${snap}:i2` },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d2`, available_actions: ['Click'] },
            ],
          },
        ],
      },
    });
    const mint5 = minter();
    const img1 = projectSnapshot(imageCards('i1', 'Alice'), mint5);
    const img2 = projectSnapshot(imageCards('i2', 'Carol'), mint5);
    expect(img2.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id).not.toBe(
      img1.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id,
    );
    expect(img2.root.children?.[1]?.children?.find((node) => node.name === 'Delete')?.ref.id).toBe(
      img1.root.children?.[1]?.children?.find((node) => node.name === 'Delete')?.ref.id,
    );
    const headingActionCards = (snap: string, order: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Orders',
        children: [
          {
            role: 'group',
            ref_id: `@${snap}:c1`,
            children: [
              { role: 'heading', name: 'Order details', level: 2 },
              { role: 'statictext', value: order },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d1`, available_actions: ['Click'] },
            ],
          },
          {
            role: 'group',
            ref_id: `@${snap}:c2`,
            children: [
              { role: 'heading', name: 'Summary', level: 2 },
              { role: 'statictext', value: 'Total' },
              { role: 'button', name: 'Export', ref_id: `@${snap}:e2`, available_actions: ['Click'] },
            ],
          },
        ],
      },
    });
    const mint6 = minter();
    const ord1 = projectSnapshot(headingActionCards('o1', 'Order A'), mint6);
    const ord2 = projectSnapshot(headingActionCards('o2', 'Order B'), mint6);
    expect(ord2.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id).not.toBe(
      ord1.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id,
    );
    const nestedHeadingCards = (snap: string, person: string, linkLabel: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Nested',
        children: [
          {
            role: 'group',
            name: 'Card',
            ref_id: `@${snap}:c1`,
            children: [
              { role: 'heading', name: 'Contact', children: [{ role: 'statictext', value: person }] },
              { role: 'button', name: 'Delete', ref_id: `@${snap}:d1`, available_actions: ['Click'] },
            ],
          },
          {
            role: 'group',
            name: 'Card',
            ref_id: `@${snap}:c2`,
            children: [{ role: 'heading', name: 'Order updated', children: [{ role: 'link', name: linkLabel, ref_id: `@${snap}:l2`, available_actions: ['Click'] }] }],
          },
        ],
      },
    });
    const mint7 = minter();
    const nh1 = projectSnapshot(nestedHeadingCards('n1', 'Alice', 'Open order A'), mint7);
    const nh2 = projectSnapshot(nestedHeadingCards('n2', 'Carol', 'Open order B'), mint7);
    expect(nh2.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id).not.toBe(
      nh1.root.children?.[0]?.children?.find((node) => node.name === 'Delete')?.ref.id,
    );
    expect(nh2.root.children?.[1]?.ref.id).not.toBe(nh1.root.children?.[1]?.ref.id);
  });

  it('disambiguates named text siblings by displayed value without positional fallback and preserves whitespace in display labels', () => {
    const texts = (snap: string, values: readonly string[]): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Files',
        children: values.map((value, index) => ({
          role: 'statictext',
          name: 'Filename',
          value,
          bounds: { x: 10, y: 10 + index * 24, width: 100, height: 20 },
        })),
      },
    });
    const mint = minter();
    const first = projectSnapshot(texts('s1', ['Alice', 'Bob']), mint);
    const shifted = projectSnapshot(texts('s2', ['Bob', 'Carol']), mint);
    expect(shifted.root.children?.[0]?.ref.id).toBe(first.root.children?.[1]?.ref.id);
    expect(shifted.root.children?.[0]?.ref.id).not.toBe(first.root.children?.[0]?.ref.id);
    expect(shifted.root.children?.[1]?.ref.id).not.toBe(first.root.children?.[0]?.ref.id);
    const dup1 = projectSnapshot(texts('d1', ['Same', 'Same']), mint);
    const dup2 = projectSnapshot(texts('d2', ['Same', 'Same']), mint);
    expect((dup2.root.children ?? []).map((n) => n.ref.id).some((id) => (dup1.root.children ?? []).map((n) => n.ref.id).includes(id))).toBe(false);
    const tiles = (snap: string, firstFile: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Finder',
        children: [
          { role: 'group', ref_id: `@${snap}:t1`, children: [{ role: 'image', name: firstFile }, { role: 'statictext', value: firstFile }] },
          { role: 'group', ref_id: `@${snap}:t2`, children: [{ role: 'image', name: 'Other' }, { role: 'statictext', value: 'Other' }] },
        ],
      },
    });
    const mint2 = minter();
    const draft1 = projectSnapshot(tiles('w1', 'Draft'), mint2);
    const draft2 = projectSnapshot(tiles('w2', ' Draft'), mint2);
    expect(draft2.root.children?.[0]?.ref.id).not.toBe(draft1.root.children?.[0]?.ref.id);
    expect(draft2.root.children?.[1]?.ref.id).toBe(draft1.root.children?.[1]?.ref.id);
  });

  it('invalidates non-interactive leaf nth keys when any sibling in the same group is added or removed', () => {
    const mixed = (snap: string, extraTile: boolean): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Board',
        children: [
          { role: 'layoutitem', ref_id: `@${snap}:a`, children: [{ role: 'statictext', value: 'Tile A' }] },
          ...(extraTile ? [{ role: 'layoutitem', ref_id: `@${snap}:b`, children: [{ role: 'statictext', value: 'Tile B' }] }] : []),
          { role: 'layoutitem', ref_id: `@${snap}:leaf1` },
          { role: 'layoutitem', ref_id: `@${snap}:leaf2` },
        ],
      },
    });
    const mint = minter();
    const before = projectSnapshot(mixed('s1', false), mint);
    const same = projectSnapshot(mixed('s2', false), mint);
    const grown = projectSnapshot(mixed('s3', true), mint);
    const leafIds = (screen: typeof before) => (screen.root.children ?? []).filter((node) => (node.children?.length ?? 0) === 0).map((node) => node.ref.id);
    expect(leafIds(same)).toEqual(leafIds(before));
    expect(leafIds(grown).some((id) => leafIds(before).includes(id))).toBe(false);
  });

  it('disables unnamed-group landmark keys and display-container nth keys on interactive snapshots', () => {
    const prunedCards = (snap: string): RawSnapshot => ({
      snapshot_id: snap,
      complete: true,
      tree: {
        role: 'window',
        name: 'Posts',
        children: [
          {
            role: 'scrollarea',
            ref_id: `@${snap}:sb`,
            available_actions: ['Scroll'],
            scroll_axes: ['vertical'],
            children: [{ role: 'outline', ref_id: `@${snap}:out`, children: [{ role: 'treeitem', name: 'Drafts', ref_id: `@${snap}:ti` }] }],
          },
          {
            role: 'scrollarea',
            ref_id: `@${snap}:main`,
            available_actions: ['Scroll'],
            scroll_axes: ['vertical'],
            children: [
              {
                role: 'group',
                ref_id: `@${snap}:c1`,
                children: [
                  { role: 'button', name: 'Publish', ref_id: `@${snap}:p1`, available_actions: ['Click'] },
                  { role: 'button', name: 'Delete', ref_id: `@${snap}:d1`, available_actions: ['Click'] },
                ],
              },
              {
                role: 'group',
                ref_id: `@${snap}:c2`,
                children: [
                  { role: 'button', name: 'Unpublish', ref_id: `@${snap}:u2`, available_actions: ['Click'] },
                  { role: 'button', name: 'Delete', ref_id: `@${snap}:d2`, available_actions: ['Click'] },
                ],
              },
              { role: 'layoutitem', ref_id: `@${snap}:li1`, available_actions: ['ScrollTo'] },
              { role: 'layoutitem', ref_id: `@${snap}:li2`, available_actions: ['ScrollTo'] },
              { role: 'scrollbar', ref_id: `@${snap}:bar1` },
              { role: 'scrollbar', ref_id: `@${snap}:bar2` },
            ],
          },
        ],
      },
    });
    const mint = minter();
    const first = projectSnapshot(prunedCards('s1'), mint, { interactive: true });
    const second = projectSnapshot(prunedCards('s2'), mint, { interactive: true });
    expect(second.root.children?.[0]?.ref.id).toBe(first.root.children?.[0]?.ref.id);
    expect(second.root.children?.[1]?.ref.id).toBe(first.root.children?.[1]?.ref.id);
    const main = (screen: typeof first) => screen.root.children?.[1]?.children ?? [];
    const deleteIds = (screen: typeof first) => main(screen).slice(0, 2).map((card) => card.children?.find((node) => node.name === 'Delete')?.ref.id);
    expect(deleteIds(second).some((id) => deleteIds(first).includes(id))).toBe(false);
    const layoutItemIds = (screen: typeof first) => main(screen).filter((node) => node.role === 'layoutitem').map((node) => node.ref.id);
    expect(layoutItemIds(second).some((id) => layoutItemIds(first).includes(id))).toBe(false);
    const scrollbarIds = (screen: typeof first) => main(screen).filter((node) => node.role === 'scrollbar').map((node) => node.ref.id);
    expect(scrollbarIds(second)).toEqual(scrollbarIds(first));
  });

  it('projects toolbar menu buttons as expandable buttons with their open menu items', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Calculator',
          children: [
            {
              role: 'toolbar',
              children: [
                {
                  role: 'menubutton',
                  name: 'Mode',
                  ref_id: '@s:e1',
                  states: ['expanded'],
                  available_actions: ['Click', 'Expand', 'Collapse'],
                  children: [
                    {
                      role: 'menu',
                      children: [
                        { role: 'menuitem', name: 'Basic', ref_id: '@s:e2', available_actions: ['Click'] },
                        { role: 'menuitem', name: 'Scientific', ref_id: '@s:e3', available_actions: ['Click'] },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const mode = all(screen.root).find((node) => node.name === 'Mode');
    expect(mode).toMatchObject({ role: 'button', states: { expanded: true } });
    expect(all(screen.root).filter((node) => node.role === 'menuitem').map((node) => node.name)).toEqual(['Basic', 'Scientific']);
  });
});
