import { randomInt } from 'node:crypto';
import { constant, type PageRenderer } from './page.ts';

const UNANCHORED_PAGE = `<!doctype html>
<html>
<head><title>Unanchored</title></head>
<body style="margin:0">
  <output id="picked" role="status" aria-label="Picked">none</output>
  <div>
    <div><span>Row one</span> <button onclick="pick('1')">Zarezerwuj</button></div>
    <div><span>Row two</span> <button onclick="pick('2')">Zarezerwuj</button></div>
    <div><span>Row three</span> <button onclick="pick('3')">Zarezerwuj</button></div>
  </div>
  <script>
    function pick(row) {
      document.getElementById('picked').textContent = row;
    }
    setTimeout(() => {
      const widget = document.createElement('div');
      widget.textContent = 'Chat with us';
      document.body.prepend(widget);
    }, 150);
  </script>
</body>
</html>`;

function renderRepeats(reverse: boolean, widget: boolean): string {
  const offers = reverse ? ['C', 'B', 'A'] : ['A', 'B', 'C'];
  const rows = offers
    .map(
      (offer) =>
        `    <li><span>Offer ${offer}</span> <button name="reserve-${offer.toLowerCase()}" ` +
        `onclick="pick('${offer}')">Reserve now</button></li>`,
    )
    .join('\n');
  return `<!doctype html>
<html>
<head><title>Repeats</title></head>
<body style="margin:0">
  <output id="picked" role="status" aria-label="Picked">none</output>
  <ul style="list-style:none;padding:0">
${rows}
  </ul>
  <script>
    function pick(offer) {
      document.getElementById('picked').textContent = offer;
    }
${widget ? `    setTimeout(() => {
      const widget = document.createElement('div');
      widget.textContent = 'Chat with us';
      document.body.prepend(widget);
    }, 150);` : ''}
  </script>
</body>
</html>`;
}

function renderOneTimeCode(code: string, marked = true, parts = 6, lengthHint = false): string {
  const purpose = marked ? ' autocomplete="one-time-code"' : '';
  const label = parts === 6 ? 'Digit' : 'Part';
  const boxes = Array.from({ length: parts }, (_, index) => index + 1)
    .map((n) => `<input aria-label="${label} ${String(n)}" inputmode="numeric" maxlength="${String(6 / parts)}"${purpose} oninput="check()" />`)
    .join('\n    ');
  return `<!doctype html>
<html>
<head><title>Confirm</title></head>
<body>
  <p>Your code is ${code}</p>
${lengthHint ? '  <p>Enter the 6-digit code</p>\n' : ''}  <div role="group" aria-label="Code">
    ${boxes}
  </div>
  <output role="status" aria-label="Verdict">waiting</output>
  <script>
    function check() {
      const typed = [...document.querySelectorAll('input')].map((input) => input.value).join('');
      if (typed.length < 6) return;
      document.querySelector('output').textContent = typed === '${code}' ? 'Code verified' : 'Incorrect code';
    }
  </script>
</body>
</html>`;
}

function renderTwinsForm(variant: string | null): string {
  const moved = variant === 'b';
  const nickname = '    <input placeholder="Nickname" />';
  const motto = '    <input placeholder="Motto" />';
  const rows = ['one', 'two', 'three']
    .map((row, index) => `    <div><span>Row ${row}</span> <button onclick="pick(${String(index + 1)})">Add</button></div>`)
    .join('\n');
  return `<!doctype html>
<html>
<head><title>Twins form</title></head>
<body>
${moved ? '  <div role="note">Announcement: scheduled maintenance tonight</div>\n' : ''}  <h1>Twins form</h1>
  <div>
${moved ? `${motto}\n${nickname}` : `${nickname}\n${motto}`}
  </div>
  <fieldset>
    <legend>Codenames</legend>
    <div class="anon"><input /></div>
    <div class="anon"><input /></div>
  </fieldset>
${rows}
  <button onclick="summarize()">Submit</button>
  <output id="picked" role="status" aria-label="Picked">none</output>
  <output id="summary" role="status" aria-label="Summary">empty</output>
  <script>
    function pick(row) {
      document.getElementById('picked').textContent = String(row);
    }
    function summarize() {
      const value = (selector) => document.querySelector(selector).value;
      const anon = [...document.querySelectorAll('.anon input')].map((input) => input.value);
      document.getElementById('summary').textContent =
        'nickname=' + value('[placeholder="Nickname"]') + ' motto=' + value('[placeholder="Motto"]') +
        ' first=' + anon[0] + ' second=' + anon[1] + ' picked=' + document.getElementById('picked').textContent;
    }
  </script>
</body>
</html>`;
}

