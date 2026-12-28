import { once } from 'node:events';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { EngineError, type EngineCall, type LocatorExpression, type SemanticNode } from '@e2e-dev/core/engine';
import { dispatchTypeText as typeText, performAtPoint, performOnNode } from '../../src/chromium/actions.ts';
import { captureScreenshot } from '../../src/chromium/capture.ts';
import { HeldInput } from '../../src/chromium/cdp/input.ts';
import { classifyCdpActionError } from '../../src/chromium/errors.ts';
import { launchChromium, type LaunchedChromium } from '../../src/chromium/launch.ts';
import { locate } from '../../src/chromium/locate.ts';
import { CdpPage, type CdpDialog } from '../../src/chromium/page.ts';
import { CdpRefRegistry, measureCdpViewportIntersection as measureViewportIntersection, observePage, ROOT_NODE_ID, walkFrames, type ReadSettings } from '../../src/chromium/read.ts';
import { frameNode, selectorNode } from '../helpers/locators.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';

const MAIN = `<!doctype html><html><head><title>Chromium page</title></head><body>
<h1>Orders</h1>
<button id="inc" onclick="this.dataset.count = String(Number(this.dataset.count || 0) + 1)">Increment</button>
<label>Name <input id="name"></label>
<label>Password <input id="secret" type="password" value="hunter2"></label>
<label><input id="agree" type="checkbox"> Agree</label>
<select id="size"><option>Small</option><option>Large</option><option value="air">Next&nbsp;day</option><option value="later">Next day</option></select>
<input id="upload" type="file">
<input id="hidden-upload" type="file" style="display:none"><button id="pick" onclick="document.querySelector('#hidden-upload').click()">Pick file</button>
<div id="src" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','x')" style="width:60px;height:30px;background:#ccc">Drag me</div>
<div id="dst" ondragover="event.preventDefault()" ondrop="this.dataset.dropped='yes'" style="width:60px;height:30px;background:#eee">Drop here</div>
<div id="list" style="height:60px;overflow:auto"><div style="height:600px">Long list</div></div>
<div style="height:2000px">Tall</div>
<iframe id="local" srcdoc="<button onclick=&quot;this.textContent='Clicked'&quot;>Inner</button>" style="width:200px;height:60px"></iframe>
<iframe id="remote" src="REMOTE" style="width:300px;height:80px"></iframe>
</body></html>`;

const REMOTE = `<!doctype html><html><body><label>Remote <input id="r"></label><button onclick="this.textContent='Remote done'">Remote go</button></body></html>`;

const LIBRARY_PAGE = '<label>Note <input id="note"></label><input type="password" value="hunter2"><button onclick="this.textContent = \'Saved\'">Save</button></body>';

const LIBRARIES: Readonly<Record<string, string>> = {
  '/prototype-1.7.3': `
    function $A(iterable) { if (!iterable) return []; if (iterable.toArray) return iterable.toArray(); const out = []; for (let i = 0; i < (iterable.length || 0); i++) out[i] = iterable[i]; return out; }
    Array.from = $A;
    Object.assign(Array.prototype, {
      toArray() { return this.slice(0); },
      entries() { return this.slice(0); },
      find(match) { for (let i = 0; i < this.length; i++) if (match(this[i], i)) return this[i]; },
      reduce() { return this.length > 1 ? this : this[0]; },
      toJSON() { return '[' + this.map((item) => Object.toJSON(item)).join(', ') + ']'; },
    });
    Object.toJSON = (value) => JSON.stringify(String(value));
    String.prototype.toJSON = function () { return '"' + this + '"'; };
    document.getElementsByClassName = () => [];
    const NativeElement = window.Element;
    window.Element = function (tagName) { return document.createElement(tagName); };
    Object.assign(window.Element, NativeElement);
    Object.assign(HTMLElement.prototype, {
      remove() { this.parentNode.removeChild(this); return this; },
      setStyle() { return this; },
      select(css) { return $A(this.querySelectorAll(css)); },
      visible() { return this.style.display !== 'none'; },
    });`,
  '/mootools': `
    Array.from = (item) => item == null ? [] : Array.isArray(item) ? item : [item];
    Array.prototype.erase = function (item) { for (let i = this.length; i--;) if (this[i] === item) this.splice(i, 1); return this; };
    Array.prototype.append = function (items) { this.push.apply(this, items); return this; };
    Function.prototype.bind = function (that, args) { const self = this; return function () { return self.apply(that, args || arguments); }; };
    window.Element = window.Document = window.Event = function (tag) { return typeof tag === 'string' ? document.createElement(tag) : tag; };
    window.Element.prototype = HTMLElement.prototype;
    Object.assign(HTMLElement.prototype, {
      get(name) { return this.getAttribute(name); },
      set(name, value) { this.setAttribute(name, value); return this; },
      contains() { return false; },
      getComputedStyle() { return null; },
      match() { return true; },
    });`,
};

const SLOW_BACKDROP = '<div style="position:absolute;z-index:-1;inset:0;filter:blur(40px);background:conic-gradient(red,blue)"></div>'.repeat(40);

const PAGES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(LIBRARIES).map(([pathname, script]) => [pathname, `<!doctype html><body><script>${script}</script>${LIBRARY_PAGE}`])),
  '/closed-button': `<!doctype html><body><div id="host"></div><script>
    document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML = '<button>Pay</button>';
  </script></body>`,
  '/slides-in': `<!doctype html><body><button id="apply" style="position:fixed;left:0;top:100px;width:100px;height:40px" onclick="globalThis.appliedAt = this.getBoundingClientRect().left">Apply</button><script>
    globalThis.slide = () => {
      const started = performance.now();
      const step = () => {
        const progress = Math.min(1, (performance.now() - started) / 600);
        document.querySelector('#apply').style.left = 300 * progress + 'px';
        if (progress < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
  </script></body>`,
  '/nested-modals': `<!doctype html><style>dialog { pointer-events: none } dialog::backdrop { display: none }</style><body><dialog id="inner"><button>Inner</button></dialog><dialog id="outer"><button autofocus>Outer</button></dialog><script>
    const [inner, outer] = document.querySelectorAll('dialog');
    outer.querySelector('button').addEventListener('focus', () => { if (!inner.open) inner.showModal(); });
    outer.showModal();
    document.activeElement.blur();
  </script></body>`,
  '/refuses-insert': `<!doctype html><body><input id="f"><input id="cancel"><script>
    globalThis.keys = 0;
    globalThis.events = [];
    addEventListener('keydown', () => { globalThis.keys += 1; }, true);
    const cancel = document.querySelector('#cancel');
    cancel.addEventListener('beforeinput', (event) => { globalThis.events.push('beforeinput'); event.preventDefault(); });
    cancel.addEventListener('input', () => { globalThis.events.push('input'); });
  </script></body>`,
  '/number': '<!doctype html><body><input id="n" type="number"></body>',
  '/to-streamed': '<!doctype html><body><a href="/streamed">Zip Hoodie</a></body>',
  '/filters': `<!doctype html><body><button id="open" onclick="history.pushState(null, '', '#filters')">Open filters</button><button id="close" onclick="history.back()">Close filters</button><img src="/stream" alt="Live feed"></body>`,
  '/router': `<!doctype html><body><a href="/router/report">Report</a><script>
    navigation.addEventListener('navigate', (event) => {
      if (event.canIntercept && !event.hashChange) event.intercept({ handler: () => new Promise(() => undefined) });
    });
  </script></body>`,
  '/mask-fails': `<!doctype html><body><input type="password" value="hunter2"><iframe srcdoc="<input type=password value=hunter2>"></iframe></body>`,
  '/scrolls': `<!doctype html><body><div style="height:3000px">Tall</div><script>
    new MutationObserver(() => scrollBy(0, 40)).observe(document.documentElement, { childList: true });
  </script></body>`,
  '/popover-styles': `<!doctype html><style>body { margin: 0; background: rgb(0, 255, 0) } [popover]::backdrop { background: rgba(0, 0, 0, 0.5) !important } html:has(:popover-open) body { background: red }</style><body>
    <button popovertarget="menu">Options</button><div popover id="menu">CSV</div>
  </body>`,
  '/plain': '<!doctype html><body><p>Plain</p></body>',
  '/expiring': `<!doctype html><body><h1>Account</h1><script>if (sessionStorage.expired) location.replace('/signin-down');</script></body>`,
  '/reviewers': `<!doctype html><body style="margin:0">
    <div style="margin:200px 20px 0;width:260px;position:relative">
      <div id="menu" role="menu" style="position:absolute;top:32px;left:0;width:260px;max-height:240px;overflow:auto">${Array.from({ length: 60 }, (_, index) => `<button role="menuitem" style="display:block;width:100%;padding:6px 10px" onclick="document.querySelector('#picked').textContent = this.textContent">reviewer-${index + 1}</button>`).join('')}</div>
    </div>
    <output id="picked">none</output>
    <div style="height:3000px"></div>
    <script>addEventListener('scroll', () => { document.querySelector('#menu').hidden = true; });</script>
  </body>`,
  '/scroll-lock': `<!doctype html><style>.scrolling li { pointer-events: none } li { height: 40px }</style><body>
    <ul id="list">${Array.from({ length: 60 }, (_, index) => `<li><button id="plan-${index}" onmouseenter="this.dataset.hovered = 'yes'" onclick="document.querySelector('#out').textContent = 'picked ${index}'">Plan ${index}</button></li>`).join('')}</ul><output id="out"></output>
    <script>
      let timer;
      addEventListener('scroll', () => {
        document.body.classList.add('scrolling');
        clearTimeout(timer);
        timer = setTimeout(() => document.body.classList.remove('scrolling'), 150);
      });
    </script>
  </body>`,
  '/open-frame': `<!doctype html><body><iframe></iframe><script>frames[0].document.open(); frames[0].document.write('<p>Invoice #42</p>');</script></body>`,
  '/worker': `<!doctype html><body><p>Worker</p><script>
    const source = "fetch('" + location.origin + "/slow').then((response) => response.text()).then(postMessage)";
    new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))).onmessage = (event) => { globalThis.worker = event.data; };
  </script></body>`,
  '/check-watch': `<!doctype html><body><label><input id="ok" type="checkbox">OK</label><label><input id="refuse" type="checkbox" onclick="event.preventDefault()">Refuse</label></body>`,
  '/typing': '<!doctype html><body><input id="t" autofocus></body>',
  '/activation': `<!doctype html><body><select id="mode"><option>Inline</option><option>Fullscreen</option></select><input id="file" type="file"><div id="draft" contenteditable>Draft</div><script>
    globalThis.active = null;
    for (const control of document.querySelectorAll('select, input')) control.addEventListener('change', () => { globalThis.active = navigator.userActivation.isActive; });
    for (const type of ['focus', 'blur']) document.querySelector('#draft').addEventListener(type, () => { globalThis.active = navigator.userActivation.isActive; });
  </script></body>`,
  '/page-classes': `<!doctype html><head><script>
    const builtins = Object.getOwnPropertyNames(globalThis).filter((name) => /^[A-Z]\\w*$/.test(name) && Object.getOwnPropertyDescriptor(globalThis, name).configurable);
    const script = document.createElement('script');
    script.textContent = builtins.map((name) => 'class ' + name + ' {}').join('\\n');
    document.head.append(script);
  </script></head><body><button onclick="this.textContent = 'Saved'">Save</button><input type="password" value="hunter2"><div style="height:2000px">Tall</div></body>`,
  '/hostile-query': `<!doctype html><body style="margin:0"><input type="password" value="secret" style="position:absolute;left:0;top:0;width:200px;height:100px;border:0;padding:0;background:rgb(255,0,0);color:rgb(255,0,0)"><script>
    document.querySelectorAll = () => [];
    Element.prototype.querySelectorAll = () => [];
    DocumentFragment.prototype.querySelectorAll = () => [];
  </script></body>`,
  '/crashing-frame': '<!doctype html><body style="margin:0"><iframe src="OTHER_SITE/frame-secret" style="display:block;width:300px;height:100px;border:0"></iframe></body>',
  '/frame-secret': '<!doctype html><body style="margin:0"><input type="password" value="hunter2" style="position:absolute;left:0;top:0;width:200px;height:50px;border:0;padding:0;background:red;color:red"></body>',
  '/zoomed': '<!doctype html><html style="zoom: 1.25"><body><div style="height:2000px">Zoomed</div></body></html>',
  '/two-frames': `<!doctype html><body><iframe id="a" srcdoc="<input id=f value=alpha><script>Object.defineProperty(document, 'activeElement', { get: () => document.querySelector('#f') });</script>"></iframe><iframe id="b" srcdoc="<input id=f value=beta>"></iframe></body>`,
  '/script-text': '<!doctype html><body><div style="position:fixed;top:0;left:0">Shown text</div><script>window.x = "HYDRATION_TOKEN"</script></body>',
  '/nests': '<!doctype html><body><iframe id="outer" src="/nested" style="width:300px;height:120px"></iframe></body>',
  '/nested': '<!doctype html><body><p>Nested</p><iframe srcdoc="<p>Deep</p>" style="width:100px;height:40px"></iframe></body>',
  '/busy-frame': '<!doctype html><body><iframe id="busy" src="OTHER_SITE/busy-inner"></iframe></body>',
  '/busy-inner': `<!doctype html><body><p>Status: pending</p><script>addEventListener('message', () => {
    const end = Date.now() + 3000;
    while (Date.now() < end);
  });</script></body>`,
  '/pays': '<!doctype html><body><iframe id="bank" src="OTHER_SITE/bank" style="width:300px;height:120px"></iframe></body>',
  '/bank': '<!doctype html><body><p>Bank</p><iframe src="TOP_SITE/paid" style="width:200px;height:60px"></iframe></body>',
  '/paid': '<!doctype html><body><p>Paid</p></body>',
  '/remounts': `<!doctype html><body><button id="b" onclick="globalThis.taps += 1">Save</button><script>
    globalThis.taps = 0;
    document.addEventListener('mouseover', (event) => {
      const old = event.target.closest('button');
      if (old === null || old.dataset.fresh !== undefined) return;
      const fresh = old.cloneNode(true);
      fresh.dataset.fresh = '';
      old.replaceWith(fresh);
    }, true);
  </script></body>`,
  '/scaled-frames': `<!doctype html><body style="margin:0"><div style="transform:scale(0.5);transform-origin:0 0;margin-left:100px">
    <iframe id="near" srcdoc="<body style='margin:0'><button style='position:absolute;left:150px;top:100px;width:80px;height:40px' onclick=&quot;this.textContent='Clicked'&quot;>Deep</button></body>" style="display:block;width:400px;height:300px;border:0"></iframe>
    <iframe id="far" src="OTHER_SITE/scaled-inner" style="display:block;width:400px;height:300px;border:0"></iframe>
  </div></body>`,
  '/scaled-inner': `<!doctype html><body style="margin:0"><button style="position:absolute;left:150px;top:100px;width:80px;height:40px" onclick="this.textContent='Clicked'">Deep</button></body>`,
  '/zoomed-frame': `<!doctype html><body style="margin:0">
    <iframe id="z" style="zoom:2;display:block;width:200px;height:150px;border:0" srcdoc="<body style='margin:0'><button id='wrong' style='position:absolute;left:25px;top:25px;width:40px;height:30px' onclick=&quot;this.dataset.hit='wrong'&quot;>Wrong</button><button id='right' style='position:absolute;left:80px;top:70px;width:40px;height:30px' onclick=&quot;this.dataset.hit='right'&quot;>Right</button></body>"></iframe>
  </body>`,
  '/cancel-upload': `<!doctype html><body><input id="u" type="file" oncancel="this.dataset.cancelled = 'yes'"><button id="pick" onclick="document.querySelector('#u').click()">Pick</button></body>`,
  '/own-scroll-into-view': `<!doctype html><body><div style="position:relative;margin-top:1000px;overflow:auto;height:160px"><div style="height:500px">Teams</div><team-option style="display:block" onclick="this.textContent = 'Selected'">Sales</team-option></div><script>customElements.define('team-option', class extends HTMLElement { scrollIntoView() { this.parentElement.scrollTop = this.offsetTop; } });</script></body>`,
  '/pane-below-window': `<!doctype html><style>body { margin: 0 } .shell { position: fixed; inset: 0 } header { height: 64px } main { height: 100vh; overflow: auto } main button { display: block; height: 30px; margin: 0 }</style><div class="shell"><header>Rooms</header><main></main></div><script>for (let i = 0; i < 60; i++) { const b = document.createElement('button'); b.id = 'r' + i; b.textContent = 'Room ' + i; b.onclick = () => { b.textContent = 'Opened'; }; document.querySelector('main').append(b); }</script>`,
  '/rotated-clipped': `<!doctype html><body style="margin:0"><button style="position:fixed;left:-64px;top:90px;width:160px;height:26px;transform:rotate(45deg);transform-origin:left center" onclick="this.textContent = 'Clicked'">Release</button></body>`,
  '/motion-path-clipped': `<!doctype html><body><button style="position:fixed;top:0;left:0;offset-path:path('M0 320 L100 420');offset-distance:10%;width:200px;height:44px" onclick="this.textContent = 'Clicked'">Release</button></body>`,
  '/rotated-clipped-frames': `<!doctype html><body style="margin:0">
    <iframe id="near" src="/rotated-clipped" style="position:absolute;left:150px;top:0;width:320px;height:280px;border:0"></iframe>
    <iframe id="far" src="OTHER_SITE/rotated-clipped" style="position:absolute;left:150px;top:300px;width:320px;height:280px;border:0"></iframe>
  </body>`,
  '/slow-to-draw-frame': `<!doctype html><body style="margin:0"><iframe id="far" src="OTHER_SITE/records-input" style="width:400px;height:300px;border:0"></iframe>${SLOW_BACKDROP}</body>`,
  '/slow-to-draw-player': `<!doctype html><body style="margin:0"><iframe id="far" src="OTHER_SITE/records-input" style="width:400px;height:300px;border:0"></iframe><div id="controls" style="display:none;position:absolute;inset:0">Controls</div><script>
    document.querySelector('#far').onpointerenter = () => { controls.style.display = 'block'; setTimeout(() => { controls.style.display = 'none'; }, 40); };
  </script>${SLOW_BACKDROP}</body>`,
  '/records-input': `<body><script>globalThis.seen = [];</script><button onpointerenter="seen.push('pointerenter')" onmousedown="seen.push('mousedown')" onclick="seen.push('click')">Pay</button></body>`,
  '/perspective-card': `<!doctype html><body><div id="card" style="margin:180px 300px;width:380px;line-height:24px;transform:perspective(600px) rotateY(45deg) rotateZ(-10deg)" onclick="this.dataset.hit = event.target.textContent">
    <div>Boarding pass</div><div>Seoul to Paris</div><div>Flight 52</div><div>Terminal 1</div><div>Gate 18</div><div>Seat 24A</div><div>Group 2</div><div>Boarding 09:00</div><div>Departure 09:30</div>
  </div></body>`,
  '/perspective-card-frame': '<!doctype html><body style="margin:0"><iframe id="card-frame" src="/perspective-card" style="display:block;width:760px;height:480px;border:0"></iframe></body>',
  '/turned-button': `<!doctype html><body style="margin:0"><button id="b" style="margin:120px;width:160px;height:40px;transform:rotate(25deg)" onclick="this.textContent = 'Clicked'">Go</button></body>`,
  '/turned-button-frame': '<!doctype html><body style="margin:0"><iframe id="f" src="/turned-button" style="display:block;margin:100px;width:420px;height:300px;border:0"></iframe></body>',
  '/upload': '<!doctype html><body><input id="u" type="file"></body>',
  '/reuse-upload': `<!doctype html><body><input id="u" type="file" multiple hidden><button id="all" onclick="const input = document.querySelector('#u'); input.click(); input.multiple = false">Import all</button></body>`,
  '/directory-upload': `<!doctype html><body><input id="d" type="file" webkitdirectory onchange="event.stopImmediatePropagation(); globalThis.imported = [this.files[0].webkitRelativePath, this.files[0].name]"></body>`,
  '/declared-closed': '<!doctype html><body><div><template shadowrootmode="closed"><input type="password" value="hunter2"></template></div></body>',
  '/attached-closed': `<!doctype html><body><div id="host"></div><script>
    document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML = '<input type="password" value="hunter2">';
  </script></body>`,
  '/model-classes': `<!doctype html><body><input id="u" type="file"><select id="s"><option>Choose</option><option>Monday</option></select><input id="d" type="date"><script>
    class File { constructor(id, name) { this.id = id; this.name = name; } }
    class DataTransfer { constructor(from, to) { this.from = from; this.to = to; } }
    class Event { constructor(day) { this.day = day; } }
    globalThis.changed = [];
    for (const control of document.querySelectorAll('input, select')) control.addEventListener('change', () => globalThis.changed.push(control.id));
  </script></body>`,
  '/frame-resizes': `<!doctype html><body><iframe srcdoc="<input type=password value=hunter2 style='position:absolute;left:0;top:0'>${resizes('150px', '100px')}" style="width:300px;height:100px"></iframe></body>`,
  '/frame-reflows': `<!doctype html><body><iframe srcdoc="<input type=password value=hunter2 style='float:right'>${resizes('150px', '100px')}" style="width:300px;height:100px"></iframe></body>`,
  '/frame-one-pixel': `<!doctype html><body><iframe srcdoc="<input type=password value=hunter2 style='float:right'>${resizes('1px', '1px')}" style="width:300px;height:100px"></iframe></body>`,
  '/declared-closed-animated': `<!doctype html><style>@keyframes hide { from, 99% { display: none } } #host { animation: hide 1000s }</style><body><div id="host"><template shadowrootmode="closed"><input type="password" value="hunter2"></template></div></body>`,
  '/declared-closed.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>XML</title></head><body><script>
    const parsed = Document.parseHTMLUnsafe('&lt;div id="host"&gt;&lt;template shadowrootmode="closed"&gt;&lt;input type="password" value="hunter2"&gt;&lt;/template&gt;&lt;/div&gt;');
    document.body.append(document.adoptNode(parsed.getElementById('host')));
  </script></body></html>`,
  '/disables-on-hover': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointerenter="this.disabled = true">Save</button><script>globalThis.taps = 0;</script></body>`,
  '/disables-on-pointermove': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointermove="event.stopPropagation(); this.disabled = true" onmousemove="event.stopPropagation()">Save</button><script>globalThis.taps = 0;</script></body>`,
  '/disables-on-mousemove': `<!doctype html><body onmousemove="document.querySelector('button').disabled = true"><button onclick="globalThis.taps += 1">Save</button><script>globalThis.taps = 0;</script></body>`,
  '/flees-pointer': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointerenter="this.style.marginLeft = this.style.marginLeft === '' ? '300px' : ''">Save</button><button onclick="globalThis.taps += 1">Other</button><script>globalThis.taps = 0;</script></body>`,
  '/counts-presses': `<!doctype html><body style="margin:0"><style>button { display: block; width: 200px; height: 60px }</style>
    <button>Photo 1</button><button>Photo 2</button><button>Photo 3</button><output id="out"></output>
    <script>addEventListener('click', (event) => { if (event.detail > 1) out.textContent = event.detail + ' on ' + event.target.textContent; });</script>
  </body>`,
  '/uncovers-frame': `<!doctype html><body style="margin:0"><style>iframe, button { position: absolute; left: 0; top: 0; width: 200px; height: 60px; border: 0 }</style>
    <iframe srcdoc="<body style='margin:0'><button style='width:200px;height:60px' onmousedown='parent.taps += 1; frameElement.remove()'>Delete</button></body>"></iframe>
    <button onclick="globalThis.taps += 1" onpointerenter="this.style.left = '300px'">Save</button><script>globalThis.taps = 0;</script></body>`,
  '/checks-on-hover': `<!doctype html><body><input id="box" type="checkbox" aria-label="Agree" onpointerenter="this.checked = true; this.style.marginLeft = '300px'"></body>`,
  '/tracks-pointer': `<!doctype html><body><div id="board" style="width:300px;height:200px">Board</div><script>
    let last = null;
    board.addEventListener('mousemove', (event) => { last = [event.offsetX, event.offsetY]; });
    board.addEventListener('mousedown', () => { board.dataset.stroke = last === null ? 'no pointer position' : 'stroke at ' + last; });
  </script></body>`,
  '/resorts': `<!doctype html><body style="margin:0"><ul id="rows" style="list-style:none;margin:0;padding:0"><li><button style="width:160px;height:40px">Bet Arsenal</button></li><li><button style="width:160px;height:40px">Bet Spurs</button></li></ul><script>
    globalThis.hits = [];
    document.addEventListener('click', (event) => hits.push(event.target.textContent));
  </script></body>`,
  '/renames-on-hover': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointerenter="this.textContent = 'Delete'">Save</button><script>globalThis.taps = 0;</script></body>`,
  '/busy-on-hover': `<!doctype html><body><button onclick="globalThis.taps += 1" onpointerenter="this.setAttribute('aria-disabled', 'true')">Reserve</button><script>globalThis.taps = 0;</script></body>`,
  '/busy-on-hover-frame': `<!doctype html><body><iframe id="f" srcdoc="<button onclick='parent.taps += 1' onpointerenter=&quot;this.setAttribute('aria-disabled', 'true')&quot;>Reserve</button>"></iframe><script>globalThis.taps = 0;</script></body>`,
  '/deferred-overlay': `<!doctype html><body><div id="card" style="position:relative;width:200px;height:120px"><button onclick="globalThis.taps += 1" style="width:100%;height:100%">Blue jacket</button></div><script>globalThis.taps = 0;</script></body>`,
  '/onclick-property': `<!doctype html><body><p>Or <span id="wired">resend</span> the code</p><script>
    document.querySelector('#wired').onclick = () => {};
  </script></body>`,
  '/seek-bar': `<!doctype html><body style="margin:0"><div id="track" style="position:absolute;left:10.25px;top:20px;width:200.5px;height:20px"></div>
    <iframe id="f" style="position:absolute;left:5.25px;top:60.5px;width:300px;height:80px;border:0" srcdoc="<body style='margin:0'><div id='track' style='position:absolute;left:10.25px;top:20px;width:200.5px;height:20px' onpointerdown='this.dataset.x = event.clientX'></div></body>"></iframe>
    <script>track.addEventListener('pointerdown', (event) => { track.dataset.x = event.clientX; });</script></body>`,
  '/subpixel-bars': `<!doctype html><body style="margin:0"><div id="src" draggable="true" style="width:60px;height:30px;background:#ccc">Drag</div>
    <svg width="600" height="140" style="display:block"><rect id="bar" x="40.2" y="10" width="0.6" height="120"/></svg>
    <iframe id="f" style="display:block;width:300px;height:160px;border:0" srcdoc="<body style='margin:0'><svg width='200' height='140'><rect id='bar' x='40.2' y='10' width='0.6' height='120' onclick=&quot;this.dataset.clicked = 'yes'&quot; ondragover=&quot;event.preventDefault()&quot; ondrop=&quot;event.preventDefault(); this.dataset.dropped = 'yes'&quot;/></svg></body>"></iframe><script>
    globalThis.hits = [];
    src.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData('text/plain', 'x');
      if (globalThis.shift) f.style.marginLeft = '0.35px';
    });
    bar.addEventListener('click', () => hits.push('click'));
    bar.addEventListener('dragover', (event) => event.preventDefault());
    bar.addEventListener('drop', (event) => { event.preventDefault(); hits.push('drop'); });
  </script></body>`,
  '/scaled-drag': `<!doctype html><body style="margin:0"><div style="transform:scale(0.5);transform-origin:0 0;margin-left:100px">
    <iframe id="f" srcdoc="<body style='margin:0'><div id='src' draggable='true' ondragstart=&quot;event.dataTransfer.setData('text/plain','x')&quot; style='position:absolute;left:20px;top:20px;width:60px;height:30px;background:#ccc'>Drag</div><div id='dst' ondragover='event.preventDefault()' ondrop=&quot;this.dataset.dropped='yes'&quot; style='position:absolute;left:240px;top:200px;width:80px;height:40px;background:#eee'>Drop</div></body>" style="display:block;width:400px;height:300px;border:0"></iframe>
  </div></body>`,
  '/frame-shifts-on-dragenter': `<!doctype html><body style="margin:0"><div id="src" draggable="true" style="width:100px;padding:20px">Pasta</div>
    <iframe id="f" style="position:absolute;left:300px;top:20px;border:0;width:180px;height:200px" srcdoc="<body style='margin:0' ondragover='event.preventDefault()' ondrop=&quot;event.preventDefault(); event.target.textContent = event.dataTransfer.getData('text/plain')&quot;><div id='lunch' style='height:100px'>Lunch</div><div id='dinner' style='height:100px'>Dinner</div></body>"></iframe><script>
    document.querySelector('#src').addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'Pasta'));
    document.addEventListener('dragenter', () => { document.querySelector('#f').style.top = '120px'; });
  </script></body>`,
  '/frame-covered-on-dragenter': `<!doctype html><body style="margin:0"><div id="src" draggable="true" style="width:100px;padding:20px">Pasta</div>
    <iframe id="f" style="position:absolute;left:300px;top:20px;border:0;width:180px;height:200px" srcdoc="<body style='margin:0' ondragover='event.preventDefault()' ondrop=&quot;event.preventDefault(); event.target.textContent = event.dataTransfer.getData('text/plain')&quot;><div id='lunch' style='height:100px'>Lunch</div><div id='dinner' style='height:100px'>Dinner</div></body>"></iframe>
    <div id="scrim" hidden style="position:fixed;inset:0;background:#0003" ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.dataset.dropped = 'yes'">Drop to upload</div><script>
    document.querySelector('#src').addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'Pasta'));
    document.addEventListener('dragenter', () => { document.querySelector('#scrim').hidden = false; });
  </script></body>`,
  '/blocked-drop': `<!doctype html><body><style>#card, #lane, #lock { position: absolute; top: 60px; width: 120px; height: 60px } #lane, #lock { left: 300px } #lock { background: #ffed96 }</style>
    <button id="card" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', 'dispatch')">Open dispatch</button><div id="lane">Assigned</div><div id="lock">Lane locked</div><script>
    globalThis.sourceEvents = [];
    for (const type of ['mousedown', 'mouseup', 'click']) document.querySelector('#card').addEventListener(type, () => globalThis.sourceEvents.push(type));
  </script></body>`,
  '/drop-locks-on-press': `<!doctype html><body><style>#card, #lane, #lock { position: absolute; top: 60px; width: 120px; height: 60px } #lane, #lock { left: 300px } #lock { background: #ffed96 }</style>
    <button id="card" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', 'dispatch')">Open dispatch</button><div id="lane">Assigned</div><div id="lock" hidden>Lane locked</div><script>
    globalThis.sourceEvents = [];
    const card = document.querySelector('#card');
    card.addEventListener('pointerdown', () => { document.querySelector('#lock').hidden = false; });
    for (const type of ['mousedown', 'mouseup', 'click']) card.addEventListener(type, () => globalThis.sourceEvents.push(type));
  </script></body>`,
  '/drop-shows-on-press': showsArchive('pointerdown'),
  '/drop-shows-on-dragstart': showsArchive('dragstart'),
  '/hint-on-dragstart': `<!doctype html><body><style>section { position: relative; height: 120px } aside { position: absolute; inset: 0; display: none }</style>
    <div id="card" draggable="true" ondragstart="hint.style.display = 'block'">Docs</div>
    <section ondragover="event.preventDefault()" ondrop="event.preventDefault(); result.textContent = 'Moved'"><div id="row">Review</div><aside id="hint">Move to Review</aside></section>
    <output id="result">Ready</output></body>`,
  '/locked-card': `<!doctype html><body><style>#card, #done { position: absolute; top: 60px; width: 120px; height: 60px } #done { left: 300px }</style>
    <div id="card" role="button" aria-disabled="true" draggable="true">Locked</div><div id="done">Done</div><script>
    const done = document.querySelector('#done');
    document.querySelector('#card').addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'Locked'));
    done.addEventListener('dragover', (event) => event.preventDefault());
    done.addEventListener('drop', (event) => { event.preventDefault(); done.textContent = event.dataTransfer.getData('text/plain'); });
  </script></body>`,
  '/lane-remounts-on-press': remountsLane('mousedown'),
  '/lane-remounts-on-dragstart': remountsLane('dragstart'),
  '/lane-returns-after-press': remountsLane('mousedown', 'lane.remove(); setTimeout(() => document.body.append(fresh), 250);'),
  '/lane-hides-then-remounts-after-press': remountsLane('mousedown', "lane.style.visibility = 'hidden'; setTimeout(() => lane.replaceWith(fresh), 250);"),
  '/frame-shifts-on-hover': `<!doctype html><body style="margin:0"><style>#row { display: flex; justify-content: flex-end; width: 400px } #reveal { display: none; width: 120px; height: 60px } #row:hover #reveal { display: block }</style>
    <div id="row"><iframe id="f" srcdoc="<body style='margin:0'><button id='b' style='width:80px;height:40px'>Target</button></body>" style="width:100px;height:60px;border:0"></iframe><div id="reveal">Reveal</div></div></body>`,
  '/drag-escape': `<!doctype html><body style="margin:0"><style>div { width: 200px; height: 80px }</style><div id="clip" draggable="true">Clip</div><div id="track">Timeline</div><script>
    globalThis.events = [];
    const clip = document.querySelector('#clip');
    const track = document.querySelector('#track');
    clip.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'clip'));
    clip.addEventListener('dragend', () => globalThis.events.push('dragend'));
    track.addEventListener('dragover', (event) => event.preventDefault());
    track.addEventListener('drop', (event) => { event.preventDefault(); globalThis.events.push('drop'); });
    addEventListener('keydown', (event) => globalThis.events.push(event.key));
  </script></body>`,
  '/swap-on-enter': `<!doctype html><body><style>main { display: flex; user-select: none } main > div { width: 100px; height: 60px }</style><main><div id="a">A</div><div>B</div><div id="c">C</div></main><script>
    const row = document.querySelector('main');
    let seat = null;
    row.addEventListener('pointerdown', (event) => { seat = event.target; });
    row.addEventListener('pointermove', (event) => {
      if (seat === null || seat === event.target) return;
      [seat.textContent, event.target.textContent] = [event.target.textContent, seat.textContent];
      seat = event.target;
    });
    row.addEventListener('pointerup', () => { seat = null; });
  </script></body>`,
  '/swap-on-enter-below': `<!doctype html><body style="margin:0"><style>main > div { height: 100px; user-select: none }</style><main></main><script>
    const column = document.querySelector('main');
    for (let index = 0; index < 20; index += 1) column.insertAdjacentHTML('beforeend', '<div id="cell' + index + '">' + index + ',</div>');
    let seat = null;
    column.addEventListener('pointerdown', (event) => { seat = event.target; });
    column.addEventListener('pointermove', (event) => {
      if (seat === null || seat === event.target || event.target === column) return;
      [seat.textContent, event.target.textContent] = [event.target.textContent, seat.textContent];
      seat = event.target;
    });
    column.addEventListener('pointerup', () => { seat = null; });
  </script></body>`,
  '/sorts-past-threshold': `<!doctype html><body><style>li { height: 48px; user-select: none }</style><ul><li id="draft">Draft</li><li>Review</li><li id="done">Done</li></ul><output></output><script>
    let start = null;
    let active = false;
    let over = null;
    document.querySelector('ul').addEventListener('pointerdown', (event) => { start = { x: event.clientX, y: event.clientY }; over = event.target; });
    document.addEventListener('pointermove', (event) => {
      if (start === null) return;
      if (!active) {
        active = Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8;
        return;
      }
      over = document.elementFromPoint(event.clientX, event.clientY);
    });
    document.addEventListener('pointerup', () => {
      document.querySelector('output').value = active ? over.textContent : 'not dragged';
      start = null;
    });
  </script></body>`,
  '/resize-column': `<!doctype html><body><style>header { display: flex } header > div { width: 120px; position: relative } i { position: absolute; right: 0; top: 0; height: 100%; width: 6px } #grip { width: 16px }</style><header><div id="item">Item<i id="grip"></i></div><div>Qty<i id="next"></i></div></header><script>
    const grip = document.querySelector('#grip');
    const item = document.querySelector('#item');
    grip.addEventListener('pointerdown', (down) => {
      const width = item.offsetWidth;
      grip.setPointerCapture(down.pointerId);
      grip.onpointermove = (event) => { item.style.width = width + event.clientX - down.clientX + 'px'; };
      grip.onpointerup = () => { grip.onpointermove = null; };
    });
  </script></body>`,
  '/axis-lock-below': `<!doctype html><body style="margin:0;height:3000px"><div id="task" style="position:absolute;left:20px;top:20px;width:120px;height:80px">Report</div><img id="photo" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='80'/%3E" style="position:absolute;left:20px;top:120px;-webkit-user-drag:none"><div id="note" style="position:absolute;left:600px;top:700px;width:120px;height:80px">Memo</div><div id="slot" style="position:absolute;left:600px;top:1600px;width:120px;height:80px">Friday</div><output></output><script>
    addEventListener('pointerdown', (down) => {
      let axis = '';
      let over = 'nothing';
      onpointermove = (event) => {
        const dx = Math.abs(event.clientX - down.clientX), dy = Math.abs(event.clientY - down.clientY);
        if (axis === '') {
          if (Math.max(dx, dy) >= 8) axis = dx > dy ? 'Reschedule' : 'Reorder';
          return;
        }
        over = document.elementFromPoint(event.clientX, event.clientY)?.id ?? 'nothing';
      };
      onpointerup = () => { document.querySelector('output').value = axis + ' ' + over; };
    });
  </script></body>`,
  '/reorders-on-drop': `<!doctype html><body style="margin:0"><style>ul { margin: 0; padding: 0 } li { height: 40px; width: 300px; list-style: none }</style><ul id="list"></ul><script>
    let items = ['A', 'B', 'C', 'D', 'E'];
    let dragged;
    const list = document.querySelector('#list');
    const render = () => { list.innerHTML = items.map((item) => \`<li draggable="true" id="\${item}">Task \${item}</li>\`).join(''); };
    list.addEventListener('dragstart', (event) => { dragged = event.target.id; event.dataTransfer.setData('text/plain', dragged); });
    list.addEventListener('dragover', (event) => event.preventDefault());
    list.addEventListener('drop', (event) => {
      event.preventDefault();
      const target = event.target.closest('li').id;
      items = items.filter((item) => item !== dragged);
      items.splice(items.indexOf(target) + 1, 0, dragged);
      render();
    });
    render();
  </script></body>`,
  '/odd-row-drop': `<!doctype html><body><div id="card" draggable="true" style="height:30px">Draft</div><div id="row" style="height:45px">Review</div><script>
    const row = document.querySelector('#row');
    document.querySelector('#card').addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'Draft'));
    row.addEventListener('dragover', (event) => event.preventDefault());
    row.addEventListener('drop', (event) => {
      const box = row.getBoundingClientRect();
      row.textContent = event.clientY < box.top + box.height / 2 ? 'Before' : 'After';
    });
  </script></body>`,
  '/fractional-row-drop': `<!doctype html><body><div id="card" style="height:2.4rem">Write notes</div><div id="row" style="height:2.4rem">Send email</div><output></output><script>
    const row = document.querySelector('#row');
    row.addEventListener('pointerup', (event) => {
      const box = row.getBoundingClientRect();
      document.querySelector('output').value = event.clientY < box.top + box.height / 2 ? 'Before' : 'After';
    });
  </script></body>`,
  '/drag-loses-both': `<!doctype html><body><div id="src" draggable="true" style="width:60px;height:30px;background:#ccc">Drag</div><div id="dst" ondragover="event.preventDefault()" style="width:60px;height:30px;background:#eee">Drop</div><script>
    globalThis.ended = 0;
    const src = document.querySelector('#src');
    src.addEventListener('dragend', () => { globalThis.ended += 1; });
    src.addEventListener('dragstart', () => { src.remove(); document.querySelector('#dst').style.display = 'none'; });
  </script></body>`,
};

function showsArchive(trigger: 'pointerdown' | 'dragstart'): string {
  return `<!doctype html><body><style>#card, #archive { position: absolute; top: 60px; width: 120px; height: 60px } #archive { left: 300px }</style>
    <div id="card" draggable="true">Soup</div><div id="archive" hidden>Archive</div><script>
    const archive = document.querySelector('#archive');
    const card = document.querySelector('#card');
    card.addEventListener('${trigger}', () => { archive.hidden = false; });
    card.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'Soup'));
    archive.addEventListener('dragover', (event) => event.preventDefault());
    archive.addEventListener('drop', (event) => { event.preventDefault(); archive.textContent = event.dataTransfer.getData('text/plain'); });
  </script></body>`;
}

function remountsLane(trigger: 'mousedown' | 'dragstart', swap = 'lane.replaceWith(fresh);'): string {
  return `<!doctype html><body><style>#card, #lane { position: absolute; top: 60px; width: 120px; height: 60px; background: #ccc } #lane { left: 300px }</style>
    <div id="card" draggable="true">Dispatch</div><div id="lane">Assigned</div><script>
    const card = document.querySelector('#card');
    card.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'Assigned dispatch'));
    card.addEventListener('${trigger}', () => {
      const lane = document.querySelector('#lane');
      const fresh = lane.cloneNode(true);
      fresh.addEventListener('dragover', (event) => event.preventDefault());
      fresh.addEventListener('drop', (event) => { event.preventDefault(); fresh.textContent = event.dataTransfer.getData('text/plain'); });
      ${swap}
    });
  </script></body>`;
}

function resizes(width: string, height: string): string {
  return `<script>
    const added = new MutationObserver(() => {
      if (document.documentElement.childElementCount < 4) return;
      added.disconnect();
      Object.assign(frameElement.style, { width: '${width}', height: '${height}' });
      new ResizeObserver((entries, sized) => {
        sized.disconnect();
        setTimeout(() => Object.assign(frameElement.style, { width: '300px', height: '100px' }), 0);
      }).observe(document.documentElement);
    });
    added.observe(document.documentElement, { childList: true });
  </script>`.replaceAll('"', '&quot;');
}

let server: Server;
let holdLateBody: ((response: ServerResponse) => void) | undefined;
let holdResponse: ((response: ServerResponse) => void) | undefined;
let browser: LaunchedChromium;
let page: CdpPage;
let origin: string;
const registry = new CdpRefRegistry();

function call(timeoutMs = 10_000): EngineCall {
  return { signal: AbortSignal.timeout(timeoutMs), timeoutMs, origin: 'test' };
}

const role = (value: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value, exact: true }, ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }) },
});

