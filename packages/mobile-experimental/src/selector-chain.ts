import type { MobilePlatform } from './options.ts';
import { FLOATING_TAB, FLOATING_TAB_BAR } from './nodes.ts';
import type { RawNode } from './wire.ts';

type TextKey = 'id' | 'role' | 'text' | 'label' | 'value' | 'placeholder' | 'appname' | 'windowtitle';
type FlagKey = 'visible' | 'hidden' | 'editable' | 'selected' | 'checked' | 'focused' | 'enabled' | 'hittable';

type Term =
  | { readonly key: TextKey; readonly equals: string }
  | { readonly key: TextKey; readonly pattern: RegExp }
  | { readonly key: FlagKey; readonly is: boolean };

interface Searched {
  readonly nodes: readonly RawNode[];
  readonly platform: MobilePlatform;
  readonly isCandidate: (position: number) => boolean;
  readonly appNameOf: (position: number) => string | undefined;
}

export type SelectorChain = (searched: Searched) => readonly number[];

const TEXT_KEYS: ReadonlyMap<string, TextKey> = new Map([
  ['id', 'id'],
  ['identifier', 'id'],
  ['role', 'role'],
  ['text', 'text'],
  ['label', 'label'],
  ['value', 'value'],
  ['placeholder', 'placeholder'],
  ['appname', 'appname'],
  ['windowtitle', 'windowtitle'],
]);

const FLAG_KEYS: ReadonlySet<string> = new Set(['visible', 'hidden', 'editable', 'selected', 'checked', 'focused', 'enabled', 'hittable'] satisfies FlagKey[]);

function isFlag(key: string): key is FlagKey {
  return FLAG_KEYS.has(key);
}

export function parseChain(raw: string): SelectorChain {
  const alternatives = splitAlternatives(raw).map(parseAlternative);
  return (searched) => {
    for (const terms of alternatives) {
      const found = searched.nodes.flatMap((_, position) => (searched.isCandidate(position) && terms.every((term) => holds(searched, position, term)) ? [position] : []));
      if (found.length > 0) return found;
    }
    return [];
  };
}

interface Scanned {
  readonly char: string;
  readonly literal: boolean;
}

function scan(text: string): { readonly chars: readonly Scanned[]; readonly open: string | undefined } {
  const chars: Scanned[] = [];
  let inside: string | undefined;
  let escaped = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string;
    const wasInside = inside !== undefined;
    if (!escaped) {
      if (inside === char) inside = undefined;
      else if (!wasInside && opensQuote(char, text.slice(0, at))) inside = char;
    }
    escaped = char === '\\' && !escaped;
    chars.push({ char, literal: wasInside || inside !== undefined });
  }
  return { chars, open: inside };
}

function opensQuote(char: string, before: string): boolean {
  return char === '"' || char === "'" || (char === '/' && followsMatchOperator(before));
}

function followsMatchOperator(before: string): boolean {
  return /(?:^|\s|\|\|)\p{Alphabetic}+~=$/u.test(before);
}

function splitAlternatives(raw: string): string[] {
  const { chars } = scan(raw);
  const parts = [''];
  for (let at = 0; at < chars.length; at += 1) {
    const { char, literal } = chars[at] as Scanned;
    if (!literal && char === '|' && chars[at + 1]?.char === '|') {
      at += 1;
      parts.push('');
    } else {
      parts[parts.length - 1] += char;
    }
  }
  if (parts.length === 1 && parts[0]?.trim() === '') throw new Error('it is empty');
  if (parts.some((part) => part.trim() === '')) throw new Error('a || has nothing on one side');
  return parts;
}

function parseAlternative(text: string): Term[] {
  const { chars, open } = scan(text);
  if (open !== undefined) throw new Error(`a ${open} is never closed`);
  const words = [''];
  for (const { char, literal } of chars) {
    if (!literal && /\s/.test(char)) words.push('');
    else words[words.length - 1] += char;
  }
  const terms: Term[] = [];
  let joined = true;
  for (const word of words) {
    if (word === '') continue;
    if (word === '&&') {
      if (joined) throw new Error('a && has no term before it');
      joined = true;
      continue;
    }
    joined = false;
    terms.push(parseTerm(word));
  }
  if (joined) throw new Error('a && has no term after it');
  return terms;
}

