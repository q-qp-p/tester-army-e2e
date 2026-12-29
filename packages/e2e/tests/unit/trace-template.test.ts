import { describe, expect, it } from 'vitest';
import { validateParams } from '@e2e-dev/core/lib/agent/act-validation';
import { containerKey, parentsOf } from '@e2e-dev/core/lib/agent/actions';
import { paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import {
  expandText,
  expandTrace,
  paramPointer,
  templateParams,
  templatesCollide,
  templateText,
  templateTrace,
  type ParamTemplate,
} from '@e2e-dev/core/lib/cache/template';
import type { ActionTrace } from '@e2e-dev/core/lib/cache/trace';
import { unique } from '@e2e-dev/core/lib/params';
import { redacted } from '../helpers/redacted.ts';

const admin = { kind: 'secret', name: 'admin', purpose: 'password' } as const;

function values(templates: readonly ParamTemplate[]): ReadonlyMap<string, string> {
  return new Map(templates.map((template) => [template.pointer, template.value]));
}

function trace(name: string): ActionTrace {
  return {
    actions: [
      { name: 'type', summary: 'type param "/name"', target: { role: 'textbox', name: 'Name' }, value: { param: '/name' } },
      { name: 'typeSecret', summary: 'fill secret "admin"', target: { role: 'textbox', name: 'Password' }, secret: 'admin' },
    ],
    executor: { name: 'test' },
    summary: `created ${name}`,
    startPath: '/companies',
    endPath: '/companies/123',
    verify: [{ role: 'heading', name, check: 'visible' }],
  };
}

describe('unique() through validateParams', () => {
  it('projects the value for the model and lists the pointer for the cache, at any depth', () => {
    const { projected, templates } = validateParams({
      name: unique('E2E abc Company'),
      plan: 'pro',
      qty: 2,
      owner: { email: unique('a@b.test'), tags: ['vip', unique('new-customer')] },
      'a/b': unique('slash'),
    }, 'agent.act');
    expect(projected).toEqual({
      name: 'E2E abc Company',
      plan: 'pro',
      qty: 2,
      owner: { email: 'a@b.test', tags: ['vip', 'new-customer'] },
      'a/b': 'slash',
    });
    expect(templates).toEqual([
      { pointer: '/name', value: 'E2E abc Company' },
      { pointer: '/owner/email', value: 'a@b.test' },
      { pointer: '/owner/tags/1', value: 'new-customer' },
      { pointer: '/a~1b', value: 'slash' },
    ]);
  });

  it('refuses a blank value and one that spells a placeholder', () => {
    expect(() => unique('')).toThrow(/non-empty string/);
    expect(() => unique('  ')).toThrow(/non-empty string/);
    expect(() => unique(7 as never)).toThrow(/non-empty string/);
    expect(() => unique('x {{param:/y}}')).toThrow(/placeholder/);
  });

  it('escapes keys the JSON Pointer way, so two shapes never share a pointer', () => {
    expect(paramPointer('', 'a/b')).toBe('/a~1b');
    expect(paramPointer('/x', 'a~b')).toBe('/x/a~0b');
    expect(paramPointer('/tags', 0)).toBe('/tags/0');
  });

  it('round-trips a key that contains a closing brace', () => {
    const templates = [{ pointer: paramPointer('', 'a}b'), value: 'Acme Corp' }];
    const templated = templateText('tap "Acme Corp"', templates);
    expect(templated).toBe('tap "{{param:/a}b}}"');
    expect(expandText(templated, values([{ pointer: '/a}b', value: 'Globex' }]))).toBe('tap "Globex"');
  });
});

describe('templateParams and the key', () => {
  it('puts a placeholder where each unique value was and leaves everything else literal', () => {
    const templates = [{ pointer: '/name', value: 'E2E abc' }, { pointer: '/owner/tags/1', value: 'new' }];
    expect(templateParams({ name: 'E2E abc', qty: 2, s: admin, owner: { tags: ['vip', 'new'] } }, templates)).toEqual({
      name: '{{param:fill:/name}}',
      qty: 2,
      s: admin,
      owner: { tags: ['vip', '{{param:fill:/owner/tags/1}}'] },
    });
    expect(templateParams(undefined, [])).toEqual({});
  });

  it('keys two calls apart only by what they did not mark', () => {
    const key = (name: string, plan: string) =>
      paramsDigest(templateParams({ name, plan }, [{ pointer: '/name', value: name }]));
    expect(key('E2E abc', 'pro')).toBe(key('E2E xyz', 'pro'));
    expect(key('E2E abc', 'pro')).not.toBe(paramsDigest({ name: '{{param:/name}}', plan: 'pro' }));
    expect(key('E2E abc', 'pro')).not.toBe(key('E2E abc', 'starter'));
    expect(key('E2E abc', 'pro')).not.toBe(paramsDigest(templateParams({ name: 'E2E abc', plan: 'pro' }, [])));
  });

  it('escapes | in templateParams pointers while leaving keys without | unchanged', () => {
    expect(
      templateParams(
        { 'x|slug': 'Beta', 'a|b': { name: 'Nested' }, 'p%25q': 'Delta', name: 'Alpha' },
        [
          { pointer: '/x|slug', value: 'Beta' },
          { pointer: paramPointer(paramPointer('', 'a|b'), 'name'), value: 'Nested' },
          { pointer: '/p%25q', value: 'Delta' },
          { pointer: '/name', value: 'Alpha' },
        ],
      ),
    ).toEqual({
      'x|slug': '{{param:fill:/x~2slug}}',
      'a|b': { name: '{{param:fill:/a~2b/name}}' },
      'p%25q': '{{param:fill:/p%25q}}',
      name: '{{param:fill:/name}}',
    });
  });
});

describe('templateText and expandText', () => {
  it('round-trips, claims the longer value first, and never templates inside a placeholder', () => {
    const templates = [{ pointer: '/name', value: 'name' }, { pointer: '/full', value: 'Ada name' }];
    const templated = templateText('tap "Ada name" then "name" in the name column', templates);
    expect(templated).toBe('tap "{{param:/full}}" then "{{param:/name}}" in the {{param:/name}} column');
    expect(expandText(templated, values(templates))).toBe('tap "Ada name" then "name" in the name column');
    expect(expandText(templated, values([{ pointer: '/name', value: 'Grace' }, { pointer: '/full', value: 'Grace Hopper' }]))).toBe(
      'tap "Grace Hopper" then "Grace" in the Grace column',
    );
  });

  it('escapes | as ~2 in placeholder pointers so keys with |, ~2 and % round-trip alongside encoded short keys', () => {
    const templates = [
      { pointer: paramPointer('', 'x|slug'), value: 'Beta Original' },
      { pointer: paramPointer('', 'x'), value: 'Alpha Original' },
      { pointer: paramPointer('', 'a|b|uri'), value: 'Multi Pipe' },
      { pointer: paramPointer('', 'x~2slug'), value: 'Literal Tilde Two' },
      { pointer: paramPointer('', 'p%25q'), value: 'Percent Key' },
      { pointer: paramPointer('', 'p%7Cq'), value: 'Encoded Pipe Key' },
      { pointer: paramPointer('', 'p%q'), value: 'Short Percent' },
      { pointer: paramPointer(paramPointer('', 'a|b'), 'name'), value: 'Nested Pipe' },
    ];
    const templated = templateText(
      'type "Beta Original", "beta-original", "Alpha Original", "alpha-original", "Multi Pipe", "Literal Tilde Two", "Percent Key", "Encoded Pipe Key", "Short Percent", "Nested Pipe"',
      templates,
    );
    expect(templated).toBe(
      'type "{{param:/x~2slug}}", "{{param:/x~2slug|slug}}", "{{param:/x}}", "{{param:/x|slug}}", "{{param:/a~2b~2uri}}", "{{param:/x~02slug}}", "{{param:/p%25q}}", "{{param:/p%7Cq}}", "{{param:/p%q}}", "{{param:/a~2b/name}}"',
    );
    const next = [
      { pointer: paramPointer('', 'x|slug'), value: 'Gamma Updated' },
      { pointer: paramPointer('', 'x'), value: 'Delta Updated' },
      { pointer: paramPointer('', 'a|b|uri'), value: 'Next Pipe' },
      { pointer: paramPointer('', 'x~2slug'), value: 'Next Tilde Two' },
      { pointer: paramPointer('', 'p%25q'), value: 'Next Percent Key' },
      { pointer: paramPointer('', 'p%7Cq'), value: 'Next Encoded Pipe' },
      { pointer: paramPointer('', 'p%q'), value: 'Next Short Percent' },
      { pointer: paramPointer(paramPointer('', 'a|b'), 'name'), value: 'Next Nested Pipe' },
    ];
    expect(expandText(templated, values(next))).toBe(
      'type "Gamma Updated", "gamma-updated", "Delta Updated", "delta-updated", "Next Pipe", "Next Tilde Two", "Next Percent Key", "Next Encoded Pipe", "Next Short Percent", "Next Nested Pipe"',
    );
  });

  it.each([
    ['x|}', 'x|'],
    ['x}}tail', 'x'],
    ['x}}}', 'x'],
    ['x\ny', 'x'],
    ['x\ry', 'x'],
    ['x\u2028y', 'x'],
    ['x\u2029y', 'x'],
  ])('replays the current raw and encoded values for key %j', (key, sibling) => {
    const params = (marked: string, neighbour: string) =>
      validateParams({ [key]: unique(marked), [sibling]: unique(neighbour) }, 'agent.act').templates;
    const recorded = templateText('Beta Original / beta-original / Alpha Original', params('Beta Original', 'Alpha Original'));
    expect(expandText(recorded, values(params('Gamma Updated', 'Delta Updated')))).toBe('Gamma Updated / gamma-updated / Delta Updated');
  });

  it('keeps an ordinary internal brace and distinguishes a literal ~3 from an escaped brace', () => {
    const params = { 'a}b': unique('Internal'), 'a~3': unique('Tilde'), 'a}': unique('Brace') };
    const { projected, templates } = validateParams(params, 'agent.act');
    expect(templateParams(projected, templates)).toEqual({ 'a}b': '{{param:fill:/a}b}}', 'a~3': '{{param:fill:/a~03}}', 'a}': '{{param:fill:/a~3}}' });
    expect(expandText(templateText('Brace / Tilde / Internal', templates), values(templates))).toBe('Brace / Tilde / Internal');
  });

  it('rejects inherited Object.prototype names as placeholder encodings', () => {
    expect(expandText('{{param:/x|toString}}', values([{ pointer: '/x', value: 'Delta' }]))).toBeUndefined();
    expect(expandText('{{param:/x|constructor}}', values([{ pointer: '/x', value: 'Delta' }]))).toBeUndefined();
  });

  it('refuses to expand a placeholder the current call did not mark', () => {
    expect(expandText('tap "{{param:/name}}"', values([]))).toBeUndefined();
    expect(expandText('tap "{{param:/name}}"', values([{ pointer: '/title', value: 'x' }]))).toBeUndefined();
    expect(expandText('no placeholders', values([]))).toBe('no placeholders');
  });
});

describe('templateTrace and expandTrace', () => {
  const name = (value: string): ParamTemplate[] => [{ pointer: '/name', value }];

  const inputs = (value: string) => ({ templates: name(value), params: { name: value }, instruction: 'Create {name}' });

  it('keeps the verdict literal and updates only new evidence for the bound input', () => {
    const company = trace('Acme Corp');
    const recorded = templateTrace(company, inputs('Acme Corp'), new Map()).trace!;
    expect(recorded.actions).toEqual(company.actions);
    expect(recorded.verify).toEqual([{ role: 'heading', name: '{{param:/name}}', check: 'visible' }]);
    expect(expandTrace(recorded, inputs('Globex')).trace).toEqual({ ...trace('Globex'), summary: 'created Acme Corp' });
    expect(expandTrace(recorded, { ...inputs('Globex'), templates: [] }).trace).toBeUndefined();
  });

  it('skips a trace when a fresh input was copied as a literal or used to decide a plan', () => {
    const budget = (value: string) => ({ ...inputs(value), instruction: 'Enter {name} and choose the best plan within budget' });
    const form = trace('20');
    const copied = { name: 'type', summary: 'type 20', target: { role: 'textbox', name: 'Budget' }, value: '20' } as const;
    const choice = { name: 'select', summary: 'choose Starter', target: { role: 'combobox', name: 'Plan' }, value: 'Starter' } as const;
    expect(templateTrace({ ...form, actions: [copied] }, budget('20'), new Map()).trace).toBeUndefined();
    expect(templateTrace({ ...form, actions: [...form.actions, choice] }, budget('20'), new Map()).trace).toBeUndefined();
    expect(expandTrace({ ...form, actions: [...form.actions, choice] }, budget('40')).trace).toBeUndefined();
  });

  it('binds a form named in the step by its container label, heading or row text', () => {
    const field = redacted({ ref: { id: 'f', revision: 'r' }, role: 'textbox', name: 'Name' });
    const formIn = (container: 'region' | 'row', children: Parameters<typeof redacted>[0][], label?: string) => {
      const parent = redacted({ ref: { id: 'p', revision: 'r' }, role: container, ...(label && { name: label }), children: [...children, field] });
      const nodes = new Map([parent, field, ...children.map((child) => redacted(child))].map((node) => [node.ref.id, node]));
      const within = containerKey('f', nodes, parentsOf(nodes))!;
      const form = trace('Acme Corp');
      return { ...form, actions: [{ name: 'type', summary: 'type', target: { role: 'textbox', name: 'Name', within }, value: { param: '/name' } }] } satisfies ActionTrace;
    };
    const billing = formIn('region', [{ ref: { id: 'h', revision: 'r' }, role: 'heading', name: 'Billing Address' }], 'Billing');
    const line = formIn('row', [
      { ref: { id: 't', revision: 'r' }, role: 'text', text: 'Line 1' },
      { ref: { id: 'b', revision: 'r' }, role: 'button', name: 'Remove' },
    ]);
    const naming = (instruction: string) => ({ ...inputs('Acme Corp'), instruction });
    for (const [form, instruction] of [[billing, 'Enter {name} under Billing'], [line, 'Enter {name} on Line 1']] as const) {
      const recorded = templateTrace(form, naming(instruction), new Map()).trace;
      expect(recorded?.actions, instruction).toEqual(form.actions);
      expect(templateTrace(form, naming('Enter {name}'), new Map()).trace, instruction).toBeUndefined();
    }
  });

  it('replays a unique() value shown in a path and a check', () => {
    const [first, next] = ['Acme-3f9a2b1c', 'Acme-7c1d5e8f'] as const;
    const saved = (value: string): ActionTrace => {
      const { actions, ...rest } = trace(value);
      return {
        ...rest,
        actions: actions.map((action, index) => index ? { ...action, onPath: `/drafts/${value}` } : action),
        verify: [{ role: 'status', check: 'exact', expected: `Created ${value}!` }],
      };
    };
    const recorded = templateTrace(saved(first), inputs(first), new Map()).trace!;
    expect(JSON.stringify([recorded.actions, recorded.verify])).not.toContain(first);
    const replayed = expandTrace(recorded, inputs(next)).trace!;
    expect(replayed.actions).toEqual(saved(next).actions);
    expect(replayed.verify).toEqual(saved(next).verify);
  });

  it('refuses to template a recording whose text already spells a placeholder', () => {
    const odd = { ...trace('Acme Corp'), summary: 'typed {{param:/name}} literally' };
    expect(templateTrace(odd, inputs('Acme Corp'), new Map()).trace).toBeUndefined();
  });

  it('reports a unique() value that another param spells, in any of its spellings, as a collision', () => {
    const title = [{ pointer: '/title', value: 'Daily' }];
    expect(templatesCollide({ title: 'Daily', frequency: 'Daily' }, title)).toBe(true);
    expect(templatesCollide({ title: 'Daily', plan: { label: 'Daily digest' } }, title)).toBe(true);
    expect(templatesCollide({ id: '42', tags: [7, 42] }, [{ pointer: '/id', value: '42' }])).toBe(true);
    expect(templatesCollide({ q: 'a b', path: '/x/a%20b' }, [{ pointer: '/q', value: 'a b' }])).toBe(true);
    expect(templatesCollide({ title: 'a%20b', choice: 'a b' }, [{ pointer: '/title', value: 'a%20b' }])).toBe(true);
    expect(templatesCollide({ title: 'a+b', choice: 'a b' }, [{ pointer: '/title', value: 'a+b' }])).toBe(true);
    expect(templatesCollide({ title: 'acme-co', name: 'Acme Co' }, [{ pointer: '/title', value: 'acme-co' }])).toBe(true);
    expect(templatesCollide({ title: 'true', enabled: true }, [{ pointer: '/title', value: 'true' }])).toBe(true);
    expect(templatesCollide({ title: 'true', enabled: false, note: null }, [{ pointer: '/title', value: 'true' }])).toBe(false);
    expect(templatesCollide({ name: 'Acme', slug: 'Acme' }, [{ pointer: '/name', value: 'Acme' }, { pointer: '/slug', value: 'Acme' }])).toBe(true);
    expect(templatesCollide({ title: 'Cabin xyz', frequency: 'Daily' }, [{ pointer: '/title', value: 'Cabin xyz' }])).toBe(false);
    expect(templatesCollide({ label: 'Pine Way', street: 'Way' }, [{ pointer: '/label', value: 'Pine Way' }])).toBe(false);
    expect(templatesCollide({ title: 'Daily' }, title)).toBe(false);
    expect(templatesCollide(undefined, [])).toBe(false);
  });

  it('spells the form encoding as a form submission does, and skips the encodings of a value that has none', () => {
    expect(templateText("?q=Ada%27s+%28new%29+shop%7E%21", [{ pointer: '/q', value: "Ada's (new) shop~!" }])).toBe('?q={{param:/q|form}}');
    const odd = 'bad \ud800 value';
    expect(templateText(`typed ${odd}`, [{ pointer: '/v', value: odd }])).toBe('typed {{param:/v}}');
    expect(expandText('{{param:/v|uri}}', values([{ pointer: '/v', value: odd }]))).toBeUndefined();
  });

  it('templates the location paths too, in every spelling a URL gives the value, so a value in the URL follows the run', () => {
    const moved: ActionTrace = { ...trace('Acme & Co'), endPath: '/companies/Acme%20%26%20Co?search=Acme+%26+Co&name=Acme & Co' };
    const recorded = templateTrace(moved, inputs('Acme & Co'), new Map()).trace!;
    expect(recorded.endPath).toBe('/companies/{{param:/name|uri}}?search={{param:/name|form}}&name={{param:/name}}');
    expect(expandTrace(recorded, inputs('Globex Inc')).trace?.endPath).toBe('/companies/Globex%20Inc?search=Globex+Inc&name=Globex Inc');
    expect(templateText('/tags/vip?q=vip', [{ pointer: '/tag', value: 'vip' }])).toBe('/tags/{{param:/tag}}?q={{param:/tag}}');
  });

  it('spells a value as the slug an app derives for a record path, and fills it back the same way', () => {
    const templates = [{ pointer: '/name', value: 'E2E abc Company' }];
    expect(templateText('/companies/e2e-abc-company?q=E2E%20abc%20Company', templates)).toBe('/companies/{{param:/name|slug}}?q={{param:/name|uri}}');
    expect(expandText('/companies/{{param:/name|slug}}', values([{ pointer: '/name', value: "Ada's Shop & Co" }]))).toBe('/companies/ada-s-shop-co');
    expect(templateText('x -- y', [{ pointer: '/v', value: '--' }])).toBe('x {{param:/v}} y');
  });

  it('spells a multi-line value on one line, as the screen shows it, and fills it back the same way', () => {
    const templates = [{ pointer: '/address', value: 'Ada Lovelace\n12 Example Street\nE2E 1' }];
    expect(templateText('Saved: Ada Lovelace 12 Example Street E2E 1', templates)).toBe('Saved: {{param:/address|flat}}');
    expect(templateText('Ada Lovelace\n12 Example Street\nE2E 1', templates)).toBe('{{param:/address}}');
    expect(templateText('Saved: Ada Lovelace 12 Example Street E2E 1', [{ pointer: '/address', value: 'Ada Lovelace\r\n12 Example Street\r\nE2E 1' }])).toBe('Saved: {{param:/address|flat}}');
    expect(expandText('Saved: {{param:/address|flat}}', values([{ pointer: '/address', value: ' Grace Hopper\n\n 7 Navy Way\tE2E 2 ' }]))).toBe('Saved: Grace Hopper 7 Navy Way E2E 2');
  });

  it('refuses a placeholder whose encoding it does not know', () => {
    expect(expandText('/x/{{param:/name|base64}}', values(name('Acme')))).toBeUndefined();
  });
});
