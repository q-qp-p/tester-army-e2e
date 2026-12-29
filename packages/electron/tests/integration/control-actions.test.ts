import { describe, it } from 'vitest';
import type { ElectronScreen } from '@e2e-dev/electron/engine';
import { expect } from 'e2e';
import { launchApp, oneWindow, REFUSAL_WAIT } from './app.ts';

const INERT = 'the element cannot take the action: it is inert (a modal or the app blocks it)';

const NOTE = { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') };

function select(id: string): string {
  return `<select id="${id}"><option>A</option><option>B</option></select>`;
}

async function showModals(screen: ElectronScreen, ids: string[]): Promise<void> {
  await screen.evaluate((shown) => {
    for (const id of shown) {
      document.querySelector<HTMLDialogElement>(`#${id}`)?.showModal();
    }
  }, ids);
}

async function closeDialog(screen: ElectronScreen, id: string): Promise<void> {
  await screen.evaluate((closed) => document.querySelector<HTMLDialogElement>(`#${closed}`)?.close(), id);
}

describe('controls', () => {
  it('refuses to tap a button when a disabled fieldset or an aria-disabled part of its component disables it', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <fieldset disabled><button onclick="document.querySelector('output').value++">In fieldset</button></fieldset>
      <span id="host"><button onclick="document.querySelector('output').value++">Slotted</button></span>
      <output>0</output>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div aria-disabled="true"><slot></slot></div>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('button', { name: 'In fieldset' }).tap(REFUSAL_WAIT)).rejects.toThrow('the element cannot take the action: it is disabled');
    await expect(screen.getByRole('button', { name: 'Slotted' }).tap(REFUSAL_WAIT)).rejects.toThrow('the element cannot take the action: it is disabled');
    await expect(screen.getByRole('status')).toHaveText('0');
  });

  it('refuses input to controls when an inert element, an inert slot of a component, or a modal dialog in a closed shadow root blocks them', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      ${select('background')}
      <span id="open-component">${select('open-slotted')}</span>
      <span id="closed-component">${select('closed-slotted')}</span>
      <div inert><input id="inert-file" type="file"></div>
      <input id="free-file" type="file">
      <span id="modal-host"></span>
      <button>Open the modal</button>
      <script>
        document.getElementById('open-component').attachShadow({ mode: 'open' }).innerHTML = '<div inert><slot></slot></div>';
        document.getElementById('closed-component').attachShadow({ mode: 'closed' }).innerHTML = '<div inert><slot></slot></div>';
        const root = document.getElementById('modal-host').attachShadow({ mode: 'closed' });
        root.innerHTML = '<dialog><p>Closed modal</p></dialog>';
        document.querySelector('button').onclick = () => root.querySelector('dialog').showModal();
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('#open-slotted').selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);
    await expect(screen.locator('#closed-slotted').selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);
    await expect(screen.locator('#inert-file').setInputFiles(NOTE, REFUSAL_WAIT)).rejects.toThrow(INERT);

    await screen.locator('#free-file').setInputFiles(NOTE);
    await expect(screen.locator('#free-file')).toHaveValue('C:\\fakepath\\note.txt');

    await screen.locator('#background').selectOption('B');
    await expect(screen.locator('#background')).toHaveValue('B');

    await screen.getByRole('button', { name: 'Open the modal' }).tap();

    await expect(screen.locator('#background').selectOption('A', REFUSAL_WAIT)).rejects.toThrow(INERT);
    await expect(screen.locator('#background')).toHaveValue('B');
  });

  it('taps a field when its own label covers it, such as a floating label', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div style="position: relative">
        <input id="name" style="width: 200px; height: 40px">
        <label for="name" style="position: absolute; left: 0; top: 0; width: 200px; height: 40px">Name</label>
      </div>`));
    await context.app.open();
    const { screen } = context;

    await screen.getByRole('textbox', { name: 'Name' }).tap();

    await expect(screen.getByRole('textbox', { name: 'Name' })).toBeFocused();
  });

  it('refuses to fill a read-only input or an element that is not a text field', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><input readonly aria-label="Code" value="A1"><p data-testid="plain">Plain</p>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('textbox', { name: 'Code' }).fill('B2', REFUSAL_WAIT)).rejects.toThrow('the element cannot take the action: it is read-only');
    await expect(screen.getByTestId('plain').fill('Text', REFUSAL_WAIT)).rejects.toThrow('the element cannot take the action: it is not a text field');

    await expect(screen.getByRole('textbox', { name: 'Code' })).toHaveValue('A1');
    await expect(screen.getByTestId('plain')).toHaveText('Plain');
  });

  it('refuses to fill a range with text that is not a number, and keeps its value', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><input type="range" min="0" max="200" value="25" aria-label="Volume">`));
    await context.app.open();
    const { screen } = context;
    const volume = screen.getByRole('slider', { name: 'Volume' });

    for (const invalid of ['not-a-number', 'Infinity', '0x10', '1e500']) {
      await expect(volume.fill(invalid, REFUSAL_WAIT)).rejects.toThrow(`the range input does not take ${JSON.stringify(invalid)}`);
    }

    await expect(volume).toHaveValue('25');

    await volume.fill(' .5e2 ');

    await expect(volume).toHaveValue('50');
  });

  it('chooses an option the app moves to another place on focus', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <select aria-label="Sorted"><option value="original">Original</option><option value="wanted">Wanted</option></select>
      <script>
        const sorted = document.querySelector('select');
        sorted.addEventListener('focus', () => sorted.prepend(sorted.querySelector('[value="wanted"]')), { once: true });
      </script>`));
    await context.app.open();
    const { screen } = context;

    await screen.getByRole('combobox', { name: 'Sorted' }).selectOption({ value: 'wanted' });

    await expect(screen.getByRole('combobox', { name: 'Sorted' })).toHaveValue('wanted');
  });

  it('sets nothing on a select or date field the app replaces on focus', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <select aria-label="Replaced"><option value="a">A</option><option value="b">B</option></select>
      <label>Region <select aria-label="Region"><option value="a">A</option><option value="b">B</option></select></label>
      <input type="date" aria-label="Due" value="2026-01-02">
      <output>No change</output>
      <script>
        for (const label of ['Replaced', 'Region', 'Due']) {
          const old = document.querySelector('[aria-label="' + label + '"]');
          old.addEventListener('change', () => (document.querySelector('output').value = label + ' changed after it was replaced'));
          old.addEventListener('focus', () => old.replaceWith(old.cloneNode(true)), { once: true });
        }
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('combobox', { name: 'Replaced' }).selectOption({ value: 'b' })).rejects.toThrow('selectOption: the node went away while the input was sent');
    await expect(screen.locator('label').selectOption({ value: 'b' })).rejects.toThrow('selectOption: the node went away while the input was sent');
    await expect(screen.getByLabel('Due').fill('2026-03-04')).rejects.toThrow('fill: the node went away while the input was sent');

    await expect(screen.getByRole('combobox', { name: 'Replaced' })).toHaveValue('a');
    await expect(screen.getByRole('combobox', { name: 'Region' })).toHaveValue('a');
    await expect(screen.getByLabel('Due')).toHaveValue('2026-01-02');
    await expect(screen.getByRole('status')).toHaveText('No change');
  });

  it('selects through a visible label the hidden select it names', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <label>Size <select style="display: none"><option value="s">Small</option><option value="m">Medium</option></select></label>`));
    await context.app.open();
    const { screen } = context;

    await screen.locator('label').selectOption({ value: 'm' }, REFUSAL_WAIT);

    await expect(screen.locator('select')).toHaveValue('m');
  });

  it('suggests { value } for a select option named by its value', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><select aria-label="Kind"><option value="work">Work</option></select>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('combobox', { name: 'Kind' }).selectOption('work', REFUSAL_WAIT)).rejects.toThrow('an option has the value "work": pass { value: "work" }');
  });

  it('chooses an option whose label holds a nonbreaking space when the label is written with a plain one', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><select aria-label="Delivery"><option value="standard">Standard</option><option value="next">Next&nbsp;day</option></select>`));
    await context.app.open();
    const { screen } = context;

    await screen.getByRole('combobox', { name: 'Delivery' }).selectOption('Next day', REFUSAL_WAIT);

    await expect(screen.getByRole('combobox', { name: 'Delivery' })).toHaveValue('next');
  });

  it('fills an element inside an editing host, replacing only its own text, and refuses one inside a host marked read-only', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div id="editor" contenteditable>Before <span data-testid="part">Old</span> after</div>
      <div id="locked" contenteditable aria-readonly="true">Keep <span data-testid="locked-part">original</span></div>`));
    await context.app.open();
    const { screen } = context;

    await screen.getByTestId('part').fill('New');

    await expect(screen.locator('#editor')).toHaveText('Before New after');

    await expect(screen.getByTestId('locked-part').fill('Changed', REFUSAL_WAIT)).rejects.toThrow('the element cannot take the action: it is read-only');
    await expect(screen.locator('#locked')).toHaveText('Keep original');
  });

  it('types nothing into an editor whose focus handler rebuilds it, and refuses an editor that moves focus to another field', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div id="rebuilt" contenteditable onfocus="this.innerHTML = 'Before <span>New</span> after'">Before <span data-testid="part">Old</span> after</div>
      <div id="handing" contenteditable onfocus="document.getElementById('other').focus()">Old</div>
      <input id="other" aria-label="Other">`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByTestId('part').fill('Typed', REFUSAL_WAIT)).rejects.toThrow('fill: the node went away while the input was sent');
    await expect(screen.locator('#rebuilt')).toHaveText('Before New after');

    await expect(screen.locator('#handing').fill('Typed', REFUSAL_WAIT)).rejects.toThrow('the element did not keep keyboard focus (the app moved it), so the input would reach another element');
    await expect(screen.locator('#handing')).toHaveText('Old');
    await expect(screen.getByRole('textbox', { name: 'Other' })).toHaveValue('');
  });
});

describe('a modal dialog', () => {
  it('refuses input to the page behind a modal dialog in a shadow root, and takes input in a modal under an inert element', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <input id="file" type="file">
      <span id="host"></span>
      <div inert><dialog id="nested"><input id="free" aria-label="Free"></dialog></div>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<dialog><p>Shadow modal</p></dialog>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await screen.evaluate(() => document.getElementById('host')?.shadowRoot?.querySelector('dialog')?.showModal());

    await expect(screen.locator('#file').setInputFiles(NOTE, REFUSAL_WAIT)).rejects.toThrow(INERT);

    await screen.evaluate(() => document.getElementById('host')?.shadowRoot?.querySelector('dialog')?.close());
    await showModals(screen, ['nested']);
    await screen.locator('#free').fill('Typed');

    await expect(screen.locator('#free')).toHaveValue('Typed');
  });

  it('refuses input to the controls of a modal dialog that is itself inert', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><dialog id="modal" inert>${select('pick')}<input id="file" type="file"></dialog>`));
    await context.app.open();
    const { screen } = context;

    await showModals(screen, ['modal']);

    await expect(screen.locator('#pick').selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);
    await expect(screen.locator('#file').setInputFiles(NOTE, REFUSAL_WAIT)).rejects.toThrow(INERT);
  });

  it('takes input only in the top modal dialog, and in the one below once the top one closes', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <dialog id="lower" style="width: 300px; height: 200px">${select('under')}</dialog>
      <dialog id="upper">${select('over')}</dialog>
      <dialog id="lower-2" style="width: 300px; height: 200px">${select('under-2')}</dialog>
      <dialog id="upper-2" style="margin: 0; left: 0; top: 0">${select('over-2')}</dialog>`));
    await context.app.open();
    const { screen } = context;

    for (const [lower, upper] of [['lower', 'upper'], ['lower-2', 'upper-2']] as const) {
      const under = screen.locator(`#${lower} select`);
      const over = screen.locator(`#${upper} select`);
      await showModals(screen, [lower, upper]);

      await expect(under.selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);
      await over.selectOption('B');
      await expect(over).toHaveValue('B');

      await closeDialog(screen, upper);
      await under.selectOption('B');
      await expect(under).toHaveValue('B');

      await closeDialog(screen, lower);
    }
  });

  it('finds the top modal dialog when it lets clicks through, when a lower modal sits off screen, and when the top modal opens from inside a lower one', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <dialog id="lower" style="width: 300px; height: 200px">${select('under')}</dialog>
      <dialog id="see-through" style="pointer-events: none; width: 400px; height: 300px; border: 0; padding: 0; background: transparent">
        <div style="pointer-events: auto; height: 40px">${select('over')}</div>
      </dialog>
      <dialog id="off-screen" style="margin: 0; top: -500px; height: 100px">${select('hidden-under')}</dialog>
      <dialog id="on-screen">${select('shown-over')}</dialog>
      <dialog id="outer">${select('outer-select')}<span id="host"></span></dialog>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<dialog><p>Inner modal</p></dialog>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await showModals(screen, ['lower', 'see-through']);

    await screen.locator('#over').selectOption('B');
    await expect(screen.locator('#over')).toHaveValue('B');
    await expect(screen.locator('#under').selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);

    await closeDialog(screen, 'see-through');
    await closeDialog(screen, 'lower');
    await showModals(screen, ['off-screen', 'on-screen']);

    await expect(screen.locator('#hidden-under').selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);

    await closeDialog(screen, 'on-screen');
    await closeDialog(screen, 'off-screen');
    await showModals(screen, ['outer']);
    await screen.evaluate(() => document.getElementById('host')?.shadowRoot?.querySelector('dialog')?.showModal());

    await expect(screen.locator('#outer-select').selectOption('B', REFUSAL_WAIT)).rejects.toThrow(INERT);
  });
});