function parseTerm(word: string): Term {
  const split = word.indexOf('=');
  if (split === -1) {
    const key = word.toLowerCase();
    if (isFlag(key)) return { key, is: true };
    throw new Error(`${JSON.stringify(word)} is not a term, which is key=value`);
  }
  const spelled = word.slice(0, split).toLowerCase();
  const value = word.slice(split + 1);
  const matches = spelled.endsWith('~');
  const name = matches ? spelled.slice(0, -1) : spelled;
  const text = TEXT_KEYS.get(name);
  if (text === undefined && !isFlag(name)) throw new Error(`${JSON.stringify(name)} is not a selector key`);
  if (value === '') throw new Error(`${name} has no value`);
  if (text !== undefined) return matches ? { key: text, pattern: parsePattern(value) } : { key: text, equals: normalize(unquote(value)) };
  if (matches) throw new Error(`${name} is true or false, so it takes no pattern`);
  const flag = unquote(value).toLowerCase();
  if (flag !== 'true' && flag !== 'false') throw new Error(`${name} is true or false, not ${value}`);
  return { key: name as FlagKey, is: flag === 'true' };
}

function parsePattern(value: string): RegExp {
  const slashed = /^\/([\s\S]*)\/([^/]*)$/.exec(value);
  const pattern = slashed?.[1] ?? quoted(value);
  const flags = slashed?.[2] ?? '';
  if (pattern === undefined) throw new Error(`${value} is not a pattern: write /pattern/ or a quoted one`);
  const unknown = [...flags].find((flag) => !'imsu'.includes(flag));
  if (unknown !== undefined) throw new Error(`${JSON.stringify(unknown)} is not a pattern flag; use i, m, s, or u`);
  try {
    return new RegExp(pattern, [...new Set(flags)].join(''));
  } catch (cause) {
    throw new Error(`the pattern ${value} does not compile: ${(cause as Error).message}`, { cause });
  }
}

