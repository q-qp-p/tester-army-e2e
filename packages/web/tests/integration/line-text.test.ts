import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

async function observe(html: string): Promise<SemanticNode[]> {
  await page.setContent(html);
  const [, ...nodes] = await page.nodes();
  return nodes;
}

function lines(nodes: readonly SemanticNode[]): string[] {
  return nodes.map((node) => [node.role, node.name === undefined ? undefined : `"${node.name}"`, node.text].filter(Boolean).join(' '));
}

it('reads a sentence with an inline link whole and keeps the link as its own node under it', async () => {
  const nodes = await observe('<p>Read our <a href="/privacy">privacy policy</a> for details.</p>');
  expect(lines(nodes)).toEqual(['Read our privacy policy for details.', 'link "privacy policy" privacy policy']);
  expect(nodes[0]!.children?.map((child) => child.role)).toEqual(['link']);
});

it('reads emphasis, code, and spans in place and lists none of them again', async () => {
  const nodes = await observe('<p>Use <strong>bold</strong>, <em>italic <b>nested</b></em>, <code>npx e2e</code>, and a <span>span</span>.</p>');
  expect(lines(nodes)).toEqual(['Use bold, italic nested, npx e2e, and a span.']);
});

it('keeps an inline node named by a test id while its words stay in the sentence', async () => {
  const nodes = await observe('<p>Total <span data-testid="total">$10</span> due today</p>');
  expect(lines(nodes)).toEqual(['Total $10 due today', '$10']);
  expect(nodes[1]!.testId).toBe('total');
});

it('keeps an inline element that offers an action listed, its words still in the sentence', async () => {
  const nodes = await observe(`
    <p>Text <span onclick="" tabindex="0">change</span> here</p>
    <p>Or <span id="wired">resend</span> the code</p>
    <p>See <a>the note</a> below</p>
    <p>Pick <span tabindex="-1"><b>this</b></span> now</p>
    <div tabindex="-1"><span>Outside</span> <span tabindex="0"><b>any</b></span></div>
    <script>document.getElementById('wired').onclick = () => undefined;</script>
  `);
  expect(lines(nodes)).toEqual([
    'Text change here',
    'change',
    'Or resend the code',
    'resend',
    'See the note below',
    'the note',
    'Pick this now',
    'this',
    'Outside',
    'any',
  ]);
});

it('lists the children of a wrapper with no text of its own, as before', async () => {
  const nodes = await observe('<div><span>One</span><span>Two</span></div><button><span>Save</span></button>');
  expect(lines(nodes)).toEqual(['One', 'Two', 'button "Save"', 'Save']);
});

it('separates words at block children, line breaks, and form controls, and reads no hidden inline text', async () => {
  const nodes = await observe(`
    <div>Intro<p>Block</p>tail</div>
    <p>one<br>two</p>
    <label>Show <select><option>10</option></select> per page</label>
    <p>Shown <span style="display:none">gone</span><span aria-hidden="true">decor</span><span style="visibility:hidden">ghost</span> end</p>
    <p>Price <span style="display:inline-block;width:0;height:0;overflow:hidden">$99</span><span style="font-size:0">$98</span> today</p>
    <p>extra<wbr>ordinary</p>
  `);
  const texts = nodes.filter((node) => node.role === undefined).map((node) => node.text);
  expect(texts).toEqual(['Intro tail', 'Block', 'one two', 'Show per page', 'Shown end', 'Price today', 'extraordinary']);
});

it('reads the shadow tree an inline custom element renders, open or closed, and the light text it slots', async () => {
  const nodes = await observe(`
    <p>Signed in as <open-name></open-name>, welcome back.</p>
    <p>Your plan: <closed-plan></closed-plan> until May.</p>
    <p>Hello <slot-greet>Ada <unused-light style="display:none">x</unused-light></slot-greet>!</p>
    <script>
      customElements.define('open-name', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<b>Ada</b> <a href="/me">Lovelace</a>'; }
      });
      customElements.define('closed-plan', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'closed' }).innerHTML = '<strong>Pro</strong>'; }
      });
      customElements.define('slot-greet', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = 'dear <em><slot></slot></em>'; }
      });
    </script>
  `);
  expect(lines(nodes)).toEqual([
    'Signed in as Ada Lovelace, welcome back.',
    'link "Lovelace" Lovelace',
    'Your plan: Pro until May.',
    'Hello dear Ada !',
  ]);
});

