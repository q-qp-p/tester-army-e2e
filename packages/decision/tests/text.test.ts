import { describe, expect, it } from 'vitest';
import type { LanguageModel } from 'ai';
import { LoadAPIKeyError, TypeValidationError } from 'ai';
import { askText, TEXT, withoutSentenceStop } from '../src/text.ts';
import { context, scriptedText } from './helpers.ts';
function input() {
  return {
    goal: 'Fill Name',
    context: null,
    params: { nickname: 'Ada' },
    field: { label: 'Name', role: 'textbox' },
    page: 'Name',
    recentActions: [],
  };
}
describe('askText', () => {
  it('returns the model value and records usage', async () => {
    const text = scriptedText(['Ada']);
    const fixture = context({ model: text.model });
    const value = await askText(fixture.ctx, text.model, TEXT, input());
    expect(value).toEqual({ text: 'Ada' });
    expect(fixture.usage).toHaveLength(1);
    expect(fixture.usage[0]).toMatchObject({ provider: 'scripted-text' });
    expect(JSON.stringify(text.prompts[0])).toContain('exactly one key, \\"text\\"');
  });
  it('passes null and empty through for the caller to read as no value', async () => {
    for (const queued of [null, '']) {
      const text = scriptedText([queued]);
      const fixture = context({ model: text.model });
      expect(await askText(fixture.ctx, text.model, TEXT, input())).toEqual({ text: queued });
    }
  });
  it('maps a provider failure without its text', async () => {
    const text = scriptedText(['Ada']);
    const broken: Exclude<LanguageModel, string> = { ...text.model, doGenerate: async () => { throw new Error('upstream detail'); } };
    const fixture = context({ model: broken });
    await expect(askText(fixture.ctx, broken, TEXT, input())).rejects.toMatchObject({
      code: 'MODEL_PROVIDER_FAILED',
      message: expect.not.stringContaining('upstream'),
    });
    expect(fixture.usage).toHaveLength(1);
  });
  it('maps a missing key to unavailable and bad output to invalid', async () => {
    const text = scriptedText(['Ada']);
    const missing: Exclude<LanguageModel, string> = { ...text.model, doGenerate: async () => { throw new LoadAPIKeyError({ message: "OpenRouter API key is missing. Pass it using the 'apiKey' parameter or the OPENROUTER_API_KEY environment variable." }); } };
    const malformed: Exclude<LanguageModel, string> = { ...text.model, doGenerate: async () => { throw new TypeValidationError({ value: 'nope', cause: new Error('bad') }); } };
    await expect(askText(context({ model: missing }).ctx, missing, TEXT, input())).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', message: 'Set OPENROUTER_API_KEY to the field-text model API key.' });
    await expect(askText(context({ model: malformed }).ctx, malformed, TEXT, input())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  });
});
describe('withoutSentenceStop', () => {
  it.each([
    ['the full stop that ends the goal', 'Add a todo named Buy coffee.', 'Buy coffee.', 'Buy coffee'],
    ['the full stop of a sentence inside the goal', 'Add a todo named Buy coffee. Then open it.', 'Buy coffee.', 'Buy coffee'],
    ['the full stop after a value that ends in a symbol', 'Set the discount to 20%.', '20%.', '20%'],
    ['the full stop after a value a longer one starts with', 'Enter the username alex. Enter the email alex.smith@example.com.', 'alex.', 'alex'],
    ['a full stop the goal leaves outside the quotes', 'Set the company name to "Acme Inc".', 'Acme Inc.', 'Acme Inc'],
    ['the full stop after a domain with a one-letter name', 'Set the website to X.com.', 'X.com.', 'X.com'],
    ['the full stop after a dotted name', 'Log in as John.Doe.', 'John.Doe.', 'John.Doe'],
    ['the full stop after an initial and a five-letter surname', 'Log in as J.Smith.', 'J.Smith.', 'J.Smith'],
    ['the full stop after a value that contains the word dots', 'Add a todo named Connect the dots.', 'Connect the dots.', 'Connect the dots'],
    ['the full stop after a value later in a sentence with a colon', 'Fill the form: Name is Ada, City is Oslo.', 'Oslo.', 'Oslo'],
    ['the full stop after the minutes of a time', 'Set the time to 10:30.', '30.', '30'],
    ['the full stop after the minutes of a time with a full-width colon', '把时间设为10：30.', '30.', '30'],
    ['the full stop after a value joined to another by a colon', 'Log in with alice:secret.', 'secret.', 'secret'],
  ])('drops %s', (_name, instruction, answer, typed) => {
    expect(withoutSentenceStop({ instruction, params: undefined }, answer)).toBe(typed);
  });
  it.each([
    ['a value quoted with it', 'Type "Done." into the note field, then check the note says Done.', undefined, 'Done.'],
    ['a value the sentence goes on after', 'Type approx. into the notes field.', undefined, 'approx.'],
    ['an abbreviation', 'Set the street to 123 Main St.', undefined, '123 Main St.'],
    ['spaced initials', 'Set the initials to J. D.', undefined, 'J. D.'],
    ['a dotted abbreviation that ends in an initial', 'Set the degree field to Ph.D.', undefined, 'Ph.D.'],
    ['a dotted abbreviation that starts with an initial', 'Set the degree field to D.Phil.', undefined, 'D.Phil.'],
    ['a sentence the goal gives after a colon', 'Type the following sentence exactly: Your order has shipped.', undefined, 'Your order has shipped.'],
    ['a value after a full-width colon, which takes no space', '在备注中输入：Done.', undefined, 'Done.'],
    ['a value after a numbered label with a full-width colon', '在备注1：Done.', undefined, 'Done.'],
    ['a number after a full-width colon', '在备注中输入：42.', undefined, '42.'],
    ['a full-width time the goal gives after a colon', 'Type exactly: 10：30.', undefined, '10：30.'],
    ['a domain the goal asks to end with a dot', 'Set the domain to example.com. Keep the trailing dot.', undefined, 'example.com.'],
    ['the word period when the goal asks to keep the period', 'Set the answer to period. Keep the period.', undefined, 'period.'],
    ['a value the goal does not spell out', 'Reply with a short greeting.', undefined, 'Hello there.'],
    ['a word the goal uses without a full stop', 'Reply to the Thanks message with a short thank you', undefined, 'Thanks.'],
    ['a value a param supplies', 'Fill the note from {form} and click Done.', { form: { note: 'Done.' } }, 'Done.'],
    ['an ellipsis', 'Set the status to Loading...', undefined, 'Loading...'],
  ])('keeps the full stop of %s', (_name, instruction, params, answer) => {
    expect(withoutSentenceStop({ instruction, params }, answer)).toBe(answer);
  });
});
