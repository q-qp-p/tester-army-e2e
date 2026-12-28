import type { LocatorExpression } from '@e2e-dev/core/engine';
import { roleQuery, textQuery } from '@e2e-dev/core/lib/locator/expression';
import type { Role } from '@e2e-dev/core/lib/types';
import type { Semantics } from './normalize.ts';

interface Query {
  readonly call: string;
  readonly expression: LocatorExpression;
}

const ROLES = {
  button: true, link: true, textbox: true, searchbox: true, combobox: true, listbox: true, option: true, checkbox: true,
  radio: true, radiogroup: true, switch: true, slider: true, spinbutton: true, progressbar: true, meter: true, image: true,
  heading: true, tab: true, tablist: true, tabpanel: true, menu: true, menubar: true, menuitem: true, menuitemcheckbox: true,
  menuitemradio: true, toolbar: true, tooltip: true, tree: true, treeitem: true, list: true, listitem: true, table: true,
  grid: true, row: true, rowgroup: true, rowheader: true, cell: true, gridcell: true, columnheader: true, separator: true,
  group: true, article: true, figure: true, form: true, status: true, alert: true, dialog: true, alertdialog: true, main: true,
  navigation: true, banner: true, contentinfo: true, complementary: true, region: true,
} satisfies Record<Role, true>;

const isRole = (role: string): role is Role => Object.hasOwn(ROLES, role);

export function queriesOf(semantics: Semantics, labels: readonly string[]): Query[] {
  const queries = new Map<string, LocatorExpression>();
  const addLabel = (label: string): void => {
    const word = label.split(/\s+/).reduce((longest, each) => (each.length > longest.length ? each : longest)).toLowerCase();
    const pattern = new RegExp(label.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    queries.set(`getByLabel(${JSON.stringify(label)})`, textQuery('label', label, undefined, undefined));
    queries.set(`getByLabel(${JSON.stringify(word)}, { exact: false })`, textQuery('label', word, { exact: false }, undefined));
    queries.set(`getByLabel(${String(pattern)})`, textQuery('label', pattern, undefined, undefined));
  };
  for (const node of semantics.tree) {
    const { role, name, text, attributes } = node;
    if (typeof name === 'string' && name.trim() !== '') {
      addLabel(name);
      if (typeof role === 'string' && isRole(role)) {
        queries.set(`getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)} })`, roleQuery(role, { name }, undefined));
      }
    }
    if (typeof text === 'string' && text.trim() !== '') queries.set(`getByText(${JSON.stringify(text)})`, textQuery('text', text, undefined, undefined));
    const placeholder = typeof attributes === 'object' && attributes !== null && 'placeholder' in attributes ? attributes['placeholder'] : undefined;
    if (typeof placeholder === 'string') queries.set(`getByPlaceholder(${JSON.stringify(placeholder)})`, textQuery('placeholder', placeholder, undefined, undefined));
  }
  for (const node of semantics.documents.flat()) {
    const found = node['labels'];
    if (!Array.isArray(found)) continue;
    for (const label of found) {
      if (typeof label === 'string' && label.trim() !== '') addLabel(label);
    }
  }
  for (const label of labels) addLabel(label);
  return [...queries].map(([call, expression]) => ({ call, expression }));
}
