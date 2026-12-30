import { describe, it } from 'vitest';
import type { Agent } from '@e2e-dev/core';
import type { ElectronScreen } from '@e2e-dev/electron/engine';
import { expect } from 'e2e';
import { launchApp, oneWindow, scriptedModel, toolCall } from './app.ts';

const TYPED = 'Typed into the focused field.';

const REFUSED = 'nothing that takes text has keyboard focus; tap the field first';

function typingAgent() {
  const values: { readonly value: string; readonly replace: boolean }[] = [];
  const answers: string[] = [];
  let calls = 0;
  let pending: string | undefined;

  const model = scriptedModel(({ prompt }) => {
    calls += 1;
    const id = String(calls);
    const result = prompt.flatMap((message) => (message.role === 'tool' && typeof message.content !== 'string' ? message.content : [])).find((part) => part.toolCallId === pending);

    if (result === undefined) {
      pending = id;

      return toolCall(id, 'type', values.shift());
    }

    answers.push(JSON.stringify(result.output));
    pending = undefined;

    return toolCall(id, 'complete_step', { status: 'passed', summary: 'Typed.' });
  });

  async function typeInto(screen: ElectronScreen, agent: Agent, focus: () => void, value: string, replace = false): Promise<string | undefined> {
    await screen.evaluate(focus);
    values.push({ value, replace });
    await agent.act(`Type ${value}`);

    return answers.at(-1);
  }

  return { model, typeInto };
}

function showing(html: string): string {
  const page = `<title>Page</title>${html}<output></output><script>
    document.addEventListener('keydown', (event) => (document.querySelector('output').value += event.key), true);
  </script>`;

  return oneWindow(page);
}

describe('the agent typing into the focused element', () => {
  it('types into a field focused inside an open or a closed shadow root', async () => {
    const typing = typingAgent();
    await using context = await launchApp(showing(`<div id="open"></div><div id="closed"></div><script>
      document.getElementById('open').attachShadow({ mode: 'open' }).innerHTML = '<input aria-label="Open">';
      const closed = document.getElementById('closed').attachShadow({ mode: 'closed' });
      closed.innerHTML = '<input aria-label="Closed">';
      document.getElementById('closed').addEventListener('focus-field', () => closed.querySelector('input').focus());
    </script>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('open')?.shadowRoot?.querySelector('input')?.focus(), 'a')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('closed')?.dispatchEvent(new Event('focus-field')), 'b')).toContain(TYPED);

    await expect(screen.getByRole('textbox', { name: 'Open' })).toHaveValue('a');
    await expect(screen.getByRole('textbox', { name: 'Closed' })).toHaveValue('b');
    await expect(screen.getByRole('status')).toHaveText('ab');
  });

  it('types into a text field, an editing host, a listbox, a checkbox, or a button, and refuses a read-only field', async () => {
    const typing = typingAgent();
    await using context = await launchApp(showing(`
      <input id="text" aria-label="Text">
      <input id="box" type="checkbox" aria-label="Box">
      <textarea id="read-only" readonly aria-label="Read-only"></textarea>
      <div id="editor" contenteditable="true"></div>
      <ul id="list" role="listbox" tabindex="0" aria-label="List"></ul>
      <button id="button">Button</button>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('text')?.focus(), 'a')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('box')?.focus(), 'b')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('read-only')?.focus(), 'x')).toContain(REFUSED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('editor')?.focus(), 'c')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('list')?.focus(), 'd')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('button')?.focus(), 'e')).toContain(TYPED);

    await expect(screen.getByRole('textbox', { name: 'Text' })).toHaveValue('a');
    await expect(screen.locator('#editor')).toHaveText('c');
    await expect(screen.getByRole('status')).toHaveText('abcde');
  });

  it('types into a canvas, a widget that handles its own key input, a link, or a select, and refuses the page', async () => {
    const typing = typingAgent();
    await using context = await launchApp(showing(`
      <canvas id="canvas" tabindex="0"></canvas>
      <div id="widget" tabindex="0">Widget</div>
      <a id="link" href="#x">Link</a>
      <svg><a id="svg-link" href="#y"><text y="10">SVG link</text></a></svg>
      <select id="pick"><option>A</option></select>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('canvas')?.focus(), 'a')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('widget')?.focus(), 'b')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('link')?.focus(), 'c')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('svg-link')?.focus(), 'd')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('pick')?.focus(), 'e')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.querySelector<HTMLElement>(':focus')?.blur(), 'x')).toContain(REFUSED);

    await expect(screen.getByRole('status')).toHaveText('abcde');
  });

  it('replaces the text of a field whose app takes Ctrl+A for itself, of an editor that keeps its text outside the focused textarea, and of a field in a frame, and clears no field the shortcut moves focus to', async () => {
    const typing = typingAgent();
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <input id="name" aria-label="Name" value="old">
      <div id="editor"><textarea id="keys" aria-label="Editor keys"></textarea><pre id="model">old text</pre></div>
      <iframe srcdoc="<input value=old>"></iframe>
      <input id="search" aria-label="Search" value="query">
      <input id="draft" aria-label="Draft" value="Keep this draft">
      <script>
        const all = (event) => (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a';
        document.addEventListener('keydown', (event) => { if (all(event)) event.preventDefault(); });
        const keys = document.getElementById('keys');
        const model = document.getElementById('model');
        let selected = false;
        keys.addEventListener('keydown', (event) => {
          if (all(event)) selected = true;
          else if (event.key === 'Delete' && selected) { model.textContent = ''; selected = false; }
        });
        keys.addEventListener('input', () => { model.textContent += keys.value; keys.value = ''; selected = false; });
        document.getElementById('search').addEventListener('keydown', (event) => { if (all(event)) document.getElementById('draft').focus(); });
      </script>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;
    await expect.poll(() => screen.evaluate(() => document.querySelector('iframe')?.contentDocument?.querySelector('input')?.value)).toBe('old');

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('name')?.focus(), 'new', true)).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('keys')?.focus(), 'new', true)).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.querySelector('iframe')?.contentDocument?.querySelector('input')?.focus(), 'new', true)).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('search')?.focus(), 'new', true)).toContain('ACTION_FAILED');

    await expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('new');
    await expect(screen.locator('#model')).toHaveText('new');
    expect(await screen.evaluate(() => document.querySelector('iframe')?.contentDocument?.querySelector('input')?.value)).toBe('new');
    await expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('Keep this draft');
  });
});
