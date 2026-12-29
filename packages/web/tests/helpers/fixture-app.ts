import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const HOME = `<!doctype html>
<html>
<head><title>Fixture Home</title></head>
<body>
<h1>Home</h1>
<input id="readonly" readonly>
<div id="class-card" class="card active" data-extra="node-only">Card</div>
</body>
</html>`;

const FORM = `<!doctype html>
<html>
<head><title>Fixture Form</title></head>
<body>
<h1>Form</h1>
<label>First <input name="first" value="alpha"></label>
<label>Second <input name="second" value="beta"></label>
<label>Third <input name="third" value="alpha"></label>
</body>
</html>`;

const VALUES = `<!doctype html>
<html>
<head><title>Fixture Values</title></head>
<body>
<h1>Values</h1>
<label>First <input name="first" value="shared"></label>
<label>Second <input name="second" value="shared"></label>
<label>Third <textarea name="third">shared</textarea></label>
<label>Other <input name="other" value="different"></label>
</body>
</html>`;

const LOGIN = `<!doctype html>
<html>
<head><title>Fixture Login</title></head>
<body style="margin:0;background:#fff">
<h1>Login</h1>
<label>User <input name="user" value="ada" style="width:200px;height:40px;background:#fff;border:1px solid #fff"></label>
<label>Password <input type="password" name="password" style="width:200px;height:40px;background:#fff;border:1px solid #fff"></label>
</body>
</html>`;

const CLOSED_FORM = `<!doctype html>
<html>
<head><title>Fixture Closed Form</title></head>
<body>
<h1>Access</h1>
<button type="button" data-testid="twin-light">Twin</button>
<x-access></x-access>
<x-side></x-side>
<p id="status">locked</p>
<script>
  const root = document.querySelector('x-access').attachShadow({ mode: 'closed' });
  root.innerHTML = [
    '<p data-testid="hint">Access code hint: SHADOW-42</p>',
    '<p hidden data-testid="hint-ghost">Access code hint: SHADOW-42</p>',
    '<input placeholder="Access code" data-testid="code">',
    '<label>Nickname <input name="nickname" value="ada"></label>',
    '<span id="pin-label">PIN</span><input aria-labelledby="pin-label" data-testid="pin">',
    '<button type="button" data-testid="submit">Submit</button>',
    '<button type="button" hidden data-testid="submit-ghost">Submit</button>',
    '<button type="button" data-testid="twin-a">Twin</button>',
    '<button type="button" data-testid="twin-b">Twin</button>',
    '<section aria-label="Advanced"><x-inner></x-inner></section>',
  ].join('');
  const submit = () => {
    const code = root.querySelector('input').value;
    document.getElementById('status').textContent = code === 'SHADOW-42' ? 'granted' : 'denied';
  };
  root.querySelector('[data-testid="submit"]').addEventListener('click', submit);
  root.querySelector('input').addEventListener('keydown', (event) => { if (event.key === 'Enter') submit(); });
  const inner = root.querySelector('x-inner').attachShadow({ mode: 'open' });
  inner.innerHTML = '<button type="button">Open inside closed</button><span id="tone-label">Tone</span><input aria-labelledby="tone-label" data-testid="tone"><x-deep></x-deep>';
  const deep = inner.querySelector('x-deep').attachShadow({ mode: 'closed' });
  deep.innerHTML = '<button type="button">Closed inside open</button>';
  const side = document.querySelector('x-side').attachShadow({ mode: 'open' });
  side.innerHTML = '<x-side-closed></x-side-closed>';
  const sideClosed = side.querySelector('x-side-closed').attachShadow({ mode: 'closed' });
  sideClosed.innerHTML = '<button type="button">Sidecar</button>';
</script>
</body>
</html>`;

const CONTENTS = `<!doctype html>
<html>
<head><title>Fixture Contents</title></head>
<body>
<h1>Checkout</h1>
<form id="checkout" style="display:contents">
  <label>Email <input name="email"></label>
  <label>First name <input name="first"></label>
</form>
</body>
</html>`;

