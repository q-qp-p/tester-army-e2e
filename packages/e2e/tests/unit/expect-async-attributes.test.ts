import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { expect as expectFixture } from '../../src/expect/index.ts';
import { createScreenFixture } from '../helpers/screen-fixture.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

describe('attribute and focus expectations', () => {
  it('refuses only the value attribute of a secure field, negated or not, and answers for the others', async () => {
    const secure: SemanticNode = {
      ref: { id: 'node-1', revision: '' },
      role: 'textbox',
      name: 'Password',
      attributes: { type: 'password', class: 'field wide' },
      states: { secure: true },
    };
    const locator = (await createScreenFixture([secure])).getByRole('textbox');
    const denied = {
      code: 'POLICY_DENIED',
      category: 'configuration',
      message: 'reading values from a secure field is denied: getByRole("textbox")',
    };
    await expect(locator.getAttribute('value')).rejects.toMatchObject(denied);
    await expect(expectFixture(locator).toHaveAttribute('value')).rejects.toMatchObject(denied);
    await expect(expectFixture(locator).not.toHaveAttribute('value')).rejects.toMatchObject(denied);
    await expect(expectFixture(locator).toHaveAttribute('value', 'synthetic')).rejects.toMatchObject(denied);
    await expect(expectFixture(locator).not.toHaveAttribute('value', 'synthetic')).rejects.toMatchObject(denied);
    await expect(locator.getAttribute('type')).resolves.toBe('password');
    await expectFixture(locator).toHaveAttribute('type', 'password');
  });

  it('still judges the value attribute of a plain field and of one without it', async () => {
    const screen = await createScreenFixture([
      { ref: { id: 'node-1', revision: '' }, role: 'textbox', name: 'Plain', attributes: { value: 'synthetic' } },
      { ref: { id: 'node-2', revision: '' }, role: 'textbox', name: 'Blank', attributes: {} },
    ]);
    const plain = screen.getByRole('textbox', { name: 'Plain' });
    const blank = screen.getByRole('textbox', { name: 'Blank' });
    await expectFixture(plain).toHaveAttribute('value', 'synthetic');
    await expectFixture(blank).not.toHaveAttribute('value');
    await expect(expectFixture(plain).not.toHaveAttribute('value', { timeout: 50 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: attribute "value" "synthetic"'),
    });
    await expect(expectFixture(blank).toHaveAttribute('value', { timeout: 50 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: attribute "value" absent'),
    });
  });
});

describe('attribute names that collide with Object.prototype', () => {
  const inherited = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

  it('an absent attribute is absent whatever its name', async () => {
    const screen = await createScreenFixture([{
      ref: { id: 'node-1', revision: '' },
      role: 'button',
      attributes: { type: 'submit' },
    }]);
    const locator = screen.getByRole('button');

    for (const name of inherited) {
      await expectFixture(locator).not.toHaveAttribute(name);
      expect(await locator.getAttribute(name)).toBeNull();
      await expect(expectFixture(locator).toHaveAttribute(name)).rejects.toThrow(`attribute "${name}" absent`);
    }
  });

  it('a present attribute answers its string whatever its name', async () => {
    const screen = await createScreenFixture([{
      ref: { id: 'node-1', revision: '' },
      role: 'button',
      attributes: { constructor: 'x', toString: '', ['__proto__']: 'proto' },
    }]);
    const locator = screen.getByRole('button');

    await expectFixture(locator).toHaveAttribute('constructor', 'x');
    await expectFixture(locator).toHaveAttribute('toString', '');
    await expectFixture(locator).toHaveAttribute('__proto__', 'proto');
    expect(await locator.getAttribute('constructor')).toBe('x');
    expect(await locator.getAttribute('toString')).toBe('');
    expect(await locator.getAttribute('__proto__')).toBe('proto');
  });
});

describe('attribute names asked for in another letter case', () => {
  it('finds an attribute the engine reports in lower case, as getAttribute in a page does', async () => {
    const screen = await createScreenFixture([{
      ref: { id: 'node-1', revision: '' },
      role: 'textbox',
      attributes: { tabindex: '3', readonly: '', 'aria-label': 'Coupon' },
    }]);
    const locator = screen.getByRole('textbox');

    expect(await locator.getAttribute('tabIndex')).toBe('3');
    expect(await locator.getAttribute('readOnly')).toBe('');
    await expectFixture(locator).toHaveAttribute('tabIndex', '3');
    await expectFixture(locator).toHaveAttribute('ARIA-LABEL', 'Coupon');
    await expect(expectFixture(locator).not.toHaveAttribute('readOnly', { timeout: 50 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('observed: attribute "readOnly" ""'),
    });
  });

  it('keeps a name the engine reports in mixed case to that spelling', async () => {
    const screen = await createScreenFixture([{
      ref: { id: 'node-1', revision: '' },
      role: 'image',
      attributes: { viewBox: '0 0 24 24' },
    }]);
    const locator = screen.getByRole('image');

    expect(await locator.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(await locator.getAttribute('viewbox')).toBeNull();
    await expectFixture(locator).not.toHaveAttribute('VIEWBOX');
  });
});