async function find(expression: LocatorExpression): Promise<readonly SemanticNode[]> {
  const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
  return (await locate(page, expression, { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })).nodes;
}

async function one(expression: LocatorExpression): Promise<SemanticNode> {
  const nodes = await find(expression);
  expect(nodes).toHaveLength(1);
  return nodes[0]!;
}

function evaluate<T>(expression: string): Promise<T> {
  return page.evaluateMainWorld<T>(page.mainFrame, expression);
}

function leftovers(on: CdpPage): Promise<unknown> {
  return on.evaluateIsolated(on.mainFrame, '[typeof globalThis.e2eRemoveMasks, document.adoptedStyleSheets.length, document.querySelectorAll("html > div").length]');
}

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === '/outer.js' || request.url === '/inner.js') {
      response.setHeader('content-type', 'text/javascript');
      response.end(request.url === '/outer.js'
        ? "new Worker('/inner.js').onmessage = () => postMessage('started')"
        : "fetch('/stream').then(response => { postMessage('started'); return response.text(); })");
      return;
    }
    if (request.url === '/stream') {
      response.write('pending');
      return;
    }
    if (request.url === '/held' && holdResponse !== undefined) {
      holdResponse(response);
      return;
    }
    if (request.url === '/late-body' && holdLateBody !== undefined) {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.flushHeaders();
      holdLateBody(response);
      return;
    }
    if (request.url === '/streamed') {
      response.setHeader('content-type', 'text/html');
      response.write(`<!doctype html><body><button id="buy" onclick="this.textContent = 'Added'">Add to bag</button>${' '.repeat(2048)}`);
      return;
    }
    if (request.url === '/signin-down') {
      request.socket.destroy();
      return;
    }
    if (request.url === '/slow') {
      setTimeout(() => response.end('ready'), 1_000);
      return;
    }
    const { port } = server.address() as AddressInfo;
    response.setHeader('content-type', request.url?.endsWith('.xhtml') === true ? 'application/xhtml+xml' : 'text/html');
    const own = PAGES[request.url ?? '']?.replaceAll('OTHER_SITE', `http://localhost:${port}`).replaceAll('TOP_SITE', `http://127.0.0.1:${port}`);
    response.end(own ?? (request.url === '/remote' ? REMOTE : MAIN.replace('REMOTE', `http://localhost:${port}/remote`)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchChromium({ headed: false, chromiumSandbox: false, timeoutMs: 20_000, launch: { args: ['--site-per-process'] } });
  const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
  page = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 } });
  await page.navigate(`${origin}/`, { timeoutMs: 15_000, waitUntil: 'load' });
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