const CLOSED_LOGIN = `<!doctype html>
<html>
<head><title>Fixture Closed Login</title></head>
<body style="margin:0;background:#fff">
<h1>Login</h1>
<label>User <input name="user" value="ada" style="width:200px;height:40px;background:#fff;border:1px solid #fff"></label>
<x-auth></x-auth>
<script>
  const root = document.querySelector('x-auth').attachShadow({ mode: 'closed' });
  root.innerHTML = '<label>Password <input type="password" name="password" style="width:200px;height:40px;background:#fff;border:1px solid #fff"></label>';
</script>
</body>
</html>`;

const STATE = `<!doctype html>
<html>
<head><title>Fixture State</title></head>
<body>
<h1 id="token">none</h1>
<script>
  const params = new URLSearchParams(location.search);
  if (params.has('set')) localStorage.setItem('token', params.get('set'));
  document.getElementById('token').textContent = localStorage.getItem('token') ?? 'none';
</script>
</body>
</html>`;

const TWINS = `<!doctype html>
<html>
<head><title>Fixture Twins</title></head>
<body>
<h1>Twins</h1>
<section id="stale" style="display:none">
  <p>No memories yet</p>
  <input aria-label="Memory search" placeholder="Search memory..." value="alpha">
  <span data-testid="memory-empty">empty</span>
  <button>Save</button>
</section>
<section id="live">
  <p>No memories yet</p>
  <input aria-label="Memory search" placeholder="Search memory..." value="alpha">
  <span data-testid="memory-empty">empty</span>
  <button>Save</button>
</section>
<p style="visibility:hidden">Decorative twin</p>
<p aria-hidden="true">Decorative spinner</p>
<div id="contents-twin" style="display:contents;visibility:hidden">Contents twin</div>
<label for="required-name">Display name<span aria-hidden="true">*</span></label>
<input id="required-name">
<label for="infix-name">Team <span aria-hidden="true">&bull;</span> name</label>
<input id="infix-name">
<label for="mixed-name">Mixed<span style="display:none">secret</span><span aria-hidden="true">*</span></label>
<input id="mixed-name">
<label for="overridden">Visible label</label>
<input id="overridden" aria-label="Override">
<label for="two-labels">First label</label>
<label for="two-labels">Second label</label>
<input id="two-labels">
<label for="labeled-button">Run the check</label>
<button id="labeled-button">Go</button>
<label for="score">Score</label>
<meter id="score" value="0.5"></meter>
<button id="insert-field" onclick="const l=document.createElement('label');l.textContent='Inserted';const i=document.createElement('input');i.id='inserted';l.htmlFor='inserted';document.body.prepend(i);document.body.prepend(l);">Insert a field</button>
<p>Decorative twin</p>
<p id="contents-shown">Contents twin</p>
<div data-testid="memory-panel" style="visibility:hidden"><span style="visibility:visible">Open</span></div>
<div data-testid="memory-panel"><span>Open</span></div>
</body>
</html>`;

function headersPage(value: string | undefined): string {
  return `<!doctype html>
<html>
<head><title>Fixture Headers</title></head>
<body>
<h1>${value ?? 'none'}</h1>
</body>
</html>`;
}

const PROTECTED = `<!doctype html>
<html>
<head><title>Fixture Protected</title></head>
<body>
<h1>Protected</h1>
</body>
</html>`;

const UNAUTHORIZED = `<!doctype html>
<html>
<head><title>Fixture Unauthorized</title></head>
<body>
<h1>Unauthorized</h1>
</body>
</html>`;

export const PROTECTED_CREDENTIAL = { username: 'ada', password: 'secret' } as const;
const PROTECTED_AUTHORIZATION = `Basic ${Buffer.from(
  `${PROTECTED_CREDENTIAL.username}:${PROTECTED_CREDENTIAL.password}`,
).toString('base64')}`;

