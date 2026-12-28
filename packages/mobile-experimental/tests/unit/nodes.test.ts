import { describe, expect, it } from 'vitest';
import { projectSnapshot, screenTitle, withEmptyState } from '../../src/nodes.ts';
import type { Rect } from '../../src/wire.ts';
import { PHONE, rawNodes, SETTINGS_NODES, type NodeFixture } from '../helpers/screens.ts';

function project(nodes: readonly NodeFixture[], viewport = PHONE, keyboard?: Rect) {
  let counter = 0;
  return projectSnapshot(rawNodes(nodes, viewport), {
    mintId: () => {
      counter += 1;
      return `n${counter}`;
    },
    viewport,
    keyboard,
  });
}

describe('snapshot projection', () => {
  it('rebuilds the tree from depth and keeps document order in the index', () => {
    const projected = project(SETTINGS_NODES);
    expect(projected.roots).toHaveLength(1);
    const root = projected.roots[0]!;
    expect(root.name).toBe('Settings');
    expect(root.children?.map((child) => child.name)).toEqual([
      'General',
      'About',
      'Airplane Mode',
      'Search',
      'Password',
      'Hidden',
      'Scroller',
    ]);
    expect(root.children?.[0]?.children?.[0]?.name).toBe('Back');
    expect(projected.index.map((entry) => entry.id)).toEqual(SETTINGS_NODES.map((_node, i) => `n${i + 1}`));
    expect(projected.index[2]?.parent?.kind).toBe('navigation-bar');
  });

  it('gives a node as parent the nearest one before it that is less deep', () => {
    const { roots } = project([
      { depth: 0, role: 'Window' },
      { depth: 2, role: 'Button', label: 'A' },
      { depth: 1, role: 'Button', label: 'B' },
      { depth: 0, role: 'Window' },
    ]);
    expect(roots.map((root) => root.children?.map((child) => child.name))).toEqual([['A', 'B'], undefined]);
  });

  it('derives states, drops secure values, and exposes identifiers as the test id attribute', () => {
    const { index } = project(SETTINGS_NODES);
    const byName = (name: string) => index.find((entry) => entry.node.name === name)!.node;
    expect(byName('Airplane Mode').states).toEqual({ checked: false });
    expect(project([{ role: 'Switch', label: 'Brightness', value: '50%' }]).index[0]?.node.states?.checked).toBeUndefined();
    expect(byName('About').text).toBe('About');
    expect(byName('Search').value).toBe('wifi');
    const secure = byName('Password');
    expect(secure.value).toBeUndefined();
    expect(secure.states).toEqual({ secure: true });
    expect(secure.inputPurpose).toBe('password');
    expect(byName('Hidden').states).toEqual({ disabled: true, hidden: true });
    expect(byName('About').testId).toBe('ABOUT');
    expect(byName('About').attributes).toMatchObject({ label: 'About', 'resource-id': 'ABOUT' });
    expect(byName('About').attributes).not.toHaveProperty('placeholder');
    expect(byName('About').selector).toBe('id=ABOUT');
    expect(byName('Search').selector).toBeUndefined();
    expect(byName('Back').rect).toEqual({ x: 0, y: 47, width: 390, height: 44 });
    const spaced = project([{ role: 'button', identifier: 'save button' }]);
    expect(spaced.roots[0]?.testId).toBe('save button');
    expect(spaced.roots[0]?.selector).toBe('id="save button"');
  });

  it('filters Android system bars and edge status icons while keeping popups, full-screen shades, and non-systemui windows', () => {
    const systemui = 'com.android.systemui';
    const tablet = { width: 1080, height: 2400 };
    const projected = project([
      { depth: 0, role: 'androidx.compose.ui.platform.ComposeView', bundleId: systemui, rect: { x: 0, y: 0, width: 1080, height: 63 } },
      { depth: 1, role: 'android.widget.TextView', bundleId: systemui, label: '10:17', identifier: 'com.android.systemui:id/clock', rect: { x: 11, y: 2, width: 136, height: 58 } },
      { depth: 0, role: 'android.widget.TextView', bundleId: systemui, label: '11:25', identifier: 'com.android.systemui:id/clock', rect: { x: 47, y: 47, width: 125, height: 43 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: systemui, label: 'Download complete', rect: { x: 40, y: 20, width: 1000, height: 150 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: systemui, label: 'Heads up', rect: { x: 80, y: 0, width: 920, height: 180 } },
      { depth: 1, role: 'android.widget.Button', bundleId: systemui, label: 'Reply', rect: { x: 700, y: 100, width: 200, height: 60 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: systemui, label: 'Screen recording', rect: { x: 80, y: 0, width: 400, height: 140 } },
      { depth: 1, role: 'android.widget.Button', bundleId: systemui, label: 'Stop', rect: { x: 300, y: 40, width: 120, height: 60 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { depth: 1, role: 'android.widget.TextView', bundleId: 'dev.e2e.benchmark', label: 'Hello', rect: { x: 0, y: 200, width: 1080, height: 60 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: systemui, rect: { x: 0, y: 2274, width: 1080, height: 126 } },
      { depth: 1, role: 'android.widget.ImageView', bundleId: systemui, label: 'Back', rect: { x: 100, y: 2290, width: 100, height: 100 } },
    ], tablet);
    expect(projected.roots.map((root) => root.name)).toEqual(['Download complete', 'Heads up', 'Screen recording', undefined]);
    const names = projected.index.map((entry) => entry.node.name);
    expect(names).toEqual(expect.arrayContaining(['Reply', 'Stop', 'Hello']));
    expect(names).not.toContain('10:17');
    expect(names).not.toContain('11:25');
    expect(names).not.toContain('Back');

    const shade = project([
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: systemui, rect: { x: 0, y: 0, width: 1080, height: 2400 } },
      { depth: 1, role: 'android.widget.TextView', bundleId: systemui, label: 'No notifications', rect: { x: 0, y: 1000, width: 1080, height: 60 } },
    ], tablet);
    expect(shade.roots).toHaveLength(2);
    expect(shade.index.map((entry) => entry.node.name)).toContain('No notifications');

    const ios = project([
      { depth: 0, role: 'Window', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 0, role: 'Window', rect: { x: 0, y: 0, width: 390, height: 47 } },
    ]);
    expect(ios.roots).toHaveLength(2);
  });

  it('measures system bars against the viewport', () => {
    const nodes: NodeFixture[] = [
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: 'dev.e2e.benchmark', rect: { x: 0, y: 0, width: 1080, height: 1800 } },
      { depth: 0, role: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: { x: 0, y: 1700, width: 1080, height: 100 } },
    ];
    expect(project(nodes, { width: 1080, height: 2400 }).roots).toHaveLength(2);
    expect(project(nodes, { width: 1080, height: 1800 }).roots).toHaveLength(1);
  });

  it('normalizes XCTest PascalCase element types onto the role vocabulary', () => {
    const projected = project([
      { depth: 0, role: 'Application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 1, role: 'NavigationBar', identifier: 'Settings' },
      { depth: 2, role: 'StaticText', label: 'Settings' },
      { depth: 1, role: 'CollectionView' },
      { depth: 2, role: 'Cell' },
      { depth: 3, role: 'Button', label: 'General', identifier: 'com.apple.settings.general' },
      { depth: 1, role: 'SecureTextField', label: 'Passcode', value: '1234' },
      { depth: 1, role: 'PickerWheel' },
    ]);
    expect(projected.index.map((entry) => [entry.kind, entry.node.role])).toEqual([
      ['application', 'application'],
      ['navigation-bar', 'navigation'],
      ['static-text', 'text'],
      ['collection-view', 'collection-view'],
      ['cell', 'listitem'],
      ['button', 'button'],
      ['secure-text-field', 'textbox'],
      ['picker-wheel', 'picker-wheel'],
    ]);
    expect(projected.index[6]?.node.states).toEqual({ secure: true });
    expect(projected.index[6]?.node.value).toBeUndefined();
    expect(screenTitle(projected)).toBe('Settings');
  });

  it('maps tab bar and segmented control buttons (including inside Other wrappers) and the cells of a floating tab bar to tabs, and keeps other buttons and cells as they are', () => {
    const projected = project([
      { depth: 0, role: 'Application', label: 'Rechka' },
      { depth: 1, role: 'TabBar', label: 'Tab Bar' },
      { depth: 2, role: 'Other', label: 'Recordings' },
      { depth: 3, role: 'Button', label: 'Recordings', selected: true },
      { depth: 1, role: 'SegmentedControl' },
      { depth: 2, role: 'Other' },
      { depth: 3, role: 'Button', label: 'Weekly' },
      { depth: 1, role: 'Toolbar' },
      { depth: 2, role: 'Button', label: 'Share' },
      { depth: 1, role: 'Other' },
      { depth: 2, role: 'Button', label: 'Save' },
      { depth: 1, role: 'Other', subrole: '_UIFloatingTabBar' },
      { depth: 2, role: 'Cell', subrole: '_UIFloatingTabBarItemCell', label: 'Library' },
      { depth: 1, role: 'Cell', label: 'Row' },
    ]);
    expect(projected.index.map((entry) => entry.node.role)).toEqual([
      'application',
      'tablist',
      'other',
      'tab',
      'tablist',
      'other',
      'tab',
      'toolbar',
      'button',
      'other',
      'button',
      'tablist',
      'tab',
      'listitem',
    ]);
    expect(projected.index[3]?.node.states).toEqual({ selected: true });
  });

  it('maps Android view classes, *Layout fallbacks, nested tab classes, and unknown classes to roles', () => {
    const projected = project([
      { depth: 0, role: 'android.widget.ConstraintLayout' },
      { depth: 1, role: 'com.google.android.material.tabs.TabLayout' },
      { depth: 2, role: 'com.google.android.material.tabs.TabLayout$TabView', label: 'Open' },
      { depth: 1, role: 'androidx.recyclerview.widget.RecyclerView' },
      { depth: 2, role: 'android.widget.TextView', label: 'Airplane mode', identifier: 'android:id/title' },
      { depth: 2, role: 'android.widget.EditText', label: 'Search', value: 'wifi' },
      { depth: 2, role: 'android.widget.ImageButton', label: 'Back' },
      { depth: 1, role: 'com.example.CustomWidget' },
    ]);
    expect(projected.index.map((entry) => [entry.kind, entry.node.role])).toEqual([
      ['constraint-layout', 'group'],
      ['tab-layout', 'tablist'],
      ['tab-layout$tab-view', 'tab'],
      ['recycler-view', 'list'],
      ['text-view', 'text'],
      ['edit-text', 'textbox'],
      ['image-button', 'button'],
      ['custom-widget', 'custom-widget'],
    ]);
    expect(projected.index[4]?.node.testId).toBe('android:id/title');
  });

  it('names an Android node by its content description, keeps its text, and reads heading, role description, checked, and placeholder', () => {
    const projected = project([
      { depth: 0, role: 'android.widget.FrameLayout' },
      { depth: 1, role: 'android.widget.TextView', label: 'Plain controls, every state exposed', contentDescription: 'Inventory heading', heading: true, identifier: 'inventory-header' },
      { depth: 1, role: 'android.view.View', roleDescription: 'Tab List' },
      { depth: 2, role: 'android.view.View', label: 'Fields', roleDescription: 'Tab', selected: true },
      { depth: 1, role: 'android.widget.EditText', label: 'Ada Lovelace', value: 'Ada Lovelace', contentDescription: 'Name field', placeholder: 'Type your name', editable: true },
      { depth: 1, role: 'android.widget.EditText', label: 'Type your name', value: 'Type your name', contentDescription: 'Name field', placeholder: 'Type your name', hintShowing: true, editable: true },
      { depth: 1, role: 'android.widget.Switch', label: 'Wi-Fi switch', checked: false },
      { depth: 1, role: 'android.widget.RadioButton', label: 'Medium', checked: true },
      { depth: 1, role: 'android.view.View', label: 'Plain', roleDescription: 'Summary' },
      { depth: 1, role: 'android.widget.TextView', label: 'Total', contentDescription: '' },
    ]);
    const [, header, tablist, tab, filled, empty, toggle, radio, plain, total] = projected.index.map((entry) => entry.node);
    expect(header).toMatchObject({ role: 'heading', name: 'Inventory heading', text: 'Plain controls, every state exposed', testId: 'inventory-header' });
    expect(tablist?.role).toBe('tablist');
    expect(tab).toMatchObject({ role: 'tab', name: 'Fields', text: 'Fields', states: { selected: true } });
    expect(filled).toMatchObject({ role: 'textbox', name: 'Name field', text: 'Ada Lovelace', value: 'Ada Lovelace', attributes: { placeholder: 'Type your name' } });
    expect(empty).toMatchObject({ role: 'textbox', name: 'Name field', text: 'Type your name', attributes: { placeholder: 'Type your name' } });
    expect(empty?.value).toBeUndefined();
    expect(toggle).toMatchObject({ role: 'switch', name: 'Wi-Fi switch', states: { checked: false } });
    expect(radio).toMatchObject({ role: 'radio', states: { checked: true } });
    expect(plain).toMatchObject({ role: 'group', name: 'Plain' });
    expect(total).toMatchObject({ role: 'text', name: 'Total', text: 'Total' });
    expect(total?.attributes).not.toHaveProperty('placeholder');
  });

  it('names an Android control that has no label by what it holds, without nested controls, fields, and hidden parts', () => {
    const projected = project([
      { depth: 0, role: 'android.view.View' },
      { depth: 1, role: 'android.view.View', roleDescription: 'Tab', selected: true },
      { depth: 2, role: 'android.view.View' },
      { depth: 3, role: 'android.widget.TextView', label: 'Inbox' },
      { depth: 2, role: 'android.view.View', contentDescription: '3 unread' },
      { depth: 1, role: 'android.widget.Button' },
      { depth: 2, role: 'android.widget.TextView', label: 'Reply' },
      { depth: 2, role: 'android.widget.CheckBox', label: 'To all' },
      { depth: 2, role: 'android.widget.EditText', label: 'draft', value: 'draft', editable: true },
      { depth: 2, role: 'android.widget.TextView', label: 'Sending', invisible: true },
      { depth: 1, role: 'android.widget.Button', contentDescription: 'Close' },
      { depth: 2, role: 'android.widget.TextView', label: 'X' },
    ]);
    const named = projected.index.flatMap(({ node: { role, name } }) => (role === 'group' || role === 'tab' || role === 'button' ? [[role, name]] : []));
    expect(named).toEqual([
      ['group', undefined],
      ['tab', 'Inbox, 3 unread'],
      ['group', undefined],
      ['group', '3 unread'],
      ['button', 'Reply'],
      ['button', 'Close'],
    ]);
  });

  it('reads an Android node described as a Link as a link, once per name', () => {
    const projected = project([
      { depth: 0, role: 'android.widget.FrameLayout' },
      { depth: 1, role: 'android.view.View', label: 'Add note', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', label: 'Go to home screen', roleDescription: 'Link' },
      { depth: 2, role: 'android.widget.Button', label: 'Go to home screen', roleDescription: 'Link' },
      { depth: 1, role: 'android.widget.TextView', label: 'Read the terms' },
      { depth: 2, role: 'android.widget.Button', label: 'terms', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', label: 'Order 42', roleDescription: 'Link', enabled: false },
      { depth: 2, role: 'android.widget.Button', label: 'Track parcel', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', roleDescription: 'Link' },
      { depth: 2, role: 'android.widget.Button', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', label: 'Docs', roleDescription: 'Link' },
      { depth: 2, role: 'android.view.ViewGroup' },
      { depth: 3, role: 'android.widget.Button', label: 'Docs', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', label: 'Help', roleDescription: 'Link' },
      { depth: 2, role: 'android.view.View', label: 'Help', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', label: 'Share', roleDescription: 'Link' },
      { depth: 2, role: 'android.widget.Button', label: 'Share' },
      { depth: 1, role: 'android.view.View', label: 'Home', contentDescription: 'Go to home', roleDescription: 'Link' },
      { depth: 2, role: 'android.widget.Button', label: 'Home', roleDescription: 'Link' },
      { depth: 1, role: 'android.view.View', label: 'Profile', roleDescription: 'Link', enabled: false },
      { depth: 2, role: 'android.widget.Button', label: 'Profile', roleDescription: 'Link', enabled: true },
      { depth: 2, role: 'android.widget.Button', label: 'Edit', roleDescription: 'Link', enabled: true },
      { depth: 1, role: 'android.widget.TextView', label: 'Terms', enabled: false },
      { depth: 2, role: 'android.widget.Button', label: 'Terms', roleDescription: 'Link', enabled: true },
    ]);
    const nodes = projected.index.slice(1).map((entry) => `${entry.node.role} ${entry.node.name ?? ''}`.trim());
    expect(nodes).toEqual([
      'link Add note',
      'group Go to home screen',
      'link Go to home screen',
      'text Read the terms',
      'link terms',
      'link Order 42',
      'link Track parcel',
      'link',
      'link',
      'link Docs',
      'group',
      'link Docs',
      'link Help',
      'link Help',
      'link Share',
      'button Share',
      'group Go to home',
      'link Home',
      'group Profile',
      'link Profile',
      'link Edit',
      'text Terms',
      'link Terms',
    ]);
    const disabled = projected.index.filter((entry) => entry.node.states?.disabled === true).map((entry) => `${entry.node.role} ${entry.node.name}`);
    expect(disabled).toEqual(['link Order 42', 'group Profile', 'link Profile', 'text Terms']);
  });

  it('reads the role and state React Native spells into an iOS accessibility value, and reports the rest as the value', () => {
    const projected = project([
      { depth: 0, role: 'Application', label: 'Benchmark' },
      { depth: 1, role: 'Other', label: 'Newsletter', value: 'checkbox, unchecked', roleDescription: 'checkbox', checked: false, identifier: 'newsletter-checkbox' },
      { depth: 1, role: 'Other', label: 'Newsletter', value: 'checkbox, checked', roleDescription: 'checkbox', checked: true },
      { depth: 1, role: 'Other', label: 'Small', value: 'radio button, checked', roleDescription: 'radio button', checked: true, selected: true },
      { depth: 1, role: 'Other', label: 'Medium', value: 'radio button, unchecked', roleDescription: 'radio button', checked: false },
      { depth: 1, role: 'Other', label: 'Terms', value: 'checkbox, mixed', roleDescription: 'checkbox', checked: 'mixed' },
      { depth: 1, role: 'Other', label: 'Filters', value: 'menu, expanded', roleDescription: 'menu' },
      { depth: 1, role: 'Other', label: 'More', value: 'menu, collapsed, busy', roleDescription: 'menu' },
      { depth: 1, role: 'Other', label: 'Volume', value: 'spin button, 40%', roleDescription: 'spin button' },
      { depth: 1, role: 'Other', label: 'Home', value: 'tab', roleDescription: 'tab', selected: true },
      { depth: 1, role: 'Other', label: 'Upload', value: 'progress bar, 3 of 5, almost done', roleDescription: 'progress bar' },
      { depth: 1, role: 'Other', label: 'Note', value: 'checkboxes are fun' },
      { depth: 1, role: 'Switch', label: 'Wi-Fi', value: '1' },
      { depth: 1, role: 'Other', label: 'Tabs', value: 'tab list', roleDescription: 'tab list' },
    ]);
    const nodes = projected.index.slice(1).map((entry) => entry.node);
    expect(nodes.map((node) => node.role)).toEqual([
      'checkbox',
      'checkbox',
      'radio',
      'radio',
      'checkbox',
      'menu',
      'menu',
      'spinbutton',
      'tab',
      'progressbar',
      'other',
      'switch',
      'tablist',
    ]);
    expect(nodes.map((node) => node.states)).toEqual([
      { checked: false },
      { checked: true },
      { selected: true, checked: true },
      { checked: false },
      undefined,
      { expanded: true },
      { expanded: false },
      undefined,
      { selected: true },
      undefined,
      undefined,
      { checked: true },
      undefined,
    ]);
    expect(nodes.map((node) => node.value)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'mixed',
      undefined,
      'busy',
      '40%',
      undefined,
      '3 of 5, almost done',
      'checkboxes are fun',
      '1',
      undefined,
    ]);
    expect(nodes[0]).toMatchObject({ name: 'Newsletter', testId: 'newsletter-checkbox', selector: 'id=newsletter-checkbox' });
    expect(projected.index[1]?.kind).toBe('other');
    const android = project([{ role: 'android.widget.TextView', label: 'Kind', value: 'checkbox, unchecked' }]);
    expect(android.index[0]?.node).toMatchObject({ role: 'text', value: 'checkbox, unchecked' });
    const field = project([{ role: 'TextField', label: 'Kind', value: 'checkbox, unchecked' }]);
    expect(field.index[0]?.node).toMatchObject({ role: 'textbox', value: 'checkbox, unchecked' });
    expect(field.index[0]?.node.states?.checked).toBeUndefined();
    const empty = project([{ role: 'TextField', label: 'Name', value: 'Ada Lovelace', placeholder: 'Ada Lovelace', identifier: 'name', hintShowing: true, editable: true }]);
    expect(empty.index[0]?.node).toMatchObject({ role: 'textbox', name: 'Name', attributes: { placeholder: 'Ada Lovelace' } });
    expect(empty.index[0]?.node.value).toBeUndefined();
    const typed = project([{ role: 'TextField', label: 'Name', value: 'Ada', placeholder: 'Ada Lovelace', editable: true }]);
    expect(typed.index[0]?.node.value).toBe('Ada');
    const text = project([{ role: 'StaticText', label: 'Hint', value: 'Ada Lovelace', placeholder: 'Ada Lovelace' }]);
    expect(text.index[0]?.node.value).toBe('Ada Lovelace');
    expect(android.index[0]?.node.states).toBeUndefined();
  });

  it('reads the placeholder an empty Compose Multiplatform field folds into its label', () => {
    const field = (label: string, children: readonly NodeFixture[], extra: Partial<NodeFixture> = {}) => project([
      { depth: 0, role: 'Application', label: 'with-kotlin-multiplatform' },
      { depth: 1, role: 'TextView', label, identifier: 'name', editable: true, ...extra },
      ...children.map((child) => ({ depth: 2, ...child })),
    ]);
    const hint = { role: 'StaticText', label: 'Ada Lovelace' };
    const empty = field('Name, Ada Lovelace', [hint]);
    expect(empty.index.map((entry) => entry.node.name)).toEqual(['with-kotlin-multiplatform', 'Name']);
    expect(empty.index[1]?.node).toMatchObject({ role: 'textbox', name: 'Name', attributes: { placeholder: 'Ada Lovelace' } });
    expect(empty.index[1]?.node.children).toBeUndefined();
    expect(empty.index[1]?.node.attributes?.['label']).toBe('Name, Ada Lovelace');
    const typed = field('Name', [], { value: 'Grace' });
    expect(typed.index[1]?.node).toMatchObject({ name: 'Name', value: 'Grace' });
    for (const [label, children, extra] of [
      ['Name, Ada Lovelace', [hint], { value: 'Ada' }],
      ['Name, Ada Lovelace', [hint], { editable: false, role: 'Other' }],
      ['Name, Ada Lovelace', [hint, { role: 'Button', label: 'Clear' }], {}],
      ['Name, Ada Lovelace', [{ role: 'Image', label: 'Ada Lovelace' }], {}],
      ['Name, Grace Hopper', [hint], {}],
      ['Ada Lovelace', [hint], {}],
    ] as const) {
      const kept = field(label, children, extra).index[1]?.node;
      expect(kept?.name).toBe(label);
      expect(kept?.attributes).not.toHaveProperty('placeholder');
      expect(kept?.children).toHaveLength(children.length);
    }
  });

  it('keeps the value of an iOS field whose text is also its label, and drops only the Android text view echo', () => {
    const projected = project([
      { depth: 0, role: 'Application', label: 'Benchmark' },
      { depth: 1, role: 'TextField', label: 'tester', value: 'tester', identifier: 'username-input' },
      { depth: 1, role: 'TextView', label: 'Notes long enough', value: 'Notes long enough' },
      { depth: 1, role: 'StaticText', label: 'Row 1', value: 'Row 1' },
      { depth: 1, role: 'android.widget.TextView', label: 'Airplane mode', value: 'Airplane mode' },
      { depth: 1, role: 'android.widget.EditText', label: 'tester', value: 'tester' },
      { depth: 1, role: 'android.widget.TextView', label: 'PIN', value: 'PIN', editable: true },
      { depth: 1, role: 'android.widget.TextView', label: 'Total', value: '42' },
    ]);
    expect(projected.index.slice(1).map((entry) => [entry.node.role, entry.node.value])).toEqual([
      ['textbox', 'tester'],
      ['textbox', 'Notes long enough'],
      ['text', 'Row 1'],
      ['text', undefined],
      ['textbox', 'tester'],
      ['textbox', 'PIN'],
      ['text', '42'],
    ]);
  });

  it('marks an Android password EditText secure by attribute and leaves a plain EditText its value', () => {
    const projected = project([
      { depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 1, role: 'android.widget.EditText', label: 'Email', value: 'oskar@example.com', editable: true, secure: false },
      { depth: 1, role: 'android.widget.EditText', label: 'Password', value: 'hunter2', editable: true, secure: true, identifier: 'com.example:id/password', rect: { x: 0, y: 270, width: 390, height: 44 } },
      { depth: 1, role: 'com.example.PinView', label: 'PIN', value: '1234', editable: true, secure: true },
      { depth: 1, role: 'android.widget.TextView', label: 'Forgot?', editable: false },
    ]);
    const [, email, password, pin, note] = projected.index.map((entry) => entry.node);
    expect(email).toMatchObject({ role: 'textbox', name: 'Email', value: 'oskar@example.com' });
    expect(email!.states).toEqual({ readonly: false });
    expect(email!.inputPurpose).toBeUndefined();
    expect(password).toMatchObject({ role: 'textbox', name: 'Password', inputPurpose: 'password', states: { secure: true }, testId: 'com.example:id/password' });
    expect(password!.value).toBeUndefined();
    expect(projected.index[3]!.kind).toBe('pin-view');
    expect(pin).toMatchObject({ role: 'textbox', inputPurpose: 'password', states: { secure: true } });
    expect(pin!.value).toBeUndefined();
    expect(note!.role).toBe('text');
  });

  it('reports a text field read-only only where the platform says whether it takes text', () => {
    const projected = project([
      { role: 'android.widget.EditText', label: 'Name', editable: true },
      { role: 'android.widget.EditText', label: 'Order id', editable: false },
      { role: 'TextField', label: 'City' },
      { role: 'android.widget.Spinner', label: 'Country', editable: false },
      { role: 'android.widget.TextView', label: 'Hint', editable: false },
      { role: 'android.widget.Spinner', label: 'Search city', editable: true },
      { role: 'TextView', label: 'Terms', editable: true },
      { role: 'android.widget.EditText', label: 'Zip' },
    ]);
    const [name, orderId, city, country, hint, searchCity, terms, zip] = projected.index.map((entry) => entry.node);
    expect(name).toMatchObject({ role: 'textbox', states: { readonly: false } });
    expect(orderId).toMatchObject({ role: 'textbox', states: { readonly: true } });
    expect(city!.role).toBe('textbox');
    expect(city!.states?.readonly).toBeUndefined();
    expect(country!.states?.readonly).toBeUndefined();
    expect(hint!.states?.readonly).toBeUndefined();
    expect(searchCity).toMatchObject({ role: 'combobox', states: { readonly: false } });
    expect(terms!.role).toBe('textbox');
    expect(terms!.states?.readonly).toBeUndefined();
    expect(zip!.role).toBe('textbox');
    expect(zip!.states?.readonly).toBeUndefined();
  });

  it('reads a field empty by its value and any other node by the text or value below it, on a located node only', () => {
    const projected = project([
      { depth: 0, role: 'other', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 1, role: 'text-field', label: 'Email' },
      { depth: 1, role: 'text-field', label: 'Name', value: 'Ada' },
      { depth: 1, role: 'secure-text-field', label: 'Password' },
      { depth: 1, role: 'other', identifier: 'cart' },
      { depth: 2, role: 'static-text', label: '1 item' },
      { depth: 1, role: 'other', identifier: 'toolbar' },
      { depth: 2, role: 'image' },
      { depth: 1, role: 'other', identifier: 'sign-in' },
      { depth: 2, role: 'text-field', label: 'Username' },
      { depth: 2, role: 'secure-text-field', label: 'Password', value: 'hunter2' },
    ]);
    const [, email, name, password, cart, , toolbar, , signIn] = projected.index.map((entry) => entry.node);
    expect(withEmptyState(email!).states?.empty).toBe(true);
    expect(withEmptyState(name!).states?.empty).toBe(false);
    expect(withEmptyState(password!).states?.empty).toBeUndefined();
    expect(withEmptyState(cart!).states?.empty).toBe(false);
    expect(withEmptyState(toolbar!).states?.empty).toBe(true);
    expect(withEmptyState(signIn!).states?.empty).toBe(true);
    expect(projected.index.some((entry) => entry.node.states?.empty !== undefined)).toBe(false);
  });

  it('keeps a role that already takes text when the platform reports it editable, and trusts the flag on a control role', () => {
    const projected = project([
      { role: 'searchbox', label: 'Search', editable: true },
      { role: 'android.widget.Spinner', label: 'Country', editable: true },
      { role: 'android.widget.Button', label: 'Submit', editable: true },
      { role: 'android.widget.Button', label: 'Cancel', editable: false },
      { role: 'android.widget.Button', label: 'Later' },
    ]);
    expect(projected.index.map((entry) => entry.node.role)).toEqual(['searchbox', 'combobox', 'textbox', 'button', 'button']);
  });

  it('reads iOS navigation bar titles only when shown as child text, and Android toolbar titles from label or child text, never resource id', () => {
    expect(screenTitle(project(SETTINGS_NODES))).toBe('General');
    const pushed = project([
      { depth: 0, role: 'NavigationBar', label: 'Benchmark Examples', identifier: 'Today' },
      { depth: 1, role: 'Button', label: 'Benchmark Examples' },
      { depth: 1, role: 'StaticText', label: 'Today' },
    ]);
    expect(screenTitle(pushed)).toBe('Today');
    const headingTitle = project([
      { depth: 0, role: 'NavigationBar', identifier: 'Login Form' },
      { depth: 1, role: 'Button', label: 'Benchmark Examples' },
      { depth: 1, role: 'StaticText', label: 'Login Form', heading: true },
    ]);
    expect(screenTitle(headingTitle)).toBe('Login Form');
    expect(screenTitle(project([
      { depth: 0, role: 'NavigationBar', identifier: 'MyApp.InboxController' },
      { depth: 1, role: 'Button', label: 'Back' },
    ]))).toBeUndefined();
    expect(screenTitle(project([
      { depth: 0, role: 'navigation-bar' },
      { depth: 1, role: 'static-text', label: 'About' },
    ]))).toBeUndefined();
    expect(screenTitle(project([{ role: 'NavigationBar', label: 'Settings', identifier: ' ' }]))).toBeUndefined();
    expect(screenTitle(project([{ role: 'button', label: 'Go' }]))).toBeUndefined();

    expect(screenTitle(project([
      { role: 'android.widget.FrameLayout', label: 'Network & internet', identifier: 'com.android.settings:id/collapsing_toolbar' },
    ]))).toBe('Network & internet');
    expect(screenTitle(project([
      { depth: 0, role: 'android.view.ViewGroup', identifier: 'com.example:id/toolbar' },
      { depth: 1, role: 'android.widget.TextView', label: 'Details' },
    ]))).toBe('Details');
    expect(screenTitle(project([{ role: 'android.view.ViewGroup', identifier: 'com.example:id/toolbar' }]))).toBeUndefined();
  });

});

describe('nodes under the soft keyboard', () => {
  const KEYBOARD = { x: 0, y: 566, width: 402, height: 308 };
  const FORM: readonly NodeFixture[] = [
    { depth: 0, role: 'Application', label: 'Shop', rect: { x: 0, y: 0, width: 402, height: 874 } },
    { depth: 1, role: 'Window', onKeyboard: true, rect: { x: 0, y: 0, width: 402, height: 874 } },
    { depth: 2, role: 'Other', rect: { x: 0, y: 566, width: 402, height: 308 } },
    { depth: 3, role: 'Keyboard', rect: { x: 0, y: 583, width: 402, height: 233 } },
    { depth: 4, role: 'Key', label: 'q', rect: { x: 4, y: 590, width: 39, height: 54 } },
    { depth: 4, role: 'Button', label: 'return', rect: { x: 300, y: 752, width: 99, height: 54 } },
    { depth: 3, role: 'Button', label: 'Dictate', rect: { x: 325, y: 805, width: 68, height: 68 } },
    { depth: 3, role: 'Button', label: 'Next keyboard', rect: { x: 8, y: 805, width: 68, height: 68 } },
    { depth: 1, role: 'Other', label: 'Form', rect: { x: 0, y: 116, width: 402, height: 758 } },
    { depth: 2, role: 'TextField', label: 'Product name', rect: { x: 24, y: 200, width: 354, height: 44 } },
    { depth: 2, role: 'TextField', label: 'Brand', identifier: 'brand', rect: { x: 24, y: 600, width: 354, height: 44 } },
    { depth: 2, role: 'Other', label: 'Continue', rect: { x: 24, y: 806, width: 354, height: 44 } },
    { depth: 3, role: 'StaticText', label: 'Continue', rect: { x: 160, y: 818, width: 80, height: 20 } },
    { depth: 2, role: 'Cell', label: 'Notes', rect: { x: 0, y: 520, width: 402, height: 120 } },
    { depth: 3, role: 'StaticText', label: 'Notes', rect: { x: 24, y: 528, width: 80, height: 20 } },
  ];
  const hiddenNames = (keyboard: Rect | undefined, nodes = FORM) =>
    project(nodes, { width: 402, height: 874 }, keyboard).index.filter((entry) => entry.node.states?.hidden === true).map((entry) => entry.node.name);

  it('hides only app nodes covered by the keyboard with no visible child, and hides nothing outside or without a band', () => {
    expect(hiddenNames(KEYBOARD)).toEqual(['Brand', 'Continue', 'Continue']);
    expect(hiddenNames(undefined)).toEqual([]);
    expect(hiddenNames({ x: 0, y: 566, width: 150, height: 308 })).toEqual([]);
  });

  it('keeps an iOS node visible while any of it shows above the keyboard, and hides an Android one by its centre', () => {
    const covered = (role: string, y: number, height: number) =>
      hiddenNames(KEYBOARD, [
        { depth: 0, role: 'Application', label: 'Shop', rect: { x: 0, y: 0, width: 402, height: 874 } },
        { depth: 1, role, label: 'Notes', rect: { x: 24, y, width: 354, height } },
      ]).length === 1;
    expect(covered('TextView', 400, 474)).toBe(false);
    expect(covered('TextView', 566, 400)).toBe(true);
    expect(covered('TextView', 864, 52)).toBe(true);
    expect(covered('TextView', 874, 52)).toBe(false);
    expect(covered('android.widget.EditText', 400, 474)).toBe(true);
  });

  it('keeps an iOS node visible while any of it shows beside a floating keyboard', () => {
    const covered = (x: number, width: number) =>
      hiddenNames({ x: 100, y: 566, width: 302, height: 250 }, [
        { depth: 0, role: 'Application', label: 'Shop', rect: { x: 0, y: 0, width: 402, height: 874 } },
        { depth: 1, role: 'Button', label: 'Buy', rect: { x, y: 600, width, height: 44 } },
      ]).length === 1;
    expect(covered(24, 354)).toBe(false);
    expect(covered(120, 200)).toBe(true);
    expect(covered(120, 400)).toBe(true);
  });

  it('keeps the keyboard\'s own dock and the focused field under it, beside app content it hides', () => {
    expect(hiddenNames({ x: 0, y: 590, width: 402, height: 284 }, [
      { depth: 0, role: 'Application', label: 'Settings', rect: { x: 0, y: 0, width: 402, height: 874 } },
      { depth: 1, role: 'Button', label: 'Passwords', rect: { x: 16, y: 718, width: 370, height: 52 } },
      { depth: 1, role: 'SearchField', label: 'Search', focused: true, rect: { x: 26, y: 789, width: 344, height: 28 } },
      { depth: 1, role: 'Keyboard', onKeyboard: true, rect: { x: 0, y: 590, width: 402, height: 226 } },
      { depth: 1, role: 'Button', label: 'Next keyboard', onKeyboard: true, rect: { x: 8, y: 805, width: 68, height: 68 } },
    ])).toEqual(['Passwords']);
  });
});
