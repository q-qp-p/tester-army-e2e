import { describe, expect, it } from 'vitest';
import type { MobilePlatform } from '../../src/options.ts';
import { projectSnapshot, type ProjectedNode } from '../../src/nodes.ts';
import { compileSelector } from '../../src/selector.ts';
import { PHONE, rawNodes, type NodeFixture } from '../helpers/screens.ts';

function form(nodes: readonly NodeFixture[]): readonly ProjectedNode[] {
  let counter = 0;
  return projectSnapshot(rawNodes(nodes), { mintId: () => `n${(counter += 1)}`, viewport: PHONE }).index;
}

const rect = { x: 0, y: 100, width: 200, height: 40 };

const ANDROID_FORM = form([
  { depth: 0, role: 'android.widget.FrameLayout', hittable: false, rect: { x: 0, y: 0, width: 400, height: 800 } },
  { depth: 1, role: 'android.widget.EditText', identifier: 'email', hittable: false, rect },
  { depth: 1, role: 'android.widget.EditText', identifier: 'locked', enabled: false, hittable: false, rect },
  { depth: 1, role: 'android.widget.Button', identifier: 'Submit', label: 'Submit', hittable: true, rect },
  { depth: 1, role: 'android.view.View', identifier: 'spacer', rect: { x: 0, y: 0, width: 0, height: 0 } },
]);

const INPUTS = {
  ios: form([
    { role: 'StaticText', label: 'Username', rect },
    { role: 'TextField', identifier: 'username-input', editable: true, rect },
    { role: 'SecureTextField', identifier: 'pin-input', secure: true, editable: true, rect },
    { role: 'TextView', identifier: 'notes-input', editable: true, rect },
    { role: 'Button', label: 'Save', rect },
  ]),
  android: form([
    { role: 'android.widget.TextView', label: 'Username', rect },
    { role: 'android.widget.EditText', identifier: 'username-input', editable: true, rect },
    { role: 'android.widget.EditText', identifier: 'pin-input', secure: true, editable: true, rect },
    { role: 'android.widget.EditText', identifier: 'notes-input', editable: true, rect },
    { role: 'android.widget.Button', label: 'Save', rect },
  ]),
};

const ids = (platform: MobilePlatform, selector: string, index = INPUTS[platform]): (string | undefined)[] =>
  compileSelector(selector, platform)(index).map((entry) => entry.raw.identifier);

describe('term rules', () => {
  it('reads editable as a fillable type that is enabled', () => {
    expect(ids('android', 'editable', ANDROID_FORM)).toEqual(['email']);
    expect(ids('android', 'editable=false', ANDROID_FORM)).not.toContain('email');
  });

  it('reads visible as hittable or a non-empty frame', () => {
    expect(ids('android', 'hidden', ANDROID_FORM)).toEqual(['spacer']);
    expect(ids('android', 'visible', ANDROID_FORM)).toEqual([undefined, 'email', 'locked', 'Submit']);
  });

  it('matches hittable only on a node that reports it', () => {
    expect(ids('android', 'hittable', ANDROID_FORM)).toEqual(['Submit']);
  });

  it('matches appname on the nodes of the app in front, not on those of the system or the keyboard', () => {
    const nodes = rawNodes([{ role: 'android.widget.Button', identifier: 'buy', rect }, { role: 'android.widget.TextView', identifier: 'clock', bundleId: 'com.android.systemui', rect }, { role: 'android.widget.Button', identifier: 'done', onKeyboard: true, rect }]);
    const { index } = projectSnapshot(nodes, { mintId: () => 'n', viewport: PHONE, appName: 'Shop' });
    expect(ids('android', 'appname=shop', index)).toEqual(['buy']);
  });

  it('matches every term of an alternative, and enabled by the node flag', () => {
    expect(ids('android', 'enabled=false', ANDROID_FORM)).toEqual(['locked']);
    expect(ids('android', 'role=text-field enabled=true', ANDROID_FORM)).toEqual(['email']);
  });
});

describe('a form on each platform', () => {
  for (const platform of ['ios', 'android'] as const) {
    describe(platform, () => {
      it('matches text by the first non-empty label, value, or identifier', () => {
        expect(ids(platform, 'text=username-input')).toEqual(['username-input']);
      });

      it('matches role by the node kind, not the getByRole role', () => {
        expect(ids(platform, 'role=text-field')).toEqual(platform === 'ios' ? ['username-input', 'pin-input'] : ['username-input', 'pin-input', 'notes-input']);
        expect(ids(platform, 'role=textbox')).toEqual([]);
      });
    });
  }

  it('rejects a ref, which is not a selector', () => {
    expect(() => compileSelector('@e3', 'ios')).toThrowError(expect.objectContaining({ code: 'ENGINE_FAILURE' }));
  });
});