const POINTER = `<!doctype html>
<html>
<head><title>Fixture Pointer</title></head>
<body style="margin:0">
<h2>Pointer</h2>
<button id="toggle" aria-pressed="false" onclick="this.setAttribute('aria-pressed', this.getAttribute('aria-pressed') === 'true' ? 'false' : 'true')">Mute</button>
<div id="menu-target" oncontextmenu="event.preventDefault(); this.textContent = 'context menu'">Right click me</div>
<div id="pad" style="position:absolute;left:100px;top:300px;width:400px;height:300px;background:#eee"></div>
<pre id="log"></pre>
<script>
  const log = document.getElementById('log');
  const pad = document.getElementById('pad');
  for (const type of ['click', 'dblclick', 'contextmenu', 'mousedown', 'mouseup', 'wheel']) {
    pad.addEventListener(type, (event) => {
      if (type === 'contextmenu') event.preventDefault();
      log.textContent += type + ':' + event.clientX + ',' + event.clientY + (type === 'wheel' ? ':' + event.deltaY : '') + String.fromCharCode(10);
    });
  }
</script>
</body>
</html>`;

const CLOSED_ORDER = `<!doctype html>
<html>
<head><title>Fixture Closed Order</title></head>
<body>
<h1>Order</h1>
<x-widget></x-widget>
<button type="button">Beta</button>
<script>
  const root = document.querySelector('x-widget').attachShadow({ mode: 'closed' });
  root.innerHTML = '<button type="button">Alpha</button>';
</script>
</body>
</html>`;

const ROWS = `<!doctype html>
<html>
<head><title>Fixture Rows</title></head>
<body>
<h1>Rows</h1>
<ul>
  <li data-testid="row-last-name"><label>Last Name <input name="last"></label><button type="button" onclick="this.parentElement.remove()">Remove</button></li>
  <li data-testid="row-name"><label for="name">Name<span aria-hidden="true">*</span></label><input id="name"><button type="button" onclick="this.parentElement.remove()">Remove</button></li>
  <li data-testid="row-quoted"><label>Say "hi" >> now <input name="quoted"></label><button type="button" onclick="this.parentElement.remove()">Remove</button></li>
  <li data-testid="row-name-hidden"><label for="name-hidden">Name</label><input id="name-hidden" hidden><button type="button" onclick="this.parentElement.remove()">Remove</button></li>
</ul>
</body>
</html>`;

const PLACEHOLDERS = `<!doctype html>
<html>
<head><title>Fixture Placeholders</title></head>
<body>
<h1>Placeholders</h1>
<input data-testid="doubled" placeholder="Search  products">
<input data-testid="lower" placeholder="search products">
<input data-testid="search" placeholder="Search">
<input data-testid="trailing" placeholder="Email ">
<textarea data-testid="broken" placeholder="Line one
Line two"></textarea>
<input data-testid="quoted" placeholder="Say &quot;hi&quot; &gt;&gt; now">
<input data-testid="special" placeholder="a/b (c) [d]*">
<input data-testid="backslashes" placeholder="a\\\\&quot;b &#39;c\\\\&#39; d\\\\&#96;">
<input data-testid="one-backslash" placeholder="a\\&quot;b &#39;c\\&#39; d\\&#96;">
<input data-testid="adjacent-double" placeholder="Example: {&quot;name&quot;:&quot;&quot;}">
<input data-testid="adjacent-single" placeholder="e.g. 5&#39; 10&#39;&#39;">
<input data-testid="sharp-s" placeholder="PLZ / STRAẞE">
<input data-testid="kelvin" placeholder="Scale &#x212A;">
<input data-testid="deseret" placeholder="&#x10400;">
<input data-testid="empty" placeholder="">
<input data-testid="spaces" placeholder="   ">
<input data-testid="long-spaces-x" placeholder="${' '.repeat(30_000)}x">
</body>
</html>`;

const MEDIA = `<!doctype html>
<html>
<head>
<title>Fixture Media</title>
<style>
  p { color: rgb(0, 0, 0); transition-property: opacity; transition-duration: 0.3s; }
  @media (prefers-color-scheme: dark) { p { color: rgb(255, 255, 255); } }
  @media (prefers-reduced-motion: reduce) { p { transition-duration: 0s; } }
</style>
<script>
  window.atLoad = { dark: matchMedia('(prefers-color-scheme: dark)').matches, reduce: matchMedia('(prefers-reduced-motion: reduce)').matches };
</script>
</head>
<body><p>media</p></body>
</html>`;

