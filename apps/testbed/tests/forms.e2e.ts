import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

test.describe('forms', { tags: ['forms'] }, () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/forms');
  });

  test('fills, clears, and submits a profile', async ({ screen }) => {
    await screen.getByLabel('Full name').fill('Ada Lovelace');
    await screen.getByPlaceholder('Tell us about yourself').fill('First programmer.');
    await screen.getByLabel('Team').selectOption('Web');
    await expect(screen.getByLabel('Team')).toHaveValue('web');
    await screen.getByLabel('Team').selectOption({ index: 2 });
    await expect(screen.getByLabel('Team')).toHaveValue('mobile');

    const notifications = screen.getByRole('group', 'Notifications');
    await expect(notifications.getByRole('checkbox')).toHaveCount(2);
    await screen.getByLabel('Email notifications').check();
    await screen.getByLabel('Weekly digest').uncheck();
    await expect(screen.getByLabel('Email notifications')).toBeChecked();
    await expect(screen.getByLabel('Weekly digest')).not.toBeChecked();

    await screen.getByRole('button', 'Save profile').tap();
    await expect(screen.getByRole('status', 'Save result')).toHaveText(
      'Saved profile for Ada Lovelace',
    );
  });

  test('validates required fields', async ({ screen }) => {
    await screen.getByLabel('Full name').fill('temp');
    await screen.getByLabel('Full name').clear();
    await screen.getByRole('button', 'Save profile').tap();
    await expect(screen.getByRole('status', 'Save result')).toHaveText(
      'Name is required',
    );
  });

  test('reads current values without retrying', async ({ screen }) => {
    const prefilled = screen.getByDisplayValue('prefilled-value');
    await expect(prefilled).toBeVisible();

    await screen.getByLabel('Full name').fill('Grace');
    const value = await screen.getByLabel('Full name').inputValue();
    expect(value).toBe('Grace');
    const placeholder = await screen.getByLabel('Full name').getAttribute('placeholder');
    expect(placeholder).toBe('Ada Lovelace');
  });

  test('types with key events where fill leaves the app cold', async ({ screen }) => {
    const city = screen.getByLabel('City');
    const suggestions = screen.getByRole('list', 'City suggestions').getByRole('listitem');

    await city.fill('W');
    await expect(city).toHaveValue('W');
    await expect(suggestions).toHaveCount(0);

    await city.clear();
    await city.pressSequentially('Wa', { delay: 20 });
    await expect(city).toHaveValue('Wa');
    await expect(suggestions).toHaveCount(1);
    await expect(suggestions.first()).toHaveText('Warsaw');
  });

  test('pressSequentially appends to a prefilled field it focuses', async ({ screen }) => {
    await screen.navigate(content([
      '<input aria-label="City" value="War"><textarea aria-label="Note">Hello</textarea>',
      '<div contenteditable role="textbox" aria-label="Rich">Hello <b>big</b><span contenteditable="false"><span contenteditable="true">Nested</span></span></div>',
      '<div contenteditable role="textbox" aria-label="Lines"><p>Hello</p><p><br></p></div>',
      '<input aria-label="Amount" value="10" onfocus="this.select()">',
      '<div contenteditable role="textbox" aria-label="Draft" onfocus="getSelection().selectAllChildren(this)">Hello</div>',
      '<div contenteditable><input aria-label="Inline" value="Hello"></div>',
    ].join('')));
    const city = screen.getByRole('textbox', 'City');
    const note = screen.getByRole('textbox', 'Note');
    const rich = screen.getByRole('textbox', 'Rich');
    const lines = screen.getByRole('textbox', 'Lines');
    const amount = screen.getByRole('textbox', 'Amount');
    const draft = screen.getByRole('textbox', 'Draft');
    const inline = screen.getByRole('textbox', 'Inline');
    await city.press('Home');
    await note.pressSequentially('saw');
    await city.pressSequentially('saw');
    await rich.pressSequentially('saw');
    await lines.pressSequentially('saw');
    await amount.pressSequentially('25');
    await draft.pressSequentially('saw');
    await inline.pressSequentially('saw');
    await expect(city).toHaveValue('Warsaw');
    await expect(note).toHaveValue('Hellosaw');
    await expect(rich).toHaveText('Hello bigNestedsaw');
    await expect(screen.locator('[aria-label="Rich"] [contenteditable="true"]')).toHaveText('Nested');
    await expect(screen.locator('[aria-label="Lines"] p:last-child')).toHaveText('saw');
    await expect(amount).toHaveValue('25');
    await expect(draft).toHaveText('saw');
    await expect(inline).toHaveValue('Hellosaw');
  });
});