describe('the selector grammar', () => {
  const node = (role: string, label?: string, rest: Partial<NodeFixture> = {}): NodeFixture => ({ role, label, rect, ...rest });
  const found = (selector: string, nodes: readonly NodeFixture[], platform: MobilePlatform = 'ios'): number[] =>
    compileSelector(selector, platform)(form(nodes)).map((entry) => entry.raw.index);

  it('requires every term, and takes the first alternative that matches', () => {
    const nodes = [node('Button', 'Save'), node('Button', 'Send', { identifier: 'submit' }), node('StaticText', 'Save'), node('Button', 'Save')];
    expect(found('role=button label="Save"', nodes)).toEqual([0, 3]);
    expect(found('role=button && label="Save" || id=submit', nodes)).toEqual([0, 3]);
    expect(found('role=button label="Gone" || identifier=submit||label=Save', nodes)).toEqual([1]);
  });

  it('compares whole values, without case or runs of space', () => {
    const nodes = [node('Button', '  Sign\n In '), node('Button', 'Sign In Now')];
    expect(found('LABEL="sign   in"', nodes)).toEqual([0]);
    expect(found('label=sign', nodes)).toEqual([]);
  });

  it.each([
    [String.raw`label="a || b && c=d"`, 'a || b && c=d'],
    [String.raw`label='it"s'`, 'it"s'],
    [String.raw`label='it\'s'`, "it's"],
    [String.raw`label="tab\there"`, 'tab here'],
    [String.raw`label="\u0041\ud83d\ude00"`, 'A\u{1F600}'],
    [String.raw`label="C:\dir"`, String.raw`C:\dir`],
    [String.raw`label="\\"`, '\\'],
    ['label=/foo/', '/foo/'],
    ['label=a~=/b', 'a~=/b'],
    ['label=a&&b', 'a&&b'],
    ['label=a|b', 'a|b'],
    ['label=żółw', 'Żółw'],
  ])('reads %s as the text it quotes', (selector, text) => {
    expect(found(selector, [node('Button', text)])).toEqual([0]);
  });

  it('matches a pattern against part of the text, with its own case', () => {
    const nodes = [node('Button', 'Order 12 / Paid'), node('Button', 'order 7')];
    expect(found(String.raw`label~=/^Order \d+/`, nodes)).toEqual([0]);
    expect(found(String.raw`label~=/^order \d+/i`, nodes)).toEqual([0, 1]);
    expect(found(String.raw`role=button label~=/12 \/ paid$/i`, nodes)).toEqual([0]);
    expect(found(String.raw`label~=/gone \|\| nothing/ || label~='7$'`, nodes)).toEqual([1]);
  });

  it.each([
    ['   ', 'it is empty'],
    ['label=a ||', 'a || has nothing on one side'],
    ['label=a && && id=b', 'a && has no term before it'],
    ['label=a &&', 'a && has no term after it'],
    ['label="a', 'a " is never closed'],
    ['label~=/a', 'a / is never closed'],
    ['Save', 'is not a term, which is key=value'],
    ['colour=red', '"colour" is not a selector key'],
    ['label=', 'label has no value'],
    ['visible=yes', 'visible is true or false, not yes'],
    ['visible~=/true/', 'visible is true or false, so it takes no pattern'],
    ['label~=foo', 'is not a pattern'],
    ['label~=/a/g', 'is not a pattern flag'],
    ['label~=/(/', 'does not compile'],
  ])('refuses %j and says why', (selector, reason) => {
    expect(() => compileSelector(selector, 'ios')).toThrowError(expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining(reason) }));
  });

  it('reads the flags of a node, and tells off from not checkable', () => {
    const nodes = [node('Switch', 'on', { checked: true, selected: true }), node('Switch', 'off', { checked: false, enabled: false }), node('Switch', 'some', { checked: 'mixed', focused: true })];
    expect(found('checked', nodes)).toEqual([0]);
    expect(found('checked=false', nodes)).toEqual([1]);
    expect(found('selected="TRUE"', nodes)).toEqual([0]);
    expect(found('focused', nodes)).toEqual([2]);
  });

  it.each([
    ['android', 'edittext', 'android.widget.EditText'],
    ['android', 'appcompatimagebutton', 'androidx.appcompat.widget.AppCompatImageButton'],
    ['android', 'text', 'android.widget.TextView'],
    ['android', 'textview', 'android.widget.TextView'],
    ['ios', 'text', 'StaticText'],
    ['ios', 'securetextfield', 'SecureTextField'],
    ['ios', 'element', ''],
  ] as const)('on %s, role=%s names %j', (platform, role, className) => {
    expect(found(`role=${role}`, [node(className)], platform)).toEqual([0]);
  });

  it('puts what the app says of a node before its class', () => {
    const nodes = [node('Other', undefined, { roleDescription: 'Radio  Button' }), node('StaticText', undefined, { heading: true }), node('Other', undefined, { editable: true }), node('TextView', undefined, { editable: false })];
    expect(found('role=radio', nodes)).toEqual([0]);
    expect(found('role=heading', nodes)).toEqual([1]);
    expect(found('role=text-field', nodes)).toEqual([2]);
    expect(found('editable', nodes)).toEqual([2]);
  });

  it.each(["profile's-save", 'save "all"', 'a||b', 'back\\slash', 'com.example:id/save'])('finds the node with the identifier %s by the selector projected for it', (identifier) => {
    const nodes = [node('Button', 'Other', { identifier: 'a' }), node('Button', 'Save', { identifier })];
    expect(found(form(nodes)[1]!.node.selector!, nodes)).toEqual([1]);
  });

  it('calls a button in a tab bar a tab, and still a button', () => {
    const nodes = [node('TabBar'), node('Other', undefined, { depth: 1 }), node('Button', 'Home', { depth: 2 }), node('Cell', undefined, { depth: 1 }), node('Button', 'Badge', { depth: 2 }), node('Button', 'Compose'), node('Button', 'Search', { subrole: '_UITabButton' }), node('Other', undefined, { subrole: '_UIFloatingTabBar' }), node('Cell', 'Library', { depth: 1, subrole: '_UIFloatingTabBarItemCell' }), node('Image', undefined, { subrole: '_UITabButton' })];
    expect(found('role=tab', nodes)).toEqual([2, 6, 8]);
    expect(found('role=tab-bar', nodes)).toEqual([0, 7]);
    expect(found('role=button', nodes)).toEqual([2, 4, 5, 6]);
  });
});