const CLOCK = `<!doctype html>
<html>
<head><title>Fixture Clock</title></head>
<body style="margin:0">
<output id="loaded"></output>
<output id="timer">waiting</output>
<div style="height:3000px"></div>
<p id="footer">Footer</p>
<script>
document.getElementById('loaded').textContent = new Date().toISOString();
setTimeout(() => { document.getElementById('timer').textContent = 'fired'; }, 1000);
</script>
</body>
</html>`;

const CARET = `<!doctype html>
<html>
<head><title>Fixture Caret</title></head>
<body style="margin:0;background:#fff">
<input id="plain" value="plain" style="width:120px;height:20px">
<textarea id="notes" style="width:120px;height:40px">notes</textarea>
<input id="secret" type="password" value="secret" style="width:120px;height:20px">
<div id="editor" contenteditable="true" style="width:120px">editor</div>
<div id="outer" contenteditable="true" style="width:120px">outer <span id="leaf" contenteditable="true" style="caret-color:rgb(255,0,0)">leaf</span></div>
<x-caret id="caret-host"></x-caret>
<iframe id="framed-page" srcdoc='<input id="framed" value="framed" style="width:120px;height:20px;background:#fff">'></iframe>
<script>
  const root = document.getElementById('caret-host').attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>input { caret-color: rgb(255, 0, 0); }</style><input id="shadowed" value="shadow"><x-inner id="inner-host"></x-inner>';
  root.getElementById('inner-host').attachShadow({ mode: 'open' }).innerHTML = '<input id="nested" value="nested">';
</script>
</body>
</html>`;

const CARET_CSP = `<!doctype html>
<html>
<head><title>Fixture Caret CSP</title><meta http-equiv="Content-Security-Policy" content="style-src 'none'"></head>
<body><input id="plain" value="csp"></body>
</html>`;

const PWA = `<!doctype html>
<html>
<head><title>Fixture PWA</title></head>
<body>
<h1>PWA</h1>
<script>
  window.controlled = navigator.serviceWorker.register('/pwa-sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => navigator.serviceWorker.controller ?? new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    }))
    .then(() => true);
</script>
</body>
</html>`;

const PWA_WORKER = `
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open('pwa').then((cache) => cache.add('/pwa')).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request).catch(() =>
    caches.match(event.request).then((cached) => cached ?? Response.error())));
});
`;
const CONSOLE = `<!doctype html>
<html>
<head><title>Fixture Console</title></head>
<body><script>
console.log('ready');
console.info('note');
console.warn('slow');
console.error('broken', 42);
console.debug('details');
console.assert(false, 'checked');
console.table(['row']);
console.log('   ');
</script></body>
</html>`;

const PAGE_ERRORS = `<!doctype html>
<html>
<head><title>Fixture Page Errors</title></head>
<body><script>
  Promise.reject(new Error('rejected'));
  setTimeout(() => { throw new TypeError('thrown'); });
</script></body>
</html>`;

const THROWN_VALUES = `<!doctype html>
<html>
<head><title>Fixture Thrown Values</title></head>
<body><script>
  Promise.reject('plain');
  Promise.reject('Request failed: 500');
  setTimeout(() => { throw 7; });
  setTimeout(() => { throw 'token:hunter2'; });
  setTimeout(() => { throw ':ready'; });
  setTimeout(() => { throw 'UI:'; });
</script></body>
</html>`;

const THROWN_BURST = `<!doctype html>
<html>
<head><title>Fixture Thrown Burst</title></head>
<body><script>
  for (let index = 0; index <= 100; index += 1) setTimeout(() => { throw 'burst:' + index; });
</script></body>
</html>`;

const WORKER_THROWS = `<!doctype html>
<html>
<head><title>Fixture Worker Throws</title></head>
<body><script>
  const source = "setTimeout(() => { throw 'plain'; }); Promise.reject({ status: 500 });";
  new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
</script></body>
</html>`;