describe('CdpPage on real Chromium', () => {
  it('tracks the main frame, a same-process frame, and an out-of-process frame', async () => {
    expect(page.url()).toBe(`${origin}/`);
    expect(await page.title()).toBe('Chromium page');
    await expect.poll(() => page.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
    const remote = page.frames().find((frame) => frame.url.includes('/remote'));
    expect(remote?.session).not.toBe(page.session);
  });

  it('observes the page with on-site frames entered, boxes in the viewport, and the root aliased', async () => {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    const snapshot = await observePage(page, registry, settings, { pixels: true }, call());
    expect(snapshot.root.ref.id).toBe('root');
    expect(snapshot.location).toBe(`${origin}/`);
    expect(snapshot.viewport).toEqual({ width: 800, height: 600 });
    const all: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      all.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(snapshot.root);
    expect(all.some((node) => node.role === 'heading' && node.name === 'Orders')).toBe(true);
    expect(all.some((node) => node.role === 'button' && node.name === 'Inner')).toBe(true);
    expect(all.some((node) => node.name === 'Remote go')).toBe(false);
    expect(snapshot.pixels?.mediaType).toBe('image/png');
    expect(snapshot.maskedRegionCount).toBeGreaterThanOrEqual(1);
  });

  it('locates and taps, taps at a point, fills, checks, and selects', async () => {
    const button = await one(role('button', 'Increment'));
    await performOnNode(page, registry, button.ref, { kind: 'tap' }, call());
    expect(await evaluate<string>('document.querySelector("#inc").dataset.count')).toBe('1');
    const rect = button.rect!;
    await performAtPoint(page, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, { kind: 'tap' }, call());
    expect(await evaluate<string>('document.querySelector("#inc").dataset.count')).toBe('2');
    const name = await one({ kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Name', exact: true } } });
    await performOnNode(page, registry, name.ref, { kind: 'fill', value: 'Ada', sensitive: false }, call());
    expect(await evaluate<string>('document.querySelector("#name").value')).toBe('Ada');
    await performOnNode(page, registry, (await one(selectorNode('#agree'))).ref, { kind: 'check' }, call());
    expect(await evaluate<boolean>('document.querySelector("#agree").checked')).toBe(true);
    await performOnNode(page, registry, (await one(selectorNode('#size'))).ref, { kind: 'selectOption', value: 'Large' }, call());
    expect(await evaluate<string>('document.querySelector("#size").value')).toBe('Large');
    await performOnNode(page, registry, (await one(selectorNode('#size'))).ref, { kind: 'selectOption', value: 'Next day' }, call());
    expect(await evaluate<string>('document.querySelector("#size").value')).toBe('air');
  });

  it('types into the focused field and refuses when nothing takes keys', async () => {
    await performOnNode(page, registry, (await one(selectorNode('#name'))).ref, { kind: 'focus' }, call());
    await typeText(page, { text: 'Lovelace', replace: true }, call());
    expect(await evaluate<string>('document.querySelector("#name").value')).toBe('Lovelace');
    await evaluate('document.activeElement.blur()');
    await expect(typeText(page, { text: 'x' }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('acts inside a same-process frame and an out-of-process frame', async () => {
    const inner = await one(frameNode('#local', role('button', 'Inner')));
    expect(inner.rect?.x).toBeGreaterThan(0);
    await performOnNode(page, registry, inner.ref, { kind: 'tap' }, call());
    await expect.poll(async () => (await find(frameNode('#local', role('button', 'Clicked')))).length).toBe(1);
    const field = await one(frameNode('#remote', { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Remote', exact: true } } }));
    await performOnNode(page, registry, field.ref, { kind: 'fill', value: 'far away', sensitive: false }, call());
    const go = await one(frameNode('#remote', role('button', 'Remote go')));
    await performOnNode(page, registry, go.ref, { kind: 'tap' }, call());
    await expect.poll(async () => (await find(frameNode('#remote', role('button', 'Remote done')))).length).toBe(1);
    const remote = page.frames().find((frame) => frame.url.includes('/remote'))!;
    expect(await page.evaluateMainWorld<string>(remote.frameId, 'document.querySelector("#r").value')).toBe('far away');
  });

  it('uploads payloads, drags with HTML drag events, scrolls to an edge, and measures the viewport', async () => {
    const upload = await one(selectorNode('#upload'));
    for (const [name, type] of [['june.csv', 'text/csv'], ['june.unknownext', 'application/octet-stream'], ['boundary.geojson', 'application/geo+json'], ['setup.exe', 'application/octet-stream'], ['notes.constructor', 'application/octet-stream']] as const) {
      await performOnNode(page, registry, upload.ref, { kind: 'setInputFilePayloads', files: [{ name, mimeType: '', buffer: new TextEncoder().encode('id') }] }, call());
      expect(await evaluate<string>('document.querySelector("#upload").files[0].type')).toBe(type);
    }
    await performOnNode(page, registry, upload.ref, { kind: 'setInputFilePayloads', files: [{ name: 'a.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('hi') }] }, call());
    expect(await evaluate<string>('document.querySelector("#upload").files[0].name')).toBe('a.txt');
    await evaluate('globalThis.keptFiles = document.querySelector("#upload").files');
    await performOnNode(page, registry, upload.ref, { kind: 'setInputFilePayloads', files: [] }, call());
    expect(await evaluate<number[]>('[globalThis.keptFiles.length, document.querySelector("#upload").files.length]')).toEqual([1, 0]);
    const target = await one(selectorNode('#dst'));
    await performOnNode(page, registry, (await one(selectorNode('#src'))).ref, { kind: 'dragTo', target: target.ref }, call());
    expect(await evaluate<string>('document.querySelector("#dst").dataset.dropped')).toBe('yes');
    await performOnNode(page, registry, (await one(selectorNode('#list'))).ref, { kind: 'scrollTo', edge: 'bottom' }, call());
    expect(await evaluate<number>('document.querySelector("#list").scrollTop')).toBeGreaterThan(400);
    const heading = await one(role('heading', 'Orders'));
    const measured = await measureViewportIntersection(page, heading.ref, registry, call());
    expect(measured.intersects).toBe(true);
  });

  it('uploads through a file chooser a button opens, and from paths', async () => {
    const pick = await one(role('button', 'Pick file'));
    await performOnNode(page, registry, pick.ref, { kind: 'setInputFilePayloads', files: [{ name: 'b.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('b') }] }, call());
    expect(await evaluate<string>('document.querySelector("#hidden-upload").files[0].name')).toBe('b.txt');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-')), 'c.txt');
    writeFileSync(file, 'c');
    await performOnNode(page, registry, (await one(selectorNode('#upload'))).ref, { kind: 'setInputFiles', paths: [file] }, call());
    expect(await evaluate<string>('document.querySelector("#upload").files[0].name')).toBe('c.txt');
    await expect(performOnNode(page, registry, (await one(selectorNode('#upload'))).ref, { kind: 'setInputFiles', paths: ['/no/such/file'] }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('swipes the page, and reports a frame that is not there', async () => {
    await evaluate('window.scrollTo(0, 0)');
    await performOnNode(page, registry, { id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, call());
    await expect.poll(() => evaluate<number>('window.scrollY')).toBeGreaterThan(0);
    await evaluate('window.scrollTo(0, 0)');
    await expect(find(frameNode('#missing', role('button')))).rejects.toMatchObject({ code: 'FRAME_NOT_FOUND' });
  });

  it('captures a masked PNG, and refuses a clip outside the page', async () => {
    const blob = await captureScreenshot(page, {}, call());
    expect(blob.type).toBe('image/png');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes.subarray(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    const full = await captureScreenshot(page, { fullPage: true }, call());
    expect(full.size).toBeGreaterThan(0);
    await expect(captureScreenshot(page, { clip: { x: 99_999, y: 99_999, width: 10, height: 10 } }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await leftovers(page)).toEqual(['undefined', 0, 0]);
  });

  it('navigates back and forward', async () => {
    await page.navigate(`${origin}/second`, { timeoutMs: 10_000, waitUntil: 'load' });
    expect(page.url()).toBe(`${origin}/second`);
    await page.back({ timeoutMs: 10_000 });
    expect(page.url()).toBe(`${origin}/`);
    await page.forward({ timeoutMs: 10_000 });
    expect(page.url()).toBe(`${origin}/second`);
  });
});

describe('CdpPage regressions on real Chromium', () => {
  async function tab(pathname: string): Promise<CdpPage> {
    const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
    const opened = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 } });
    await opened.navigate(`${origin}${pathname}`, { timeoutMs: 10_000, waitUntil: 'load' });
    return opened;
  }

  async function onlyNode(on: CdpPage, selector: string): Promise<SemanticNode> {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    const { nodes } = await locate(on, selectorNode(selector), { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) });
    expect(nodes).toHaveLength(1);
    return nodes[0]!;
  }

  async function nodesOn(on: CdpPage, expression: LocatorExpression): Promise<readonly SemanticNode[]> {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    return (await locate(on, expression, { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })).nodes;
  }

  function messages(error: unknown): string[] {
    const out: string[] = [];
    for (let at = error; at instanceof Error; at = at.cause) out.push(at.message);
    return out;
  }

  it('fills sensitive values without key events and respects beforeinput preventDefault', async () => {
    const own = await tab('/refuses-insert');
    try {
      const methods: string[] = [];
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => {
        methods.push(method);
        return send(method, params);
      }) as typeof own.session.send;
      const field = await onlyNode(own, '#f');
      await performOnNode(own, registry, field.ref, { kind: 'fill', value: 's3cret', sensitive: true }, call());
      expect(methods).not.toContain('Input.dispatchKeyEvent');
      expect(methods).toContain('Input.insertText');
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.keys')).toBe(0);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#f").value')).toBe('s3cret');
      const cancelled = await onlyNode(own, '#cancel');
      await performOnNode(own, registry, cancelled.ref, { kind: 'fill', value: 'blue', sensitive: false }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#cancel").value')).toBe('');
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.events')).toEqual(['beforeinput']);
    } finally {
      await own.close();
    }
  });

  it('runs the change handler of a select and a file input and the focus and blur handlers of an editor with user activation, as a person\'s input does', async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-')), 'photo.png');
    writeFileSync(file, 'x');
    const choices: readonly (readonly [string, Parameters<typeof performOnNode>[3], string?])[] = [
      ['#mode', { kind: 'selectOption', value: 'Fullscreen' }],
      ['#file', { kind: 'setInputFilePayloads', files: [{ name: 'clip.webm', mimeType: 'video/webm', buffer: new TextEncoder().encode('x') }] }],
      ['#file', { kind: 'setInputFiles', paths: [file] }],
      ['#file', { kind: 'setInputFilePayloads', files: [] }],
      ['#draft', { kind: 'focus' }],
      ['#draft', { kind: 'press', key: 'End' }],
      ['#draft', { kind: 'fill', value: 'Note', sensitive: false }],
      ['#draft', { kind: 'blur' }, 'document.querySelector("#draft").focus()'],
    ];
    for (const [selector, action, setup] of choices) {
      const own = await tab('/activation');
      try {
        if (setup !== undefined) await own.evaluateMainWorld(own.mainFrame, setup);
        await performOnNode(own, registry, (await onlyNode(own, selector)).ref, action, call());
        expect(await own.evaluateMainWorld<boolean | null>(own.mainFrame, 'globalThis.active'), action.kind).toBe(true);
      } finally {
        await own.close();
      }
    }
  });

  it('locates, taps, swipes, captures, and sets the clock on a page that declares a top-level class named after every built-in', async () => {
    const own = await tab('/page-classes');
    try {
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, 'Map === globalThis.Map || Element === globalThis.Element')).toBe(false);
      const [save] = await nodesOn(own, role('button', 'Save'));
      await performOnNode(own, registry, save!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("button").textContent')).toBe('Saved');
      await performOnNode(own, registry, { id: ROOT_NODE_ID, revision: '' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 200 }, call());
      await expect.poll(() => own.evaluateMainWorld<number>(own.mainFrame, 'window.scrollY')).toBeGreaterThan(0);
      expect((await captureScreenshot(own, {}, call())).size).toBeGreaterThan(0);
      await own.applyClock({ method: 'setFixedTime', ms: 86_400_000 });
      expect(await own.clockNow()).toBe(86_400_000);
    } finally {
      await own.close();
    }
  });

  it.each(Object.keys(LIBRARIES))('locates, fills, taps, and captures on a page whose library overrides globals and prototypes: %s', async (pathname) => {
    const own = await tab(pathname);
    try {
      const [note] = await nodesOn(own, role('textbox', 'Note'));
      await performOnNode(own, registry, note!.ref, { kind: 'fill', value: 'ship it', sensitive: false }, call());
      const [save] = await nodesOn(own, role('button', 'Save'));
      await performOnNode(own, registry, save!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#note").value + document.querySelector("button").textContent')).toBe('ship itSaved');
      expect((await captureScreenshot(own, {}, call())).size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('reaches a closed shadow root after going back and after document.open(), and leaves the page nothing to read it by', async () => {
    const own = await tab('/closed-button');
    try {
      expect(await nodesOn(own, role('button', 'Pay'))).toHaveLength(1);
      await own.navigate(`${origin}/number`, { timeoutMs: 10_000, waitUntil: 'load' });
      await own.back({ timeoutMs: 10_000 });
      expect(await nodesOn(own, role('button', 'Pay'))).toHaveLength(1);
      await own.evaluateMainWorld(own.mainFrame, `{
        document.open();
        document.write('<div id="host"></div>');
        document.close();
        document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML = '<button>Rewritten</button>';
      }`);
      const [rewritten] = await nodesOn(own, role('button', 'Rewritten'));
      await performOnNode(own, registry, rewritten!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `[globalThis, document.querySelector('#host')]
        .flatMap((value) => Object.getOwnPropertySymbols(value)).map((symbol) => String(symbol)).filter((name) => name.includes('e2e'))`)).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it('reaches a closed shadow root an opener attaches in a popup that is still paused at its start', async () => {
    const own = await tab('/plain');
    const { root } = browser.connection;
    const attached = new Promise<{ readonly targetId: string; readonly sessionId: string }>((resolve) => {
      root.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
        if (targetInfo.openerId === own.targetId) resolve({ targetId: targetInfo.targetId, sessionId });
      });
    });
    try {
      await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      const opened = own.evaluateMainWorld(own.mainFrame, `{
        const popup = window.open('about:blank');
        const host = popup.document.createElement('div');
        popup.document.body.append(host);
        host.attachShadow({ mode: 'closed' }).innerHTML = '<button>Pay</button>';
      }`);
      const popup = await CdpPage.attach({ connection: browser.connection, ...await attached });
      await opened;
      expect(await nodesOn(popup, role('button', 'Pay'))).toHaveLength(1);
      await popup.close();
    } finally {
      await root.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      await own.close();
    }
  });

  it.each([
    ['as it loaded', ''],
    ['whose library replaced Event', 'window.Event = function () {}'],
  ])('waits for an element that requestAnimationFrame moves on a clock installed on a page %s', async (_, library) => {
    const own = await tab('/slides-in');
    try {
      await own.evaluateMainWorld(own.mainFrame, library);
      await own.applyClock({ method: 'install', ms: Date.parse('2024-02-02T08:00:00Z') });
      const apply = await onlyNode(own, '#apply');
      await own.evaluateMainWorld(own.mainFrame, 'globalThis.slide()');
      await performOnNode(own, registry, apply.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.appliedAt')).toBe(300);
    } finally {
      await own.close();
    }
  });

  it('reads the dialog opened from inside another showModal() as the one on top', async () => {
    const own = await tab('/nested-modals');
    try {
      const { root } = await observePage(own, registry, { testIdAttribute: 'data-testid', site: origin, base64Transfer: true }, {}, call());
      const tree = JSON.stringify(root);
      expect(tree).toContain('Inner');
      expect(tree).not.toContain('Outer');
    } finally {
      await own.close();
    }
  });

  it('reads inline text as an action while the page keeps a handler in its onclick property', async () => {
    const own = await tab('/onclick-property');
    const tree = async (): Promise<string> => {
      const { root } = await observePage(own, registry, { testIdAttribute: 'data-testid', site: origin, base64Transfer: true }, {}, call());
      return JSON.stringify(root);
    };
    try {
      expect(await tree()).toContain('"resend"');
      await own.evaluateMainWorld(own.mainFrame, "document.querySelector('#wired').onclick = null");
      const cleared = await tree();
      expect(cleared).toContain('Or resend the code');
      expect(cleared).not.toContain('"resend"');
      const wired = "document.querySelector('#wired')";
      await own.evaluateMainWorld(own.mainFrame, `${wired}.setAttribute('onclick', ''); ${wired}.onclick = () => {}; ${wired}.removeAttribute('onclick')`);
      expect(await tree()).not.toContain('"resend"');
    } finally {
      await own.close();
    }
  });

  it('hands the page no element of a closed shadow root as it looks for onclick handlers, and still finds them', async () => {
    const own = await tab('/onclick-property');
    const tree = async (): Promise<string> => {
      const { root } = await observePage(own, registry, { testIdAttribute: 'data-testid', site: origin, base64Transfer: true }, {}, call());
      return JSON.stringify(root);
    };
    try {
      await own.evaluateMainWorld(own.mainFrame, `{
        globalThis.handed = [];
        const take = (target) => handed.push(target?.getRootNode?.().querySelector?.('input')?.value ?? String(target));
        const native = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick');
        Object.defineProperty(HTMLElement, Symbol.hasInstance, { value: (target) => take(target) > 0 });
        Object.defineProperty(HTMLElement.prototype, 'onclick', { ...native, get() { take(this); return native.get.call(this); } });
        const host = document.createElement('div');
        document.body.append(host);
        const root = host.attachShadow({ mode: 'closed' });
        root.innerHTML = '<input type="password" value="secret"><p>Read <span>terms</span> or <span id="help">ask us</span></p>';
        root.querySelector('#help').onclick = () => {};
      }`);
      const wired = await tree();
      expect(wired).toContain('"resend"');
      expect(wired).toContain('"ask us"');
      expect(wired).toContain('terms');
      expect(wired).not.toContain('"terms"');
      await own.evaluateMainWorld(own.mainFrame, `{
        const wired = document.querySelector('#wired');
        wired.setAttribute('onclick', '');
        wired.removeAttribute('onclick');
      }`);
      expect(await tree()).not.toContain('"resend"');
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'handed')).toEqual([]);
    } finally {
      await own.close();
    }
  });
  it('keeps a sensitive value with quotes and backslashes out of a refused fill and its causes', async () => {
    const own = await tab('/number');
    const secret = 'p"a\\ss\nword';
    try {
      const field = await onlyNode(own, '#n');
      const refused = await performOnNode(own, registry, field.ref, { kind: 'fill', value: secret, sensitive: true }, call()).catch((caught: unknown) => caught);
      expect(refused).toMatchObject({ code: 'NOT_ACTIONABLE' });
      const text = messages(refused).join('\n');
      expect(text).toContain('Cannot type text into input[type=number]');
      for (const form of [secret, JSON.stringify(secret), JSON.stringify(secret).slice(1, -1)]) expect(text).not.toContain(form);
    } finally {
      await own.close();
    }
    const quoted = new Error(`the input does not take ${JSON.stringify(secret)} (raw: ${secret})`, { cause: new Error(secret) });
    const scrubbed = classifyCdpActionError(quoted, { kind: 'fill', value: secret, sensitive: true }, false);
    expect(scrubbed.cause).toBeUndefined();
    expect(scrubbed.message).not.toContain(secret);
    expect(scrubbed.message).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(scrubbed.message).toContain('[redacted]');
  });

  it('ends a tap that starts a navigation once the new page commits, before its streamed HTML finishes', async () => {
    const own = await tab('/to-streamed');
    try {
      await performOnNode(own, registry, (await onlyNode(own, 'a')).ref, { kind: 'tap' }, call());
      expect(own.url()).toBe(`${origin}/streamed`);
      await performOnNode(own, registry, (await onlyNode(own, '#buy')).ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#buy").textContent')).toBe('Added');
    } finally {
      await own.close();
    }
  });

  it('ends a tap whose handler goes back to a same-document entry or routes through an intercepted navigation, while the page still loads', async () => {
    for (const [pathname, taps, url] of [['/filters', ['#open', '#close'], '/filters'], ['/router', ['a'], '/router/report']] as const) {
      const own = await tab('/plain');
      try {
        await own.navigate(`${origin}${pathname}`, { timeoutMs: 10_000, waitUntil: 'domcontentloaded' });
        for (const selector of taps) await performOnNode(own, registry, (await onlyNode(own, selector)).ref, { kind: 'tap' }, call());
        expect(own.url()).toBe(`${origin}${url}`);
      } finally {
        await own.close();
      }
    }
  });

  it.each([
    { state: 'disables', attributes: 'role="textbox" contenteditable="false" aria-disabled="true"', reason: 'it is disabled', unlock: `note.removeAttribute('aria-disabled')` },
    { state: 'marks read-only', attributes: 'role="textbox" contenteditable="false" aria-readonly="true"', reason: 'it is read-only', unlock: `note.removeAttribute('aria-readonly')` },
    { state: 'hides', attributes: 'hidden', reason: 'it is not visible', unlock: 'note.hidden = false' },
  ])('waits for an editor the app $state and makes uneditable while it loads', async ({ attributes, reason, unlock }) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div id="note" ${attributes}>Loading</div>'`,
      );
      const note = (await onlyNode(own, '#note')).ref;
      const callRegistryOp = own.callRegistryOp.bind(own);
      let checked: (state: unknown) => void = () => undefined;
      const firstCheck = new Promise<unknown>((resolve) => {
        checked = resolve;
      });
      own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
        const result = await callRegistryOp(frameId, registryId, opName, args, dispatch);
        if (opName === 'checkEditable') checked(result);
        return result;
      }) as typeof own.callRegistryOp;
      const filled = performOnNode(own, registry, note, { kind: 'fill', value: 'Draft', sensitive: false }, call());
      expect(await firstCheck).toEqual({ ok: false, reason });
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        const note = document.querySelector('#note');
        ${unlock};
        note.contentEditable = 'true';
      })()`);
      await filled;
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#note').textContent`)).toBe('Draft');
    } finally {
      await own.close();
    }
  });

  it.each([
    { stands: 'a select', placeholder: '<input disabled id="plan" placeholder="Loading plans...">', check: 'checkSelect', action: { kind: 'selectOption', value: 'Pro' }, replacement: '<select id="plan"><option>Free</option><option>Pro</option></select>' },
    { stands: 'a text field', placeholder: '<input disabled id="plan" type="button" value="Loading plans...">', check: 'checkEditable', action: { kind: 'fill', value: 'Pro', sensitive: false }, replacement: '<input id="plan">' },
  ] as const)('waits on a disabled placeholder that stands in for $stands until the app replaces it', async ({ placeholder, check, action, replacement }) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<label>Plan ${placeholder}</label>'`);
      const plan = (await onlyNode(own, '#plan')).ref;
      const callRegistryOp = own.callRegistryOp.bind(own);
      let checked: (state: unknown) => void = () => undefined;
      const firstCheck = new Promise<unknown>((resolve) => {
        checked = resolve;
      });
      own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
        const result = await callRegistryOp(frameId, registryId, opName, args, dispatch);
        if (opName === check) checked(result);
        return result;
      }) as typeof own.callRegistryOp;
      const acted = performOnNode(own, registry, plan, action, call());
      expect(await firstCheck).toEqual({ ok: false, reason: 'it is disabled' });
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#plan').outerHTML = '${replacement}'`);
      await expect(acted).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    } finally {
      await own.close();
    }
  });

  it('withholds a capture when a frame could not be masked, even once that frame went away', async () => {
    const own = await tab('/mask-fails');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const frame = own.frames().find((candidate) => candidate.frameId !== own.mainFrame)!;
      await own.evaluateIsolated(frame.frameId, "globalThis.e2eRemoveMasks = () => { frameElement.remove(); throw new Error('no masks here'); }");
      await expect(captureScreenshot(own, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(own.frames()).toHaveLength(1);
    } finally {
      await own.close();
    }
  });

  it('withholds a capture past the viewport during which the viewport scrolled', async () => {
    const own = await tab('/scrolls');
    try {
      await expect(captureScreenshot(own, { fullPage: true }, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('the page scrolled') });
    } finally {
      await own.close();
    }
  });

  it('captures past the viewport through a resize that left every secure field under its mask, and withholds one that did not', async () => {
    const held = await tab('/frame-resizes');
    try {
      await expect.poll(() => held.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const full = await captureScreenshot(held, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
      expect(await held.evaluateMainWorld<string>(held.mainFrame, 'document.querySelector("iframe").style.width')).toBe('300px');
    } finally {
      await held.close();
    }
    const moved = await tab('/frame-reflows');
    try {
      await expect.poll(() => moved.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await expect(captureScreenshot(moved, { fullPage: true }, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('away from its mask') });
    } finally {
      await moved.close();
    }
    const masked = await tab('/frame-resizes');
    try {
      await expect.poll(() => masked.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await expect(captureScreenshot(masked, { fullPage: true, masks: ['body'] }, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('can move a masked element') });
    } finally {
      await masked.close();
    }
  });

  it('captures past the viewport through the single pixel Chromium sizes the view to before it', async () => {
    const own = await tab('/frame-one-pixel');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const full = await captureScreenshot(own, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("iframe").style.width')).toBe('300px');
    } finally {
      await own.close();
    }
  });

  it('withholds a capture of a password field in a closed shadow root the markup declared, and masks one a script attached', async () => {
    const declared = await tab('/declared-closed');
    try {
      await expect(captureScreenshot(declared, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('closed shadow root') });
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
      const observed = await observePage(declared, registry, settings, { pixels: true }, call());
      expect(observed.pixels).toBeUndefined();
    } finally {
      await declared.close();
    }
    const attached = await tab('/attached-closed');
    try {
      const blob = await captureScreenshot(attached, {}, call());
      expect(blob.size).toBeGreaterThan(0);
    } finally {
      await attached.close();
    }
  });

  it.each([
    ['is drawn only once the masks ended its animation', '/declared-closed-animated'],
    ['is in a document that names elements in lower case', '/declared-closed.xhtml'],
  ])('withholds a capture of a declared closed root\'s password field that %s', async (_case, pathname) => {
    const own = await tab(pathname);
    try {
      await expect(captureScreenshot(own, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('no mask reaches') });
    } finally {
      await own.close();
    }
  });

  it('forgets the frames inside a frame that loaded another document, with no word that they detached', async () => {
    const own = await tab('/nests');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      const emit = own.session.emit.bind(own.session);
      own.session.emit = (event, params) => {
        if (event !== 'Page.frameDetached') emit(event, params);
      };
      await own.evaluateMainWorld<void>(own.mainFrame, `document.querySelector('#outer').src = '/plain'`);
      await expect.poll(() => own.frames().find((frame) => frame.frameId !== own.mainFrame && frame.url === `${origin}/plain`)?.mainWorldId).toBeDefined();
      expect(own.frames()).toHaveLength(2);
      const blob = await captureScreenshot(own, {}, call());
      expect(blob.size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('times out a frame chain whose frame the deadline left unread, never calling the frame missing', async () => {
    const own = await tab('/busy-frame');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await own.evaluateMainWorld<void>(own.mainFrame, `document.querySelector('#busy').contentWindow.postMessage('spin', '*')`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
      await expect(locate(own, frameNode('#busy', selectorNode('p')), { registry, settings, deadline: Date.now() + 500, signal: new AbortController().signal }))
        .rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    } finally {
      await own.close();
    }
  });

  it('forgets the session of a frame inside an out-of-process frame that came back to the page\'s own site', async () => {
    const own = await tab('/pays');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      const children = own.allSessions().filter((session) => session !== own.session);
      expect(children).toHaveLength(2);
      let detached = 0;
      for (const child of children) child.onDetach(() => { detached += 1; });
      await own.evaluateMainWorld<void>(own.mainFrame, `document.querySelector('#bank').src = '/plain'`);
      await expect.poll(() => own.frames().find((frame) => frame.frameId !== own.mainFrame && frame.url === `${origin}/plain`)?.mainWorldId).toBeDefined();
      expect(own.frames()).toHaveLength(2);
      expect(own.allSessions()).toEqual([own.session]);
      expect(detached).toBe(2);
      const blob = await captureScreenshot(own, {}, call());
      expect(blob.size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('fails a fill as stale when the app took away the frame the field was in, so the field is located again', async () => {
    const own = await tab('/two-frames');
    try {
      const [field] = await nodesOn(own, frameNode('#b', selectorNode('#f')));
      await own.evaluateMainWorld<void>(own.mainFrame, `document.querySelector('#b').remove()`);
      await expect(performOnNode(own, registry, field!.ref, { kind: 'fill', value: 'hello', sensitive: false }, call())).rejects.toMatchObject({ code: 'NODE_STALE' });
    } finally {
      await own.close();
    }
  });

  it('reads an iframe still loading its first document as stale, not empty, and reads it once it loads', async () => {
    const own = await tab('/plain');
    const held = new Promise<ServerResponse>((resolve) => {
      holdResponse = resolve;
    });
    try {
      await own.evaluateMainWorld<void>(own.mainFrame, `document.body.append(Object.assign(document.createElement('iframe'), { id: 'late', src: '/held' }))`);
      const response = await held;
      await expect.poll(() => own.frames().some((frame) => frame.url === '' && frame.loading)).toBe(true);
      await expect(nodesOn(own, frameNode('#late', selectorNode('button')))).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><button>Accept</button><button>Reject</button>');
      await expect.poll(() => nodesOn(own, frameNode('#late', selectorNode('button'))).then((nodes) => nodes.length, () => -1)).toBe(2);
    } finally {
      holdResponse = undefined;
      void held.then((response) => { if (!response.writableEnded) response.end(); });
      await own.close();
    }
  });

  it('fails a tap as stale when the pointer\'s arrival remounts the button, and taps the new one', async () => {
    const own = await tab('/remounts');
    const taps = (): Promise<number> => own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps');
    try {
      const first = await onlyNode(own, '#b');
      await expect(performOnNode(own, registry, first.ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'NODE_STALE' });
      expect(await taps()).toBe(0);
      await performOnNode(own, registry, (await onlyNode(own, '#b')).ref, { kind: 'tap' }, call());
      expect(await taps()).toBe(1);
    } finally {
      await own.close();
    }
  });

  it.each(['/disables-on-hover', '/disables-on-pointermove', '/disables-on-mousemove', '/flees-pointer'])('presses nothing on a button that keeps refusing the pointer as it enters (%s)', async (route) => {
    const own = await tab(route);
    try {
      const [button] = await nodesOn(own, role('button', 'Save'));
      await expect(performOnNode(own, registry, button!.ref, { kind: 'tap' }, call(1_000))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(0);
      expect(own.mouse.pressed()).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it.each([
    ['tap', ''],
    ['doubleTap', ''],
    ['tap', 'button:disabled { pointer-events: none }'],
  ] as const)('presses once on a %s when a window capture pointerdown handler disables the button for the press (style %j)', async (kind, style) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>${style}</style><button>Place order</button>';
        globalThis.orders = 0;
        window.addEventListener('pointerdown', (event) => {
          const button = event.target.closest('button');
          if (!button || button.disabled) return;
          globalThis.orders += 1;
          button.disabled = true;
          setTimeout(() => { button.disabled = false; }, 1_000);
        }, true)`);
      const [button] = await nodesOn(own, role('button', 'Place order'));
      await performOnNode(own, registry, button!.ref, { kind }, call(3_000));
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.orders')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it.each(['tap', 'doubleTap'] as const)('does not repeat a %s whose first press landed in a frame the button uncovered', async (kind) => {
    const own = await tab('/uncovers-frame');
    try {
      const [button] = await nodesOn(own, role('button', 'Save'));
      await expect(performOnNode(own, registry, button!.ref, { kind }, call())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it.each([
    { kind: 'doubleTap', count: 2 },
    { kind: 'multiTap', count: 3 },
  ] as const)('sends every press of a $kind before the page answers the first press', async (action) => {
    const own = await tab('/counts-presses');
    const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
    try {
      const [photo] = await nodesOn(own, role('button', 'Photo 3'));
      const sent: string[] = [];
      let sentBeforeFirstAnswer: string[] | undefined;
      own.session.send = (async (method: string, params?: { type?: string }) => {
        if (method !== 'Input.dispatchMouseEvent' || params?.type === 'mouseMoved') return send(method, params);
        sent.push(String(params?.type));
        const result = await send(method, params);
        sentBeforeFirstAnswer ??= [...sent];
        return result;
      }) as typeof own.session.send;
      await performOnNode(own, registry, photo!.ref, action.kind === 'multiTap' ? { kind: 'multiTap', count: action.count } : { kind: 'doubleTap' }, call());
      expect(sentBeforeFirstAnswer).toEqual(Array.from({ length: action.count }, () => ['mousePressed', 'mouseReleased']).flat());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'out.textContent')).toBe(`${action.count} on Photo 3`);
    } finally {
      await own.close();
    }
  });

  it.each(['before', 'while'] as const)('does not repeat a tap that landed in a frame when another tap, sent %s the first was prepared, was blocked', async (sent) => {
    const own = await tab('/uncovers-frame');
    const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
    const prepare = own.callNodeOpForObject.bind(own);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      const [button] = await nodesOn(own, role('button', 'Save'));

      own.session.send = ((method: string, params?: unknown) => (method.startsWith('Input.') ? held.then(() => send(method, params)) : send(method, params))) as typeof own.session.send;
      let other = sent === 'before' ? own.mouse.click(500, 500) : undefined;
      own.callNodeOpForObject = async (...args) => {
        const result = await prepare(...args);
        if (args[2] !== 'guardPress') return result;
        release();
        await (other ??= own.mouse.click(500, 500));
        return result;
      };

      await expect(performOnNode(own, registry, button!.ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(1);
    } finally {
      release();
      await own.close();
    }
  });

  it.each([
    { press: 'a tap the page never got', route: '/flees-pointer', name: 'Save', kind: 'tap', code: 'NOT_ACTIONABLE', taps: 0, wait: 1, another: false },
    { press: 'a tap that landed', route: '/flees-pointer', name: 'Other', kind: 'tap', code: 'ACTION_MAY_HAVE_COMMITTED', taps: 1, wait: 1, another: false },
    { press: 'a double tap whose first press landed in a frame', route: '/uncovers-frame', name: 'Save', kind: 'doubleTap', code: 'ACTION_MAY_HAVE_COMMITTED', taps: 1, wait: 1, another: false },
    { press: 'a tap that landed in a frame as another tap was blocked', route: '/uncovers-frame', name: 'Save', kind: 'tap', code: 'ACTION_MAY_HAVE_COMMITTED', taps: 1, wait: 2, another: true },
  ] as const)('reports $press as $code when its timeout ends in the wait after it', async ({ route, name, kind, code, taps, wait, another }) => {
    const own = await tab(route);
    const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let waits = 0;
    let other: Promise<unknown> | undefined;

    onTestFinished(() => void vi.useRealTimers());

    try {
      const [button] = await nodesOn(own, role('button', name));

      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      own.session.send = ((method: string, params?: unknown) => {
        if (method !== 'Page.enable') return send(method, params);
        waits += 1;
        if (waits === wait) queueMicrotask(() => vi.advanceTimersByTime(9_800));
        else if (another) other = performAtPoint(own, { x: 500, y: 500 }, { kind: 'tap' }, call()).catch(() => undefined);
        else return send(method, params);
        return held.then(() => send(method, params));
      }) as typeof own.session.send;

      await expect(performOnNode(own, registry, button!.ref, { kind }, call(10_000))).rejects.toMatchObject({ code });
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(taps);
    } finally {
      release();
      vi.useRealTimers();
      await other;
      await own.close();
    }
  });

  it('leaves a checkbox checked that the app checked as it moved away from the pointer', async () => {
    const own = await tab('/checks-on-hover');
    try {
      await performOnNode(own, registry, (await onlyNode(own, '#box')).ref, { kind: 'check' }, call(2_000));
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, 'document.querySelector("#box").checked')).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('moves the pointer before a press where it rested once a new document loaded under it', async () => {
    const own = await tab('/tracks-pointer');
    try {
      for (const load of ['first', 'again'] as const) {
        if (load === 'again') await own.navigate(`${origin}/tracks-pointer`, { timeoutMs: 10_000, waitUntil: 'load' });
        await performOnNode(own, registry, (await onlyNode(own, '#board')).ref, { kind: 'tap' }, call());
        expect(await own.evaluateMainWorld<string>(own.mainFrame, 'board.dataset.stroke'), load).toBe('stroke at 150,100');
      }
    } finally {
      await own.close();
    }
  });

  it('refuses to select an option marked aria-disabled', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<select id="ship"><option>Mail</option><option aria-disabled="true">Rush</option></select>'`);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#ship')).ref, { kind: 'selectOption', value: 'Rush' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not enabled'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ship').value`)).toBe('Mail');
    } finally {
      await own.close();
    }
  });

  it('says why an option could not be selected when the call ends during a later check', async () => {
    const own = await tab('/plain');

    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<select id="ship"><option>Mail</option><option aria-disabled="true">Rush</option></select>'`);
      const ship = (await onlyNode(own, '#ship')).ref;
      const callRegistryOp = own.callRegistryOp.bind(own);
      const ending = new AbortController();
      let checked = false;
      own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
        if (opName === 'checkSelect' && checked) {
          ending.abort(new EngineError('OPERATION_TIMEOUT', 'the call ran out of time', { retryable: false }));

          return new Promise(() => undefined);
        }

        const result = await callRegistryOp(frameId, registryId, opName, args, dispatch);
        if (opName === 'checkSelect') checked = true;

        return result;
      }) as typeof own.callRegistryOp;

      await expect(performOnNode(own, registry, ship, { kind: 'selectOption', value: 'Rush' }, { ...call(), signal: ending.signal })).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not enabled'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ship').value`)).toBe('Mail');
    } finally {
      await own.close();
    }
  });

  it('checks and selects through native accessors, not ones the page defines on the control', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        customElements.define('digest-switch', class extends HTMLInputElement { get type() { return 'switch'; } }, { extends: 'input' });
        document.body.innerHTML = '<input type="checkbox" id="all"><input is="digest-switch" type="checkbox" id="digest"><select id="plan"><option>Basic</option><option id="pro" value="pro">Pro</option></select>';
        const all = document.querySelector('#all');
        all.indeterminate = true;
        const checked = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
        Object.defineProperty(all, 'checked', { configurable: true, set: checked.set, get() { return this.indeterminate || checked.get.call(this); } });
        const index = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
        window.indexWrites = 0;
        Object.defineProperty(document.querySelector('#plan'), 'selectedIndex', { configurable: true, get: index.get, set(i) { window.indexWrites++; index.set.call(this, i); } });
        Object.defineProperty(document.querySelector('#pro'), 'value', { configurable: true, get() { return { code: this.getAttribute('value') }; } });
      })()`);
      await performOnNode(own, registry, (await onlyNode(own, '#all')).ref, { kind: 'check' }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#digest')).ref, { kind: 'check' }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#plan')).ref, { kind: 'selectOption', value: { value: 'pro' } }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').get.call(document.querySelector('#all')),
        document.querySelector('#digest').checked,
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex').get.call(document.querySelector('#plan')),
        window.indexWrites,
      ]`)).toEqual([true, true, 1, 0]);
    } finally {
      await own.close();
    }
  });

  it('uploads to and selects by label on customized built-ins that override files and label', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        customElements.define('cv-picker', class extends HTMLInputElement {
          get files() { return [...super.files]; }
        }, { extends: 'input' });
        customElements.define('locale-option', class extends HTMLOptionElement {
          get label() { return 'Deutsch'; }
        }, { extends: 'option' });
        window.receipts = [];
        document.body.innerHTML = '<input id="cv" is="cv-picker" type="file" onchange="receipts.push(this.files.map((f) => f.name).join(\\',\\') || \\'No file\\')"><select id="lang"><option>French</option><option is="locale-option" value="de">German</option></select>';
      })()`);
      const cv = (await onlyNode(own, '#cv')).ref;
      await performOnNode(own, registry, cv, { kind: 'setInputFilePayloads', files: [{ name: 'cv.txt', mimeType: 'text/plain', buffer: Buffer.from('CV') }] }, call());
      await performOnNode(own, registry, cv, { kind: 'setInputFilePayloads', files: [] }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#lang')).ref, { kind: 'selectOption', value: { label: 'German' } }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[window.receipts, document.querySelector('#lang').value]`)).toEqual([['cv.txt', 'No file'], 'de']);
    } finally {
      await own.close();
    }
  });

  it('fills a textarea whose page-defined value getter hides part of its text, replacing all of the text', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<textarea id="tel">123-456</textarea>';
        const { get, set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
        Object.defineProperty(document.querySelector('#tel'), 'value', { configurable: true, set, get() { return get.call(this).replace(/\\D/g, ''); } });
      })()`);
      await performOnNode(own, registry, (await onlyNode(own, '#tel')).ref, { kind: 'fill', value: '555', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').get.call(document.querySelector('#tel'))`)).toBe('555');
    } finally {
      await own.close();
    }
  });

  it('keeps a scrolled multiple select where it is when selecting an option out of view, as Playwright does', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<select id="top" multiple size="4">' + ['Basil', 'Bacon', 'Corn', 'Feta', 'Ham', 'Kale', 'Olives', 'Onion', 'Pepper', 'Tuna'].map((name) => '<option' + (name === 'Tuna' ? ' selected' : '') + '>' + name + '</option>').join('') + '</select>';
        const top = document.querySelector('#top');
        top.scrollTop = top.scrollHeight;
        window.scrolledTo = top.scrollTop;
      })()`);
      await performOnNode(own, registry, (await onlyNode(own, '#top')).ref, { kind: 'selectOption', value: 'Basil' }, call());
      const [before, after, selected] = await own.evaluateMainWorld(own.mainFrame, `[window.scrolledTo, document.querySelector('#top').scrollTop, [...document.querySelector('#top').selectedOptions].map((option) => option.label)]`) as [number, number, string[]];
      expect(before).toBeGreaterThan(0);
      expect([after, selected]).toEqual([before, ['Basil']]);
    } finally {
      await own.close();
    }
  });

  it('refuses to select from an option inside a label-wrapped select rather than following the label to its select', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<label>Shipping <select id="ship" multiple><option value="standard" selected>Standard</option><option id="express" value="express">Express</option></select></label>'`);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#express')).ref, { kind: 'selectOption', value: { value: 'express' } }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('Element is not a <select> element'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ship').value`)).toBe('standard');
    } finally {
      await own.close();
    }
  });

  it.each([
    ['a label', '<label for="alerts">Send alerts</label><input type="checkbox" id="alerts" disabled>'],
    ['a switch label', '<label role="switch" aria-checked="false"><input type="checkbox" id="alerts" disabled hidden>Send alerts</label>'],
  ])('waits for the disabled control of a tapped %s before it taps', async (_kind, markup) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '${markup}'`);
      const label = (await onlyNode(own, 'label')).ref;
      const callRegistryOp = own.callRegistryOp.bind(own);
      let checked: (state: unknown) => void = () => undefined;
      const firstCheck = new Promise<unknown>((resolve) => {
        checked = resolve;
      });
      own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
        const result = await callRegistryOp(frameId, registryId, opName, args, dispatch);
        if (opName === 'probeActionable') checked(result);
        return result;
      }) as typeof own.callRegistryOp;
      const tapped = performOnNode(own, registry, label, { kind: 'tap' }, call());
      expect(await firstCheck).toMatchObject({ ok: false, reason: 'it is disabled' });
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#alerts').disabled = false`);
      await tapped;
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('#alerts').checked`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('checks visibility on the matched label, not the select it names, before selecting', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<label id="plan-label" for="plan">Plan</label><select id="plan" hidden><option>Basic</option><option>Pro</option></select>'
        + '<label id="size-label" for="size" hidden>Size</label><select id="size"><option>Small</option><option>Large</option></select>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#plan-label')).ref, { kind: 'selectOption', value: 'Pro' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#plan').value`)).toBe('Pro');
      await expect(performOnNode(own, registry, (await onlyNode(own, '#size-label')).ref, { kind: 'selectOption', value: 'Large' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('it is not visible'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#size').value`)).toBe('Small');
    } finally {
      await own.close();
    }
  });

  it('taps help text in an aria-disabled group, and refuses the widgets the group disables', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<div role="group" aria-disabled="true">'
        + '<span id="help" onclick="this.textContent = \\'Terms\\'">See terms</span><button>Buy</button>'
        + '<div role="button" tabindex="0"><span id="part">Gift</span></div>'
        + '<label id="remember"><input type="checkbox"> Remember me</label></div>'
        + '<table role="grid" aria-disabled="true"><tr><td id="cell">Row</td></tr></table>'
        + '<div contenteditable><div role="button" aria-disabled="true" id="save">Save</div></div>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#help')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#help").textContent')).toBe('Terms');
      for (const selector of ['button', '#part', '#remember', '#cell', '#save']) {
        await expect(performOnNode(own, registry, (await onlyNode(own, selector)).ref, { kind: 'tap' }, call(500)), selector).rejects.toMatchObject({
          code: 'NOT_ACTIONABLE',
          message: expect.stringContaining('it is disabled'),
        });
      }
    } finally {
      await own.close();
    }
  });

  it('refuses to check the text inside a non-button switch, as Playwright retargets only to buttons, checkboxes, and radios', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<div role="switch" tabindex="0" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\', \\'true\\')"><span id="wifi">Wi-Fi</span></div>'`);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#wifi')).ref, { kind: 'check' }, call(500))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('Not a checkbox or radio button'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('[role=switch]').getAttribute('aria-checked')`)).toBe('false');
    } finally {
      await own.close();
    }
  });

  it('presses the row a re-sort moved away from a pointer that rests on the point, not the row moved under it', async () => {
    const own = await tab('/resorts');
    const hits = (): Promise<string[]> => own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.hits');
    try {
      await performOnNode(own, registry, (await onlyNode(own, 'button >> nth=0')).ref, { kind: 'tap' }, call());
      const [arsenal] = await nodesOn(own, role('button', 'Bet Arsenal'));
      await own.evaluateIsolated(own.mainFrame, `{
        const hitTest = Document.prototype.elementFromPoint;
        const rows = document.querySelector('#rows');
        globalThis.armed = true;
        document.elementFromPoint = function (x, y) {
          if (globalThis.armed) {
            globalThis.armed = false;
            queueMicrotask(() => rows.append(rows.firstElementChild));
          }
          return hitTest.call(this, x, y);
        };
      }`);
      await performOnNode(own, registry, arsenal!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateIsolated<boolean>(own.mainFrame, 'globalThis.armed')).toBe(false);
      expect(await hits()).toEqual(['Bet Arsenal', 'Bet Arsenal']);
    } finally {
      await own.close();
    }
  });

  it('presses nothing on the row a re-sort moves under a touch tap before its touch, its lift, or its click lands', async () => {
    const own = await tab('/resorts');
    try {
      await own.session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      const hits = (): Promise<string[]> => own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.hits');
      const resort = 'rows.append(rows.firstElementChild)';
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      let before: { readonly type: string; readonly expression: string } | undefined;
      own.session.send = (async (method: string, params?: { type?: string }) => {
        if (before !== undefined && method === 'Input.dispatchTouchEvent' && params?.type === before.type) {
          const { expression } = before;
          before = undefined;
          await send('Runtime.evaluate', { expression });
        }
        return send(method, params);
      }) as typeof own.session.send;
      const tapOn = async (name: string): Promise<void> => {
        const [button] = await nodesOn(own, role('button', name));
        await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call(), { touchscreen: true });
      };
      for (const [type, expression, code] of [
        ['touchStart', resort, 'NODE_STALE'],
        ['touchStart', 'rows.replaceChildren(...[...rows.children].reverse().map((row) => row.cloneNode(true)))', 'NODE_STALE'],
        ['touchEnd', resort, 'ACTION_MAY_HAVE_COMMITTED'],
      ] as const) {
        before = { type, expression };
        await expect(tapOn('Bet Arsenal')).rejects.toMatchObject({ code });
        expect(before).toBeUndefined();
        expect(await hits()).toEqual([]);
      }
      await tapOn('Bet Spurs');
      expect(await hits()).toEqual(['Bet Spurs']);
      await own.evaluateMainWorld(own.mainFrame, 'hits.length = 0');

      for (const kind of ['tap', 'doubleTap'] as const) {
        await own.evaluateMainWorld(own.mainFrame, `addEventListener('pointerup', () => addEventListener('touchend', () => ${resort}, { once: true }), { capture: true, once: true })`);
        const [moved] = await nodesOn(own, role('button', 'Bet Arsenal'));
        await expect(performOnNode(own, registry, moved!.ref, { kind }, call(), { touchscreen: true })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
        expect(await hits()).toEqual([]);
      }
    } finally {
      await own.close();
    }
  });

  it('taps a card button before the overlay that the card mounts in the next script after the pointer enters', async () => {
    const own = await tab('/deferred-overlay');
    try {
      const [button] = await nodesOn(own, role('button', 'Blue jacket'));
      await own.evaluateIsolated(own.mainFrame, `{
        const card = document.querySelector('#card');
        const hitTest = Document.prototype.elementFromPoint;
        let entered = false;
        card.addEventListener('mouseenter', () => { entered = true; });
        document.elementFromPoint = function (x, y) {
          if (entered && window.event === undefined && card.childElementCount === 1) card.insertAdjacentHTML('beforeend', '<div style="position:absolute;inset:30% 0 0 0;background:#000a">Quick view</div>');
          return hitTest.call(this, x, y);
        };
      }`);
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(1);
      expect(await own.evaluateIsolated<string>(own.mainFrame, 'document.elementFromPoint(100, 80).textContent')).toBe('Quick view');
    } finally {
      await own.close();
    }
  });

  it('finishes a tap whose click opens an alert that the dialog handler answers later', async () => {
    const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
    let opened = (_dialog: CdpDialog): void => undefined;
    const shown = new Promise<CdpDialog>((resolve) => {
      opened = resolve;
    });
    const own = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 }, onDialog: (dialog) => opened(dialog) });
    try {
      await own.navigate(`${origin}/plain`, { timeoutMs: 10_000, waitUntil: 'load' });
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<button onclick="setTimeout(() => alert(\\'Saved\\'))">Save</button>'`);
      const [button] = await nodesOn(own, role('button', 'Save'));
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => (method === 'Page.enable' ? shown.then(() => send(method, params)) : send(method, params))) as typeof own.session.send;
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call(2_000));
      const dialog = await shown;
      expect(dialog.message()).toBe('Saved');
      await dialog.accept();
    } finally {
      await own.close();
    }
  });

  it('still taps a button whose label changes on hover (e.g. Following -> Unfollow)', async () => {
    const own = await tab('/renames-on-hover');
    try {
      const [button] = await nodesOn(own, role('button', 'Save'));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it.each([
    { route: '/busy-on-hover', reserve: role('button', 'Reserve') },
    { route: '/busy-on-hover-frame', reserve: frameNode('#f', role('button', 'Reserve')) },
  ])('still taps a button that marks itself aria-disabled as the pointer enters ($route)', async ({ route, reserve }) => {
    const own = await tab(route);
    try {
      const [button] = await nodesOn(own, reserve);
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.taps')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('taps a fully visible shape inside a nested svg without scrolling the page', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0;height:1600px}</style><svg width="600" height="560"><svg x="50" y="420" width="120" height="120"><rect id="tile" width="120" height="120" onclick="this.dataset.scrollY = String(scrollY)"/></svg></svg>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#tile')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#tile').dataset.scrollY`)).toBe('0');
    } finally {
      await own.close();
    }
  });

  it('scrolls a whole textarea below the fold into view when it fills it', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<div style="height:1500px"></div><textarea id="ta" rows="6"></textarea><div style="height:1500px"></div>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#ta')).ref, { kind: 'fill', value: 'first\nsecond\nthird', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `(() => { const box = document.querySelector('#ta').getBoundingClientRect(); return [document.querySelector('#ta').value, box.top >= 0 && box.bottom <= innerHeight]; })()`)).toEqual(['first\nsecond\nthird', true]);
      } finally {
        await own.close();
      }
    });

  it.each([
    ['a CSS zoom', 'div', 'zoom:1.25', ''],
    ['a rotation', 'div', 'rotate:5deg', ''],
    ['an overflow clip margin', 'div', 'height:30px;overflow:clip;overflow-clip-margin:20px', ''],
    ['an inline display', 'span', '', ''],
    ['a fractional height the button fills', 'div', 'height:33.33px', 'height:100%'],
    ['a CSS zoom and a fractional height the button fills', 'div', 'zoom:1.3;height:33.33px', 'height:100%'],
    ['a translation and a CSS zoom', 'div', 'transform:translate3d(4px,6px,0);zoom:1.5', ''],
    ['a translation and a fractional height the button fills', 'div', 'transform:translate(4px,6px);height:33.33px', 'height:100%'],
  ])('taps a fully visible button inside an overflow-hidden menu with %s without scrolling the page', async (_, tag, style, button) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0;height:1800px;padding-top:500px}#menu{margin-left:120px;width:280px;height:100px;overflow:hidden;border:1px solid}button{display:block;width:120px;height:40px}</style><${tag} id="menu" style="${style}"><button id="save" style="${button}" onclick="this.dataset.scrollY = String(scrollY)">Save</button></${tag}>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#save')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#save').dataset.scrollY`)).toBe('0');
    } finally {
      await own.close();
    }
  });

  it.each(['100%', '320px'])('taps an item %s wide hidden in a scrolling menu without scrolling the page, which closes the menu', async (width) => {
    const own = await tab('/reviewers');
    try {
      await own.evaluateMainWorld(own.mainFrame, `for (const item of document.querySelectorAll('#menu > button')) item.style.width = '${width}'`);
      await performOnNode(own, registry, (await onlyNode(own, '#menu > :nth-child(45)')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<[string, number]>(own.mainFrame, `[document.querySelector('#picked').textContent, scrollY]`)).toEqual(['reviewer-45', 0]);
    } finally {
      await own.close();
    }
  });

  it('taps and hovers a row below the fold on a page that turns off pointer events while it scrolls', async () => {
    const own = await tab('/scroll-lock');
    try {
      await performOnNode(own, registry, (await onlyNode(own, '#plan-30')).ref, { kind: 'tap' }, call(5_000));
      const plan = (await onlyNode(own, '#plan-45')).ref;
      await performOnNode(own, registry, plan, { kind: 'hover' }, call(5_000));
      await expect.poll(async () => {
        await performOnNode(own, registry, plan, { kind: 'hover' }, call(5_000));
        return own.evaluateMainWorld<[string, string | undefined]>(own.mainFrame, `[document.querySelector('#out').textContent, document.querySelector('#plan-45').dataset.hovered]`);
      }, { timeout: 10_000 }).toEqual(['picked 30', 'yes']);
    } finally {
      await own.close();
    }
  });

  it('taps an item in an overflow-hidden group hidden in a scrolling menu on a smooth-scrolling page without scrolling the page', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>html{scroll-behavior:smooth} body{margin:0;height:2000px} #menu{position:absolute;top:380px;left:20px;width:260px;height:160px;overflow:auto} .group{overflow:hidden;margin:8px} .group button{display:block;height:40px}</style><output>none</output><div id="menu"><div class="group"><button>Alice</button><button>Bob</button><button>Carol</button></div><div class="group"><button>Dave</button><button>Erin</button><button id="frank">Frank</button></div></div>'; const menu = document.querySelector('#menu'); addEventListener('scroll', () => { menu.hidden = true; }); menu.onclick = (event) => { document.querySelector('output').textContent = event.target.textContent; }`);
      await performOnNode(own, registry, (await onlyNode(own, '#frank')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<[string, number, number]>(own.mainFrame, `[document.querySelector('output').textContent, scrollY, document.querySelector('#menu').scrollTop]`)).toEqual(['Frank', 0, 104]);
    } finally {
      await own.close();
    }
  });

  it.each([
    ['a fixed row menu', `<div id="pop" style="position:fixed;top:300px;left:20px"><button>Archive</button></div>`, ''],
    ['a modal dialog', `<dialog id="pop"><button>Archive</button></dialog>`, `document.querySelector('#pop').showModal();`],
  ])('taps %s inside a scrolling list on a smooth-scrolling page without scrolling the list', async (_name, pop, open) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>html{scroll-behavior:smooth} body{margin:0;height:2000px} #list{height:120px;overflow:auto}</style><output>none</output><div id="list"><div style="height:600px">Row ${pop}</div></div>'; ${open} const pop = document.querySelector('#pop'); document.querySelector('#list').onscroll = () => { pop.hidden = true; }; pop.onclick = (event) => { document.querySelector('output').textContent = event.target.textContent; }`);
      await performOnNode(own, registry, (await onlyNode(own, '#pop button')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<[string, number, number]>(own.mainFrame, `[document.querySelector('output').textContent, scrollY, document.querySelector('#list').scrollTop]`)).toEqual(['Archive', 0, 0]);
    } finally {
      await own.close();
    }
  });

  it('presses the exact centre of a box at fractional coordinates, in the page and in a frame', async () => {
    const own = await tab('/seek-bar');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await performOnNode(own, registry, (await onlyNode(own, '#track')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#track').dataset.x`)).toBe('110.5');
      const [framed] = await nodesOn(own, frameNode('#f', selectorNode('#track')));
      await performOnNode(own, registry, framed!.ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#f').contentDocument.querySelector('#track').dataset.x`)).toBe('110.5');
    } finally {
      await own.close();
    }
  });

  it('scrolls a partly visible or scroll-padded target only as far as DOM.scrollIntoViewIfNeeded before a tap, also on a smooth-scrolling page', async () => {
    const own = await tab('/plain');
    try {
      const cases = [
        { style: 'body{margin:0;height:3000px}', top: 'innerHeight - 80', from: 0, expected: 16 },
        { style: 'html{scroll-padding-top:120px} body{margin:0;height:3000px}', top: '900', from: 810, expected: 780 },
        { style: 'html{scroll-behavior:smooth} body{margin:0;height:3000px}', top: 'innerHeight - 80', from: 0, expected: 16 },
      ];
      const results: number[] = [];
      for (const { style, top, from } of cases) {
        await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>${style}</style><button id="target" style="position:absolute;left:20px;width:200px;height:96px" onclick="this.dataset.scrollY = String(scrollY)">Go</button>'; document.querySelector('#target').style.top = (${top}) + 'px'; scrollTo({ top: ${from}, behavior: 'instant' })`);
        await performOnNode(own, registry, (await onlyNode(own, '#target')).ref, { kind: 'tap' }, call(2_000));
        results.push(Number(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#target').dataset.scrollY`)));
      }
      expect(results).toEqual(cases.map(({ expected }) => expected));
    } finally {
      await own.close();
    }
  });

  it.each(['visible', 'hidden'])('scrolls only the page to a tap target below the viewport that already fits in its smooth-scrolling list (row overflow %s)', async (overflow) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0;height:2400px} section{margin-top:600px;height:220px;overflow:auto;scroll-behavior:smooth} button{margin-top:150px;height:50px}</style><section><div style="height:1200px;overflow:${overflow}"><button id="target" onclick="this.dataset.at = [this.closest(&quot;section&quot;).scrollTop, scrollY]">Buy</button></div></section>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#target')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#target').dataset.at`)).toBe('0,475');
    } finally {
      await own.close();
    }
  });

  it('scrolls a scaled outer pane by its own pixels to a tap target that already fits in its smooth-scrolling list', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0} #pane{height:250px;overflow:auto;transform:scale(2);transform-origin:0 0} section{margin-top:600px;height:220px;overflow:auto;scroll-behavior:smooth} button{margin-top:150px;height:50px}</style><div id="pane"><div style="height:2000px"><section><div style="height:1200px"><button id="target" onclick="this.dataset.at = [this.closest(&quot;section&quot;).scrollTop, this.closest(&quot;#pane&quot;).scrollTop]">Buy</button></div></section></div></div>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#target')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#target').dataset.at`)).toBe('0,650');
    } finally {
      await own.close();
    }
  });

  it.each([
    ['a scrolling body', 'html{overflow:hidden;height:100%} body{height:100%;overflow:auto} main{padding-top:600px}', '0,1225'],
    ['a fixed panel taller than the viewport', 'main{position:fixed;top:0;height:1000px}', '425,0'],
  ])('keeps a tap target that fits in its smooth-scrolling list in view inside %s', async (_, layout, at) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0} ${layout} section{height:1000px;overflow:auto;scroll-behavior:smooth} button{margin-top:900px;height:50px}</style><main><section><div style="height:2000px"><button id="target" onclick="this.dataset.at = [this.closest(&quot;section&quot;).scrollTop, document.body.scrollTop]">Buy</button></div></section></main><div style="height:1500px"></div>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#target')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#target').dataset.at`)).toBe(at);
    } finally {
      await own.close();
    }
  });

  it('centres a target hidden under the scroll-padding of a smooth-scrolling pane before a tap, as DOM.scrollIntoViewIfNeeded does', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0}</style><section style="height:240px;overflow:auto;scroll-behavior:smooth;scroll-padding-bottom:120px"><div style="height:160px">Orders</div><button id="details" style="display:block;height:48px" onclick="this.dataset.top = String(this.getBoundingClientRect().top)">Details</button><div style="height:500px">History</div></section>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#details')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#details').dataset.top`)).toBe('36');
    } finally {
      await own.close();
    }
  });

  it('centers a fixed button in the smooth-scrolling transformed pane that clips it before a tap', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0}</style><section style="height:240px;overflow:auto;transform:translateZ(0);scroll-behavior:smooth"><button id="details" style="position:fixed;top:510px;height:48px" onclick="this.dataset.top = String(this.getBoundingClientRect().top)">Details</button><div style="height:1200px">Orders</div></section>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#details')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#details').dataset.top`)).toBe('96');
    } finally {
      await own.close();
    }
  });

  it.each([
    ['above the bottom scroll-padding', 'scroll-padding-bottom:80px', '', [445, 424]],
    ['below the top scroll-padding', 'scroll-padding-top:80px', '', [365, 424]],
    ['by its scroll-margin', '', 'scroll-margin-top:30px', [405, 409]],
  ])('centres a target hidden in a nested list in a smooth-scrolling pane %s before a tap, as DOM.scrollIntoViewIfNeeded does', async (_name, pane, target, offsets) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<style>body{margin:0} main,section{overflow:auto;scroll-behavior:smooth}</style><main style="height:270px;${pane}"><div style="height:420px"></div><section style="height:240px"><div style="height:520px"></div><button id="details" style="display:block;height:48px;${target}">Details</button><div style="height:520px"></div></section><div style="height:380px"></div></main>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#details')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<number[]>(own.mainFrame, `['main', 'section'].map((pane) => Math.round(document.querySelector(pane).scrollTop))`)).toEqual(offsets);
    } finally {
      await own.close();
    }
  });

  it('drags with HTML drag events inside a frame an ancestor scales', async () => {
    const own = await tab('/scaled-drag');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [source] = await nodesOn(own, frameNode('#f', selectorNode('#src')));
      const [target] = await nodesOn(own, frameNode('#f', selectorNode('#dst')));
      await performOnNode(own, registry, source!.ref, { kind: 'dragTo', target: target!.ref }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#f').contentDocument.querySelector('#dst').dataset.dropped`)).toBe('yes');
    } finally {
      await own.close();
    }
  });

  it('drops on the target inside a frame that the drag\'s first move shifted', async () => {
    const own = await tab('/frame-shifts-on-dragenter');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const source = await onlyNode(own, '#src');
      const [target] = await nodesOn(own, frameNode('#f', selectorNode('#dinner')));
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target!.ref }, call());
      const slots = `[...document.querySelector('#f').contentDocument.querySelectorAll('div')].map((slot) => slot.textContent)`;
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, slots)).toEqual(['Lunch', 'Pasta']);
    } finally {
      await own.close();
    }
  });

  it('drops nothing on a cover the drag\'s first move put over the frame of the target', async () => {
    const own = await tab('/frame-covered-on-dragenter');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const source = await onlyNode(own, '#src');
      const [target] = await nodesOn(own, frameNode('#f', selectorNode('#dinner')));
      await expect(performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target!.ref }, call(1_500))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      expect(await own.evaluateMainWorld<string | null>(own.mainFrame, `document.querySelector('#scrim').dataset.dropped ?? null`)).toBeNull();
      const slots = `[...document.querySelector('#f').contentDocument.querySelectorAll('div')].map((slot) => slot.textContent)`;
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, slots)).toEqual(['Lunch', 'Dinner']);
    } finally {
      await own.close();
    }
  });

  it('presses nothing on the source of a drag whose drop target stays covered', async () => {
    const own = await tab('/blocked-drop');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#lane');
      await expect(performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(900))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.sourceEvents')).toEqual([]);
      expect(own.mouse.pressed()).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it('drops on a target that pressing the source shows, but moves nothing to show one that only the drag\'s start shows', async () => {
    const own = await tab('/drop-shows-on-press');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#archive');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#archive').textContent`)).toBe('Soup');

      await own.navigate(`${origin}/drop-shows-on-dragstart`, { timeoutMs: 10_000, waitUntil: 'load' });
      const card = await onlyNode(own, '#card');
      const archive = await onlyNode(own, '#archive');
      await expect(performOnNode(own, registry, card.ref, { kind: 'dragTo', target: archive.ref }, call(900))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await expect.poll(() => own.mouse.pressed()).toEqual([]);
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('#archive').hidden`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('drops through a hint the drag\'s start shows over a target that was clear before the press', async () => {
    const own = await tab('/hint-on-dragstart');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#row');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#result').textContent`)).toBe('Moved');
    } finally {
      await own.close();
    }
  });

  it('drags a source marked aria-disabled, since a drag does not need its source enabled', async () => {
    const own = await tab('/locked-card');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#done');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#done').textContent`)).toBe('Locked');
    } finally {
      await own.close();
    }
  });

  it('releases a given-up press without a click: a drag whose press covers the drop target, or a long press cut short', async () => {
    const own = await tab('/drop-locks-on-press');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#lane');
      await expect(performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(900))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await expect.poll(() => own.mouse.pressed()).toEqual([]);
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.sourceEvents')).toEqual(['mousedown']);

      await own.evaluateMainWorld(own.mainFrame, 'globalThis.sourceEvents = []');
      await expect(performOnNode(own, registry, source.ref, { kind: 'longPress', durationMs: 5_000 }, call(900))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      expect(own.mouse.pressed()).toEqual([]);
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.sourceEvents')).toEqual(['mousedown']);
    } finally {
      await own.close();
    }
  });

  it.each(['/lane-remounts-on-press', '/lane-remounts-on-dragstart', '/lane-returns-after-press', '/lane-hides-then-remounts-after-press'])('drops on the one element the target locator names after %s replaced it', async (pathname) => {
    const own = await tab(pathname);
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#lane');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#lane').textContent`)).toBe('Assigned dispatch');
    } finally {
      await own.close();
    }
  });

  it('starts a drag inside the source and then moves straight to the target, so no cell between is entered', async () => {
    const own = await tab('/swap-on-enter');
    try {
      const source = await onlyNode(own, '#a');
      const target = await onlyNode(own, '#c');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('main').textContent`)).toBe('CBA');

      await own.navigate(`${origin}/swap-on-enter-below`, { timeoutMs: 10_000, waitUntil: 'load' });
      const first = await onlyNode(own, '#cell0');
      const below = await onlyNode(own, '#cell15');
      await performOnNode(own, registry, first.ref, { kind: 'dragTo', target: below.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('main').textContent`)).toBe('15,1,2,3,4,5,6,7,8,9,10,11,12,13,14,0,16,17,18,19,');

      await own.navigate(`${origin}/swap-on-enter-below`, { timeoutMs: 10_000, waitUntil: 'load' });
      const fifth = await onlyNode(own, '#cell5');
      await performOnNode(own, registry, fifth.ref, { kind: 'dragTo', target: (await onlyNode(own, '#cell15')).ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('main').textContent`)).toBe('0,1,2,3,4,15,6,7,8,9,10,11,12,13,14,5,16,17,18,19,');

      await own.navigate(`${origin}/sorts-past-threshold`, { timeoutMs: 10_000, waitUntil: 'load' });
      const draft = await onlyNode(own, '#draft');
      const done = await onlyNode(own, '#done');
      await performOnNode(own, registry, draft.ref, { kind: 'dragTo', target: done.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('output').value`)).toBe('Done');
    } finally {
      await own.close();
    }
  });

  it('drags a pointer dragTo to where the target was before the first move inside the source moved it', async () => {
    const own = await tab('/resize-column');
    try {
      await performOnNode(own, registry, (await onlyNode(own, '#grip')).ref, { kind: 'dragTo', target: (await onlyNode(own, '#next')).ref }, call(3_000));
      expect(await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#item').getBoundingClientRect().width`)).toBe(245);
    } finally {
      await own.close();
    }
  });

  it('drops at the unrounded centre of a target, so an odd-height row reads the drop as above its middle', async () => {
    const own = await tab('/odd-row-drop');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#row');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#row').textContent`)).toBe('Before');
    } finally {
      await own.close();
    }
  });

  it('drops at the centre rounded to hundredths, so a pointer list reads a fractional-height row as above its middle', async () => {
    const own = await tab('/fractional-row-drop');
    try {
      const source = await onlyNode(own, '#card');
      const target = await onlyNode(own, '#row');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('output').value`)).toBe('Before');
    } finally {
      await own.close();
    }
  });

  it('ends a drag whose drop failed, through the target when the source left the document', async () => {
    const own = await tab('/drag-loses-both');
    try {
      const source = await onlyNode(own, '#src');
      const target = await onlyNode(own, '#dst');
      await expect(performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call(1_500))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await expect.poll(() => own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.ended')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('cancels an HTML drag on Escape, so the release drops nothing, and types Escape once no drag is held', async () => {
    const own = await tab('/drag-escape');
    const events = (): Promise<string[]> => own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.events');
    try {
      await own.mouse.move(30, 30);
      await own.mouse.down();
      await own.mouse.move(30, 110);
      await own.mouse.move(40, 110);
      await own.keyboard.press('Escape');
      await expect.poll(events).toEqual(['dragend']);
      await own.mouse.up();
      await own.keyboard.press('Escape');
      expect(await events()).toEqual(['dragend', 'Escape']);
    } finally {
      await own.close();
    }
  });

  it('releases a drag once when the reply to its release outlasts the call', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld<void>(own.mainFrame, `globalThis.ups = 0; addEventListener('mouseup', () => { globalThis.ups += 1; }, true)`);
      let releases = 0;
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: { type?: string }) => {
        const reply = send(method, params);
        if (method !== 'Input.dispatchMouseEvent' || params?.type !== 'mouseReleased') return reply;
        releases += 1;
        return reply.then((answer) => new Promise<unknown>((resolve) => setTimeout(() => resolve(answer), 1_200)));
      }) as typeof own.session.send;
      await expect(performAtPoint(own, { x: 20, y: 20 }, { kind: 'dragTo', target: { x: 120, y: 80 } }, call(500))).rejects.toMatchObject({ code: expect.any(String) });
      await expect.poll(() => own.mouse.holds('left'), { timeout: 3_000 }).toBe(false);
      expect(releases).toBe(1);
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.ups')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('fails a viewport swipe as a closed tab when the tab closes as the swipe reads the viewport', async () => {
    const own = await tab('/plain');
    const { sessionId } = own.session;
    const { targetId } = own;
    const sent: string[] = [];
    try {
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => {
        sent.push(method);
        const reply = send(method, params);
        if (!method.startsWith('Runtime.')) return reply;
        return reply.then((answer) => {
          browser.connection.detachSession(sessionId);
          browser.connection.root.emit('Target.detachedFromTarget', { sessionId, targetId });
          return answer;
        });
      }) as typeof own.session.send;
      await expect(performOnNode(own, registry, { id: ROOT_NODE_ID, revision: '0' }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 200 }, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(sent.filter((method) => method.startsWith('Input.'))).toEqual([]);
    } finally {
      await browser.connection.root.send('Target.closeTarget', { targetId });
    }
  });

  it('removes check change listeners immediately after check, uncheck, and cancelled check, and keeps working across navigation', async () => {
    const own = await tab('/check-watch');
    const windowChangeListeners = async (): Promise<number> => {
      const { result } = await own.session.send('Runtime.evaluate', { expression: 'window', contextId: await own.ensureIsolatedWorld(own.mainFrame) });
      if (result.objectId === undefined) throw new Error('missing window objectId');
      try {
        const { listeners } = await own.session.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
        return listeners.filter((l) => l.type === 'change').length;
      } finally {
        own.releaseObject(own.session, result.objectId);
      }
    };
    try {
      const baseline = await windowChangeListeners();
      const [ok] = await nodesOn(own, role('checkbox', 'OK'));
      await performOnNode(own, registry, ok!.ref, { kind: 'check' }, call());
      await performOnNode(own, registry, ok!.ref, { kind: 'uncheck' }, call());
      expect(await windowChangeListeners()).toBe(baseline);

      const [refuse] = await nodesOn(own, role('checkbox', 'Refuse'));
      const cancel = new AbortController();
      const refused = performOnNode(own, registry, refuse!.ref, { kind: 'check' }, { ...call(10_000), signal: cancel.signal });
      await expect.poll(windowChangeListeners).toBeGreaterThan(baseline);
      cancel.abort(new Error('cancelled'));
      await expect(refused).rejects.toThrow();
      expect(await windowChangeListeners()).toBe(baseline);

      await own.navigate(`${origin}/check-watch`, { timeoutMs: 10_000, waitUntil: 'load' });
      const [afterNav] = await nodesOn(own, role('checkbox', 'OK'));
      await performOnNode(own, registry, afterNav!.ref, { kind: 'check' }, call());
      expect(await windowChangeListeners()).toBe(baseline);
    } finally {
      await own.close();
    }
  });

  it.each([
    { action: { kind: 'fill', value: 'Jo', sensitive: false }, controls: '<input id="en" disabled><input id="fr" hidden>', check: 'checkEditable', reason: 'it is disabled', read: 'fr.value', result: 'Jo' },
    { action: { kind: 'check' }, controls: '<input type="checkbox" id="en" disabled><input type="checkbox" id="fr" hidden>', check: 'checkControlEnabled', reason: 'the control its label names is disabled', read: 'fr.checked', result: true },
    { action: { kind: 'selectOption', value: 'B' }, controls: '<select id="en" disabled><option>A</option><option>B</option></select><select id="fr" hidden><option>A</option><option>B</option></select>', check: 'checkSelect', reason: 'it is disabled', read: 'fr.value', result: 'B' },
  ] as const)('$action.kind on a label acts on the control the app points the label at while it waits', async ({ action, controls, check, reason, read, result }) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<label for="en">Title</label>${controls}'`);
      const label = (await onlyNode(own, 'label')).ref;
      const callRegistryOp = own.callRegistryOp.bind(own);
      let checked: (state: unknown) => void = () => undefined;
      const firstCheck = new Promise<unknown>((resolve) => {
        checked = resolve;
      });
      own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
        const outcome = await callRegistryOp(frameId, registryId, opName, args, dispatch);
        if (opName === check) checked(outcome);
        return outcome;
      }) as typeof own.callRegistryOp;
      const acted = performOnNode(own, registry, label, action, call());
      expect(await firstCheck).toEqual({ ok: false, reason });
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        en.hidden = true;
        fr.hidden = false;
        document.querySelector('label').htmlFor = 'fr';
      })()`);
      await acted;
      expect(await own.evaluateMainWorld(own.mainFrame, read)).toBe(result);
    } finally {
      await own.close();
    }
  });

  it('fails check on a label as not a checkbox once the app removes the disabled control it waits on', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<label for="en">Title</label><input type="checkbox" id="en" disabled>'`);
      const label = (await onlyNode(own, 'label')).ref;
      const callRegistryOp = own.callRegistryOp.bind(own);
      let checked: (state: unknown) => void = () => undefined;
      const firstCheck = new Promise<unknown>((resolve) => {
        checked = resolve;
      });
      own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
        const outcome = await callRegistryOp(frameId, registryId, opName, args, dispatch);
        if (opName === 'checkControlEnabled') checked(outcome);
        return outcome;
      }) as typeof own.callRegistryOp;
      const acted = performOnNode(own, registry, label, { kind: 'check' }, call());
      expect(await firstCheck).toEqual({ ok: false, reason: 'the control its label names is disabled' });
      await own.evaluateMainWorld(own.mainFrame, `en.remove()`);
      await expect(acted).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('Not a checkbox or radio button') });
    } finally {
      await own.close();
    }
  });

  it('reads a checkbox the click replaced through its locator, unless the box reported its change', async () => {
    const unchanged = expect.objectContaining({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('checked state did not change') });
    const cases = [
      ['a copy after its change', `onchange="this.outerHTML = '<input id=box type=checkbox>'"`, undefined],
      ['a checked copy from its click handler', `onclick="this.outerHTML = '<input id=box type=checkbox checked>'"`, undefined],
      ['an unchecked copy after cancelling the click', `onclick="event.preventDefault(); this.outerHTML = '<input id=box type=checkbox disabled>'"`, unchanged],
      ['a label around a checked copy', `onclick="this.outerHTML = '<label id=box><input type=checkbox checked></label>'"`, undefined],
      ['a label around a checked copy it keeps re-rendering', `onclick="const end = Date.now() + 100; const render = new MessageChannel(); render.port1.onmessage = () => { document.querySelector('#box').outerHTML = '<label id=box><input type=checkbox checked></label>'; if (Date.now() < end) render.port2.postMessage(0) }; render.port1.onmessage()"`, undefined],
    ] as const;
    for (const [replaced, handler, outcome] of cases) {
      const own = await tab('/plain');
      try {
        await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify(`<label><input id="box" type="checkbox" ${handler}> Glass cover</label>`)}`);
        const failure = await performOnNode(own, registry, (await onlyNode(own, '#box')).ref, { kind: 'check' }, call(1_000)).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure, replaced).toEqual(outcome);
      } finally {
        await own.close();
      }
    }
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `new Promise((loaded) => {
        document.body.innerHTML = ${JSON.stringify(`<iframe id="consent" srcdoc="<div role=checkbox aria-checked=false onclick='frameElement.remove()'>Agree</div>"></iframe>`)};
        document.querySelector('#consent').onload = loaded;
      })`);
      const [agree] = await nodesOn(own, frameNode('#consent', role('checkbox', 'Agree')));
      await expect(performOnNode(own, registry, agree!.ref, { kind: 'check' }, call(1_000))).resolves.toBeUndefined();
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#consent')`)).toBeNull();
    } finally {
      await own.close();
    }
  });

  it.each([
    ['at its leading checkbox, not at the link the line ends with', '<label id="consent"><input id="tos" type="checkbox"> I agree to the <a href="#terms">Terms of Service and Privacy Policy</a></label>'],
    ['past a visually hidden checkbox', '<label id="consent"><input id="tos" type="checkbox" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)"> Remember me</label>'],
    ['past a floated link that comes first', '<label id="consent"><a href="#terms" style="float:right">Terms</a><input id="tos" type="checkbox"> I agree</label>'],
    ['past a hidden leading decoration', '<label id="consent"><span style="display:inline-block;width:48px;height:48px;visibility:hidden"></span><input id="tos" type="checkbox"> Remember me</label>'],
  ])('taps and unchecks a consent label %s', async (_, html) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify(html)}`);
      const consent = (await onlyNode(own, '#consent')).ref;
      await performOnNode(own, registry, consent, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[location.hash, document.querySelector('#tos').checked]`)).toEqual(['', true]);
      await performOnNode(own, registry, consent, { kind: 'uncheck' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[location.hash, document.querySelector('#tos').checked]`)).toEqual(['', false]);
    } finally {
      await own.close();
    }
  });

  it('hovers and taps a still inline link whose leading icon bounces', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify('<style>@keyframes bounce { to { transform: translateY(4px) } }</style><a id="more" href="#more"><span style="display:inline-block;animation:bounce 0.4s linear infinite alternate">↓</span> Learn more</a>')}`);
      const link = (await onlyNode(own, '#more')).ref;
      await performOnNode(own, registry, link, { kind: 'hover' }, call(2_000));
      await performOnNode(own, registry, link, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, 'location.hash')).toBe('#more');
    } finally {
      await own.close();
    }
  });

  it('taps a fixed inline link at its visible text when its leading icon is clipped offscreen', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify('<div style="position:fixed;top:0;left:-40px;white-space:nowrap"><a id="more" href="#more"><span style="display:inline-block;width:30px;height:16px"></span> Read more</a></div>')}`);
      await performOnNode(own, registry, (await onlyNode(own, '#more')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, 'location.hash')).toBe('#more');
    } finally {
      await own.close();
    }
  });

  it('cancels a touch tap whose lift the browser refuses, and fails the tap', async () => {
    const own = await tab('/plain');
    try {
      await own.session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await own.evaluateMainWorld<void>(own.mainFrame, `globalThis.touches = []; for (const type of ['touchstart', 'touchend', 'touchcancel']) addEventListener(type, () => touches.push(type), true)`);
      const refused = new Error('Input.dispatchTouchEvent: the lift was refused');
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: { type?: string }) => {
        if (method === 'Input.dispatchTouchEvent' && params?.type === 'touchEnd') return Promise.reject(refused);
        return send(method, params);
      }) as typeof own.session.send;
      await expect(performAtPoint(own, { x: 20, y: 20 }, { kind: 'tap' }, call(), true)).rejects.toMatchObject({ cause: refused });
      await expect.poll(() => own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.touches')).toEqual(['touchstart', 'touchcancel']);
    } finally {
      await own.close();
    }
  });

  it('checks a native option by its aria-checked, as its implicit option role allows', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify('<select multiple onchange="this.options[0].ariaChecked = String(this.options[0].selected)"><option aria-checked="false">Blue</option><option>Red</option></select>')}`);
      const [blue] = await nodesOn(own, role('option', 'Blue'));
      await performOnNode(own, registry, blue!.ref, { kind: 'check' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('option').selected, document.querySelector('option').ariaChecked]`)).toEqual([true, 'true']);
    } finally {
      await own.close();
    }
  });

  it('sends no move for a drag once its call ended while drag interception was set up', async () => {
    const own = await tab('/plain');
    try {
      const sent: { readonly method: string; readonly params: unknown }[] = [];
      let ended = false;
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: { enabled?: boolean }) => {
        sent.push({ method, params });
        if (method === 'Input.setInterceptDrags' && params?.enabled === true) ended = true;
        return send(method, params);
      }) as typeof own.session.send;
      await own.mouse.downAt(10, 10);
      const over = new Error('the call ended');
      const check = (): void => {
        if (ended) throw over;
      };
      await expect(own.mouse.move(50, 50, { check })).rejects.toBe(over);
      const setup = sent.findIndex(({ method }) => method === 'Input.setInterceptDrags');
      expect(sent.slice(setup)).toEqual([
        { method: 'Input.setInterceptDrags', params: { enabled: true } },
        { method: 'Input.setInterceptDrags', params: { enabled: false } },
      ]);
      expect(own.mouse.isAt(10, 10)).toBe(true);
      await own.mouse.up();
    } finally {
      await own.close();
    }
  });

  it('taps inside frames an ancestor scales, in process and out of it', async () => {
    const own = await tab('/scaled-frames');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      for (const frame of ['#near', '#far']) {
        const [button] = await nodesOn(own, frameNode(frame, role('button', 'Deep')));
        await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
        await expect.poll(async () => (await nodesOn(own, frameNode(frame, role('button', 'Clicked')))).length).toBe(1);
      }
    } finally {
      await own.close();
    }
  });

  it('taps the intended button inside a CSS-zoomed iframe', async () => {
    const own = await tab('/zoomed-frame');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [button] = await nodesOn(own, frameNode('#z', role('button', 'Right')));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `[document.querySelector('#z').contentDocument.querySelector('#wrong').dataset.hit ?? '', document.querySelector('#z').contentDocument.querySelector('#right').dataset.hit ?? '']`)).toEqual(['', 'right']);
    } finally {
      await own.close();
    }
  });

  it('taps a glyph of a curved svg label whose box centre is empty space', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<svg width="500" height="220"><defs><path id="road" d="M50 170 Q230 -80 450 170"/></defs><text font-size="22"><textPath id="route" href="#road" onclick="this.dataset.clicked = \\'yes\\'">Pacific Coast Highway, California</textPath></text></svg>'`);
      await performOnNode(own, registry, (await onlyNode(own, '#route')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#route').dataset.clicked`)).toBe('yes');
    } finally {
      await own.close();
    }
  });

  it.each(['/rotated-clipped', '/motion-path-clipped'])('taps the visible part of the rotated button on %s that the viewport clips', async (url) => {
    const own = await tab(url);
    try {
      const [button] = await nodesOn(own, role('button', 'Release'));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await nodesOn(own, role('button', 'Clicked'))).toHaveLength(1);
    } finally {
      await own.close();
    }
  });

  it('taps the chat message it scrolled to before the list loads older messages in its scroll handler', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<div id="list" style="height:400px;overflow-y:auto"></div><p id="out"></p>';
        let oldest = 41;
        const render = () => { list.innerHTML = Array.from({ length: 61 - oldest }, (_, i) => '<div class="msg" style="height:40px">message ' + (oldest + i) + '</div>').join(''); };
        list.onclick = (event) => { out.textContent = 'opened ' + event.target.textContent; };
        render();
        list.scrollTop = list.scrollHeight;
        const loadOlder = () => {
          if (list.scrollTop > 40 || oldest === 1) return;
          const height = list.scrollHeight, top = list.scrollTop;
          oldest -= 20;
          render();
          list.scrollTop = top + list.scrollHeight - height;
        };
        list.onscroll = () => requestAnimationFrame(() => requestAnimationFrame(loadOlder))`);
      const [first] = await nodesOn(own, selectorNode('.msg'));
      await performOnNode(own, registry, first!.ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `out.textContent`)).toBe('opened message 41');
    } finally {
      await own.close();
    }
  });

  it('taps a button below the fold in a rotateY card that skips its content with content-visibility:auto', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = '<div id="pane" style="overflow:auto;width:420px;height:360px;perspective:900px"></div><p id="out"></p>';
        for (let i = 1; i < 7; i++) pane.innerHTML += '<article style="height:220px;margin:16px;padding:12px;transform:rotateY(50deg);content-visibility:auto"><h3>Deal ' + i + '</h3><button onclick="out.textContent = this.textContent">Order ' + i + '</button></article>'`);
      await performOnNode(own, registry, (await nodesOn(own, role('button', 'Order 3')))[0]!.ref, { kind: 'tap' }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `out.textContent`)).toBe('Order 3');
    } finally {
      await own.close();
    }
  });

  it('taps a custom element below the fold whose own scrollIntoView scrolls only its list', async () => {
    const own = await tab('/own-scroll-into-view');
    try {
      await performOnNode(own, registry, (await onlyNode(own, 'team-option')).ref, { kind: 'tap' }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('team-option').textContent`)).toBe('Selected');
    } finally {
      await own.close();
    }
  });

  it('hovers and taps a button inside a custom element whose own getAnimations returns keyframes, not animations', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `customElements.define('product-viewer', class extends HTMLElement { getAnimations() { return { Spin: [] }; } }); document.body.innerHTML = '<product-viewer><button onclick="this.textContent = \\'Spinning\\'">Spin</button></product-viewer>'`);
      const button = (await onlyNode(own, 'button')).ref;
      await performOnNode(own, registry, button, { kind: 'hover' }, call(2_000));
      await performOnNode(own, registry, button, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('button').textContent`)).toBe('Spinning');
    } finally {
      await own.close();
    }
  });

  it('taps a row of a scrolling pane that shows it below the bottom edge of the window', async () => {
    const own = await tab('/pane-below-window');
    try {
      await performOnNode(own, registry, (await onlyNode(own, '#r19')).ref, { kind: 'tap' }, call(3_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#r19').textContent`)).toBe('Opened');
    } finally {
      await own.close();
    }
  });

  it.each(['#near', '#far'])('taps the visible part of a rotated button that the viewport of frame %s clips', async (frame) => {
    const own = await tab('/rotated-clipped-frames');
    try {
      await expect.poll(() => own.frames().filter((each) => each.mainWorldId !== undefined).length).toBe(3);
      const [button] = await nodesOn(own, frameNode(frame, role('button', 'Release')));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      expect(await nodesOn(own, frameNode(frame, role('button', 'Clicked')))).toHaveLength(1);
    } finally {
      await own.close();
    }
  });

  it.each([
    { action: { kind: 'tap' }, event: 'click', route: '/slow-to-draw-frame', page: 'page' },
    { action: { kind: 'longPress', durationMs: 50 }, event: 'mousedown', route: '/slow-to-draw-frame', page: 'page' },
    { action: { kind: 'hover' }, event: 'pointerenter', route: '/slow-to-draw-frame', page: 'page' },
    { action: { kind: 'tap' }, event: 'click', route: '/slow-to-draw-player', page: 'player that briefly shows controls' },
  ] as const)('sends a $action.kind to a cross-site frame the browser is still drawing, on a $page', async ({ action, event, route }) => {
    const own = await tab(route);
    try {
      await expect.poll(() => own.frames().filter((each) => each.mainWorldId !== undefined).length).toBe(2);
      const [button] = await nodesOn(own, frameNode('#far', role('button', 'Pay')));
      await performOnNode(own, registry, button!.ref, action, call());
      const far = own.frames().find((frame) => frame.url.includes('/records-input'))!;
      expect(await own.evaluateMainWorld<string[]>(far.frameId, 'globalThis.seen')).toContain(event);
    } finally {
      await own.close();
    }
  });

  it('taps the middle of the drawn shape of a fully visible element under perspective, not of its box', async () => {
    const own = await tab('/perspective-card');
    try {
      const [card] = await nodesOn(own, selectorNode('#card'));
      await performOnNode(own, registry, card!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#card").dataset.hit')).toBe('Gate 18');
    } finally {
      await own.close();
    }
  });

  it('taps the middle of the drawn shape of an element under perspective inside an iframe, not of its box', async () => {
    const own = await tab('/perspective-card-frame');
    try {
      await expect.poll(() => own.frames().filter((each) => each.mainWorldId !== undefined).length).toBe(2);
      const [card] = await nodesOn(own, frameNode('#card-frame', selectorNode('#card')));
      await performOnNode(own, registry, card!.ref, { kind: 'tap' }, call());
      const inner = own.frames().find((each) => each.frameId !== own.mainFrame)!;
      expect(await own.evaluateMainWorld<string>(inner.frameId, 'document.querySelector("#card").dataset.hit')).toBe('Gate 18');
    } finally {
      await own.close();
    }
  });

  it.each(['transform:rotate(20deg)', 'transform:scale(2, 1)', 'zoom:1.5'])('taps a rotated element inside an iframe drawn with %s', async (style) => {
    const own = await tab('/turned-button-frame');
    try {
      await expect.poll(() => own.frames().filter((each) => each.mainWorldId !== undefined).length).toBe(2);
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#f').style.cssText += ';${style}'`);
      const [button] = await nodesOn(own, frameNode('#f', selectorNode('#b')));
      await performOnNode(own, registry, button!.ref, { kind: 'tap' }, call());
      const inner = own.frames().find((each) => each.frameId !== own.mainFrame)!;
      expect(await own.evaluateMainWorld<string>(inner.frameId, 'document.querySelector("#b").textContent')).toBe('Clicked');
    } finally {
      await own.close();
    }
  });

  it('checks a clipped checkbox through its label inside a rotated card', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div style="margin:120px;transform:rotate(12deg)"><input id="terms" type="checkbox" style="clip-path:inset(50%)"><label for="terms" style="display:inline-block;padding:8px 16px">Accept terms</label></div>'`,
      );
      const [box] = await nodesOn(own, selectorNode('#terms'));
      await performOnNode(own, registry, box!.ref, { kind: 'check' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#terms').checked`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('taps and drops onto an svg bar narrower than a pixel, in the page and in a frame that moves by a fraction of a pixel during the drag', async () => {
    const own = await tab('/subpixel-bars');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const bar = await onlyNode(own, '#bar');
      await performOnNode(own, registry, bar.ref, { kind: 'tap' }, call(2_000));
      await performOnNode(own, registry, (await onlyNode(own, '#src')).ref, { kind: 'dragTo', target: bar.ref }, call(5_000));
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.hits')).toEqual(['click', 'drop']);
      const [framed] = await nodesOn(own, frameNode('#f', selectorNode('#bar')));
      await performOnNode(own, registry, framed!.ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#f').contentDocument.querySelector('#bar').dataset.clicked`)).toBe('yes');
      await own.evaluateMainWorld(own.mainFrame, 'globalThis.shift = true');
      await performOnNode(own, registry, (await onlyNode(own, '#src')).ref, { kind: 'dragTo', target: framed!.ref }, call(5_000));
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#f').contentDocument.querySelector('#bar').dataset.dropped`)).toBe('yes');
    } finally {
      await own.close();
    }
  });

  it('carries the files of a browser on another machine in the call, never as paths', async () => {
    const own = await tab('/upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      const methods: string[] = [];
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => {
        methods.push(method);
        return send(method, params);
      }) as typeof own.session.send;
      const file = path.join(directory, 'notes.txt');
      writeFileSync(file, 'carried');
      await performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFiles', paths: [file] }, call(), { remote: true });
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, `(async () => { const [file] = document.querySelector('#u').files; return [file.name, file.type, await file.text()]; })()`)).toEqual(['notes.txt', 'text/plain', 'carried']);
      expect(methods).not.toContain('DOM.setFileInputFiles');
      await expect(performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFiles', paths: ['/no/such/file'] }, call(), { remote: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it('refuses several files for a chooser whose input the app made single after opening it', async () => {
    const own = await tab('/reuse-upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      const files = ['one.csv', 'two.csv'].map((name) => path.join(directory, name));
      for (const file of files) writeFileSync(file, 'id');
      await expect(performOnNode(own, registry, (await onlyNode(own, '#all')).ref, { kind: 'setInputFiles', paths: files }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'document.querySelector("#u").files.length')).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it.each([['on this machine', false], ['on another machine', true]])('uploads a directory with its relative paths to a browser %s, though the change handler stops the event', async (_, remote) => {
    const own = await tab('/directory-upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      writeFileSync(path.join(directory, 'team.csv'), 'ID');
      await performOnNode(own, registry, (await onlyNode(own, '#d')).ref, { kind: 'setInputFiles', paths: [directory] }, call(), { remote });
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.imported')).toEqual([`${path.basename(directory)}/team.csv`, 'team.csv']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it.each([
    ['deleted', 'delete Reflect.defineProperty'],
    ['stubbed', 'Reflect.defineProperty = () => true'],
  ])('uploads a directory with its relative paths to a browser on another machine after the page %s Reflect.defineProperty', async (_, pageScript) => {
    const own = await tab('/directory-upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      writeFileSync(path.join(directory, 'team.csv'), 'ID');
      await own.evaluateMainWorld(own.mainFrame, `{ ${pageScript}; }`);
      await performOnNode(own, registry, (await onlyNode(own, '#d')).ref, { kind: 'setInputFiles', paths: [directory] }, call(), { remote: true });
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.imported')).toEqual([`${path.basename(directory)}/team.csv`, 'team.csv']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  const putOther = `{
    const transfer = new DataTransfer();
    transfer.items.add(new File(['ID'], 'b.csv', { type: 'text/csv' }));
    document.querySelector('#d').files = transfer.files;
  }`;
  it.each([
    ['put another file in its place before its relative paths are set', 'before', putOther, 'before relative paths were set', [['b.csv', '']]],
    ['put another file in its place before its events fire', 'after', putOther, 'before events were dispatched', [['b.csv', '']]],
    ['cleared the input before its events fire', 'after', "document.querySelector('#d').value = ''", 'before events were dispatched', []],
  ])('fails a directory upload without a path or events when the page %s', async (_, changed, pageScript, reason, left) => {
    const own = await tab('/directory-upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      writeFileSync(path.join(directory, 'a.csv'), 'ID');
      const { ref } = await onlyNode(own, '#d');
      await own.evaluateMainWorld(own.mainFrame, `{
        globalThis.fired = [];
        for (const type of ['input', 'change']) document.querySelector('#d').addEventListener(type, () => fired.push(type), true);
      }`);
      const change = () => own.evaluateMainWorld<unknown>(own.mainFrame, pageScript);
      const send = own.session.send.bind(own.session) as (method: string, params?: { readonly functionDeclaration?: string }) => Promise<unknown>;
      own.session.send = (async (method: string, params?: { readonly functionDeclaration?: string }) => {
        const setsPaths = params?.functionDeclaration?.includes('webkitRelativePath') === true;
        if (setsPaths && changed === 'before') await change();
        const answer = await send(method, params);
        if (setsPaths && changed === 'after') await change();
        return answer;
      }) as typeof own.session.send;
      await expect(performOnNode(own, registry, ref, { kind: 'setInputFiles', paths: [directory] }, call(), { remote: true }))
        .rejects.toMatchObject({ cause: { code: 'NODE_STALE', message: expect.stringContaining(reason) } });
      expect(await own.evaluateMainWorld(own.mainFrame, `[
        [...document.querySelector('#d').files].map((file) => [file.name, file.webkitRelativePath]),
        globalThis.fired,
      ]`)).toEqual([left, []]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it('lets a tap that opens a file chooser no upload waits for cancel it, also after an upload through a chooser', async () => {
    const own = await tab('/cancel-upload');
    try {
      await performOnNode(own, registry, (await onlyNode(own, '#pick')).ref, { kind: 'setInputFilePayloads', files: [{ name: 'a.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('a') }] }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#u").files[0].name')).toBe('a.txt');
      await performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'tap' }, call());
      await expect.poll(() => own.evaluateMainWorld<string | undefined>(own.mainFrame, 'document.querySelector("#u").dataset.cancelled')).toBe('yes');
    } finally {
      await own.close();
    }
  });

  it('refuses a file past the remote upload limit by its size, before reading it', async () => {
    const own = await tab('/upload');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-'));
    try {
      const file = path.join(directory, 'huge.bin');
      writeFileSync(file, '');
      truncateSync(file, 3 * 1024 ** 3);
      const upload = performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFiles', paths: [file] }, call(), { remote: true });
      await expect(upload).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('larger than the 50 MB') });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await own.close();
    }
  });

  it('uploads, clears, selects, and fills a date with change events on a page that declares its own File, DataTransfer, and Event classes', async () => {
    const own = await tab('/model-classes');
    try {
      await performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFilePayloads', files: [{ name: 'june.csv', mimeType: 'text/csv', buffer: new TextEncoder().encode('id') }] }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#u").files[0].name')).toBe('june.csv');
      await performOnNode(own, registry, (await onlyNode(own, '#u')).ref, { kind: 'setInputFilePayloads', files: [] }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'document.querySelector("#u").files.length')).toBe(0);
      await performOnNode(own, registry, (await onlyNode(own, '#s')).ref, { kind: 'selectOption', value: 'Monday' }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#d')).ref, { kind: 'fill', value: '2027-01-04', sensitive: false }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#s").value + " " + document.querySelector("#d").value')).toBe('Monday 2027-01-04');
      expect(await own.evaluateMainWorld<string[]>(own.mainFrame, 'globalThis.changed')).toEqual(['u', 'u', 's', 'd']);
    } finally {
      await own.close();
    }
  });

  it('keeps a queued upload whose budget ran out from starting the next one ahead of the upload still running', async () => {
    const own = await tab('/upload');
    try {
      const events: string[] = [];
      const open = (): Promise<void> => own.evaluateMainWorld<void>(own.mainFrame, 'document.querySelector("#u").click()', [], true);
      const note = (event: string) => async (): Promise<void> => {
        events.push(event);
      };
      const first = own.withFileChooser(async () => {
        events.push('first clicks');
        setTimeout(() => void open().catch(() => undefined), 500);
      }, note('first uploads'), 5_000);
      const second = own.withFileChooser(note('second clicks'), note('second uploads'), 100).catch((caught: unknown) => caught);
      const third = own.withFileChooser(async () => {
        events.push('third clicks');
        await open();
      }, note('third uploads'), 5_000);
      await Promise.all([first, third]);
      expect(await second).toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(events).toEqual(['first clicks', 'first uploads', 'third clicks', 'third uploads']);
    } finally {
      await own.close();
    }
  });

  it('never hands a chooser to an upload whose click never answered', async () => {
    const own = await tab('/upload');
    try {
      const events: string[] = [];
      const open = (): Promise<void> => own.evaluateMainWorld<void>(own.mainFrame, 'document.querySelector("#u").click()', [], true);
      const dead = own.withFileChooser(() => new Promise<void>(() => undefined), async () => {
        events.push('dead uploads');
      }, 100).catch((caught: unknown) => caught);
      await own.withFileChooser(open, async () => {
        events.push('next uploads');
      }, 3_000);
      expect(await dead).toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(events).toEqual(['next uploads']);
    } finally {
      await own.close();
    }
  });

  it('resolves reload() and back() to a page that loads and then fails its own script redirect', async () => {
    const reloaded = await tab('/expiring');
    const traversed = await tab('/expiring');
    try {
      await reloaded.evaluateMainWorld(reloaded.mainFrame, 'sessionStorage.expired = "1"');
      await reloaded.reload({ timeoutMs: 10_000 });
      await expect.poll(() => reloaded.url()).toBe('chrome-error://chromewebdata/');
      await traversed.navigate(`${origin}/plain`, { timeoutMs: 10_000, waitUntil: 'load' });
      await traversed.evaluateMainWorld(traversed.mainFrame, 'sessionStorage.expired = "1"');
      await traversed.back({ timeoutMs: 10_000 });
      await expect.poll(() => traversed.url()).toBe('chrome-error://chromewebdata/');
      await expect(traversed.reload({ timeoutMs: 10_000 })).rejects.toThrow(`net::ERR_EMPTY_RESPONSE at ${origin}/signin-down`);
    } finally {
      await reloaded.close();
      await traversed.close();
    }
  });

  it('waits out the whole quiet window for networkidle after leaving an idle document', async () => {
    const own = await tab('/plain');
    try {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const started = performance.now();
      await own.navigate(`${origin}/plain?again`, { timeoutMs: 10_000, waitUntil: 'networkidle' });
      expect(performance.now() - started).toBeGreaterThanOrEqual(490);
    } finally {
      await own.close();
    }
  });

  it('settles networkidle on a page that starts a dedicated worker', async () => {
    const own = await tab('/plain');
    try {
      await own.navigate(`${origin}/worker`, { timeoutMs: 5_000, waitUntil: 'networkidle' });
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'globalThis.worker')).toBe('ready');
    } finally {
      await own.close();
    }
  });

  it('settles networkidle on a page whose load event never fires', async () => {
    const own = await tab('/plain');
    try {
      await own.navigate(`${origin}/open-frame`, { timeoutMs: 5_000, waitUntil: 'networkidle' });
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.readyState')).toBe('interactive');
    } finally {
      await own.close();
    }
  });

  it('keeps the networkidle a document without a load event reached when a hash navigation follows an open request', async () => {
    const own = await tab('/plain');
    try {
      await own.navigate(`${origin}/open-frame`, { timeoutMs: 5_000, waitUntil: 'networkidle' });
      await own.evaluateMainWorld(own.mainFrame, 'fetch("/stream").then(response => response.body.getReader().read())');
      await own.navigate(`${origin}/open-frame#shipments`, { timeoutMs: 5_000, waitUntil: 'networkidle' });
      expect(own.url()).toBe(`${origin}/open-frame#shipments`);
    } finally {
      await own.close();
    }
  });

  it('keeps the networkidle a document reached when a hash navigation follows an open request', async () => {
    const own = await tab('/plain');
    try {
      await own.waitForLoadState('networkidle', 5_000);
      await own.evaluateMainWorld(own.mainFrame, 'fetch("/stream").then(response => response.body.getReader().read())');
      await own.navigate(`${origin}/plain#shipments`, { timeoutMs: 5_000, waitUntil: 'networkidle' });
      expect(own.url()).toBe(`${origin}/plain#shipments`);
      await own.evaluateMainWorld(own.mainFrame, 'new Promise((resolve) => { const frame = document.createElement("iframe"); frame.srcdoc = "<script>fetch(\'/stream\')</script>"; frame.onload = resolve; document.body.append(frame); })');
      await expect(own.navigate(`${origin}/plain#returns`, { timeoutMs: 1_000, waitUntil: 'networkidle' })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    } finally {
      await own.close();
    }
  });

  it('waits for a nested worker request only until its document goes away', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, 'new Promise(resolve => { new Worker("/outer.js").onmessage = () => resolve(); })');
      await expect(own.waitForLoadState('networkidle', 1_000)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await own.navigate(`${origin}/plain`, { timeoutMs: 5_000, waitUntil: 'networkidle' });
    } finally {
      await own.close();
    }
  });

  it('types with one delay per character, on and off the key layout', async () => {
    const own = await tab('/typing');
    try {
      const timed = async (text: string): Promise<number> => {
        await own.evaluateMainWorld(own.mainFrame, 'document.querySelector("#t").value = ""; document.querySelector("#t").focus()');
        const started = performance.now();
        await own.keyboard.type(text, { delay: 100 });
        return performance.now() - started;
      };
      const ascii = await timed('abcd');
      const other = await timed('éüßø');
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#t").value')).toBe('éüßø');
      for (const elapsed of [ascii, other]) {
        expect(elapsed).toBeGreaterThanOrEqual(390);
        expect(elapsed).toBeLessThan(700);
      }
    } finally {
      await own.close();
    }
  });

  it('leaves the page\'s popover rules out of a capture, with nothing to mask and with a field masked', async () => {
    const own = await tab('/popover-styles');
    try {
      expect(decodePng(await blobBytes(captureScreenshot(own, {}, call()))).pixelAt(400, 300)).toEqual([0, 255, 0, 255]);
      await own.evaluateMainWorld<void>(own.mainFrame, `document.styleSheets[0].deleteRule(2); document.body.insertAdjacentHTML('beforeend', '<input type="password" value="hunter2" style="position:absolute;left:0;top:100px;width:100px;height:40px">')`);
      const image = decodePng(await blobBytes(captureScreenshot(own, {}, call())));
      expect([image.pixelAt(50, 120), image.pixelAt(400, 300)]).toEqual([[0, 0, 0, 255], [0, 255, 0, 255]]);
    } finally {
      await own.close();
    }
  });

  it('masks a password field the page hides from its own DOM queries', async () => {
    const own = await tab('/hostile-query');
    try {
      const blob = await captureScreenshot(own, {}, call());
      const base64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
      const pixel = await own.evaluateIsolated<number[]>(own.mainFrame, `async (base64) => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const scale = bitmap.width / innerWidth;
        return [...context.getImageData(Math.round(100 * scale), Math.round(50 * scale), 1, 1).data];
      }`, [base64]);
      expect(pixel).toEqual([0, 0, 0, 255]);
    } finally {
      await own.close();
    }
  });

  it('masks a frame whose document committed with no root yet once its parser makes one, instead of withholding the capture', async () => {
    const own = await tab('/plain');
    try {
      const held = new Promise<ServerResponse>((resolve) => {
        holdLateBody = resolve;
      });
      await own.evaluateMainWorld<void>(own.mainFrame, `document.body.style.margin = '0';
        document.body.replaceChildren(Object.assign(document.createElement('iframe'), { src: '/late-body', style: 'display:block;border:0;width:300px;height:100px' }))`);
      const body = await held;
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const frame = own.frames().find((candidate) => candidate.frameId !== own.mainFrame)!;
      expect(await own.evaluateMainWorld<boolean>(frame.frameId, 'document.documentElement === null')).toBe(true);
      const send = own.session.send.bind(own.session) as (method: string, params?: Record<string, unknown>) => Promise<unknown>;
      own.session.send = ((method: string, params?: Record<string, unknown>) => {
        const sent = send(method, params);
        if (method === 'Runtime.callFunctionOn' && params?.executionContextId === frame.isolatedWorldId && !body.writableEnded) {
          void send('Runtime.evaluate', { expression: '0', contextId: frame.mainWorldId }).finally(() => {
            body.end('<!doctype html><body style="margin:0"><input type="password" value="hunter2" style="width:200px;height:50px;border:0;padding:0;background:red;color:red"></body>');
          });
        }
        return sent;
      }) as typeof own.session.send;
      const image = decodePng(await blobBytes(captureScreenshot(own, {}, call())));
      expect(body.writableEnded).toBe(true);
      expect(image.pixelAt(100, 25)).toEqual([0, 0, 0, 255]);
    } finally {
      holdLateBody = undefined;
      await own.close();
    }
  });

  it('leaves no masks in a frame whose root comes only after the capture that waited for it timed out and took its masks away', async () => {
    const own = await tab('/plain');
    try {
      const held = new Promise<ServerResponse>((resolve) => {
        holdLateBody = resolve;
      });
      await own.evaluateMainWorld<void>(own.mainFrame, `document.body.replaceChildren(Object.assign(document.createElement('iframe'), { src: '/late-body' }))`);
      const body = await held;
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const frame = own.frames().find((candidate) => candidate.frameId !== own.mainFrame)!;
      let removed!: () => void;
      const taken = new Promise<void>((resolve) => {
        removed = resolve;
      });
      const send = own.session.send.bind(own.session) as (method: string, params?: Record<string, unknown>) => Promise<unknown>;
      own.session.send = ((method: string, params?: Record<string, unknown>) => {
        const sent = send(method, params);
        if (method === 'Runtime.callFunctionOn' && params?.executionContextId === frame.isolatedWorldId && String(params?.functionDeclaration).includes('function removeMasks')) void sent.then(removed, removed);
        return sent;
      }) as typeof own.session.send;
      await expect(captureScreenshot(own, {}, call(1_000))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await taken;
      body.end('<!doctype html><body><input type="password"></body>');
      await expect.poll(() => own.evaluateMainWorld<string>(frame.frameId, 'document.readyState')).toBe('complete');
      expect(await own.evaluateMainWorld<number>(frame.frameId, 'document.adoptedStyleSheets.length + document.querySelectorAll("[data-e2e-mask]").length')).toBe(0);
    } finally {
      holdLateBody = undefined;
      await own.close();
    }
  });

  it('captures a page whose out-of-process frame crashed and fails locators into that frame at once, until it reloads', async () => {
    const own = await tab('/crashing-frame');
    const field = frameNode('iframe', selectorNode('input'));
    const shot = async (options: { fullPage?: boolean } = {}) => decodePng(await blobBytes(captureScreenshot(own, options, call(5_000))));
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const remote = own.frames().find((frame) => frame.session !== own.session)!;
      const crashed = new Promise<void>((resolve) => remote.session.on('Inspector.targetCrashed', () => resolve()));
      void remote.session.send('Page.crash').catch(() => undefined);
      await crashed;
      expect((await shot()).pixelAt(100, 25)).not.toEqual([255, 0, 0, 255]);
      expect((await shot({ fullPage: true })).width).toBeGreaterThan(0);
      await expect(nodesOn(own, field)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('crashed') });
      await own.evaluateMainWorld<void>(own.mainFrame, `new Promise((resolve) => {
        const frame = document.querySelector('iframe');
        frame.addEventListener('load', () => resolve(), { once: true });
        frame.src = frame.src;
      })`);
      await expect.poll(() => own.frames().find((frame) => frame.frameId === remote.frameId)?.mainWorldId).toBeDefined();
      expect((await shot()).pixelAt(100, 25)).toEqual([0, 0, 0, 255]);
      expect(await nodesOn(own, field)).toHaveLength(1);
    } finally {
      await own.close();
    }
  });

  it('waits out a long task in the page within the call instead of withholding the capture', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld<void>(own.mainFrame, 'setTimeout(() => { const end = Date.now() + 2_500; while (Date.now() < end); }, 0)');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await captureScreenshot(own, {}, call(10_000))).size).toBeGreaterThan(0);
      expect(await leftovers(own)).toEqual(['undefined', 0, 0]);
    } finally {
      await own.close();
    }
  });

  it('captures the whole of a page with a zoomed root', async () => {
    const own = await tab('/zoomed');
    try {
      const full = await captureScreenshot(own, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('keeps a button held in one tab out of another tab\'s pointer, and releases it in its own', async () => {
    const held = new HeldInput();
    const open = async (): Promise<{ readonly tab: CdpPage; readonly sent: { type: string; buttons?: number }[] }> => {
      const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
      const opened = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 }, held });
      const sent: { type: string; buttons?: number }[] = [];
      const send = opened.session.send.bind(opened.session) as (method: string, params?: unknown) => Promise<unknown>;
      opened.session.send = ((method: string, params?: { type: string; buttons?: number }) => {
        if (method === 'Input.dispatchMouseEvent' && params !== undefined) sent.push(params);
        return send(method, params);
      }) as typeof opened.session.send;
      return { tab: opened, sent };
    };
    const a = await open();
    const b = await open();
    try {
      await a.tab.mouse.down();
      await b.tab.mouse.up();
      await b.tab.mouse.move(10, 10);
      expect(b.sent.find((event) => event.type === 'mouseMoved')?.buttons).toBe(0);
      expect(a.tab.mouse.holds('left')).toBe(true);
      await held.release();
      expect(a.sent.at(-1)).toMatchObject({ type: 'mouseReleased', buttons: 0 });
      expect(a.tab.mouse.holds('left')).toBe(false);
    } finally {
      await a.tab.close();
      await b.tab.close();
    }
  });

  it('types into the frame that holds focus, not a sibling that still names an active element', async () => {
    const own = await tab('/two-frames');
    const value = (frame: string): Promise<string> => own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#${frame}').contentDocument.querySelector('#f').value`);
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      const [field] = await nodesOn(own, frameNode('#b', selectorNode('#f')));
      await performOnNode(own, registry, field!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('#a').contentDocument.hasFocus()`)).toBe(false);
      await typeText(own, { text: 'new', replace: true }, call());
      expect(await value('b')).toBe('new');
      expect(await value('a')).toBe('alpha');
    } finally {
      await own.close();
    }
  });

  it('never reads an inline script as the text of a body with no height', async () => {
    const own = await tab('/script-text');
    const text = (value: string): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: false } } });
    try {
      expect(await nodesOn(own, text('Shown text'))).not.toHaveLength(0);
      expect(await nodesOn(own, text('HYDRATION_TOKEN'))).toHaveLength(0);
    } finally {
      await own.close();
    }
  });

  it('supports Playwright selector engines and pseudo-classes (text=, role=, :has-text, :text, :visible, :nth-match)', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <button id="save">Save <span class="tag">draft</span></button>
          <button id="save-disabled">Save disabled</button>
          <button id="cancel">Cancel</button>
          <button id="hidden" style="display:none">Hidden</button>
          <button id="img-btn"><img alt="Open"></button>
          <p id="p1">Hello <em>World</em></p>
          <p id="p2">hello world again</p>
          <div id="outer"><span id="in">needle</span></div>
          <fieldset id="fs"><legend>Shipping</legend><input></fieldset>
          <details id="det"><summary>More</summary></details>
          <select id="sel"><option>Large</option></select>
        \``,
      );
      expect((await nodesOn(own, selectorNode('text=Cancel'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('role=button[name="Cancel"]'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('role=button[name="cancel"]'))).map((n) => n.name)).toEqual([]);
      expect((await nodesOn(own, selectorNode('role=button[name="cancel" i]'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('role=button[name="Open"]'))).map((n) => n.name)).toEqual(['Open']);
      expect((await nodesOn(own, selectorNode('role=group[name="Shipping"]'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('role=group'))).length).toBe(2);
      expect((await nodesOn(own, selectorNode('role=option'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('button:has-text("Cancel")'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('button:text("Cancel")'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('button:visible'))).map((n) => n.name)).toEqual(['Save draft', 'Save disabled', 'Cancel', 'Open']);
      expect((await nodesOn(own, selectorNode('button:not(:visible)'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode(':nth-match(button:visible, 3)'))).map((n) => n.name)).toEqual(['Cancel']);
      expect((await nodesOn(own, selectorNode('#save:has(:text("draft"))'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('#outer:has(span:has-text("needle"))'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('#outer >> > span'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode(':text-matches("needle")'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode(':text-is("Hello")'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('text="Hello"'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('p >> text=again'))).length).toBe(1);
      expect((await nodesOn(own, selectorNode('p >> text=World'))).length).toBe(2);
    } finally {
      await own.close();
    }
  });

  it('hover follows a target that parent hover shifts out from under the pointer, allows disabled targets, and succeeds when its own move covers, moves, or remounts the target', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <style>
            #row { display: flex; justify-content: flex-end; width: 240px; }
            #reveal { display: none; width: 120px; height: 40px; }
            #row:hover #reveal { display: inline-block; }
            #target { width: 80px; height: 40px; }
          </style>
          <div id="row">
            <button id="target">Target</button>
            <button id="reveal">Reveal</button>
          </div>
          <button id="off" disabled style="width:80px;height:40px">Disabled</button>
          <button id="tipped" onmousemove="document.querySelector('#tip').hidden = false" style="position:absolute;left:300px;top:200px;width:140px;height:48px">Route options</button>
          <div id="tip" hidden style="position:absolute;left:300px;top:200px;width:140px;height:48px;background:#9e9">Open dispatch menu</div>
        \``,
      );
      const reg = new CdpRefRegistry();
      const targetRef = (await locate(own, selectorNode('#target'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const before = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#target').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      await performOnNode(own, reg, targetRef, { kind: 'hover' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.elementFromPoint(${before.x}, ${before.y})?.id`)).toBe('reveal');
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#target').matches(':hover')`)).toBe(true);

      const disabledRef = (await locate(own, selectorNode('#off'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, disabledRef, { kind: 'hover' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#off').matches(':hover')`)).toBe(true);

      const tippedRef = (await locate(own, selectorNode('#tipped'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, tippedRef, { kind: 'hover' }, call(3_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#tip').hidden`)).toBe(false);

      await own.evaluateMainWorld(own.mainFrame, `document.body.insertAdjacentHTML('beforeend', '<button id="launcher" onmousemove="this.style.marginLeft = \\'250px\\'; document.querySelector(\\'#drawer\\').hidden = false" style="position:absolute;left:500px;top:200px;width:100px;height:40px">Menu</button><aside id="drawer" hidden style="position:fixed;inset:0;background:white">Settings</aside>')`);
      const launcherRef = (await locate(own, selectorNode('#launcher'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, launcherRef, { kind: 'hover' }, call(3_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#drawer').hidden`)).toBe(false);
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#drawer').remove()`);

      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.insertAdjacentHTML('beforeend', '<button id="remounts" style="position:absolute;left:300px;top:300px;width:140px;height:44px">Task actions</button><div id="remount-tip" hidden style="position:absolute;left:294px;top:290px;width:160px;height:64px;background:#9e9">Reassign</div>');
        const button = document.querySelector('#remounts');
        button.addEventListener('pointerenter', () => {
          button.replaceWith(button.cloneNode(true));
          document.querySelector('#remount-tip').hidden = false;
        }, { once: true });
      })()`);
      const remountsRef = (await locate(own, selectorNode('#remounts'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, remountsRef, { kind: 'hover' }, call(3_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#remount-tip').hidden`)).toBe(false);

      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.insertAdjacentHTML('beforeend', '<label id="notify" style="position:absolute;left:300px;top:400px;width:140px;height:44px"><input id="notify-box" type="checkbox" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)">Notify me</label><div id="notify-tip" hidden style="position:absolute;left:294px;top:390px;width:160px;height:64px;background:#9e9">Sends a daily digest</div>');
        document.querySelector('#notify').addEventListener('pointerenter', () => {
          const box = document.querySelector('#notify-box');
          box.replaceWith(box.cloneNode(true));
          document.querySelector('#notify-tip').hidden = false;
        }, { once: true });
      })()`);
      const notifyRef = (await locate(own, selectorNode('#notify-box'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, notifyRef, { kind: 'hover' }, call(3_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#notify-tip').hidden`)).toBe(false);
    } finally {
      await own.close();
    }
  });

  it('hover follows a target whose frame parent hover moves', async () => {
    const own = await tab('/frame-shifts-on-hover');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      const [button] = await nodesOn(own, frameNode('#f', selectorNode('#b')));
      await performOnNode(own, registry, button!.ref, { kind: 'hover' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#f').contentDocument.querySelector('#b').matches(':hover')`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('hover during a manual HTML5 drag moves the pointer once onto a target its dragstart hides or shifts, as Playwright does', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<div id="card" draggable="true" style="width:300px;height:40px">Write report</div><section id="done" style="width:300px;height:200px;margin-top:20px"><p id="empty" style="margin:80px 0 0">No tasks yet</p></section><output id="o"></output>';
        const [card, done, empty, o] = ['#card', '#done', '#empty', '#o'].map((id) => document.querySelector(id));
        card.ondragstart = (event) => { event.dataTransfer.setData('text', 'card'); setTimeout(() => { empty.hidden = true; }, 0); };
        done.ondragover = (event) => event.preventDefault();
        done.ondrop = (event) => { event.preventDefault(); done.append(card); o.value = 'moved to done'; };
      })()`);
      const [card] = await nodesOn(own, selectorNode('#card'));
      const [empty] = await nodesOn(own, selectorNode('#empty'));
      await performOnNode(own, registry, card!.ref, { kind: 'hover' }, call());
      await own.mouse.down();
      await performOnNode(own, registry, empty!.ref, { kind: 'hover' }, call(3_000));
      await own.mouse.up();
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#o').value`)).toBe('moved to done');

      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<style>li { height: 40px; width: 300px }</style><ul id="list" style="list-style:none;margin:0;padding:0"><li id="A" draggable="true">A</li><li id="B">B</li><li id="C">C</li><li id="D">D</li><li id="E">E</li></ul><output id="o"></output>';
        const [list, a, o] = ['#list', '#A', '#o'].map((id) => document.querySelector(id));
        a.ondragstart = (event) => { event.dataTransfer.setData('text', 'A'); setTimeout(() => { a.style.display = 'none'; }, 0); };
        list.ondragover = (event) => event.preventDefault();
        list.ondrop = (event) => { event.preventDefault(); event.target.before(a); a.style.display = ''; o.value = [...list.children].map((x) => x.id).join(''); };
      })()`);
      const [a] = await nodesOn(own, selectorNode('#A'));
      const [d] = await nodesOn(own, selectorNode('#D'));
      await performOnNode(own, registry, a!.ref, { kind: 'hover' }, call());
      await own.mouse.down();
      await performOnNode(own, registry, d!.ref, { kind: 'hover' }, call(3_000));
      await own.mouse.up();
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#o').value`)).toBe('BCDAE');
    } finally {
      await own.close();
    }
  });

  it('retries pre-mutation detachment as NODE_STALE and keeps post-mutation detachment as ACTION_MAY_HAVE_COMMITTED', async () => {
    const own = await tab('/plain');
    try {
      const detachBefore = async (selector: string, triggerOp: string, action: Parameters<typeof performOnNode>[3], isNodeOp = false): Promise<void> => {
        await own.evaluateMainWorld(
          own.mainFrame,
          `document.body.innerHTML = \`
            <input id="txt" type="text">
            <select id="sel"><option value="a">Alpha</option><option value="b">Beta</option></select>
            <input id="file" type="file">
          \``,
        );
        const reg = new CdpRefRegistry();
        const ref = (await locate(own, selectorNode(selector), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
        const origRegistry = own.callRegistryOp.bind(own);
        const origNode = own.callNodeOp.bind(own);
        let detached = false;
        if (isNodeOp) {
          own.callNodeOp = (async (frameId, objectId, opName, args, dispatch) => {
            if (!detached && opName === triggerOp) {
              detached = true;
              await own.evaluateMainWorld(own.mainFrame, `document.querySelector(${JSON.stringify(selector)}).remove()`);
            }
            return origNode(frameId, objectId, opName, args, dispatch);
          }) as typeof own.callNodeOp;
        } else {
          own.callRegistryOp = (async (frameId, registryId, opName, args, dispatch) => {
            if (!detached && opName === triggerOp) {
              detached = true;
              await own.evaluateMainWorld(own.mainFrame, `document.querySelector(${JSON.stringify(selector)}).remove()`);
            }
            return origRegistry(frameId, registryId, opName, args, dispatch);
          }) as typeof own.callRegistryOp;
        }
        try {
          await expect(performOnNode(own, reg, ref, action, call())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
        } finally {
          own.callRegistryOp = origRegistry;
          own.callNodeOp = origNode;
        }
      };

      await detachBefore('#txt', 'focus', { kind: 'press', key: 'Enter' });
      await detachBefore('#txt', 'fillValue', { kind: 'fill', value: 'hello', sensitive: false });
      await detachBefore('#sel', 'selectOption', { kind: 'selectOption', value: 'Beta' });
      await detachBefore('#file', 'setFiles', { kind: 'setInputFilePayloads', files: [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }] }, true);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<input id="vanish" type="text">';
         document.querySelector('#vanish').addEventListener('focus', (e) => e.target.remove(), { once: true });`,
      );
      const reg = new CdpRefRegistry();
      const vanishRef = (await locate(own, selectorNode('#vanish'), { registry: reg, settings: { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true }, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, vanishRef, { kind: 'fill', value: 'hello', sensitive: false }, call())).rejects.toMatchObject({
        code: 'ACTION_MAY_HAVE_COMMITTED',
        retryable: false,
      });
    } finally {
      await own.close();
    }
  });

  it('keeps filtered placeholder roots outside the candidate ID budget so consecutive reads never collide', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <button id="b1" onclick="this.dataset.hit='b1'">One</button>
          <button id="b2" onclick="this.dataset.hit='b2'">Two</button>
          <a id="l1" href="#1" onclick="event.preventDefault(); this.dataset.hit='l1'">Link 1</a>
          <a id="l2" href="#2" onclick="event.preventDefault(); this.dataset.hit='l2'">Link 2</a>
        \``,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const signal = new AbortController().signal;
      const deadline = Date.now() + 5_000;
      const first = await walkFrames(
        { page: own, registry: reg, settings, mode: 'all', selectors: [], filter: { kind: 'role', role: 'button' }, enterFrames: false, deadline, signal },
        own.mainFrame,
        [],
        2,
      );
      const firstButtons = (first.tree.children ?? []).map((node) => node.ref);
      expect(firstButtons.map((ref) => ref.id)).toEqual(['n1', 'n2']);
      for (const ref of firstButtons) reg.storeLocated(ref.id, first.homes.get(ref.id)!);

      const second = await walkFrames(
        { page: own, registry: reg, settings, mode: 'all', selectors: [], filter: { kind: 'role', role: 'link' }, enterFrames: false, deadline, signal },
        own.mainFrame,
        [],
        2,
      );
      const secondLinks = (second.tree.children ?? []).map((node) => node.ref);
      expect(secondLinks.map((ref) => ref.id)).toEqual(['n3', 'n4']);

      await performOnNode(own, reg, firstButtons[1]!, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#b2').dataset.hit ?? '', document.querySelector('#l1').dataset.hit ?? '']`)).toEqual(['b2', '']);
    } finally {
      await own.close();
    }
  });

  it('waits for a newly mounted ancestor scale animation to commit and settle before scrollIntoView completes', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `const style = document.createElement('style');
        style.textContent = \`
          @keyframes fade { 0% { opacity: 0.2; } 100% { opacity: 1; } }
          .enter { width: 100px; transform: scale(0.5); }
          .fade { animation: fade 10s linear; width: 100px; }
        \`;
        document.head.append(style);
        document.body.innerHTML = '<div id="host" class="enter"><button id="target" style="width:100px;height:40px">Go</button></div>';`,
      );
      await own.evaluateIsolated(
        own.mainFrame,
        `(() => {
          const host = document.querySelector('#host');
          const origGetAnimations = Element.prototype.getAnimations;
          const origRaf = window.requestAnimationFrame.bind(window);
          let pendingFrames = 3;
          let active = true;
          const pendingAnim = { playState: 'running', pending: true, timeline: document.timeline };
          Element.prototype.getAnimations = function () { return active && this === host ? [pendingAnim] : origGetAnimations.call(this); };
          window.requestAnimationFrame = (cb) => origRaf((ts) => {
            if (active && pendingFrames > 0) {
              pendingFrames -= 1;
              if (pendingFrames === 0) {
                active = false;
                host.style.transform = 'scale(1)';
                window.requestAnimationFrame = origRaf;
                Element.prototype.getAnimations = origGetAnimations;
              }
            }
            cb(ts);
          });
        })()`,
      );
      const target = await onlyNode(own, '#target');
      await performOnNode(own, registry, target.ref, { kind: 'scrollIntoView' }, call(2_000));
      const width = await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#target').getBoundingClientRect().width`);
      expect(width).toBeCloseTo(100, 1);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div class="fade"><button id="fade-target" style="width:100px;height:40px">Fade</button></div>';`,
      );
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('.fade').getAnimations().some((a) => a.playState === 'running')`)).toBe(true);
      const fadeTarget = await onlyNode(own, '#fade-target');
      const started = performance.now();
      await performOnNode(own, registry, fadeTarget.ref, { kind: 'scrollIntoView' }, call(2_000));
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await own.close();
    }
  });

  it('does not stall scrollIntoView or tap on an inactive scroll-driven animation timeline', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <style>
            @keyframes grow { from { transform: scale(0.95); } to { transform: scale(1); } }
            #scroller { width: 200px; height: 200px; overflow: auto; }
            #item { animation: grow auto linear; animation-timeline: scroll(nearest); }
          </style>
          <div id="scroller"><div id="item"><button id="btn" onclick="globalThis.tapped = true">Click</button></div></div>
        \`;
        globalThis.tapped = false;`,
      );
      const state = await own.evaluateMainWorld<{ playState: string; pending: boolean; currentTime: unknown }>(
        own.mainFrame,
        `(() => { const [a] = document.querySelector('#item').getAnimations(); return { playState: a.playState, pending: a.pending, currentTime: a.timeline?.currentTime ?? null }; })()`,
      );
      expect(state).toEqual({ playState: 'running', pending: true, currentTime: null });
      const button = await onlyNode(own, '#btn');
      await performOnNode(own, registry, button.ref, { kind: 'scrollIntoView' }, call(2_000));
      await performOnNode(own, registry, button.ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, 'globalThis.tapped')).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('taps a badge that keeps bouncing inside a still button, as Playwright checks the button for stability', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <style>
            @keyframes bounce { from { transform: translateY(-6px); } to { transform: translateY(6px); } }
            #cart { display: inline-block; animation: bounce 0.6s linear infinite alternate; }
          </style>
          <button style="width:180px;height:56px" onclick="globalThis.opened = true"><span id="cart">Cart (2)</span></button>
        \`;
        globalThis.opened = false;`,
      );
      const badge = await onlyNode(own, '#cart');
      await performOnNode(own, registry, badge.ref, { kind: 'tap' }, call(3_000));
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, 'globalThis.opened')).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('reports invalid nth= and visible= selector values without calling them unknown engines', async () => {
    const own = await tab('/plain');
    try {
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const run = (selector: string) => locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      await expect(run('li >> nth=1.5')).rejects.toMatchObject({ code: 'INVALID_LOCATOR', message: expect.stringContaining('"nth=" takes an integer index') });
      await expect(run('li >> visible=yes')).rejects.toMatchObject({ code: 'INVALID_LOCATOR', message: expect.stringContaining('"visible=" takes "true" or "false"') });
    } finally {
      await own.close();
    }
  });

  it('locates, scrolls, and taps through forms whose named inputs shadow DOM properties', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `customElements.define('x-check', class extends HTMLElement {
          static formAssociated = true;
          #internals = this.attachInternals();
          get labels() { return this.#internals.labels; }
        });
        document.body.innerHTML =
          '<p>Before</p><form id="sf" aria-label="Shadowed" style="height:80px;overflow-y:auto">'
          + '<span id="early">Early</span>'
          + '<input name="id"><input name="title"><input name="children"><input name="action">'
          + '<input name="firstElementChild"><input name="firstElementChild"><input name="nodeType">'
          + '<input name="parentNode"><input name="previousElementSibling"><input name="previousElementSibling">'
          + '<p>Lead</p><button type="button" id="go" onclick="this.dataset.hit=\\'ok\\'">Go</button><span id="sib">Sib</span>'
          + '<div style="height:300px"></div></form>'
          + '<form role="form"><input name="labels" type="button" value="A"><input name="labels" type="button" value="B"></form>'
          + '<label for="ce">Accept terms</label><x-check id="ce" role="checkbox"></x-check>'
          + '<div style="position:relative;width:120px;height:40px;margin-top:16px">'
          + '<button id="covered" style="width:120px;height:40px">Covered</button>'
          + '<form style="position:absolute;inset:0"><input name="tagName" style="display:none"><input name="id" style="display:none"></form>'
          + '</div>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const formRef = (await locate(own, selectorNode('#sf'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const btnRef = (await locate(own, selectorNode('role=button[name="Go"]'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      expect((await locate(own, selectorNode('p ~ #sf'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      expect((await locate(own, selectorNode('#sf >> #early'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      expect((await locate(own, selectorNode('role=form[name="A B"]'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(0);
      expect((await locate(own, selectorNode('role=checkbox[name="Accept terms"]'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      expect((await locate(own, { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Accept', exact: false } } }, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      await performOnNode(own, reg, formRef, { kind: 'scrollTo', edge: 'bottom' }, call());
      expect(await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#sf').scrollTop`)).toBeGreaterThan(100);
      await performOnNode(own, reg, btnRef, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#go').dataset.hit`)).toBe('ok');

      const coveredRef = (await locate(own, selectorNode('#covered'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, coveredRef, { kind: 'tap' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (form) would receive the click'),
      });
    } finally {
      await own.close();
    }
  });

  it('skips redundant mousemove only on unpressed continuation viewport swipes at the same point', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div id="tall" style="height:6000px"></div>';
        globalThis.moves = 0;
        window.addEventListener('mousemove', () => { globalThis.moves += 1; });`,
      );
      const rootRef = { id: 'root', revision: 'obs:1' } as const;
      await performOnNode(own, registry, rootRef, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300 }, call(5_000));
      const afterFirst = await own.evaluateMainWorld<{ moves: number; scrollY: number }>(own.mainFrame, '({ moves: globalThis.moves, scrollY: window.scrollY })');
      expect(afterFirst.moves).toBe(1);
      expect(afterFirst.scrollY).toBeGreaterThan(0);

      await performOnNode(own, registry, rootRef, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300, continuation: true }, call(5_000));
      const afterContinuation = await own.evaluateMainWorld<{ moves: number; scrollY: number }>(own.mainFrame, '({ moves: globalThis.moves, scrollY: window.scrollY })');
      expect(afterContinuation.moves).toBe(1);
      expect(afterContinuation.scrollY).toBeGreaterThan(afterFirst.scrollY);

      await performOnNode(own, registry, rootRef, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300 }, call(5_000));
      const afterStandalone = await own.evaluateMainWorld<{ moves: number; scrollY: number }>(own.mainFrame, '({ moves: globalThis.moves, scrollY: window.scrollY })');
      expect(afterStandalone.moves).toBe(2);
      expect(afterStandalone.scrollY).toBeGreaterThan(afterContinuation.scrollY);

      await own.mouse.down();
      try {
        await performOnNode(own, registry, rootRef, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300, continuation: true }, call(5_000));
      } finally {
        await own.mouse.up();
      }
      const afterPressed = await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.moves');
      expect(afterPressed).toBe(3);

      await own.mouse.move(10, 10);
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.moves')).toBe(4);
      await performOnNode(own, registry, rootRef, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 300, continuation: true }, call(5_000));
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.moves')).toBe(5);
    } finally {
      await own.close();
    }
  });

  it('taps and hovers shadow-DOM controls with slotted light-DOM text while still rejecting shadow overlays', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<x-btn id="open">Save open</x-btn><x-btn id="closed">Save closed</x-btn><x-blk id="blocked">Blocked</x-blk>';
          window.hits = [];
          const attach = (el, mode, blocked) => {
            const root = el.attachShadow({ mode });
            root.innerHTML = blocked
              ? '<div style="position:relative;display:inline-block"><button style="padding:10px"><slot></slot></button><div class="cover" style="position:absolute;inset:0"></div></div>'
              : '<button style="padding:10px"><slot></slot></button>';
            root.querySelector('button').addEventListener('click', () => window.hits.push(el.id));
          };
          attach(document.querySelector('#open'), 'open', false);
          attach(document.querySelector('#closed'), 'closed', false);
          attach(document.querySelector('#blocked'), 'open', true);
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const byButtonName = (name: string) => ({
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'button', exact: true }, name: { kind: 'string' as const, value: name, exact: true } },
      });
      const findRef = async (name: string) =>
        (await locate(own, byButtonName(name), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;

      const openRef = await findRef('Save open');
      const closedRef = await findRef('Save closed');
      const blockedRef = await findRef('Blocked');
      await performOnNode(own, reg, openRef, { kind: 'hover' }, call());
      await performOnNode(own, reg, openRef, { kind: 'tap' }, call());
      await performOnNode(own, reg, closedRef, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, 'window.hits')).toEqual(['open', 'closed']);
      await expect(performOnNode(own, reg, blockedRef, { kind: 'tap' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (div) would receive the click'),
      });

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="wrap" style="padding:20px"><x-a id="bare" style="display:contents">Click me</x-a></div>';
          window.bareHits = 0;
          const bare = document.querySelector('#bare');
          bare.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
          bare.addEventListener('click', () => { window.bareHits += 1; });
        })()`,
      );
      const bareRef = (await locate(own, selectorNode('#bare'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, bareRef, { kind: 'hover' }, call());
      await performOnNode(own, reg, bareRef, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, 'window.bareHits')).toBe(1);
    } finally {
      await own.close();
    }
  });

  it('completes HTML5 dragTo when the drop target sits across vertical or horizontal scroll boundaries', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = \`
            <div id="v-card" draggable="true" style="width:140px;height:60px">Card V</div>
            <div id="v-done" style="margin-top:150vh;width:240px;height:140px">Waiting</div>
            <div id="board" style="display:flex;overflow-x:auto;width:300px;margin-top:40px">
              <div style="min-width:280px"><div id="h-card" draggable="true" style="width:120px;height:60px">Card H</div></div>
              <div style="min-width:500px"></div>
              <div id="h-done" style="min-width:240px;height:120px">Waiting H</div>
            </div>\`;
          const wire = (srcId, dstId, payload) => {
            const src = document.querySelector(srcId);
            const dst = document.querySelector(dstId);
            src.ondragstart = (e) => e.dataTransfer.setData('text/plain', payload);
            dst.ondragover = (e) => e.preventDefault();
            dst.ondrop = (e) => { e.preventDefault(); dst.textContent = e.dataTransfer.getData('text/plain'); };
          };
          wire('#v-card', '#v-done', 'dropped-v');
          wire('#h-card', '#h-done', 'dropped-h');
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#v-card'), { kind: 'dragTo', target: await findRef('#v-done') }, call());
      await performOnNode(own, reg, await findRef('#h-card'), { kind: 'dragTo', target: await findRef('#h-done') }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#v-done').textContent, document.querySelector('#h-done').textContent]`)).toEqual(['dropped-v', 'dropped-h']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="rail" style="display:flex;overflow-x:auto;width:300px"><div id="p-src" style="min-width:100px;height:60px">Src</div><div style="min-width:150px"></div><div id="p-dst" style="min-width:120px;height:60px">Dst</div></div>';
          window.axis = null;
          let down = null;
          document.querySelector('#p-src').addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
          window.addEventListener('pointermove', (e) => {
            if (!down || window.axis) return;
            const dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
            if (dx >= 5 || dy >= 5) window.axis = dx >= dy ? 'x' : 'y';
          });
        })()`,
      );
      await performOnNode(own, reg, await findRef('#p-src'), { kind: 'dragTo', target: await findRef('#p-dst') }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `window.axis`)).toBe('x');

      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<div id="cf-src" style="width:100px;height:60px">Src</div><div style="height:200px"></div><iframe id="cf-frame" style="width:200px;height:120px;border:0" srcdoc="<div id=cf-dst style=&quot;width:100px;height:60px&quot;>Dst</div>"></iframe>';
          window.cfAxis = null;
          let down = null;
          document.querySelector('#cf-src').addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
          window.addEventListener('pointermove', (e) => {
            if (!down || window.cfAxis) return;
            const dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
            if (dx >= 5 || dy >= 5) window.cfAxis = dx >= dy ? 'x' : 'y';
          });
          const frame = document.querySelector('#cf-frame');
          if (frame.contentDocument?.querySelector('#cf-dst')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const cfSrc = (await locate(own, selectorNode('#cf-src'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const cfDst = (await locate(own, frameNode('#cf-frame', selectorNode('#cf-dst')), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, cfSrc, { kind: 'dragTo', target: cfDst }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `window.cfAxis`)).toBe('y');

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="dc-src" style="position:fixed;left:8px;top:8px;width:100px;height:40px">Src</div><div id="dc-dst" style="display:contents"><div style="position:fixed;left:8px;top:248px;width:100px;height:40px">Dst</div></div>';
          window.dcAxis = null;
          let down = null;
          document.querySelector('#dc-src').addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
          window.addEventListener('pointermove', (e) => {
            if (!down || window.dcAxis) return;
            const dx = Math.abs(e.clientX - down.x), dy = Math.abs(e.clientY - down.y);
            if (dx >= 5 || dy >= 5) window.dcAxis = dx >= dy ? 'x' : 'y';
          });
        })()`,
      );
      await performOnNode(own, reg, await findRef('#dc-src'), { kind: 'dragTo', target: await findRef('#dc-dst') }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `window.dcAxis`)).toBe('y');

      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<iframe id="sf-frame" style="width:300px;height:1400px;border:0" srcdoc="<div id=s draggable=true style=&quot;width:120px;height:50px&quot;>Src</div><div style=&quot;height:1000px&quot;></div><div id=d style=&quot;width:180px;height:80px&quot;>Wait</div><script>s.ondragstart=(e)=>e.dataTransfer.setData(&quot;text/plain&quot;,&quot;dropped-iframe&quot;);d.ondragover=(e)=>e.preventDefault();d.ondrop=(e)=>{e.preventDefault();d.textContent=e.dataTransfer.getData(&quot;text/plain&quot;);};</script>"></iframe>';
          const frame = document.querySelector('#sf-frame');
          if (frame.contentDocument?.querySelector('#d')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const sfSrc = (await locate(own, frameNode('#sf-frame', selectorNode('#s')), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const sfDst = (await locate(own, frameNode('#sf-frame', selectorNode('#d')), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, sfSrc, { kind: 'dragTo', target: sfDst }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#sf-frame').contentDocument.querySelector('#d').textContent`)).toBe('dropped-iframe');

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="rm-src" draggable="true" style="width:100px;height:40px">Src</div><div id="rm-dst" style="width:100px;height:40px;margin-top:40px">Dst</div>';
          window.rmDragStarted = false;
          document.querySelector('#rm-src').addEventListener('mousedown', () => document.querySelector('#rm-dst')?.remove());
          document.querySelector('#rm-src').addEventListener('dragstart', () => { window.rmDragStarted = true; });
        })()`,
      );
      await expect(performOnNode(own, reg, await findRef('#rm-src'), { kind: 'dragTo', target: await findRef('#rm-dst') }, call(2_000))).rejects.toMatchObject({
        code: 'ACTION_MAY_HAVE_COMMITTED',
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `window.rmDragStarted`)).toBe(false);
    } finally {
      await own.close();
    }
  });

  it('hovers the dropped row after a dragTo whose drop re-renders the list', async () => {
    const own = await tab('/reorders-on-drop');
    try {
      const source = await onlyNode(own, '#A');
      const target = await onlyNode(own, '#D');
      await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call());
      expect(await own.evaluateMainWorld<string>(own.mainFrame, `[...document.querySelectorAll('li')].map((li) => li.id).join('') + ' ' + document.querySelector('li:hover')?.id`)).toBe('BCDAE A');
    } finally {
      await own.close();
    }
  });

  it('first moves a pointer dragTo straight into a target below the viewport, not along the unscrolled axis, then moves again inside it', async () => {
    const own = await tab('/axis-lock-below');
    try {
      const target = await onlyNode(own, '#slot');
      for (const [selector, operation] of [['#task', 'Reschedule'], ['#photo', 'Reschedule'], ['#note', 'Reorder']] as const) {
        await own.evaluateMainWorld(own.mainFrame, `scrollTo(0, 0)`);
        const source = await onlyNode(own, selector);
        await performOnNode(own, registry, source.ref, { kind: 'dragTo', target: target.ref }, call());
        expect(await own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('output').value`)).toBe(`${operation} slot`);
      }
    } finally {
      await own.close();
    }
  });

  it('scrollTo waits for hidden containers, retains the container across row unmount, and settles at mandatory snap points', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = \`
            <div style="height:2000px"></div>
            <div id="hidden-pane" style="display:none;height:200px;overflow-y:auto"><div style="height:900px"></div></div>
            <div id="virt" style="height:200px;overflow-y:auto"><p id="row" style="height:40px;margin:0">Row</p><div style="height:900px"></div></div>
            <div id="snap" style="width:300px;overflow-x:auto;display:flex;scroll-snap-type:x mandatory">
              <div style="min-width:300px;height:60px;scroll-snap-align:start">A</div>
              <div style="min-width:300px;height:60px;scroll-snap-align:start">B</div>
              <div style="min-width:300px;height:60px;scroll-snap-align:start">C</div>
              <div style="min-width:100px;height:60px">Tail</div>
            </div>\`;
          setTimeout(() => { document.querySelector('#hidden-pane').style.display = 'block'; }, 120);
          let batches = 0;
          const virt = document.querySelector('#virt');
          virt.addEventListener('scroll', () => {
            if (batches < 2 && virt.scrollTop + virt.clientHeight >= virt.scrollHeight - 1) {
              batches += 1;
              document.querySelector('#row')?.remove();
              virt.insertAdjacentHTML('beforeend', '<div style="height:400px"></div>');
            }
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#hidden-pane'), { kind: 'scrollTo', edge: 'bottom' }, call());
      await performOnNode(own, reg, await findRef('#row'), { kind: 'scrollTo', edge: 'bottom' }, call());
      await performOnNode(own, reg, await findRef('#snap'), { kind: 'scrollTo', edge: 'right' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `[
        window.scrollY,
        document.querySelector('#hidden-pane').scrollTop,
        document.querySelector('#virt').scrollTop === document.querySelector('#virt').scrollHeight - document.querySelector('#virt').clientHeight,
        document.querySelector('#snap').scrollLeft >= 600,
      ]`)).toEqual([0, 700, true, true]);

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="sh-pane" style="height:150px;overflow-y:auto"><x-pane id="sh-host" style="display:contents"></x-pane><div style="height:700px"></div></div>';
          document.querySelector('#sh-host').attachShadow({ mode: 'open' }).innerHTML = '<div style="height:40px">Shadow item</div>';
        })()`,
      );
      await performOnNode(own, reg, await findRef('#sh-host'), { kind: 'scrollTo', edge: 'bottom' }, call(2_000));
      expect(await own.evaluateMainWorld<number>(own.mainFrame, `document.querySelector('#sh-pane').scrollTop`)).toBeGreaterThan(500);
    } finally {
      await own.close();
    }
  });

  it('auto-scrolls and taps display:contents controls with boxed children, offscreen text, or mixed visible text and offscreen children', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <main id="m1" style="height:100px;overflow:auto"><section style="height:1200px"></section><button id="exp" style="display:contents" onclick="this.dataset.hit='yes'"><span style="width:0;height:0;display:inline-block"></span><span style="display:block;height:32px">Export</span></button></main>
          <main id="m2" style="height:100px;overflow:auto"><button id="mix" style="display:contents" onclick="this.dataset.hit='mix'">Visible text<span style="display:block;margin-top:900px;height:32px">Far</span></button></main>
          <main id="m3" style="height:100px;overflow:auto"><section style="height:1200px"></section><button id="txt" style="display:contents" onclick="this.dataset.hit='txt'">Text only</button></main>
          <main id="m4" style="height:100px;overflow:auto;zoom:2"><section style="height:600px"></section><button id="ztxt" style="display:contents" onclick="this.dataset.hit='ztxt'">Zoomed text</button></main>
          <main id="m5" style="height:100px;overflow:hidden;transform:scale(2);transform-origin:top left"><section style="height:600px"></section><button id="stxt" style="display:contents" onclick="this.dataset.hit='stxt'">Scaled hidden</button><section style="height:600px"></section></main>\``,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#exp'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#mix'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#txt'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#ztxt'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#stxt'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#exp').dataset.hit, document.querySelector('#mix').dataset.hit, document.querySelector('#m2').scrollTop, document.querySelector('#txt').dataset.hit, document.querySelector('#ztxt').dataset.hit, document.querySelector('#stxt').dataset.hit]`)).toEqual(['yes', 'mix', 0, 'txt', 'ztxt', 'stxt']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div style="height:535px"></div><button id="sticky-btn" style="display:contents" onclick="this.dataset.hit=\\'sticky\\'">Behind footer</button><div style="height:1000px"></div><footer style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#ccc">Footer</footer>'`,
      );
      await performOnNode(own, reg, await findRef('#sticky-btn'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#sticky-btn').dataset.hit`)).toBe('sticky');

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<main style="height:100px;overflow:auto"><button id="zero-overflow" style="display:contents" onclick="this.dataset.hit=\\'zero\\'"><span style="display:block;width:0;height:0;white-space:nowrap">Click</span><span style="display:block;margin-top:900px;height:32px">Far</span></button></main><main style="height:100px;overflow:auto"><button id="contents-overflow" style="display:contents" onclick="this.dataset.hit=\\'co\\'"><span style="display:contents;overflow:hidden">Click</span><span style="display:block;margin-top:900px;height:32px">Far</span></button></main>'`,
      );
      await performOnNode(own, reg, await findRef('#zero-overflow'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#contents-overflow'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#zero-overflow').dataset.hit, document.querySelector('#contents-overflow').dataset.hit]`)).toEqual(['zero', 'co']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<main style="height:100px;overflow:auto"><div id="slot-host"></div></main>';
          const root = document.querySelector('#slot-host').attachShadow({ mode: 'open' });
          root.innerHTML = '<button id="slot-fb" style="display:contents" onclick="window.slotFbHit=true"><slot>Fallback</slot><span style="display:block;margin-top:900px;height:32px">Far</span></button>';
          window.slotFbHit = false;
        })()`,
      );
      await performOnNode(own, reg, await findRef('#slot-fb'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `window.slotFbHit`)).toBe(true);

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<x-empty-host id="dc-sh" style="display:contents"></x-empty-host><div id="dc-inner-host"></div><x-slot-host id="dc-mixed" style="display:contents"><span>Slotted offscreen</span></x-slot-host>';
          window.dcHits = [];
          const r1 = document.querySelector('#dc-sh').attachShadow({ mode: 'open' });
          r1.innerHTML = '<button style="padding:10px" onclick="window.dcHits.push(\\'sh\\')">Shadow only</button>';
          const r2 = document.querySelector('#dc-inner-host').attachShadow({ mode: 'open' });
          r2.innerHTML = '<button id="dc-shadow-text" style="display:contents" onclick="window.dcHits.push(\\'text\\')">Direct shadow text</button>';
          const r3 = document.querySelector('#dc-mixed').attachShadow({ mode: 'open' });
          r3.innerHTML = '<button style="display:block;padding:10px" onclick="window.dcHits.push(\\'mixed\\')">First shadow</button><div style="margin-top:2000px"><slot></slot></div>';
        })()`,
      );
      await performOnNode(own, reg, await findRef('#dc-sh'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#dc-shadow-text'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#dc-mixed'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `window.dcHits`)).toEqual(['sh', 'text', 'mixed']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML =
            '<x-hid-host id="dc-hid" style="display:contents"><button style="padding:10px" onclick="window.dcExtra.push(\\'slot\\')">Visible slot</button></x-hid-host>'
            + '<div style="margin-top:2000px;height:60px;translate:0 0"><div style="position:fixed;inset:0"><button id="dc-fixed-tr" style="display:contents" onclick="window.dcExtra.push(\\'fixed-tr\\')">Fixed in translate</button></div></div>';
          window.dcExtra = [];
          const r = document.querySelector('#dc-hid').attachShadow({ mode: 'open' });
          r.innerHTML = '<div style="visibility:hidden;width:120px;height:40px">Hidden</div><slot></slot>';
        })()`,
      );
      await performOnNode(own, reg, await findRef('#dc-hid'), { kind: 'tap' }, call(2_000));
      await performOnNode(own, reg, await findRef('#dc-fixed-tr'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `window.dcExtra`)).toEqual(['slot', 'fixed-tr']);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div style="display:grid"><a id="dc-hidden-row" href="#details" style="display:contents;visibility:hidden"><span>Private details</span><span style="visibility:visible">Order 42</span></a></div>'`,
      );
      await performOnNode(own, reg, await findRef('#dc-hidden-row'), { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `location.hash`)).toBe('#details');
    } finally {
      await own.close();
    }
  });

  it('taps a radio its own label covers, and refuses a text input its floating label covers or a contenteditable its role=button card\'s button covers', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<label style="position:relative;display:inline-block"><input id="pro" type="radio" style="position:absolute;inset:0;margin:0;width:100%;height:100%;opacity:0"><span style="position:relative;display:inline-block;padding:8px;background:#fff">Pro</span></label>'
          + '<div style="position:relative;width:240px;height:42px"><input id="search" style="box-sizing:border-box;width:100%;height:100%"><label for="search" style="position:absolute;top:8px;left:8px;right:8px;background:#fff">Find an asset</label></div>'
          + '<div role="button" tabindex="0" style="position:relative;width:240px"><div contenteditable id="title" style="height:48px">Shipment</div><button style="position:absolute;inset:0" onclick="window.removed=true">Remove</button></div>'`,
      );
      await performOnNode(own, registry, (await onlyNode(own, '#pro')).ref, { kind: 'tap' }, call(2_000));
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('#pro').checked`)).toBe(true);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#search')).ref, { kind: 'tap' }, call(500))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (label) would receive the click'),
      });
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.activeElement === document.querySelector('#search')`)).toBe(false);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#title')).ref, { kind: 'tap' }, call(500))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (button) would receive the click'),
      });
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `window.removed === true`)).toBe(false);
    } finally {
      await own.close();
    }
  });

  it('checks a Tailwind .sr-only checkbox inside its wrapping label on whole-pixel coordinates', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<style>body{margin:16px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}</style><label><input id="nl" type="checkbox" class="sr-only"> Newsletter</label>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const ref = (await locate(own, selectorNode('#nl'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, ref, { kind: 'check' }, call(2_000));
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#nl').checked`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('clears inputs, keydown-driven contenteditable editors, empty ProseMirror blocks, prefix-restoring fields, and empty chip inputs via trusted Delete', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML =
            '<input id="draft" value="hello">'
            + '<input id="prefix" value="$100">'
            + '<div id="ce" contenteditable="true"><p>First</p><p>Second <b>bold</b></p></div>'
            + '<div id="pm-empty" contenteditable="true"><p><br></p></div>'
            + '<div id="draftjs" contenteditable="true">Old</div>'
            + '<input id="trusted-veto" value="123">'
            + '<input id="recipient"><span id="chip">Ada</span>';
          window.draftDeletes = 0;
          document.querySelector('#recipient').addEventListener('beforeinput', (e) => {
            if (e.isTrusted && e.inputType === 'deleteContentForward') document.querySelector('#chip').remove();
          });
          document.querySelector('#prefix').addEventListener('input', (e) => { if (e.target.value === '') e.target.value = '$'; });
          document.querySelector('#draftjs').addEventListener('keydown', (e) => {
            if (e.isTrusted && e.key === 'Delete') window.draftDeletes += 1;
          });
          document.querySelector('#trusted-veto').addEventListener('beforeinput', (e) => {
            if (e.isTrusted && e.inputType === 'deleteContentForward') e.preventDefault();
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, await findRef('#draft'), { kind: 'fill', value: '', sensitive: false }, call());
      await performOnNode(own, reg, await findRef('#prefix'), { kind: 'fill', value: '', sensitive: false }, call());
      await performOnNode(own, reg, await findRef('#pm-empty'), { kind: 'clear' }, call());
      await performOnNode(own, reg, await findRef('#draftjs'), { kind: 'clear' }, call());
      await performOnNode(own, reg, await findRef('#trusted-veto'), { kind: 'clear' }, call());
      await performOnNode(own, reg, await findRef('#recipient'), { kind: 'clear' }, call());
      const ceRef = await findRef('#ce');
      await performOnNode(own, reg, ceRef, { kind: 'fill', value: '', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[
        document.querySelector('#draft').value,
        document.querySelector('#prefix').value,
        document.querySelector('#ce').innerHTML,
        window.draftDeletes,
        document.querySelector('#trusted-veto').value,
        document.querySelector('#chip') === null,
      ]`)).toEqual(['', '$', '<p><br></p>', 1, '123', true]);
      await own.keyboard.type('New');
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ce').innerHTML`)).toBe('<p>New</p>');
      await performOnNode(own, reg, ceRef, { kind: 'fill', value: '', sensitive: false }, call());
      await performOnNode(own, reg, ceRef, { kind: 'fill', value: 'Again', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#ce').innerHTML`)).toBe('<p>Again</p>');
    } finally {
      await own.close();
    }
  });

  it('refuses direct form actions on CSS interactivity:inert controls and ancestors', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<main style="interactivity:inert"><select id="sel"><option>US</option><option>EU</option></select><select id="sel-auto" style="interactivity:auto"><option>US</option><option>EU</option></select><input id="dt" type="date" value="2026-04-01"></main>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, await findRef('#sel'), { kind: 'selectOption', value: 'EU' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('inert'),
      });
      await expect(performOnNode(own, reg, await findRef('#sel-auto'), { kind: 'selectOption', value: 'EU' }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('inert'),
      });
      await expect(performOnNode(own, reg, await findRef('#dt'), { kind: 'fill', value: '2026-05-01', sensitive: false }, call(300))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('inert'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#sel').value, document.querySelector('#sel-auto').value, document.querySelector('#dt').value]`)).toEqual(['US', 'US', '2026-04-01']);
    } finally {
      await own.close();
    }
  });

  it('fills a direct-value input as Chromium sanitizes it: a CSS color as hex, a malformed value as the type default', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="c" type="color" value="#112233"><input id="d" type="date" required value="2027-02-28"><input id="r" type="range" max="30" value="5">';
        globalThis.inputs = [];
        document.body.addEventListener('input', (event) => globalThis.inputs.push(event.target.id + '=' + event.target.value));
      })()`);
      const fill = async (selector: string, value: string): Promise<void> => {
        await performOnNode(own, registry, (await onlyNode(own, selector)).ref, { kind: 'fill', value, sensitive: false }, call());
      };
      await fill('#c', 'RebeccaPurple');
      await fill('#c', 'not-a-color');
      await fill('#d', '2027-02-29');
      await fill('#r', '12%');
      expect(await own.evaluateMainWorld(own.mainFrame, 'globalThis.inputs')).toEqual(['c=#663399', 'c=#000000', 'd=', 'r=15']);
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#d').validity.valueMissing`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('fills, clears, and types by the native type and read-only state, not getters the page defines on the field', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="amount" value="10"><input id="open" value="old"><textarea id="note">old</textarea><input id="locked" readonly value="kept"><textarea id="terms" readonly>kept</textarea>';
        const define = (selector, name, value) => Object.defineProperty(document.querySelector(selector), name, { configurable: true, get: () => value });
        define('#amount', 'type', 'currency');
        define('#open', 'readOnly', true);
        define('#note', 'readOnly', true);
        define('#locked', 'readOnly', false);
        define('#terms', 'readOnly', false);
      })()`);
      await performOnNode(own, registry, (await onlyNode(own, '#amount')).ref, { kind: 'fill', value: '42', sensitive: false }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#open')).ref, { kind: 'fill', value: 'new', sensitive: false }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#note')).ref, { kind: 'clear' }, call());
      const refused = { code: 'NOT_ACTIONABLE', message: expect.stringContaining('read-only') };
      await expect(performOnNode(own, registry, (await onlyNode(own, '#locked')).ref, { kind: 'fill', value: 'new', sensitive: false }, call(300))).rejects.toMatchObject(refused);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#terms')).ref, { kind: 'clear' }, call(300))).rejects.toMatchObject(refused);
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#locked').focus()`);
      await expect(typeText(own, { text: 'new' }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, `['#amount', '#open', '#note', '#locked', '#terms'].map((selector) => document.querySelector(selector).value)`)).toEqual(['42', 'new', '', 'kept', 'kept']);
    } finally {
      await own.close();
    }
  });

  it('fills from the selection a synchronous focus handler leaves, as it selects the contents before it focuses', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<input id="promo" value="SAVE10"><textarea id="note">old</textarea>';
          document.querySelector('#promo').addEventListener('focus', (event) => event.target.setSelectionRange(6, 6));
          const note = document.querySelector('#note');
          note.addEventListener('focus', () => {
            if (note.selectionStart === note.selectionEnd) note.setSelectionRange(note.value.length, note.value.length);
          });
        })()`,
      );
      await performOnNode(own, registry, (await onlyNode(own, '#promo')).ref, { kind: 'fill', value: 'NEW', sensitive: false }, call());
      await performOnNode(own, registry, (await onlyNode(own, '#note')).ref, { kind: 'fill', value: 'new', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#promo').value, document.querySelector('#note').value]`)).toEqual(['SAVE10NEW', 'new']);
    } finally {
      await own.close();
    }
  });

  it('rejects chained microtask focus redirection during sensitive fill', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<input id="ed" type="password"><input id="modal-code" type="text">';
          document.querySelector('#ed').addEventListener('focus', async () => {
            await Promise.resolve();
            queueMicrotask(() => document.querySelector('#modal-code').focus());
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await expect(performOnNode(own, reg, await findRef('#ed'), { kind: 'fill', value: 'Secret', sensitive: true }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#ed').value, document.querySelector('#modal-code').value]`)).toEqual(['', '']);
    } finally {
      await own.close();
    }
  });

  it('clears nested blockquotes, multi-paragraph, and table contenteditable hosts and keeps them editable', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = \`
          <div id="nested" contenteditable="true"><blockquote><p>Quoted</p></blockquote></div>
          <div id="multi" contenteditable="true"><p></p><p>two</p></div>
          <div id="tbl" contenteditable="true"><table><tr><td>cell</td></tr></table></div>\``,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;

      await performOnNode(own, reg, await findRef('#nested'), { kind: 'clear' }, call());
      await own.keyboard.type('New');
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#nested').innerHTML`)).toBe('<blockquote><p>New</p></blockquote>');

      const multiRef = await findRef('#multi');
      await performOnNode(own, reg, multiRef, { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#multi').textContent`)).toBe('');
      await performOnNode(own, reg, multiRef, { kind: 'fill', value: 'Fresh', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#multi').textContent`)).toBe('Fresh');

      const tblRef = await findRef('#tbl');
      await performOnNode(own, reg, tblRef, { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#tbl').textContent`)).toBe('');
      await performOnNode(own, reg, tblRef, { kind: 'fill', value: 'AfterTable', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#tbl').textContent`)).toBe('AfterTable');
    } finally {
      await own.close();
    }
  });

  it('fills an editing host whose aria-readonly has no role to apply to and a writable cell in a read-only grid, and refuses a read-only textbox or grid cell', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div id="note" contenteditable="true" aria-readonly="true">Existing</div><div id="box" role="textbox" contenteditable="true" aria-readonly="true">Locked</div><table role="grid"><tr><td id="cell" contenteditable="true" aria-readonly="true">Fixed</td></tr></table><div role="grid" contenteditable="true" aria-readonly="true"><div role="row"><div role="gridcell" id="open" aria-readonly="false">Draft</div></div></div>'`,
      );
      for (const selector of ['#note', '#open']) {
        await performOnNode(own, registry, (await onlyNode(own, selector)).ref, { kind: 'fill', value: 'Revised', sensitive: false }, call());
      }
      for (const selector of ['#box', '#cell']) {
        await expect(performOnNode(own, registry, (await onlyNode(own, selector)).ref, { kind: 'fill', value: 'Revised', sensitive: false }, call(300))).rejects.toMatchObject({
          code: 'NOT_ACTIONABLE',
          message: expect.stringContaining('read-only'),
        });
      }
      expect(await own.evaluateMainWorld(own.mainFrame, `['#note', '#open', '#box', '#cell'].map((selector) => document.querySelector(selector).textContent)`)).toEqual(['Revised', 'Revised', 'Locked', 'Fixed']);
    } finally {
      await own.close();
    }
  });

  it('clears contenteditable hosts inside open shadow roots', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<div id="shadow-host"></div>';
          const sr = document.querySelector('#shadow-host').attachShadow({ mode: 'open' });
          sr.innerHTML = '<div id="shadow-ed" contenteditable="true"><p>Shadow</p></div>';
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const shadowRef = (await locate(own, selectorNode('#shadow-ed'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      await performOnNode(own, reg, shadowRef, { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#shadow-host').shadowRoot.querySelector('#shadow-ed').textContent`)).toBe('');
      await performOnNode(own, reg, shadowRef, { kind: 'fill', value: 'InShadow', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#shadow-host').shadowRoot.querySelector('#shadow-ed').textContent`)).toBe('InShadow');
    } finally {
      await own.close();
    }
  });

  it('fills and clears the body of a designMode iframe editor', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<iframe id="editor" style="width:420px;height:100px"></iframe>';
        document.querySelector('#editor').contentDocument.designMode = 'on';
      })()`);
      const body = (await nodesOn(own, frameNode('#editor', selectorNode('body'))))[0]!.ref;
      const text = `document.querySelector('#editor').contentDocument.body.textContent`;
      await performOnNode(own, registry, body, { kind: 'fill', value: 'Hello support', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, text)).toBe('Hello support');
      await performOnNode(own, registry, body, { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, text)).toBe('');
    } finally {
      await own.close();
    }
  });

  it('fills a display: contents editing host that cannot take focus, in a frame or a focusable container too, but never into a field that keeps focus, and refuses to clear it with a Delete that would reach nothing', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<main style="display:grid"><input id="other"><div id="draft" contenteditable style="display:contents"><p>Old</p></div></main><div id="box" role="dialog" tabindex="-1"><input id="near"><div id="boxed" contenteditable style="display:contents"><p>Old</p></div></div><iframe id="f" srcdoc="<main style=&quot;display:grid&quot;><div id=draft contenteditable style=&quot;display:contents&quot;><p>Old</p></div></main>"></iframe>';
          document.querySelector('#other').focus();
          const frame = document.querySelector('#f');
          if (frame.contentDocument?.querySelector('#draft')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const draft = (await onlyNode(own, '#draft')).ref;
      await performOnNode(own, registry, draft, { kind: 'fill', value: 'New', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#draft').innerHTML, document.querySelector('#other').value]`)).toEqual(['<p>New</p>', '']);
      const framed = (await nodesOn(own, frameNode('#f', selectorNode('#draft'))))[0]!.ref;
      const read = `[document.querySelector('#f').contentDocument.querySelector('#draft').innerHTML, document.querySelector('#other').value]`;
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#other').focus()`);
      await performOnNode(own, registry, framed, { kind: 'fill', value: 'hunter2', sensitive: true }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, read)).toEqual(['<p>hunter2</p>', '']);
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        const other = document.querySelector('#other');
        document.querySelector('#f').contentWindow.addEventListener('focus', () => queueMicrotask(() => other.focus()));
        other.focus();
      })()`);
      await expect(performOnNode(own, registry, framed, { kind: 'fill', value: 'secret', sensitive: true }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, read)).toEqual(['<p>hunter2</p>', '']);
      const boxed = (await onlyNode(own, '#boxed')).ref;
      const readBox = `[document.querySelector('#boxed').innerHTML, document.querySelector('#near').value, document.querySelector('#other').value]`;
      await performOnNode(own, registry, boxed, { kind: 'fill', value: 'New', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, readBox)).toEqual(['<p>New</p>', '', '']);
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        const near = document.querySelector('#near');
        document.querySelector('#box').addEventListener('focus', () => queueMicrotask(() => near.focus()));
        document.querySelector('#other').focus();
      })()`);
      await expect(performOnNode(own, registry, boxed, { kind: 'fill', value: 'secret', sensitive: true }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, readBox)).toEqual(['<p>New</p>', '', '']);
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#other').focus()`);
      await expect(performOnNode(own, registry, draft, { kind: 'clear' }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#draft').textContent, document.activeElement.id]`)).toEqual(['New', 'other']);
    } finally {
      await own.close();
    }
  });

  it('fills an editing host whose focus handler moves focus to an editable block inside it, but not to a non-editable control or a nested field inside it', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<input id="other"><div id="editor" contenteditable onfocus="line.focus()"><p id="line" tabindex="0">Draft</p></div><div id="widget" contenteditable onfocus="pick.focus()"><button id="pick" contenteditable="false">Pick</button>Draft</div><div id="embed" contenteditable onfocus="field.focus()">Draft<input id="field"></div>'`,
      );
      await performOnNode(own, registry, (await onlyNode(own, '#editor')).ref, { kind: 'fill', value: 'New', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#editor').textContent, document.querySelector('#other').value]`)).toEqual(['New', '']);
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#other').focus()`);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#widget')).ref, { kind: 'fill', value: 'New', sensitive: false }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#widget').textContent`)).toBe('PickDraft');
      for (const value of ['New', '']) {
        await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#other').focus()`);
        await expect(performOnNode(own, registry, (await onlyNode(own, '#embed')).ref, { kind: 'fill', value, sensitive: false }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      }
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#embed').textContent, document.querySelector('#field').value]`)).toEqual(['Draft', '']);
    } finally {
      await own.close();
    }
  });

  it('honors beforeinput vetoes, numeric masks, partly typed numbers, and DOM/focus mutations on clear', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = \`
            <div id="deco" contenteditable="true"><p>old</p></div>
            <div id="veto" contenteditable="true" style="min-height:20px"><p><!--marker--></p></div>
            <input id="digits" value="123">
            <input id="partial" type="number">
            <div id="unmount" contenteditable="true"><p>Gone</p></div>
            <div id="transfer" contenteditable="true"><p>Old</p></div>
            <input id="title" type="text">\`;
          document.querySelector('#deco').addEventListener('input', () => {
            document.querySelector('#deco').innerHTML = '<div contenteditable="false" data-decoration></div>';
          });
          document.querySelector('#veto').addEventListener('beforeinput', (e) => e.preventDefault());
          document.querySelector('#digits').addEventListener('beforeinput', (e) => {
            if (e.inputType === 'insertText' && !/^[0-9]$/.test(e.data ?? '')) e.preventDefault();
          });
          document.querySelector('#unmount').addEventListener('input', (e) => e.currentTarget.remove());
          document.querySelector('#transfer').addEventListener('input', () => {
            document.querySelector('#title').focus();
          });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findRef = async (selector: string) =>
        (await locate(own, selectorNode(selector), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;

      await performOnNode(own, reg, await findRef('#deco'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#deco').innerHTML`)).toBe('<div contenteditable="false" data-decoration=""></div>');

      await performOnNode(own, reg, await findRef('#veto'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#veto').innerHTML`)).toBe('<p><!--marker--></p>');

      await performOnNode(own, reg, await findRef('#digits'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#digits').value`)).toBe('');

      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#partial').focus()`);
      await own.keyboard.type('-');
      const partial = `[document.querySelector('#partial').value, document.querySelector('#partial').validity.badInput]`;
      expect(await own.evaluateMainWorld(own.mainFrame, partial)).toEqual(['', true]);
      await performOnNode(own, reg, await findRef('#partial'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, partial)).toEqual(['', false]);

      await performOnNode(own, reg, await findRef('#unmount'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#unmount') === null`)).toBe(true);

      await performOnNode(own, reg, await findRef('#transfer'), { kind: 'clear' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.activeElement?.id`)).toBe('title');
    } finally {
      await own.close();
    }
  });

  it('fills, focuses, and types into a text input and a labelled editor the app moved in from a same-origin iframe', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<iframe hidden></iframe><form></form><label id="host"><input id="other" value="x"></label>';
        const source = document.querySelector('iframe').contentDocument;
        source.body.innerHTML = '<input id="driver" value="Sam"><div id="editor" contenteditable>Sam</div><label id="name">Name <input id="inner"></label><div id="shell"></div>';
        source.querySelector('#shell').attachShadow({ mode: 'open' }).innerHTML = '<input id="deep" value="Sam">';
        window.adopted = [...source.querySelectorAll('body *'), source.querySelector('#shell').shadowRoot, source.querySelector('#shell').shadowRoot.firstChild];
        document.querySelector('form').append(source.querySelector('#driver'), source.querySelector('#name'), source.querySelector('#shell'));
        document.querySelector('#host').prepend(source.querySelector('#editor'));
      })()`);
      expect(await own.evaluateMainWorld(own.mainFrame, `[...document.querySelectorAll('form *, #editor')].filter((node) => node instanceof Node).map((node) => node.id || node.nodeName)`)).toEqual([]);
      const driver = (await onlyNode(own, '#driver')).ref;
      const driverValue = () => own.evaluateMainWorld(own.mainFrame, `document.querySelector('#driver').value`);
      await performOnNode(own, registry, driver, { kind: 'fill', value: 'Jean', sensitive: false }, call());
      expect(await driverValue()).toBe('Jean');
      await performOnNode(own, registry, driver, { kind: 'blur' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.activeElement === document.body`)).toBe(true);
      await performOnNode(own, registry, driver, { kind: 'focus' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.activeElement?.id`)).toBe('driver');
      await performOnNode(own, registry, driver, { kind: 'blur' }, call());
      await performOnNode(own, registry, driver, { kind: 'press', key: 'Delete' }, call());
      expect(await driverValue()).toBe('ean');
      await typeText(own, { text: 'Sam', replace: true }, call());
      expect(await driverValue()).toBe('Sam');
      await performOnNode(own, registry, (await onlyNode(own, '#editor')).ref, { kind: 'fill', value: 'Jean', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#editor').textContent, document.querySelector('#other').value]`)).toEqual(['Jean', 'x']);
      await performOnNode(own, registry, (await onlyNode(own, '#name')).ref, { kind: 'fill', value: 'Jean', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#inner').value`)).toBe('Jean');
      await performOnNode(own, registry, (await onlyNode(own, '#deep')).ref, { kind: 'fill', value: 'Jean', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#shell').shadowRoot.querySelector('#deep').value`)).toBe('Jean');
    } finally {
      await own.close();
    }
  });

  it.each(['', 'tabindex="0"'])('focuses and presses the field that the focus() of a custom element focuses, with attributes "%s"', async (attributes) => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `{
        customElements.define('my-field', class extends HTMLElement {
          constructor() {
            super();
            this.attachShadow({ mode: 'open' }).innerHTML = '<input>';
          }
          focus() {
            this.shadowRoot.querySelector('input').focus();
          }
        });
        document.body.innerHTML = '<my-field ${attributes}></my-field><input id="other">';
        document.querySelector('#other').focus();
      }`);
      const { ref } = await onlyNode(own, 'my-field');
      await performOnNode(own, registry, ref, { kind: 'focus' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('my-field').shadowRoot.activeElement?.localName`)).toBe('input');
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#other').focus()`);
      await performOnNode(own, registry, ref, { kind: 'press', key: 'a' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('my-field').shadowRoot.querySelector('input').value`)).toBe('a');
    } finally {
      await own.close();
    }
  });

  it('focuses the field that the focus() of a customized built-in element focuses', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `{
        customElements.define('my-button', class extends HTMLButtonElement {
          focus() {
            document.querySelector('#field').focus();
          }
        }, { extends: 'button' });
        document.body.innerHTML = '<button is="my-button">Search</button><input id="field">';
      }`);
      await performOnNode(own, registry, (await onlyNode(own, 'button')).ref, { kind: 'focus' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, 'document.activeElement.id')).toBe('field');
    } finally {
      await own.close();
    }
  });

  it('focuses and presses the field that the focus() of a customized built-in made with createElement focuses', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `{
        customElements.define('proxy-button', class extends HTMLButtonElement {
          focus() {
            this.querySelector('input').focus();
          }
        }, { extends: 'button' });
        const button = document.createElement('button', { is: 'proxy-button' });
        button.innerHTML = '<input id="inner">';
        document.body.replaceChildren(button, Object.assign(document.createElement('input'), { id: 'other' }));
        document.querySelector('#other').focus();
      }`);
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('button').hasAttribute('is')`)).toBe(false);
      const { ref } = await onlyNode(own, 'button');
      await performOnNode(own, registry, ref, { kind: 'focus' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, 'document.activeElement.id')).toBe('inner');
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#other').focus()`);
      await performOnNode(own, registry, ref, { kind: 'press', key: 'a' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#inner').value`)).toBe('a');
    } finally {
      await own.close();
    }
  });

  it('selects, checks, and refuses to uncheck controls the app moved in from a same-origin iframe', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<style>.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}</style><iframe hidden></iframe>';
        const source = document.querySelector('iframe').contentDocument;
        source.body.innerHTML = '<select id="plan"><option>Basic</option><option>Plus</option></select><input type="checkbox" id="wrap"><input type="radio" id="pick" checked><label><input type="checkbox" id="nl" class="sr-only"> Newsletter</label>';
        window.adopted = [...source.querySelectorAll('body *')];
        document.body.append(...source.body.children);
      })()`);
      expect(await own.evaluateMainWorld(own.mainFrame, `[...document.querySelectorAll('#plan, #plan *, #wrap, #pick, label, #nl')].filter((el) => el instanceof HTMLElement).map((el) => el.id || el.localName)`)).toEqual([]);
      await performOnNode(own, registry, (await onlyNode(own, '#plan')).ref, { kind: 'selectOption', value: 'Plus' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#plan').value`)).toBe('Plus');
      const wrap = (await onlyNode(own, '#wrap')).ref;
      await performOnNode(own, registry, wrap, { kind: 'check' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#wrap').checked`)).toBe(true);
      await performOnNode(own, registry, wrap, { kind: 'uncheck' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#wrap').checked`)).toBe(false);
      await expect(performOnNode(own, registry, (await onlyNode(own, '#pick')).ref, { kind: 'uncheck' }, call())).rejects.toThrow('uncheck cannot clear a radio button');
      await performOnNode(own, registry, (await onlyNode(own, '#nl')).ref, { kind: 'check' }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#nl').checked`)).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('refuses direct form mutations inside hidden, zero-size, inert, modal-blocked, or focus-hidden iframes, also when focus swaps in a new field', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `new Promise((resolve) => {
          document.body.innerHTML = '<iframe id="f" style="visibility:hidden;width:200px;height:100px" srcdoc="<select id=s><option>Private</option><option>Team</option></select><input id=t value=Ada><input id=cb type=checkbox>"></iframe><dialog id="m"><button>OK</button></dialog>';
          const frame = document.querySelector('#f');
          if (frame.contentDocument?.querySelector('#s')) resolve(true);
          else frame.addEventListener('load', () => resolve(true), { once: true });
        })`,
        [],
        true,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const findInFrame = async (selector: string) =>
        (await locate(own, frameNode('#f', selectorNode(selector)), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]!.ref;
      const finalStarted = performance.now();
      await expect(performOnNode(own, reg, await findInFrame('#cb'), { kind: 'fill', value: 'x', sensitive: false }, call(2_000))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('Input of type "checkbox" cannot be filled'),
      });
      expect(performance.now() - finalStarted).toBeLessThan(1_000);
      await expect(performOnNode(own, reg, await findInFrame('#s'), { kind: 'selectOption', value: 'Team' }, call(800))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('the frame it is in is not visible'),
      });
      await expect(performOnNode(own, reg, await findInFrame('#t'), { kind: 'fill', value: 'Grace', sensitive: false }, call(800))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('the frame it is in is not visible'),
      });
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#f').style.visibility = 'visible'; document.querySelector('#m').showModal();`);
      await expect(performOnNode(own, reg, await findInFrame('#s'), { kind: 'selectOption', value: 'Team' }, call(800))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('the frame it is in is inert'),
      });
      await own.evaluateMainWorld(own.mainFrame, `document.querySelector('#m').close(); Object.assign(document.querySelector('#f').style, { width: '0px', height: '0px' });`);
      await expect(performOnNode(own, reg, await findInFrame('#t'), { kind: 'fill', value: 'Grace', sensitive: false }, call(800))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('the frame it is in is not visible'),
      });
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          const frame = document.querySelector('#f');
          Object.assign(frame.style, { width: '200px', height: '100px', visibility: 'visible' });
          frame.contentDocument.querySelector('#t').addEventListener('focus', () => {
            queueMicrotask(() => { frame.style.visibility = 'hidden'; });
          }, { once: true });
        })()`,
      );
      await expect(performOnNode(own, reg, await findInFrame('#t'), { kind: 'fill', value: 'SecretValue', sensitive: true }, call(800))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('the frame it is in is not visible'),
      });
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          const frame = document.querySelector('#f');
          frame.style.visibility = 'visible';
          frame.contentDocument.activeElement?.blur();
          frame.contentDocument.querySelector('#t').addEventListener('focus', (event) => {
            const field = Object.assign(frame.contentDocument.createElement('input'), { id: 't', value: 'Ada' });
            event.target.replaceWith(field);
            field.focus();
            frame.style.visibility = 'hidden';
          }, { once: true });
        })()`,
      );
      await expect(performOnNode(own, reg, await findInFrame('#t'), { kind: 'fill', value: 'SecretValue', sensitive: true }, call(800))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('the frame it is in is not visible'),
      });
      expect(await own.evaluateMainWorld(own.mainFrame, `(() => { const d = document.querySelector('#f').contentDocument; return [d.querySelector('#s').value, d.querySelector('#t').value]; })()`)).toEqual(['Private', 'Ada']);
    } finally {
      await own.close();
    }
  });

  it('fills a main-frame date input before its focus microtasks run and gives its change handler user activation', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="day" type="date" value="2030-03-01"><input id="starts" type="time"><output id="out"></output><output id="seen"></output>';
        document.querySelector('#day').addEventListener('focus', (event) => {
          queueMicrotask(() => { document.querySelector('#seen').textContent = event.target.value; });
        });
        document.querySelector('#day').addEventListener('change', () => {
          try {
            document.querySelector('#starts').showPicker();
            document.querySelector('#out').textContent = 'Opened';
          } catch (error) {
            document.querySelector('#out').textContent = error.name;
          }
        });
      })()`);
      await performOnNode(own, registry, (await onlyNode(own, '#day')).ref, { kind: 'fill', value: '2030-03-10', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#day').value, document.querySelector('#seen').textContent, document.querySelector('#out').textContent]`)).toEqual(['2030-03-10', '2030-03-10', 'Opened']);
    } finally {
      await own.close();
    }
  });

  it('fills a date input whose focus handler opens a modal calendar, as Playwright does', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(own.mainFrame, `(() => {
        document.body.innerHTML = '<input id="in" type="date"><dialog><button>Today</button></dialog><output id="out">None</output>';
        document.querySelector('#in').addEventListener('focus', () => document.querySelector('dialog').showModal());
        document.querySelector('#in').addEventListener('change', (event) => { document.querySelector('#out').textContent = event.target.value; });
      })()`);
      await performOnNode(own, registry, (await onlyNode(own, '#in')).ref, { kind: 'fill', value: '2026-04-12', sensitive: false }, call());
      expect(await own.evaluateMainWorld(own.mainFrame, `[document.querySelector('#in').value, document.querySelector('#out').textContent, document.querySelector('dialog').open]`)).toEqual(['2026-04-12', '2026-04-12', true]);
    } finally {
      await own.close();
    }
  });

  it('waits one frame in stableBox for paint-only CSS animations while keeping two frames for geometric, opacity, filter, and SVG hit-region animations, whatever the page overrides', async () => {
    const own = await tab('/plain');
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `const style = document.createElement('style');
        style.textContent = \`
          @keyframes glow { 0%, 100% { color: #111; background-color: #eef; box-shadow: 0 0 2px #000; border-color: #333; } 50% { color: #004; background-color: #cce; box-shadow: 0 0 8px #00f; border-color: #00f; } }
          @keyframes fade { 0%, 100% { opacity: 0.5; } 50% { opacity: 1; } }
          @keyframes blurAnim { 0%, 100% { filter: blur(0px); } 50% { filter: blur(1px); } }
          @keyframes backdropAnim { 0%, 100% { backdrop-filter: blur(0px); } 50% { backdrop-filter: blur(1px); } }
          @keyframes customProp { from { --shift: 0px; } to { --shift: 0px; } }
          @keyframes staticTransform { from { transform: translateX(0px); } to { transform: translateX(0px); } }
          @keyframes svgFill { from { fill: #000; } to { fill: #00f; } }
          @keyframes svgDash { from { stroke-dashoffset: 0; } to { stroke-dashoffset: 4; } }
          .glow { animation: glow 2s linear infinite; }
          .fade { animation: fade 2s linear infinite; }
          .blur { animation: blurAnim 2s linear infinite; }
          .backdrop { animation: backdropAnim 2s linear infinite; }
          .custom { animation: customProp 2s linear infinite; }
          .geo { animation: staticTransform 2s linear infinite; }
          .svg-fill { animation: svgFill 2s linear infinite; }
          .svg-dash { animation: svgDash 2s linear infinite; stroke: #000; stroke-width: 4; stroke-dasharray: 4; }
          button { width: 100px; height: 36px; }
        \`;
        document.head.append(style);
        document.body.innerHTML = \`
          <div class="glow"><button id="glow-ancestor">Glow Ancestor</button></div>
          <button id="glow-btn" class="glow">Glow</button>
          <div class="fade"><button id="fade-btn">Fade</button></div>
          <div class="blur" style="position:relative;height:44px"><button id="blur-btn" style="position:fixed;left:4px;top:4px;z-index:10">Blur</button></div>
          <div class="backdrop"><button id="backdrop-btn">Backdrop</button></div>
          <button id="custom-btn" class="custom">Custom</button>
          <button id="geo-btn" class="geo">Geo</button>
          <svg width="60" height="40"><rect id="svg-fill-btn" class="svg-fill" role="button" width="40" height="30" /></svg>
          <svg width="60" height="40"><rect id="svg-dash-btn" class="svg-dash" role="button" width="40" height="30" fill="#fff" /></svg>
          <div class="glow"><iframe id="glow-frame" srcdoc="<button>In Glow</button>" width="120" height="50"></iframe></div>
          <div class="blur"><iframe id="blur-frame" srcdoc="<button>In Blur</button>" width="120" height="50"></iframe></div>
        \`;`,
      );
      await own.evaluateMainWorld(own.mainFrame, `Promise.all(document.getAnimations().map((a) => a.ready))`);
      await own.evaluateIsolated(
        own.mainFrame,
        `const origRaf = window.requestAnimationFrame.bind(window);
        globalThis.rafCalls = 0;
        window.requestAnimationFrame = (cb) => {
          globalThis.rafCalls += 1;
          return origRaf(cb);
        };`,
      );

      const framesFor = async (selector: string, remote = false): Promise<number> => {
        const node = await onlyNode(own, selector);
        await own.evaluateIsolated(own.mainFrame, 'globalThis.rafCalls = 0');
        await performOnNode(own, registry, node.ref, { kind: 'tap' }, call(5_000), { remote });
        return own.evaluateIsolated<number>(own.mainFrame, 'globalThis.rafCalls');
      };

      expect(await framesFor('#glow-ancestor')).toBe(1);
      expect(await framesFor('#glow-btn')).toBe(1);
      expect(await framesFor('#glow-btn', true)).toBe(1);
      expect(await framesFor('#fade-btn')).toBe(2);
      expect(await framesFor('#blur-btn')).toBe(2);
      expect(await framesFor('#backdrop-btn')).toBe(2);
      expect(await framesFor('#custom-btn')).toBe(2);
      expect(await framesFor('#geo-btn')).toBe(2);
      expect(await framesFor('#svg-fill-btn')).toBe(2);
      expect(await framesFor('#svg-dash-btn')).toBe(2);

      const childIds = own.childFrames(own.mainFrame).map((frame) => frame.frameId);
      expect(childIds).toHaveLength(2);
      const offsets = await Promise.all(childIds.map((id) => own.frameOffset(id, { x: 10, y: 10 })));
      expect(offsets.map((offset) => offset?.animated)).toEqual([false, true]);

      await own.evaluateMainWorld(own.mainFrame, `KeyframeEffect.prototype.getKeyframes = () => { throw new Error('broken page override'); }`);
      expect(await framesFor('#glow-btn')).toBe(1);
      expect(await framesFor('#geo-btn')).toBe(2);
    } finally {
      await own.close();
    }
  });
});
