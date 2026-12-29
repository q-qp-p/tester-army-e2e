import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { launch, prepare, type Context, type PreparedEngine } from '@e2e-dev/core';
import type { StepExecutor } from '@e2e-dev/core/agent';
import type { LocatorAction, SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/engine-entry.ts';
import { call, openHandle, startWorker, testPage } from '../helpers/harness.ts';

const LISTEN = `<script>
  window.events = [];
  window.touchPoints = [];
  window.touchTimes = [];
  window.clickDetails = [];
  window.mousePoints = [];
  window.strokes = [];
  // Chromium throttles the touchmoves it sends a page during a scroll, so the lift is where the finger ended.
  document.addEventListener('touchstart', (event) => {
    window.strokes.push([event.changedTouches[0].clientY, event.changedTouches[0].clientY]);
  }, { capture: true, passive: true });
  document.addEventListener('touchend', (event) => {
    window.strokes.at(-1)[1] = event.changedTouches[0].clientY;
  }, { capture: true, passive: true });
  document.addEventListener('mousemove', (event) => {
    window.mousePoints.push([Math.round(event.clientX), Math.round(event.clientY)]);
  });
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'click', 'dblclick']) {
    document.addEventListener(type, (event) => {
      window.events.push(event.shiftKey ? type + '+shift' : type);
      if (type === 'click') window.clickDetails.push(event.detail);
      if (type === 'touchstart' && event.touches[0]) {
        window.touchPoints.push([Math.round(event.touches[0].clientX), Math.round(event.touches[0].clientY)]);
      }
      if (type === 'touchstart' || type === 'touchend') window.touchTimes.push([type, performance.now()]);
    });
  }
</script>`;

function wrapped(open: string, close: string): string {
  const content = `<div role="list" style="height:150px;overflow:auto"><div style="height:2000px">Rows</div></div><div role="button" aria-label="Card" style="width:80px;height:40px">Card</div><div role="region" aria-label="Drop" style="width:80px;height:40px;margin-left:150px">Drop</div>`;
  return `<!doctype html><style>body{margin:0}</style>${open}${content}${close}${LISTEN}`;
}

function framedList(before: string, frameStyle: string, frameAttributes = ''): string {
  return `<!doctype html><style>body{margin:0}</style>${before}<iframe ${frameAttributes} style="display:block;border:0;width:300px;height:300px;${frameStyle}" srcdoc="<style>body{margin:0}</style><div role='list' style='height:300px;overflow:auto'><div style='height:3000px'>Rows</div></div>"></iframe>`;
}

const ROUTES: Record<string, string> = {
  '/': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button>${LISTEN}`,
  '/tall': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:3000px">Tall</button>${LISTEN}`,
  '/tiny': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:10px">Tiny</button>${LISTEN}`,
  '/labelled': `<!doctype html><label><input type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0">Accept</label>${LISTEN}`,
  '/list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:300px"><button>Row</button><div style="height:2000px"></div></div><div style="height:3000px"></div>${LISTEN}`,
  '/tall-list': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:1400px;overflow:auto"><div style="height:6000px">Rows</div></div>`,
  '/pane-past-centre': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:calc(50vh + 40px);overflow:auto"><div style="height:4000px">Rows</div></div><div style="height:3000px"></div>`,
  '/blocked-list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:50px"><div style="height:2000px">Row</div></div><div role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Modal</div>${LISTEN}`,
  '/blocked-swipe-start': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:200px;overflow:auto"><div style="height:2000px">Row</div></div><div style="position:fixed;left:0;right:0;top:140px;height:80px;background:rgba(0,0,0,0.5)">Bar</div>${LISTEN}`,
  '/aria-disabled': `<!doctype html><button aria-disabled="true" style="width:120px;height:60px">Direct</button>${LISTEN}<script>
    document.addEventListener('keydown', (e) => { if (e.key === 'Shift') document.querySelector('button').ariaDisabled = 'false'; });
  </script>`,
  '/swipe-navigates': `<!doctype html><style>body{margin:0}</style><div role="list" ontouchstart="location.href = '/swiped'" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/frame-swipe-navigates': `<!doctype html><style>body{margin:0}</style><iframe src="/swipe-navigates" style="border:0;width:300px;height:400px"></iframe>`,
  '/swiped': `<!doctype html><style>body{margin:0;height:3000px}</style><script>window.touches = 0; document.addEventListener('touchstart', () => { window.touches += 1; }, { passive: true })</script>`,
  '/swipe-leaves': `<!doctype html><style>body{margin:0}</style><div role="list" ontouchend="setTimeout(() => { location.href = '/' }, 5)" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/iframe-child': `<!doctype html><style>body{margin:0}</style><button style="position:fixed;left:100px;top:60px;width:60px;height:30px">Inside</button>${LISTEN}`,
  '/iframe-blocked': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe><div style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Overlay</div>`,
  '/frame-sliding': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}iframe{display:block;border:0;width:120px;height:60px;animation:slide 2s linear infinite}</style><script>window.heard = []</script><iframe srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe>`,
  '/frame-slid': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}iframe{display:block;border:0;width:120px;height:60px;animation:slide 700ms linear forwards}</style><script>window.heard = []</script><iframe srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe>`,
  '/rerender': `<!doctype html><div id="host"><button aria-label="Like" style="width:120px;height:60px">Like</button></div><script>
    window.clicks = 0;
    document.getElementById('host').addEventListener('click', () => {
      window.clicks += 1;
      document.getElementById('host').innerHTML = '<button aria-label="Like" style="width:120px;height:60px">Liked ' + window.clicks + '</button>';
    });
  </script>`,
  '/remount': `<!doctype html><div id="host"><button style="width:120px;height:60px">Pay</button></div><script>
    window.paid = [];
    const host = document.getElementById('host');
    host.addEventListener('click', (event) => window.paid.push(event.target.className));
    host.addEventListener('touchstart', () => { host.innerHTML = '<button class="pressed" style="width:120px;height:60px">Pay</button>'; });
  </script>`,
  '/removes-on-press': `<!doctype html><input id="address" aria-label="Address" value="12 m"><ul id="list" role="listbox" style="position:absolute;margin:0;padding:0;list-style:none;width:300px;background:#fff"><li role="option" style="padding:12px">12 Market Street</li><li role="option" style="padding:12px">120 Market Street</li></ul><p>Delivery time</p><p id="out">open</p>
    <div id="backdrop" data-testid="backdrop" style="position:fixed;inset:0;background:#0006"></div><script>
    for (const option of document.querySelectorAll('[role=option]')) option.onpointerdown = () => { document.querySelector('#address').value = option.textContent; document.querySelector('#list').remove(); };
    document.querySelector('#backdrop').onpointerup = () => { document.querySelector('#backdrop').remove(); document.querySelector('#out').textContent = 'closed'; };
  </script>`,
  '/moving': `<!doctype html><style>body{margin:0}</style><button id="b" style="position:fixed;left:0;top:0;width:80px;height:40px">Move</button>${LISTEN}<script>
    document.getElementById('b').addEventListener('touchstart', () => {
      document.getElementById('b').style.left = '300px';
    });
  </script>`,
  '/drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px;touch-action:none">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.drag = [];
      window.dragTimes = [];
      window.clicks = 0;
      document.addEventListener('click', () => { window.clicks += 1; });
      for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
        document.addEventListener(type, (event) => {
          const touch = event.changedTouches[0];
          window.drag.push([type, Math.round(touch.clientX), Math.round(touch.clientY)]);
          window.dragTimes.push([type, performance.now()]);
        });
      }
    </script>`,
  '/lift': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.lifts = 0;
      document.addEventListener('touchend', () => { window.lifts += 1; }, { passive: true });
    </script>`,
  '/lift-alert': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div role="list" style="margin-top:80px;height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>
    <script>
      document.addEventListener('touchstart', () => undefined, { passive: false });
      document.addEventListener('touchend', (event) => {
        event.preventDefault();
        setTimeout(() => alert('lifted'), 0);
      }, { passive: false });
    </script>`,
  '/viewport-nested-bottom': `<!doctype html><style>body{margin:0}</style>
    <div style="height:2400px">Page</div>
    <div id="nested" role="list" style="position:fixed;left:0;right:0;bottom:0;height:280px;overflow:auto;background:#eee"><div style="height:2000px">Nested</div></div>`,
  '/pan-up-bottom': `<!doctype html><style>body{margin:0;height:3000px}</style><div style="position:fixed;left:0;right:0;bottom:0;height:280px;touch-action:pan-up">Band</div>${LISTEN}`,
  '/no-pan-bottom': `<!doctype html><style>body{margin:0;height:3000px}</style><div style="position:fixed;left:0;right:0;bottom:0;height:280px;touch-action:none">Band</div>${LISTEN}`,
  '/frame-bottom': `<!doctype html><style>body{margin:0;height:3000px}</style><iframe srcdoc="Frame" style="position:fixed;left:0;bottom:0;width:100%;height:280px;border:0"></iframe>${LISTEN}`,
  '/pane-on-scroll': `<!doctype html><style>body{margin:0;height:5000px}</style><div id="pane" role="list" style="display:none;position:fixed;left:0;right:0;top:300px;height:120px;overflow:auto"><div style="height:2000px">Pane</div></div>${LISTEN}<script>
    addEventListener('scroll', () => { document.getElementById('pane').style.display = 'block'; });
  </script>`,
  '/full-frame': `<!doctype html><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style><iframe srcdoc="<style>body{margin:0;height:5000px}</style>${LISTEN.replaceAll('"', '&quot;')}"></iframe>`,
  '/drawer-closes': `<!doctype html><style>body{margin:0;height:5000px}</style><div id="drawer" style="position:fixed;left:0;top:0;width:300px;height:400px"><div role="list" style="height:400px;overflow:auto"><div style="height:3000px">Rows</div></div></div>${LISTEN}<script>
    document.querySelector('[role=list]').addEventListener('scroll', () => { document.getElementById('drawer').style.transform = 'translateX(-300px)'; });
  </script>`,
  '/list-leaves': `<!doctype html><style>body{margin:0;height:5000px}</style><div role="list" style="position:fixed;left:0;top:0;width:300px;height:400px;overflow:auto"><div style="height:3000px">Rows</div></div>${LISTEN}<script>
    document.querySelector('[role=list]').addEventListener('scroll', (event) => event.target.remove());
  </script>`,
  '/cover-on-touch': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px" ontouchstart="document.getElementById('cover').style.display = 'block'">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div id="cover" style="display:none;position:fixed;left:200px;top:0;width:120px;height:120px">Cover</div>${LISTEN}`,
  '/blocked-drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div role="dialog" style="position:fixed;left:200px;top:0;width:120px;height:120px;background:rgba(0,0,0,0.5)">Cover</div>${LISTEN}`,
  '/wrapped-inline': wrapped('<span style="overflow:hidden">', '</span>'),
  '/wrapped-contents': wrapped('<div style="display:contents;overflow:hidden">', '</div>'),
  '/wrapped-svg': wrapped('<svg width="400" height="400" style="overflow:hidden"><foreignObject width="400" height="400"><div xmlns="http://www.w3.org/1999/xhtml">', '</div></foreignObject></svg>'),
  '/wrapped-scaled': wrapped('<div style="transform:scale(2);transform-origin:0 0;overflow:clip;width:300px;height:300px">', '</div>'),
  '/wrapped-zoomed': wrapped('<div style="zoom:1.25;overflow:clip;width:300px;height:300px">', '</div>'),
  '/draggable': `<!doctype html><style>body{margin:0}</style><div draggable="true" role="button" aria-label="Card" style="width:80px;height:40px">Card</div><div role="region" aria-label="Drop" style="width:80px;height:40px;margin-top:40px">Drop</div><script>
    window.seen = [];
    const drop = document.querySelector('[role=region]');
    drop.addEventListener('dragover', (event) => event.preventDefault());
    for (const type of ['dragstart', 'drop', 'touchstart', 'touchend']) document.addEventListener(type, () => window.seen.push(type), true);
  </script>`,
  '/agent': `<!doctype html><style>body{margin:0;height:5000px}</style><button style="width:200px;height:100px">Go</button><script>
    window.heard = [];
    for (const type of ['pointerdown', 'touchstart', 'wheel']) {
      document.addEventListener(type, (event) => window.heard.push(event instanceof PointerEvent ? type + ':' + event.pointerType : type), { capture: true, passive: true });
    }
  </script>`,
  '/paragraph': `<!doctype html><p style="font-size:20px">The quick brown fox jumps over the lazy dog.</p>`,
  '/clipped-list': `<!doctype html><style>body{margin:0}</style><div style="margin-top:300px;height:200px;overflow:clip"><div role="list" style="height:600px;overflow:auto"><div style="height:3000px">Rows</div></div></div><div style="height:2000px"></div>${LISTEN}`,
  '/iframe-list': `<!doctype html><style>body{margin:0}</style><div style="height:200px"></div><iframe style="border:0;width:300px;height:400px" srcdoc="<style>body{margin:0}</style><div role='list' style='height:400px;overflow:auto'><div style='height:3000px'>Rows</div></div>"></iframe><div style="height:2000px"></div>`,
  '/mirrored-list': framedList('', 'transform:scaleX(-1)'),
  '/rotated-list': framedList('', 'transform:rotate(-30deg)'),
  '/diagonal-list': framedList('', 'transform:rotate(45deg)'),
  '/scriptless-frame-list': framedList('', '', 'sandbox="allow-same-origin"'),
  '/covered-frame-list': framedList('<style>body{height:3000px}</style><div style="position:fixed;left:0;right:0;top:0;height:500px;background:rgba(0,0,0,0.5)">Bar</div><div style="height:1500px"></div>', ''),
  '/upload': `<!doctype html><button id="pick">Upload</button><input id="file" type="file" style="display:none">${LISTEN}<script>
    window.uploaded = '';
    document.getElementById('pick').addEventListener('click', () => document.getElementById('file').click());
    document.getElementById('file').addEventListener('change', (e) => { window.uploaded = e.target.files[0]?.name ?? ''; });
  </script>`,
  '/nav': '<a href="/slow">Next</a>',
  '/slow': '<h1>Next</h1>',
  '/short-swipe': `<!doctype html><style>body{margin:0;height:2000px}</style><button style="margin-top:100px;width:120px;height:24px">Short</button><script>
    window.clicks = 0;
    document.querySelector('button').addEventListener('click', () => { window.clicks += 1; });
  </script>`,
  '/popup-opener': `<!doctype html><button onclick="window.open('/popup-close', '_blank')">Open</button>`,
  '/popup-close': `<!doctype html><style>body{margin:0}</style><button onclick="window.close()">CloseClick</button><button onpointerdown="window.close()">CloseDown</button><div role="region" aria-label="Drop" style="width:120px;height:60px">Drop</div><div role="list" ontouchstart="window.close()" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/shift-moves': `<!doctype html><style>body{margin:0}</style><button id="other" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Other</button><button id="go" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Go</button><script>
    window.hits = [];
    document.addEventListener('keydown', (e) => { if (e.key === 'Shift') document.getElementById('go').style.left = '220px'; });
    for (const id of ['go', 'other']) {
      document.getElementById(id).addEventListener('click', (e) => {
        window.hits.push(id + (e.ctrlKey ? '+ctrl' : '') + (e.shiftKey ? '+shift' : ''));
      });
    }
  </script>`,
  '/held-keys': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button><script>
    window.seen = [];
    for (const type of ['keydown', 'keyup', 'touchstart', 'touchend', 'pointerdown', 'click']) {
      document.addEventListener(type, (event) => {
        window.seen.push(type + (type.startsWith('key') ? ':' + event.key : '') + (event.shiftKey ? '+shift' : '') + (event.altKey ? '+alt' : ''));
      }, true);
    }
  </script>`,
  '/hover-moves': `<!doctype html><style>body{margin:0}button{position:fixed;top:0;width:120px;height:60px;border:0}</style><button id="go" style="left:0">Go</button><button id="other" style="left:300px">Other</button><script>
    window.hits = [];
    const go = document.getElementById('go');
    go.addEventListener('mouseenter', () => { if (window.armed) go.style.left = '600px'; });
    for (const id of ['go', 'other']) document.getElementById(id).addEventListener('click', () => window.hits.push(id));
  </script>`,
  '/cover-source': `<!doctype html><style>body{margin:0}@keyframes slide{from{left:600px}to{left:220px}}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px;animation:slide 1400ms linear">Drop</div>
    <div id="cover" style="position:fixed;left:0;top:0;width:150px;height:100px;display:none">Cover</div>
    <script>
      window.touched = [];
      document.addEventListener('touchstart', (event) => window.touched.push(event.target.id || event.target.textContent), true);
      setTimeout(() => { document.getElementById('cover').style.display = 'block'; }, 1_000);
    </script>`,
  '/scroll-passive': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Passive</p><script>
    for (const type of ['touchstart', 'touchmove']) document.addEventListener(type, () => {}, { passive: true });
  </script>`,
  '/scroll-blocking': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Blocking</p><script>
    for (const type of ['touchstart', 'touchmove']) document.addEventListener(type, () => {}, { passive: false });
  </script>`,
  '/footer-list': `<!doctype html><style>body{margin:0;height:3000px}</style><div style="height:400px"></div><div role="list" style="height:300px;overflow:auto"><div style="height:3000px">Rows</div></div><footer style="position:fixed;left:0;right:0;bottom:0;height:140px;background:rgba(0,0,0,0.5)">Footer</footer>`,
  '/peeking-list': `<!doctype html><style>body{margin:0;height:3000px}</style><div style="height:710px"></div><div role="list" style="height:200px;overflow:auto"><div style="height:3000px">Rows</div></div><script>
    document.querySelector('[role=list]').scrollTop = 500;
  </script>`,
  '/frame-drawer': `<!doctype html><style>body{margin:0}iframe{position:fixed;left:0;top:0;width:300px;height:400px;border:0;transform:translateX(300px);transition:transform 450ms linear}iframe.open{transform:none}</style><iframe srcdoc="<style>body{margin:0}</style><div role='list' ontouchstart='parent.frameAt = parent.document.querySelector(&quot;iframe&quot;).getBoundingClientRect().x' style='height:400px;overflow:auto'><div style='height:3000px'>Rows</div></div>"></iframe>`,
  '/briefly-blocking-touch': `<!doctype html><style>body{margin:0}button{display:block;width:200px;height:100px;border:0}</style><script>window.heard = []</script><button ontouchstart="if (!window.blocked) { window.blocked = true; const request = new XMLHttpRequest(); request.open('GET', '/held-touch', false); request.send(); }" ontouchmove="heard.push('moved')" ontouchcancel="heard.push('cancelled')">Block</button><button onclick="heard.push('Other')">Other</button>`,
  '/blocking-touch': `<!doctype html><style>body{margin:0}button{display:block;width:200px;height:100px;border:0}</style><script>window.heard = []</script><button ontouchstart="if (!window.blocked) { window.blocked = true; const end = Date.now() + 1500; while (Date.now() < end); }">Block</button><button onclick="heard.push('Other')" ontouchcancel="heard.push('cancelled')">Other</button>`,
  '/list-at-edge': `<!doctype html><style>body{margin:0}</style><div role="list" ontouchstart="window.touched = true" style="position:fixed;left:0;top:100%;width:200px;height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/hidden-list-below': `<!doctype html><style>body{margin:0}</style><div style="height:2000px"></div><div role="list" aria-label="Hidden" style="visibility:hidden;height:200px;overflow:auto"><div style="height:2000px">Rows</div></div>`,
  '/empty-list-below': `<!doctype html><style>body{margin:0}</style><div style="height:2000px"></div><div role="list" aria-label="Empty" style="height:0;overflow:hidden"><div style="height:2000px">Rows</div></div>`,
  '/drawer': `<!doctype html><style>body{margin:0}#drawer{position:fixed;left:0;top:0;width:300px;height:400px;transform:translateX(-300px);transition:transform 450ms linear}#drawer.open{transform:none}</style><div id="drawer"><div role="list" style="height:400px;overflow:auto"><div style="height:3000px">Rows</div></div></div>`,
  '/inner-list': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:400px;overflow:auto"><div style="height:3000px">Rows</div></div><script>
    const list = document.querySelector('[role=list]');
    list.addEventListener('scroll', () => parent.postMessage(list.scrollTop, '*'));
  </script>`,
};

function named(tree: SemanticNode, name: string): SemanticNode | undefined {
  if (tree.name === name) return tree;
  for (const child of tree.children ?? []) {
    const found = named(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

const TAP_GO: StepExecutor = {
  name: 'tap-go',
  async runStep(context) {
    const screen = await context.observe();
    const id = /#(\S+) button "Go"/u.exec(screen.text)?.[1];
    if (id === undefined) return { status: 'failed', summary: 'no Go button on the screen', errorCode: 'STEP_NO_CONCLUSION' };
    await context.actions.tap({ id });
    return { status: 'passed', summary: 'tapped Go' };
  },
};

const SCROLL_DOWN: StepExecutor = {
  name: 'scroll-down',
  async runStep(context) {
    await context.observe();
    await context.actions.scroll('down');
    return { status: 'passed', summary: 'scrolled down' };
  },
};

describe('web({ touchscreen })', () => {
  let whileTouchHeld = (): void => undefined;

  const server = createServer((request, response) => {
    void (async () => {
      const pathname = (request.url ?? '/').split('?')[0] ?? '/';
      if (pathname === '/slow') await sleep(400);
      if (pathname === '/held-touch') whileTouchHeld();
      if (pathname === '/list-below-fold') {
        const address = server.address();
        const port = address === null || typeof address === 'string' ? 0 : address.port;
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><style>body{margin:0}</style><div style="height:1500px"></div><iframe src="http://localhost:${port}/inner-list" style="border:0;width:300px;height:400px"></iframe><div style="height:1500px"></div><script>window.listTop = 0; addEventListener('message', (event) => { window.listTop = event.data; });</script>`);
        return;
      }
      const html = ROUTES[pathname];
      response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(html ?? 'not found');
    })();
  });

  let url = '';
  let touchHost: PreparedEngine<ReturnType<typeof web>>;
  let defaultHost: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    touchHost = prepare(web({ touchscreen: true, app: { url } }), { agents: { default: { executor: TAP_GO }, scroll: { executor: SCROLL_DOWN } } });
    defaultHost = prepare(web({ app: { url } }));
  }, 60_000);

  afterAll(async () => {
    await touchHost?.dispose();
    await defaultHost?.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  type Session = Context<ReturnType<typeof web>>;

  async function settled(session: Session, expression: string): Promise<number> {
    let last = await session.screen.evaluate<number>(expression);
    for (let frames = 0; frames < 300; frames += 1) {
      await session.screen.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const now = await session.screen.evaluate<number>(expression);
      if (now === last) return now;
      last = now;
    }
    throw new Error(`${expression} never settled`);
  }

  async function strokes(session: Session): Promise<number[]> {
    return await session.screen.evaluate<number[]>('window.strokes.map(([from, to]) => from - to)');
  }

  async function runTouch(
    route: string,
    act: (session: Session) => Promise<void>,
  ): Promise<string[]> {
    await using session = await launch(touchHost);
    await session.screen.navigate(route);
    await act(session);
    return await session.screen.evaluate<string[]>('window.events');
  }

  const LIST_TOP = 'document.querySelector(\'[role="list"]\').scrollTop';
  const FRAME_LIST_TOP = 'document.querySelector("iframe").contentDocument.querySelector(\'[role="list"]\').scrollTop';

  it('taps a node with touch events followed by click', async () => {
    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap();
    });
    expect(events).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('uses touch events for tap(), check(), and uncheck() on a label-backed checkbox', async () => {
    const events = await runTouch('/labelled', async ({ screen }) => {
      const checkbox = screen.getByRole('checkbox', 'Accept');
      await checkbox.check();
      expect(await checkbox.isChecked()).toBe(true);
      await checkbox.uncheck();
      expect(await checkbox.isChecked()).toBe(false);
    });
    expect(events.filter((e) => e === 'touchstart').length).toBe(2);
    expect(events.filter((e) => e === 'touchend').length).toBe(2);
  });

  it('holds the requested modifiers for touch taps and multi-taps, and releases them after', async () => {
    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
      await screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
      await screen.tapAt({ x: 50, y: 30 });
    });
    expect(events.filter((e) => e === 'touchstart+shift')).toHaveLength(3);
    expect(events.filter((e) => e === 'click+shift')).toHaveLength(3);
    expect(events.slice(-3)).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('taps a viewport point and a locator position at the requested coordinates', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await session.screen.evaluate("window.exact = [], addEventListener('touchstart', (event) => exact.push([event.touches[0].clientX, event.touches[0].clientY]))");
    await session.screen.tapAt({ x: 49.5, y: 30.25 });
    await session.screen.getByRole('button', 'Go').tap({ position: { x: 12, y: 18 } });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([
      'touchstart', 'touchend', 'click',
      'touchstart', 'touchend', 'click',
    ]);
    expect(await session.screen.evaluate<[number, number][]>('window.exact')).toEqual([[49.5, 30.25], [12, 18]]);
  });

  it('keeps emulating touch after context.storage.clear()', async () => {
    const events = await runTouch('/', async ({ storage, screen }) => {
      await storage.clear();
      await screen.navigate('/');
      await screen.getByRole('button', 'Go').tap();
    });
    expect(events).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('sends touch swipes for element and viewport swipes without moving the mouse', async () => {
    const events = await runTouch('/list', async (session) => {
      const { screen } = session;
      await screen.mouse.move(10, 10);
      await screen.evaluate('window.mousePoints = []');
      await screen.getByRole('list').swipe({ direction: 'down' });
      const [listTop, pageTopBefore, movesAfterList] = await screen.evaluate<[number, number, [number, number][]]>(
        `[${LIST_TOP}, window.scrollY, window.mousePoints]`,
      );
      expect(listTop).toBeGreaterThan(0);
      expect(pageTopBefore).toBe(0);
      expect(movesAfterList.every(([x, y]) => x === 10 && y === 10)).toBe(true);

      const settledTop = await settled(session, LIST_TOP);
      await screen.evaluate('window.events = []');
      await screen.swipe({ direction: 'down' });
      expect(await settled(session, LIST_TOP)).toBeGreaterThanOrEqual(settledTop + 100);
      const movesAfterPage = await screen.evaluate<[number, number][]>('window.mousePoints');
      expect(movesAfterPage.every(([x, y]) => x === 10 && y === 10)).toBe(true);
    });
    expect(events).toEqual(expect.arrayContaining(['touchstart', 'touchmove', 'touchend']));
  });

  it('refuses a touch swipe when an overlay covers the element or there is not enough room to pan', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocked-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('would receive the click'),
    });

    await session.screen.navigate('/blocked-swipe-start');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('would receive the click'),
    });

    await session.screen.navigate('/tiny');
    await expect(session.screen.getByRole('button', 'Tiny').swipe({ direction: 'down', timeout: 600 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not enough visible room'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);

    await session.screen.navigate('/');
    await expect(
      session.screen.swipe({ from: { x: 50, y: 50 }, to: { x: 64, y: 50 }, duration: 100 }),
    ).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too short'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
  });

  it('sends repeated touch taps and dblclick for doubleTap(), tap({ count }), and screen.doubleTapAt() with accurate click details', async () => {
    {
      await using session = await launch(touchHost);
      await session.screen.navigate('/');
      await session.screen.getByRole('button', 'Go').doubleTap();
      const doubleEvents = await session.screen.evaluate<string[]>('window.events');
      expect(doubleEvents).toContain('dblclick');
      expect(doubleEvents.filter((e) => e === 'touchstart')).toHaveLength(2);
      expect(doubleEvents.filter((e) => e === 'touchend')).toHaveLength(2);
      expect(await session.screen.evaluate<number[]>('window.clickDetails')).toEqual([1, 2]);
    }

    const tripleEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ count: 3 });
    });
    expect(tripleEvents.filter((e) => e === 'touchstart')).toHaveLength(3);
    expect(tripleEvents.filter((e) => e === 'touchend')).toHaveLength(3);

    const pointEvents = await runTouch('/', async ({ screen }) => {
      await screen.doubleTapAt({ x: 50, y: 30 });
    });
    expect(pointEvents).toContain('dblclick');
    expect(pointEvents.filter((e) => e === 'touchstart')).toHaveLength(2);
  });

  it('touches the point tap() touches for doubleTap() and longPress() on an element taller than the viewport', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/tall');
    const button = session.screen.getByRole('button', 'Tall');
    await button.tap();
    await button.doubleTap();
    await button.longPress({ duration: 100 });
    const [tapped, ...rest] = await session.screen.evaluate<[number, number][]>('window.touchPoints');
    expect(rest).toEqual([tapped, tapped, tapped]);
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');
  });

  it('waits for an element and its frame as a click does: refuses a disabled element before it presses the modifiers, a covered frame, and a frame that never stops moving', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/aria-disabled');
    await expect(session.screen.getByRole('button', 'Direct').tap({ modifiers: ['Shift'], timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('is disabled'),
    });
    await expect(session.screen.getByRole('button', 'Direct').longPress({ duration: 100, timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('is disabled'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);

    await session.screen.navigate('/iframe-blocked');
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('something covers the frame'),
    });
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.events')).toEqual([]);

    await session.screen.navigate('/frame-slid');
    await session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap();
    expect(await session.screen.evaluate('window.heard')).toEqual([1]);

    await session.screen.navigate('/frame-sliding');
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('still moving'),
    });
    expect(await session.screen.evaluate('window.heard')).toEqual([]);
  });

  it('does not retry or chase a control that re-renders or moves during doubleTap / multiTap', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/rerender');
    await session.screen.getByLabel('Like').doubleTap();
    expect(await session.screen.evaluate<number>('window.clicks')).toBe(2);

    await session.screen.navigate('/moving');
    await session.screen.getByRole('button', 'Move').tap({ count: 3 });
    expect(await session.screen.evaluate<[number, number][]>('window.touchPoints')).toEqual([[40, 20], [40, 20], [40, 20]]);
  });

  it('taps a control the page remounts as the touch presses it, and the remounted control gets the click', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/remount');
    await session.screen.getByRole('button', 'Pay').tap();
    await session.screen.getByRole('button', 'Pay').tap();
    expect(await session.screen.evaluate<string[]>('window.paid')).toEqual(['pressed', 'pressed']);
  });

  it('taps a backdrop and an option that the page removes in its own pointerup or pointerdown handler, as Playwright does', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/removes-on-press');
    await session.screen.getByTestId('backdrop').tap();
    await session.screen.getByRole('option', '120 Market Street').tap();
    expect(await session.screen.evaluate<[string, string]>("[document.querySelector('#out').textContent, document.querySelector('#address').value]")).toEqual(['closed', '120 Market Street']);
  });

  it('dispatches touch hold for longPress() without advancing click detail', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await session.screen.getByRole('button', 'Go').longPress({ duration: 250 });
    const times = await session.screen.evaluate<[string, number][]>('window.touchTimes');
    expect(times.map(([type]) => type)).toEqual(['touchstart', 'touchend']);
    const down = times[0]![1];
    const up = times[1]![1];
    expect(up - down).toBeGreaterThanOrEqual(220);
    const events = await session.screen.evaluate<string[]>('window.events');
    expect(events.slice(0, 2)).toEqual(['touchstart', 'touchend']);
    expect(events).not.toContain('dblclick');
  });

  it('cancels a long press the step timeout cuts short just before the step ends', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    await session.screen.evaluate("addEventListener('touchcancel', () => { window.cancelledAt = performance.timeOrigin + performance.now(); })");
    const startedAt = Date.now();
    await expect(session.screen.getByRole('button', 'Go').longPress({ duration: 5_000, timeout: 1_200 })).rejects.toThrow();
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual(['touchstart', 'touchcancel']);
    const held = (await session.screen.evaluate<number>('window.cancelledAt')) - startedAt;
    expect(held).toBeGreaterThan(900);
    expect(held).toBeLessThan(1_200);
  });

  it('drags with a touch that holds the source, moves onto the destination, and lifts', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/drag');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    const dragLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(dragLog[0]).toEqual(['touchstart', 60, 40]);
    expect(dragLog.at(-1)).toEqual(['touchend', 260, 40]);
    expect(dragLog.some(([type, x, y]) => type === 'touchmove' && x >= 220 && x < 300 && y >= 20 && y < 60)).toBe(true);
    const times = await session.screen.evaluate<[string, number][]>('window.dragTimes');
    const [, down = 0] = times[0] ?? [];
    const [, moved = 0] = times.find(([type]) => type === 'touchmove') ?? [];
    expect(moved - down).toBeGreaterThanOrEqual(50);
    await session.screen.getByRole('button', 'Card').tap();
    await expect.poll(() => session.screen.evaluate<number>('window.clicks')).toBe(1);

    await session.screen.evaluate('window.drag = []');
    await session.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    const swipeLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(swipeLog[0]).toEqual(['touchstart', 40, 120]);
    expect(swipeLog.at(-1)).toEqual(['touchend', 240, 120]);
    expect(swipeLog.some(([type]) => type === 'touchmove')).toBe(true);
  });

  it('has the page count the lift of a tap, long press, drag, and swipe between two points by the time each step returns', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/lift');
    const card = session.screen.getByRole('button', 'Card');
    await card.tap();
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(1);
    await card.longPress({ duration: 100 });
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(2);
    await card.dragTo(session.screen.getByRole('region', 'Drop'));
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(3);
    await session.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    expect(await session.screen.evaluate<number>('window.lifts')).toBe(4);
  });

  it('completes a tap, drag, or directional swipe within its timeout when its lift opens an alert the dialog handler answers only after that timeout', async () => {
    for (const run of [
      (session: Session) => session.screen.getByRole('button', 'Card').tap({ timeout: 1_200 }),
      (session: Session) => session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 1_200 }),
      (session: Session) => session.screen.getByRole('list').swipe({ direction: 'down', duration: 100, timeout: 1_200 }),
    ]) {
      await using session = await launch(touchHost);
      await session.screen.navigate('/lift-alert');
      const types: string[] = [];
      await session.onDialog(async (dialog) => {
        types.push(dialog.type);
        await sleep(1_600);
        await dialog.accept();
      });
      const started = performance.now();
      await run(session);
      expect(performance.now() - started).toBeLessThan(1_200);
      expect(types).toEqual(['alert']);
    }
  });

  it('lifts the finger of a tap whose touch the page holds past its timeout before a later tap, so the later tap lands', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocking-touch');
    await expect(session.screen.getByRole('button', 'Block').tap({ timeout: 500 })).rejects.toThrow();
    await session.screen.tapAt({ x: 100, y: 150 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('fails a swipe whose touch the page holds past its timeout as a touch cut short, and lifts its finger', async () => {
    const timeout = 10_000;
    await using session = await launch(web({ touchscreen: true, app: { url } }), { timeout });
    await session.screen.navigate('/briefly-blocking-touch');

    whileTouchHeld = () => {
      vi.advanceTimersByTime(timeout - 50);
      vi.useRealTimers();
    };
    onTestFinished(() => void vi.useRealTimers());
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

    await expect(session.screen.swipe({ from: { x: 100, y: 80 }, to: { x: 100, y: 20 } })).rejects.toMatchObject({
      message: expect.stringContaining('the touch was cancelled before it ended'),
    });

    await session.screen.tapAt({ x: 100, y: 150 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['cancelled', 'Other']);
  });

  it('taps a point with a timeout of a tenth of a second', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocking-touch');
    await session.screen.tapAt({ x: 100, y: 150 }, { timeout: 100 });
    expect(await session.screen.evaluate('window.heard')).toEqual(['Other']);
  });

  it('fails a paced swipe that outlasts the step timeout as a timeout, with the finger lifted', async () => {
    await using host = await launch(web({ touchscreen: true, app: { url } }), { timeout: 4_000 });
    await host.screen.navigate('/drag');
    await expect(host.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 10_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('timed out'),
    });
    await expect.poll(async () => (await host.screen.evaluate<[string, number, number][]>('window.drag')).at(-1)?.[0], { timeout: 5_000 }).toBe('touchcancel');
  }, 15_000);

  it('refuses a touch drag onto a covered destination before any touch', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/blocked-drag');
    await expect(
      session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 1_500 }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('would receive the click') });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
  });

  it('refuses a touch drag whose source something covers while it waits for the destination', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/cover-source');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 3_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('would receive the click'),
    });
    expect(await session.screen.evaluate<string[]>('window.touched')).toEqual([]);
  });

  it('fails a touch drag whose drop target its touch covers as input that may have reached the page', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/cover-on-touch');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 1_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/the drop target .*would receive the click, and the source was already pressed/),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual(['touchstart', 'touchcancel']);
  });

  it('drags a draggable element with touch events and starts no HTML drag and drop', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/draggable');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['touchstart', 'touchend']);
  });

  it('taps a custom file-chooser button with touch events during setInputFiles()', async () => {
    const events = await runTouch('/upload', async ({ screen }) => {
      await screen.getByRole('button', 'Upload').setInputFiles({
        name: 'note.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello'),
      });
      expect(await screen.evaluate<string>('window.uploaded')).toBe('note.txt');
    });
    expect(events.slice(0, 3)).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('keeps click(), dblclick(), hover(), and secondaryTap() on the mouse, with no touch events', async () => {
    const clickEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click();
    });
    expect(clickEvents).toEqual(['click']);

    const dblclickEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').dblclick();
    });
    expect(dblclickEvents).toEqual(['click', 'click', 'dblclick']);

    await using session = await launch(touchHost);
    await session.screen.navigate('/');
    const go = session.screen.getByRole('button', 'Go');
    await go.hover();
    expect(await session.screen.evaluate<number>('window.mousePoints.length')).toBeGreaterThan(0);
    await session.screen.evaluate('(window.menus = [], document.addEventListener("contextmenu", (event) => { event.preventDefault(); window.menus.push(event.button); }))');
    await go.secondaryTap();
    expect(await session.screen.evaluate('window.menus')).toEqual([2]);
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('moves the mouse back onto an element it hovered before a touch tap elsewhere, before it clicks it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/hover-moves');
    await session.screen.getByRole('button', 'Go').hover();
    await session.screen.getByRole('button', 'Other').tap();
    await session.screen.evaluate('window.armed = true');
    await session.screen.getByRole('button', 'Go').click();
    expect(await session.screen.evaluate<string[]>('window.hits')).toEqual(['other', 'go']);
    expect(await session.screen.evaluate<string>('document.getElementById("go").style.left')).toBe('600px');
  });

  it('scrolls the page from a control shorter than the pan slop instead of clicking it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/short-swipe');
    await session.screen.getByRole('button', 'Short').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>('window.scrollY')).toBeGreaterThanOrEqual(12);
    expect(await session.screen.evaluate<number>('window.clicks')).toBe(0);
  });

  it('treats touch gestures that close their own popup tab as succeeded, at whatever point the tab closes', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/popup-opener');
    const gestures: ((popup: Awaited<ReturnType<typeof session.waitForScreen>>) => Promise<void>)[] = [
      (popup) => popup.getByRole('button', 'CloseClick').tap(),
      (popup) => popup.getByRole('button', 'CloseDown').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').tap({ count: 3 }),
      (popup) => popup.getByRole('button', 'CloseDown').longPress({ duration: 200 }),
      (popup) => popup.getByRole('button', 'CloseDown').dragTo(popup.getByRole('region', 'Drop')),
      (popup) => popup.getByRole('list').swipe({ direction: 'down' }),
      async (popup) => {
        await popup.evaluate('document.addEventListener("touchstart", () => window.close())');
        await popup.swipe({ direction: 'down' });
      },
    ];
    for (const gesture of gestures) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
      await gesture(popup);
    }
  });

  it('swipes a list whose touch takes the page to another document, and is done', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/swipe-leaves');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    await expect.poll(() => session.screen.evaluate<string>('location.pathname')).toBe('/');
  });

  it('taps the element where a held modifier moves it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/shift-moves');
    await session.screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
    expect(await session.screen.evaluate<string[]>('window.hits')).toEqual(['go+shift', 'go+shift']);
  });

  it('leaves a key the test holds down when a tap asks for it too, temporarily replaces other held modifiers, an empty list included, and restores them afterward', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/held-keys');
    await session.screen.keyboard.down('Shift');
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift', 'Alt'] });
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Alt'] });
    await session.screen.getByRole('button', 'Go').tap({ modifiers: [] });
    await session.screen.getByRole('button', 'Go').click({ modifiers: [] });
    await session.screen.getByRole('button', 'Go').click();
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual([
      'keydown:Shift+shift',
      'keydown:Alt+shift+alt', 'keyup:Alt+shift',
      'keydown:Alt+shift+alt', 'keyup:Shift+alt', 'keyup:Alt', 'keydown:Shift+shift',
      'keyup:Shift', 'keydown:Shift+shift',
      'keyup:Shift', 'keydown:Shift+shift',
      'keyup:Shift',
    ]);
    expect(seen.filter((event) => event.startsWith('click'))).toEqual(['click+shift', 'click+shift+alt', 'click+alt', 'click', 'click', 'click+shift']);
  });

  it('swipes a page at least its distance of the viewport, whether or not its touch listeners block scrolling', async () => {
    for (const route of ['/scroll-passive', '/scroll-blocking']) {
      for (const distance of [0.5, 0.75]) {
        await using session = await launch(touchHost);
        await session.screen.navigate(route);
        await session.screen.swipe({ direction: 'down', distance });
        const height = await session.screen.evaluate<number>('window.innerHeight');
        expect(await settled(session, 'window.scrollY'), `${route} ${distance}`).toBeGreaterThanOrEqual(Math.round(height * distance));
      }
    }
  });

  it('swipes a list taller than the viewport its whole distance, in more drags once the viewport cuts a drag short', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/tall-list');
    await session.screen.getByRole('list').swipe({ direction: 'down', distance: 0.65, duration: 2_000, timeout: 10_000 });
    expect(await settled(session, LIST_TOP)).toBeGreaterThanOrEqual(0.65 * 1400);
  }, 20_000);

  it('swipes an element a fixed footer covers where the swipe would start, once the element is clear of it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/footer-list');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>(LIST_TOP)).toBeGreaterThanOrEqual(150);
  });

  it('scrolls a list that peeks in at the edge of the viewport into view before it swipes it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/peeking-list');
    await session.screen.getByRole('list').swipe({ direction: 'up' });
    expect(await session.screen.evaluate<number>(LIST_TOP)).toBeLessThanOrEqual(400);
  });

  it('swipes a list in a drawer once the drawer has slid into place', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/drawer');
    await session.screen.evaluate('document.getElementById("drawer").classList.add("open")');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>(LIST_TOP)).toBeGreaterThanOrEqual(200);
  });

  it('refuses to swipe a list that only touches the edge of the viewport, and touches nothing', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/list-at-edge');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('outside the viewport'),
    });
    expect(await session.screen.evaluate('window.touched ?? false')).toBe(false);
  });

  it.each(['/hidden-list-below', '/empty-list-below'])('refuses to swipe a list below the fold that shows nothing (%s) without scrolling the page to it', async (route) => {
    await using session = await launch(touchHost);
    await session.screen.navigate(route);
    await expect(session.screen.locator('[role="list"]').swipe({ direction: 'down', timeout: 800 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate('window.scrollY')).toBe(0);
  });

  it('swipes a list in a frame once the frame has slid into place', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/frame-drawer');
    await session.screen.evaluate('document.querySelector("iframe").classList.add("open")');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('window.frameAt')).toBe(0);
    expect(await session.screen.evaluate<number>(FRAME_LIST_TOP)).toBeGreaterThanOrEqual(200);
  });

  it('swipes a list in a mirrored frame, in a rotated frame, in a sandboxed frame that runs no script, and in a frame the page covers where the swipe would start until the frame scrolls clear', async () => {
    await using session = await launch(touchHost);
    for (const route of ['/mirrored-list', '/rotated-list', '/diagonal-list', '/scriptless-frame-list', '/covered-frame-list']) {
      await session.screen.navigate(route);
      await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down', timeout: 3_000 });
      expect(await session.screen.evaluate<number>(FRAME_LIST_TOP), route).toBeGreaterThanOrEqual(150);
    }
  });

  it('scrolls a cross-origin frame below the fold into view and swipes the list inside it', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/list-below-fold');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down' });
    await expect.poll(() => session.screen.evaluate<number>('window.listTop')).toBeGreaterThanOrEqual(200);
  });

  it('swipes an element, and the list under the viewport\'s centre, at least their distance of the list, in equal drags of at most 0.65 of it', async () => {
    await using session = await launch(touchHost);
    const cases: [number, number][] = [[0.5, 1], [0.65, 1], [0.6501, 2], [0.75, 2], [1, 2]];
    for (const [distance, drags] of cases) {
      const label = `${distance}`;
      const travel = (200 * distance) / drags;
      const expectDrags = async (): Promise<void> => {
        const moved = await strokes(session);
        expect(moved, label).toHaveLength(drags);
        for (const each of moved) {
          expect(each, label).toBeGreaterThanOrEqual(travel);
          expect(each, label).toBeLessThanOrEqual(travel + 20);
        }
      };
      await session.screen.navigate('/list');
      await session.screen.getByRole('list').swipe({ direction: 'down', distance });
      await expectDrags();
      const first = await settled(session, LIST_TOP);
      expect(first, label).toBeGreaterThanOrEqual(200 * distance);

      await session.screen.evaluate('window.strokes = []');
      await session.screen.swipe({ direction: 'down', distance });
      await expectDrags();
      expect(await settled(session, LIST_TOP), label).toBeGreaterThanOrEqual(first + 200 * distance);
      expect(await session.screen.evaluate<number>('window.scrollY'), label).toBe(0);
    }
  });

  it('ends a swipe of two drags whose first drag takes the page to another document, and sends that document no drag', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/swipe-navigates');
    await session.screen.getByRole('list').swipe({ direction: 'down', distance: 1, duration: 1_000 });
    await expect.poll(() => session.screen.evaluate<string>('location.pathname')).toBe('/swiped');
    expect(await session.screen.evaluate<number>('window.touches')).toBe(0);
  });

  it('ends a swipe of two drags on a list in a frame whose first drag takes the frame to another document, and sends that document no drag', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/frame-swipe-navigates');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down', distance: 1, duration: 1_000 });
    await expect.poll(() => session.screen.evaluate<string>('document.querySelector("iframe").contentWindow.location.pathname')).toBe('/swiped');
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentWindow.touches')).toBe(0);
  });

  it('starts a viewport swipe on the scroll container under the viewport\'s centre when the container ends just past the centre', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/pane-past-centre');
    await session.screen.swipe({ direction: 'down' });
    const height = await session.screen.evaluate<number>('document.querySelector(\'[role="list"]\').clientHeight');
    expect(await settled(session, LIST_TOP)).toBeGreaterThanOrEqual(height * 0.5);
    expect(await session.screen.evaluate<number>('window.scrollY')).toBe(0);
  });

  it('keeps a viewport swipe on the measured viewport when a nested scroller covers the bottom edge', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/viewport-nested-bottom');
    await session.screen.swipe({ direction: 'down' });
    expect(await settled(session, 'window.scrollY')).toBeGreaterThan(0);
    expect(await session.screen.evaluate<number>('document.getElementById("nested").scrollTop')).toBe(0);

    for (const route of ['/pan-up-bottom', '/no-pan-bottom', '/frame-bottom']) {
      await session.screen.navigate(route);
      await session.screen.swipe({ direction: 'down' });
      const [start] = await session.screen.evaluate<[number, number][]>('window.touchPoints');
      expect(start?.[1], route).toBeLessThan(440);
      expect(await settled(session, 'window.scrollY'), route).toBeGreaterThan(0);
    }
  });

  it('swipes the viewport its whole distance when its first drag brings a pane under the centre, or when an iframe fills the viewport', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/pane-on-scroll');
    await session.screen.swipe({ direction: 'down', distance: 1, duration: 1_000 });
    expect(await strokes(session)).toHaveLength(2);
    expect(await settled(session, 'window.scrollY')).toBeGreaterThanOrEqual(720);
    expect(await session.screen.evaluate<number>('document.getElementById("pane").scrollTop')).toBe(0);

    await session.screen.navigate('/full-frame');
    await session.screen.swipe({ direction: 'down', distance: 1, duration: 1_000 });
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentWindow.strokes.length')).toBe(2);
    expect(await settled(session, 'document.querySelector("iframe").contentWindow.scrollY')).toBeGreaterThanOrEqual(720);
  });

  it('ends a swipe of two drags as done when its first drag closes the drawer the list is in, or removes the list', async () => {
    await using session = await launch(touchHost);
    for (const route of ['/drawer-closes', '/list-leaves']) {
      await session.screen.navigate(route);
      await session.screen.getByRole('list').swipe({ direction: 'down', distance: 1 });
      expect(await strokes(session), route).toHaveLength(1);
      expect(await settled(session, 'window.scrollY'), route).toBe(0);
    }
  });

  it('scrolls a list further on a shorter swipe, which lifts the finger faster', async () => {
    await using session = await launch(touchHost);
    const scrolled: number[] = [];
    for (const duration of [2_000, 100]) {
      await session.screen.navigate('/list');
      await session.screen.getByRole('list').swipe({ direction: 'down', duration });
      scrolled.push(await settled(session, LIST_TOP));
    }
    const [slow = 0, fast = 0] = scrolled;
    expect(slow).toBeGreaterThanOrEqual(100);
    expect(fast).toBeGreaterThan(slow);
  });

  it('lets a list coast after a short swipe while the test process is too busy to send each move on time', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/list');
    const busy = setInterval(() => {
      const until = performance.now() + 50;
      while (performance.now() < until);
    }, 0);

    try {
      await session.screen.getByRole('list').swipe({ direction: 'down', distance: 0.5, duration: 100 });
    } finally {
      clearInterval(busy);
    }

    const scrolled = await settled(session, LIST_TOP);
    expect(scrolled).toBeGreaterThan(200);
    expect(scrolled).toBeLessThan(600);
  });

  it('swipes and drags inside inline, display: contents, svg, scaled-up, and zoomed ancestors that clip their overflow', async () => {
    await using session = await launch(touchHost);
    for (const route of ['/wrapped-inline', '/wrapped-contents', '/wrapped-svg', '/wrapped-scaled', '/wrapped-zoomed']) {
      await session.screen.navigate(route);
      await session.screen.getByRole('list').swipe({ direction: 'down', timeout: 3_000 });
      expect(await session.screen.evaluate<number>(LIST_TOP), route).toBeGreaterThan(0);
      await session.screen.evaluate('window.events = []');
      await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 3_000 });
      expect(await session.screen.evaluate<string[]>('window.events'), route).toEqual(expect.arrayContaining(['touchstart', 'touchmove', 'touchend']));
    }
  });

  it('starts an element swipe on the part a clipping ancestor or the parent viewport leaves on screen', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/clipped-list');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    const [start] = await session.screen.evaluate<[number, number][]>('window.touchPoints');
    expect(start?.[1]).toBeGreaterThanOrEqual(300);
    expect(start?.[1]).toBeLessThan(500);
    expect(await session.screen.evaluate<number>(LIST_TOP)).toBeGreaterThan(200);
  });

  it('scrolls a list inside a frame with a swipe, and leaves the page around the frame where it was', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/iframe-list');
    await session.screen.frameLocator('iframe').getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>('window.scrollY')).toBe(0);
    expect(await session.screen.evaluate<number>(FRAME_LIST_TOP)).toBeGreaterThan(0);
  });

  it('follows a link a touch tap opens, so the next step reads the new page', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/nav');
    await session.screen.getByRole('link', 'Next').tap();
    expect(await session.screen.url()).toBe(`${url}/slow`);
    expect(await session.screen.getByRole('heading', 'Next').textContent()).toBe('Next');
  });

  it('selects no text with a triple tap, where a triple click selects the paragraph', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/paragraph');
    const paragraph = session.screen.getByText('The quick brown fox jumps over the lazy dog.');
    await paragraph.tap({ count: 3 });
    expect(await session.screen.evaluate<string>('getSelection().toString()')).toBe('');
    await paragraph.click({ count: 3 });
    expect((await session.screen.evaluate<string>('getSelection().toString()')).trim()).toBe('The quick brown fox jumps over the lazy dog.');
  });

  it("sends the agent's tap to the page as a touch", async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/agent');
    await session.agent.act('tap Go');
    expect(await session.screen.evaluate<string[]>('window.heard')).toEqual(['pointerdown:touch', 'touchstart']);
  });

  it('scrolls the page with a touch swipe when the agent scrolls, at least as far as a wheel swipe scrolls', async () => {
    await using session = await launch(touchHost);
    await session.screen.navigate('/agent');
    await session.agent.act('scroll down', { agent: 'scroll' });
    const [scrolled, height] = await session.screen.evaluate<[number, number]>('[window.scrollY, window.innerHeight]');
    expect(scrolled).toBeGreaterThanOrEqual(Math.round(height * 0.5));
    expect(await session.screen.evaluate<string[]>('window.heard')).toEqual(['pointerdown:touch', 'touchstart']);
  });

  it('reports a touch screen and touch media queries to the page, including after a full-page screenshot', async () => {
    const hosts: [typeof touchHost, boolean][] = [[touchHost, true], [defaultHost, false]];
    for (const [host, expected] of hosts) {
      await using session = await launch(host);
      await session.screen.navigate('/');
      const read = () => session.screen.evaluate<{ maxTouchPoints: boolean; onTouchStart: boolean; coarse: boolean; noHover: boolean }>(
        `({ maxTouchPoints: navigator.maxTouchPoints > 0, onTouchStart: 'ontouchstart' in window, coarse: matchMedia('(pointer: coarse)').matches, noHover: matchMedia('(hover: none)').matches })`,
      );
      expect(await read()).toEqual({ maxTouchPoints: expected, onTouchStart: expected, coarse: expected, noHover: expected });
      await session.screen.evaluate(`document.body.style.height = '2000px'`);
      await session.screen.screenshot({ fullPage: true });
      expect(await read()).toEqual({ maxTouchPoints: expected, onTouchStart: expected, coarse: expected, noHover: expected });
      await session.screen.getByRole('button', 'Go').tap();
      const events = await session.screen.evaluate<string[]>('window.events');
      expect(events).toEqual(expected ? ['touchstart', 'touchend', 'click'] : ['click']);
    }
  });
});