const NESTED_CONSOLE = `<!doctype html>
<html>
<head><title>Fixture Nested Console</title></head>
<body>
<iframe srcdoc="<script>console.log('from frame'); setTimeout(() => { throw new Error('frame error'); });</script>"></iframe>
<script>
  new Worker(URL.createObjectURL(new Blob(["console.log('from worker'); setTimeout(() => { throw new Error('worker error'); });"], { type: 'text/javascript' })));
</script>
</body>
</html>`;

const CONSOLE_TICKS = `<!doctype html>
<html>
<head><title>Fixture Console Ticks</title></head>
<body><script>
  setInterval(() => {
    console.log('still open');
    throw new Error('still open');
  });
</script></body>
</html>`;

const PAGES: Readonly<Record<string, string>> = {
  '/': HOME,
  '/console': CONSOLE,
  '/page-errors': PAGE_ERRORS,
  '/thrown-values': THROWN_VALUES,
  '/thrown-burst': THROWN_BURST,
  '/worker-throws': WORKER_THROWS,
  '/nested-console': NESTED_CONSOLE,
  '/console-ticks': CONSOLE_TICKS,
  '/pointer': POINTER,
  '/closed-form': CLOSED_FORM,
  '/closed-order': CLOSED_ORDER,
  '/contents': CONTENTS,
  '/caret': CARET,
  '/caret-csp': CARET_CSP,
  '/closed-login': CLOSED_LOGIN,
  '/form': FORM,
  '/values': VALUES,
  '/login': LOGIN,
  '/state': STATE,
  '/twins': TWINS,
  '/rows': ROWS,
  '/placeholders': PLACEHOLDERS,
  '/media': MEDIA,
  '/pwa': PWA,
  '/clock': CLOCK,
};

const SLOW_RESPONSE_MS = 5_000;

const LATE_FONT_MS = 1_000;

export interface FixtureApp {
  readonly url: string;
  readonly redirects: Map<string, string>;
  close(): Promise<void>;
}

export function startFixtureApp(): Promise<FixtureApp> {
  const redirects = new Map<string, string>();
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.test');
    if (url.pathname === '/slow') {
      const timer = setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(HOME);
      }, SLOW_RESPONSE_MS);
      request.on('close', () => clearTimeout(timer));
      return;
    }
    if (url.pathname === '/late-font') {
      const timer = setTimeout(() => {
        response.writeHead(200, { 'content-type': 'font/ttf', 'cache-control': 'no-store' });
        response.end();
      }, Number(url.searchParams.get('ms') ?? LATE_FONT_MS));
      request.on('close', () => clearTimeout(timer));
      return;
    }
    if (url.pathname === '/sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      response.end("self.addEventListener('fetch', () => {});");
      return;
    }
    if (url.pathname === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const timer = setInterval(() => { response.write('data: tick\n\n'); }, 50);
      request.on('close', () => clearInterval(timer));
      return;
    }
    if (url.pathname === '/fresh') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'max-age=3600' });
      response.end('fresh');
      return;
    }
    if (url.pathname === '/pwa-sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      response.end(PWA_WORKER);
      return;
    }
    const redirect = redirects.get(url.pathname);
    if (redirect !== undefined) {
      response.writeHead(302, { location: redirect, 'access-control-allow-origin': '*' });
      response.end();
      return;
    }
    if (url.pathname === '/headers') {
      const value = request.headers[url.searchParams.get('name') ?? 'x-fixture-header'];
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' });
      response.end(headersPage(Array.isArray(value) ? value.join(',') : value));
      return;
    }
    if (url.pathname === '/protected') {
      if (request.headers.authorization === PROTECTED_AUTHORIZATION) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-fixture-cookie': request.headers.cookie ?? '' });
        response.end(PROTECTED);
        return;
      }
      response.writeHead(401, {
        'content-type': 'text/html; charset=utf-8',
        'www-authenticate': 'Basic realm="fixture"',
        'set-cookie': 'affinity=blue; Path=/; HttpOnly',
      });
      response.end(UNAUTHORIZED);
      return;
    }
    const page = PAGES[url.pathname];
    if (page !== undefined) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(page);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${String(port)}`,
        redirects,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