export const FORM_PAGES: Record<string, PageRenderer> = {
  '/profile': constant(`<!doctype html>
<html>
<head><title>Profile</title></head>
<body>
  <label>Display name <input id="profile-name" value="Ada" /></label>
  <button onclick="save()">Save</button>
  <p id="profile-status" role="status" aria-label="Profile status"></p>
  <script>
    async function save() {
      console.info('saving the profile');
      const response = await fetch('/api/profile', { method: 'POST', body: document.getElementById('profile-name').value });
      if (!response.ok) console.error('profile save failed with status ' + response.status);
      document.getElementById('profile-status').textContent = 'Saved';
    }
  </script>
</body>
</html>`),
  '/test-lines': constant(`<!doctype html>
<html>
<head><title>Test lines</title></head>
<body>
  <h1>Test lines</h1>
  <form onsubmit="event.preventDefault(); summarize()">
    <label for="tl-user">Username</label>
    <input id="tl-user" autocomplete="username" />
    <label for="tl-password">Password</label>
    <input id="tl-password" type="password" autocomplete="current-password" />
    <label for="tl-note">Note</label>
    <input id="tl-note" value="abc" />
    <label for="tl-plan">Plan</label>
    <select id="tl-plan"><option>Free</option><option>Pro</option></select>
    <label><input id="tl-terms" type="checkbox" /> Accept terms</label>
    <button type="submit">Sign in</button>
  </form>
  <ul>
    <li><span>Offer A</span> <button onclick="state.offer = 'A'">Reserve</button></li>
    <li><span>Offer B</span> <button onclick="state.offer = 'B'">Reserve</button></li>
  </ul>
  <tl-keep></tl-keep>
  <div><button onclick="state.kept = 'light'">Keep</button></div>
  <div><span>Row one</span> <button onclick="state.picked = 1">Pick</button></div>
  <div><span>Row two</span> <button onclick="state.picked = 2">Pick</button></div>
  <button data-testid="star" onclick="state.starred = true"><svg aria-hidden="true" width="16" height="16"><circle cx="8" cy="8" r="6"></circle></svg></button>
  <output id="tl-summary" role="status" aria-label="Summary">empty</output>
  <script>
    const state = { offer: 'none', kept: 'none', picked: 0, starred: false };
    customElements.define('tl-keep', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<div><button>Keep</button></div>';
        root.querySelector('button').addEventListener('click', () => { state.kept = 'shadow'; });
      }
    });
    function summarize() {
      const field = (id) => document.getElementById(id);
      field('tl-summary').textContent = [
        'user=' + field('tl-user').value,
        'password=' + (field('tl-password').value === '' ? 'empty' : 'set'),
        'note=' + field('tl-note').value,
        'plan=' + field('tl-plan').value,
        'terms=' + field('tl-terms').checked,
        'offer=' + state.offer,
        'kept=' + state.kept,
        'picked=' + state.picked,
        'starred=' + state.starred,
      ].join(' ');
    }
  </script>
</body>
</html>`),
  '/clear-field': constant(`<!doctype html>
<html>
<head><title>Clear field</title></head>
<body>
  <h1>Clear field</h1>
  <input placeholder="Draft" oninput="document.getElementById('state').textContent = this.value === '' ? 'cleared' : 'typed'" />
  <output id="state" role="status" aria-label="Draft state">untouched</output>
</body>
</html>`),
  '/rows': constant(`<!doctype html>
<html>
<head><title>Rows</title></head>
<body>
  <output id="picked" role="status" aria-label="Picked">none</output>
  <div id="rows"></div>
  <script>
    const host = document.getElementById('rows');
    for (const hotel of ['Alpha', 'Beta', 'Gamma']) {
      const row = document.createElement('div');
      const label = document.createElement('span');
      label.textContent = hotel;
      const button = document.createElement('button');
      button.textContent = 'Kup teraz';
      button.setAttribute('data-testid', 'buy');
      button.addEventListener('click', () => {
        document.getElementById('picked').textContent = hotel;
      });
      row.append(label, button);
      host.append(row);
    }
  </script>
</body>
</html>`),
  '/unnamed': constant(`<!doctype html>
<html>
<head><title>Unnamed</title></head>
<body>
  <output id="state" role="status" aria-label="State">idle</output>
  <!-- A separate signal: the pointer drag ends with a click on the drop zone,
       so a shared output would report the tap and hide the drop. -->
  <output id="drops" role="status" aria-label="Drops">none</output>
  <table>
    <tr><td>Nickname:</td><td><input id="nickname" name="nickname" type="text" /></td></tr>
    <tr><td>Plan choice:</td><td>
      <select id="tier" name="tier" onchange="document.getElementById('state').textContent = this.value">
        <option value="free">Free tier</option>
        <option value="pro">Pro tier</option>
      </select>
    </td></tr>
    <tr><td>Pre-checked:</td><td><input id="flag" name="flag" type="checkbox" checked /></td></tr>
  </table>
  <div id="zone" style="width:200px;height:40px;border:1px solid #333"
       onclick="document.getElementById('state').textContent = 'zone tapped'"></div>
  <div id="spacer" style="width:200px;height:40px"></div>
  <img id="ticket" data-testid="ticket" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAIBRAA7"
       width="80" height="30" draggable="true"
       ondragstart="event.dataTransfer.setData('text', 'ticket')" />
  <img id="badge" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAIBRAA7"
       width="80" height="30" draggable="true"
       onclick="document.getElementById('state').textContent = 'badge tapped'"
       ondragstart="event.dataTransfer.setData('text', 'badge')" />
  <script>
    const zone = document.getElementById('zone');
    zone.addEventListener('dragover', (event) => event.preventDefault());
    zone.addEventListener('drop', (event) => {
      event.preventDefault();
      zone.appendChild(document.getElementById(event.dataTransfer.getData('text')));
      document.getElementById('drops').textContent = 'dropped';
    });
  </script>
</body>
</html>`),
  '/row-fields': constant(`<!doctype html>
<html>
<head><title>Row fields</title></head>
<body>
  <output id="filled" role="status" aria-label="Filled">nothing yet</output>
  <table>
    <tr><td>Row one</td><td><input type="text" oninput="render()" /></td></tr>
    <tr><td>Row two</td><td><input type="text" oninput="render()" /></td></tr>
  </table>
  <script>
    function render() {
      const values = [...document.querySelectorAll('input')].map((input) => input.value);
      document.getElementById('filled').textContent = values.every((value) => value !== '') ? values.join('+') : 'nothing yet';
    }
  </script>
</body>
</html>`),
  '/echo': constant(`<!doctype html>
<html>
<head><title>Echo</title></head>
<body>
  <label>Token <input id="token" type="text" oninput="render()" /></label>
  <label>Note <textarea id="note" oninput="render()"></textarea></label>
  <p data-testid="plain">nothing yet</p>
  <p data-testid="upper" style="text-transform: uppercase">nothing yet</p>
  <p data-testid="lower" style="text-transform: lowercase">nothing yet</p>
  <pre data-testid="note-echo">nothing yet</pre>
  <script>
    function render() {
      const token = document.getElementById('token').value;
      for (const id of ['plain', 'upper', 'lower']) {
        document.querySelector('[data-testid="' + id + '"]').textContent = token;
      }
      document.querySelector('[data-testid="note-echo"]').textContent = document.getElementById('note').value;
    }
  </script>
</body>
</html>`),
  '/one-time-code': () => renderOneTimeCode(String(randomInt(1_000_000)).padStart(6, '0')),
  '/one-time-code-plain': (_state, url) => {
    const fixed = url.searchParams.get('code');
    const code = fixed !== null && /^\d{6}$/.test(fixed) ? fixed : String(randomInt(1_000_000)).padStart(6, '0');
    return renderOneTimeCode(code, false, url.searchParams.get('parts') === '2' ? 2 : 6, url.searchParams.get('label') === '1');
  },
  '/unanchored': constant(UNANCHORED_PAGE),
  '/repeats': (_state, url) =>
    renderRepeats(url.searchParams.get('reverse') === '1' || url.searchParams.get('variant') === 'b', url.searchParams.get('still') !== '1'),
  '/twins-form': (_state, url) => renderTwinsForm(url.searchParams.get('variant')),
};