function quoted(value: string): string | undefined {
  return /^(["'])([\s\S]*)\1$/.exec(value)?.[2];
}

const ESCAPES: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

function unquote(value: string): string {
  return quoted(value)?.replaceAll(/\\(?:u([0-9a-fA-F]{4})|([bfnrt"'\\/]))/g, (_, code: string | undefined, char: string) =>
    code === undefined ? (ESCAPES[char] ?? char) : String.fromCharCode(Number.parseInt(code, 16))) ?? value;
}

function normalize(text: string): string {
  return text.toLowerCase().split(/\s+/).filter((word) => word !== '').join(' ');
}

function holds({ nodes, platform, appNameOf }: Searched, position: number, term: Term): boolean {
  const node = nodes[position] as RawNode;
  if ('is' in term) return term.key === 'checked' ? node.checked === term.is : flagOf(node, term.key, platform) === term.is;
  const texts = term.key === 'role' ? rolesOf(nodes, position, platform) : [term.key === 'appname' ? appNameOf(position) ?? '' : textOf(node, term.key)];
  return texts.some((text) => ('equals' in term ? normalize(text) === term.equals : term.pattern.test(text)));
}

function flagOf(node: RawNode, key: Exclude<FlagKey, 'checked'>, platform: MobilePlatform): boolean {
  const visible = node.hittable || (node.rect.width > 0 && node.rect.height > 0);
  switch (key) {
    case 'visible':
      return visible;
    case 'hidden':
      return !visible;
    case 'editable':
      return node.enabled && (node.editable ?? takesText(node.role, platform));
    case 'selected':
    case 'focused':
    case 'enabled':
    case 'hittable':
      return node[key];
  }
}

function textOf(node: RawNode, key: Exclude<TextKey, 'role' | 'appname'>): string {
  switch (key) {
    case 'id':
      return node.identifier ?? '';
    case 'text':
      return [node.label, node.value, node.identifier].find((text) => text !== undefined && text.trim() !== '') ?? '';
    case 'label':
    case 'value':
    case 'placeholder':
      return node[key] ?? '';
    case 'windowtitle':
      return node.windowTitle ?? '';
  }
}

function roleOrElement(node: RawNode): string {
  return node.role === '' ? 'Element' : node.role;
}

function rolesOf(nodes: readonly RawNode[], position: number, platform: MobilePlatform): readonly string[] {
  const role = roleOrElement(nodes[position] as RawNode);
  return [kindOf(nodes, position, platform), plainSpelling(role), shortClass(role)];
}

const TEXT_ENTRY_KINDS: ReadonlySet<string> = new Set(['text-field', 'text-view', 'search', 'combobox']);

function kindOf(nodes: readonly RawNode[], position: number, platform: MobilePlatform): string {
  const node = nodes[position] as RawNode;
  const kind = classKind(nodes, position, platform);
  if (node.editable === true) return kind !== undefined && TEXT_ENTRY_KINDS.has(kind) ? kind : 'text-field';
  if (node.heading) return 'heading';
  const described = node.roleDescription === undefined ? undefined : DESCRIBED_KINDS.get(normalize(node.roleDescription));
  return described ?? kind ?? plainSpelling(roleOrElement(node));
}

const TAB_BUTTONS: ReadonlySet<string | undefined> = new Set(['_UITabButton', 'UITabBarButton']);

function classKind(nodes: readonly RawNode[], position: number, platform: MobilePlatform): string | undefined {
  const node = nodes[position] as RawNode;
  const full = foldedRole(roleOrElement(node));
  const name = platform === 'android' ? full.slice(full.lastIndexOf('.') + 1) : full;
  const kind = platform === 'android' && name === 'textview' ? 'text' : CLASS_KINDS.get(name);
  if (node.subrole === FLOATING_TAB_BAR) return 'tab-bar';
  if (node.subrole === FLOATING_TAB) return 'tab';
  return kind === 'button' && (TAB_BUTTONS.has(node.subrole) || sitsInTabs(nodes, position)) ? 'tab' : kind;
}

function sitsInTabs(nodes: readonly RawNode[], position: number): boolean {
  const button = nodes[position] as RawNode;
  if (foldedRole(button.role) !== 'button') return false;
  let { depth } = button;
  for (let at = position - 1; at >= 0; at -= 1) {
    const node = nodes[at] as RawNode;
    if (node.depth >= depth) continue;
    depth = node.depth;
    const role = foldedRole(node.role);
    if (role === 'tabbar' || role === 'segmentedcontrol') return true;
    if (role !== 'other' && role !== 'group') return false;
  }
  return false;
}

function foldedRole(role: string): string {
  return role.trim().toLowerCase();
}

function shortClass(role: string): string {
  const name = foldedRole(role);
  return name.slice(name.lastIndexOf('.') + 1);
}

function takesText(role: string, platform: MobilePlatform): boolean {
  const name = shortClass(role);
  if (name === '' || (platform === 'ios' && name === 'search')) return true;
  const fields = platform === 'android' ? ['edittext', 'autocompletetextview'] : ['textfield', 'securetextfield', 'searchfield', 'textview', 'textarea'];
  return fields.some((field) => name.includes(field));
}

const ANDROID_CLASS = /^(?:android|androidx|com)\./;

const PACKAGES = ['android.widget.', 'android.view.', 'android.webkit.', 'androidx.', 'com.google.android.', 'com.android.'];

const PLAIN_SPELLINGS: ReadonlyMap<string, string> = kinds({
  element: [''],
  'text-view': ['textview', 'textarea'],
  'navigation-bar': ['navigationbar'],
  'tab-bar': ['tabbar'],
  button: ['imagebutton'],
  text: ['statictext', 'checkedtextview'],
  'text-field': ['textbox', 'textfield', 'edittext'],
  image: ['imageview'],
  group: ['framelayout', 'linearlayout', 'relativelayout', 'constraintlayout', 'viewgroup', 'view'],
  list: ['listview', 'recyclerview'],
  collection: ['collectionview'],
  search: ['searchfield'],
  'activity-indicator': ['activityindicator'],
  'progress-indicator': ['progressindicator'],
  'segmented-control': ['segmentedcontrol'],
  'menu-item': ['menuitem'],
  'scroll-area': ['scrollarea', 'scrollview', 'nestedscrollview'],
});

function plainSpelling(role: string): string {
  const android = ANDROID_CLASS.test(role);
  let name = role.toLowerCase();
  if (name.includes('.')) {
    for (const prefix of PACKAGES) if (name.startsWith(prefix)) name = name.slice(prefix.length);
    if (android) name = name.slice(name.lastIndexOf('.') + 1);
  }
  if (android && name === 'textview') return 'text';
  return PLAIN_SPELLINGS.get(name) ?? name;
}

function kinds(names: Readonly<Record<string, readonly string[]>>): ReadonlyMap<string, string> {
  return new Map(Object.entries(names).flatMap(([kind, spellings]) => spellings.map((spelling) => [spelling, kind] as const)));
}

const DESCRIBED_KINDS: ReadonlyMap<string, string> = kinds({
  link: ['link'],
  alert: ['alert'],
  checkbox: ['checkbox'],
  combobox: ['combo box'],
  menu: ['menu'],
  'menu-bar': ['menu bar'],
  'menu-item': ['menu item'],
  'progress-indicator': ['progress bar'],
  radio: ['radio button'],
  radiogroup: ['radio group'],
  scrollbar: ['scroll bar'],
  spinbutton: ['spin button'],
  switch: ['switch'],
  tab: ['tab'],
  'tab-bar': ['tab list'],
  timer: ['timer'],
  toolbar: ['tool bar'],
  heading: ['heading', 'header'],
});

const CLASS_KINDS: ReadonlyMap<string, string> = kinds({
  button: ['button', 'imagebutton', 'materialbutton', 'appcompatbutton', 'voicedictationbutton'],
  text: ['statictext', 'text', 'label', 'checkedtextview', 'rctparagraphcomponentview'],
  'text-field': ['textbox', 'textfield', 'securetextfield', 'edittext', 'reactedittext', 'textinputedittext', 'appcompatedittext', 'autocompletetextview', 'multiautocompletetextview'],
  'text-view': ['textview', 'textarea'],
  search: ['searchfield', 'searchview', 'searchbox', 'search'],
  switch: ['switch', 'switchcompat', 'switchmaterial', 'togglebutton'],
  checkbox: ['checkbox', 'materialcheckbox'],
  radio: ['radio', 'radiobutton'],
  slider: ['slider', 'seekbar', 'appcompatseekbar'],
  combobox: ['combobox', 'spinner'],
  spinbutton: ['spinbutton', 'stepper', 'numberpicker'],
  tab: ['tab', 'bottomnavigationitemview', 'tablayout$tabview'],
  'tab-bar': ['tabbar', 'tablist', 'tablayout', 'tabwidget', 'tabhost', 'bottomnavigationview'],
  'segmented-control': ['segmentedcontrol'],
  image: ['image', 'img', 'imageview'],
  group: ['group', 'view', 'viewgroup', 'framelayout', 'linearlayout', 'relativelayout', 'constraintlayout'],
  list: ['list', 'listview', 'abslistview', 'recyclerview', 'gridview'],
  'list-item': ['listitem'],
  collection: ['collectionview'],
  'scroll-area': ['scrollview', 'horizontalscrollview', 'nestedscrollview', 'scrollarea'],
  'tree-item': ['treeitem'],
  'navigation-bar': ['navigationbar'],
  menu: ['menu', 'menulistpopup'],
  'menu-bar': ['menubar'],
  'menu-item': ['menuitem', 'menubaritem'],
  alert: ['alert', 'alertdialog'],
  dialog: ['dialog', 'bottomsheetdialog'],
  'activity-indicator': ['activityindicator'],
  'progress-indicator': ['progressindicator', 'progressbar'],
  status: ['statusbar', 'status'],
  keyboard: ['keyboard', 'softinputwindow'],
  key: ['key', 'keyboard$key'],
  'title-bar': ['titlebar'],
  'date-editor': ['dateeditor'],
});