it('reads text a shadow root holds outside any element, open or closed, and light text slotted under a block wrapper', async () => {
  const nodes = await observe(`
    <order-status></order-status>
    <order-total></order-total>
    <closed-notice></closed-notice>
    <order-card>Your order has shipped</order-card>
    <closed-price><span>$42</span></closed-price>
    <fallback-card>Total <span>$42</span></fallback-card>
    <block-slot>Delivered today</block-slot>
    <script>
      const define = (name, mode, html) => customElements.define(name, class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode }).innerHTML = html; }
      });
      define('order-status', 'open', 'Order confirmed');
      define('order-total', 'open', '<b>Total</b> 42 dollars');
      define('closed-notice', 'closed', 'Payment declined');
      define('order-card', 'open', '<div><slot></slot></div>');
      define('closed-price', 'closed', 'Total<div><slot></slot></div>');
      define('fallback-card', 'open', '<div><slot>No total</slot></div>');
      define('block-slot', 'open', '<slot style="display: block"></slot>');
    </script>
  `);
  expect(lines(nodes)).toEqual(['Order confirmed', 'Total 42 dollars', 'Payment declined', 'Your order has shipped', 'Total', '$42', 'Total $42', 'Delivered today']);
});

it('reads no slotted text a hidden slot hides, and lists a slotted child that shows itself again', async () => {
  const nodes = await observe(`
    <p>Status <hidden-slot>secret <span style="visibility:visible">shown</span></hidden-slot> end</p>
    <script>
      customElements.define('hidden-slot', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<slot style="visibility:hidden"></slot>'; }
      });
    </script>
  `);
  expect(lines(nodes)).toEqual(['Status end', 'shown']);
  expect(await page.on('p', (element) => element.innerText)).toBe('Status shown end');
});

it('keeps listing the inline text of a line too long for the text bound, so nothing past the cut is lost', async () => {
  const nodes = await observe(`<p>${'word '.repeat(120)}<strong>Total: $42</strong></p>`);
  expect(nodes.map((node) => node.text)).toEqual([expect.stringMatching(/^word word/), 'Total: $42']);
});

it('reads no bare text in the folded body of closed details, and reads it once the details open', async () => {
  const faq = '<summary>What is the refund window?</summary>Refunds are accepted for 30 days.';
  expect(lines(await observe(`<details>${faq}</details>`))).toEqual(['group', '"What is the refund window?" What is the refund window?']);
  expect(lines(await observe(`<details open>${faq}</details>`))).toEqual([
    'group Refunds are accepted for 30 days.',
    '"What is the refund window?" What is the refund window?',
  ]);
  const inline = 'style="display:inline"';
  const footnote = await observe(`<div>Fees apply <details ${inline}><summary ${inline}>[1]</summary>Waived for members.</details> today.</div>`);
  expect(footnote[0]!.text).toBe('Fees apply [1] today.');
});

it('reads no default text in an edited or cleared textarea, only its current value', async () => {
  const nodes = await observe(`
    <label>Note <textarea id="note">Old draft</textarea></label>
    <label>Comment <textarea id="comment">Removed draft</textarea></label>
    <script>
      document.getElementById('note').value = 'New text';
      document.getElementById('comment').value = '';
    </script>
  `);
  const fields = nodes.filter((node) => node.role === 'textbox');
  expect(fields.map((node) => [node.name, node.text, node.value])).toEqual([
    ['Note', '', 'New text'],
    ['Comment', '', ''],
  ]);
});

it('reads no fallback text a canvas, video, or audio never paints', async () => {
  const nodes = await observe(`
    <video controls>Your browser does not support the video tag.</video>
    <audio controls>No audio support.</audio>
    <canvas>Canvas is not supported.</canvas>
    <p>Ready</p>
  `);
  expect(lines(nodes)).toEqual(['Ready']);
});

it('reads the masks that -webkit-text-security paints in text and names, not the characters it hides', async () => {
  const nodes = await observe('<p>Member <span data-testid="m" style="-webkit-text-security: disc">AB123456</span></p>');
  expect(lines(nodes)).toEqual(['Member ••••••••', '••••••••']);
  const mask = 'style="-webkit-text-security: disc; text-transform: uppercase"';
  expect(lines(await observe(`<p ${mask}>a<!-- --> <!-- -->b</p><p ${mask}>straße</p>`))).toEqual(['•••', '•••••••']);
  const named = await observe('<table><tr><td style="-webkit-text-security: disc">AB1234</td></tr></table><button>Reveal <span style="-webkit-text-security: disc">EF9012</span></button>');
  expect(lines(named).filter((line) => line.includes('"'))).toEqual(['row "••••••"', 'cell "••••••" ••••••', 'button "Reveal ••••••" Reveal ••••••']);
});

it('lists each MathML formula as one node with its text, including the clipped copy a KaTeX formula reads', async () => {
  const clipped = 'position:absolute;clip:rect(1px,1px,1px,1px);width:1px;height:1px;overflow:hidden';
  const nodes = await observe(`
    <p>Total due: <math><mi>x</mi><mo>=</mo><mn>42</mn></math></p>
    <p>Rate: <span><span style="${clipped}"><math><mn>77</mn></math></span><span aria-hidden="true">77</span></span></p>
  `);
  expect(lines(nodes)).toEqual(['Total due:', 'x = 42', 'Rate:', '77']);
});