describe('a touch gesture on an observed element that left the page', () => {
  let started: Awaited<ReturnType<typeof startWorker>> | undefined;

  beforeAll(async () => {
    started = await startWorker({ touchscreen: true });
  }, 60_000);

  afterAll(async () => {
    await started?.worker.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it.each<LocatorAction>([
    { kind: 'doubleTap' },
    { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 },
  ])('is a retryable stale node at once, with no touch: $kind', async (action) => {
    if (started === undefined) throw new Error('the worker did not start');
    const opened = await openHandle(started.worker);
    try {
      const { handle } = opened;
      const page = await testPage(handle);
      await page.setContent(`<button id="go" style="width:120px;height:60px">Go</button>${LISTEN}`);
      const go = named((await handle.observe({}, call())).root, 'Go');
      if (go === undefined) throw new Error('the page lists no Go button');
      await page.evaluate(() => document.getElementById('go')?.remove());
      const startedAt = Date.now();
      const error = await handle.perform(go.ref, action, call({ timeoutMs: 5_000 })).then(() => undefined, (cause: unknown) => cause);
      expect(error).toMatchObject({ code: 'NODE_STALE', retryable: true });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await page.evaluate<string[]>('window.events')).toEqual([]);
    } finally {
      await opened.close();
    }
  });
});

describe('a touch swipe split into drags', () => {
  function list(blocked: number, ms: number): string {
    return `<div role="list" aria-label="Rows" style="height:200px;overflow:auto"><div style="height:2000px">Rows</div></div><script>
      window.touches = [];
      const rows = document.querySelector('[role=list]');
      rows.addEventListener('touchstart', () => {
        window.touches.push('touchstart');
        if (window.touches.filter((type) => type === 'touchstart').length === ${blocked}) {
          const end = Date.now() + ${ms};
          while (Date.now() < end);
        }
      }, { passive: false });
      for (const type of ['touchend', 'touchcancel']) rows.addEventListener(type, () => window.touches.push(type));
    </script>`;
  }

  async function swipeList(content: string, action: { readonly distance: number; readonly durationMs: number }, timeoutMs: number): Promise<{ readonly error: unknown; readonly page: Awaited<ReturnType<typeof testPage>> }> {
    const { worker } = await startWorker({ touchscreen: true });
    const opened = await openHandle(worker);
    cleanups.push(async () => {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    });
    const { handle } = opened;
    const page = await testPage(handle);
    await page.setContent(content);
    const rows = named((await handle.observe({}, call())).root, 'Rows');
    if (rows === undefined) throw new Error('the page lists no Rows list');
    const error = await handle.perform(rows.ref, { kind: 'swipe', direction: 'down', ...action }, call({ timeoutMs })).then(() => undefined, (cause: unknown) => cause);
    return { error, page };
  }

  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it('sends no drag when its timeout has no room for every drag', async () => {
    const { error, page } = await swipeList(list(0, 0), { distance: 1, durationMs: 2_000 }, 3_000);
    expect(error).toMatchObject({ code: 'OPERATION_TIMEOUT', cause: { code: 'OPERATION_TIMEOUT' } });
    expect(await page.evaluate('window.touches')).toEqual([]);
  });

  it('starts no later drag once its timeout has no room for it, and reports the swipe as possibly committed', async () => {
    const { error, page } = await swipeList(list(1, 2_500), { distance: 1, durationMs: 3_000 }, 8_000);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    await expect.poll(() => page.evaluate('window.touches')).toEqual(['touchstart', 'touchend']);
  });

  it('reports a later drag cut short by its timeout as possibly committed', async () => {
    const { error, page } = await swipeList(list(2, 3_000), { distance: 1, durationMs: 300 }, 2_000);
    expect(error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    await expect.poll(() => page.evaluate('window.touches'), { timeout: 5_000 }).toEqual(['touchstart', 'touchend', 'touchstart', 'touchcancel']);
  });

  it('keeps a drag near its duration on a page slow to answer each move', async () => {
    const content = `<div role="list" aria-label="Rows" style="height:400px;overflow:auto"><div style="height:4000px">Rows</div></div><script>
      window.times = [];
      const rows = document.querySelector('[role=list]');
      rows.addEventListener('touchstart', () => window.times.push(performance.now()), { passive: false });
      rows.addEventListener('touchmove', () => {
        const end = performance.now() + 60;
        while (performance.now() < end);
      }, { passive: false });
      rows.addEventListener('touchend', () => window.times.push(performance.now()), { passive: false });
    </script>`;
    const { error, page } = await swipeList(content, { distance: 0.5, durationMs: 400 }, 10_000);
    expect(error).toBeUndefined();
    await expect.poll(() => page.evaluate<number[]>('window.times')).toHaveLength(2);
    const [start = 0, end = 0] = await page.evaluate<number[]>('window.times');
    expect(end - start).toBeGreaterThan(0);
    expect(end - start).toBeLessThan(1_000);
  });
});
