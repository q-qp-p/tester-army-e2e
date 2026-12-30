import { afterAll, beforeAll, expect, it } from 'vitest';
import { placeMasks, removeMasks } from '@e2e-dev/dom';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage({ viewport: { width: 400, height: 300 } });
});

afterAll(async () => {
  await page?.close();
});

it('holds an endless animation inside a shadow root before its start while masks are placed, and resumes it after', async () => {
  await page.setContent('<div id="host"></div>');
  await page.evaluate(() => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    input.type = 'password';
    shadow.append(input);
    const animation = input.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100px)' }], { duration: 1_000, iterations: Infinity });
    animation.currentTime = 500;
    Object.assign(window, { passwordAnimation: animation });
  });
  const animation = () => page.evaluate(() => {
    const running = (window as unknown as { passwordAnimation: Animation }).passwordAnimation;
    return { playState: running.playState, transform: getComputedStyle(document.getElementById('host')!.shadowRoot!.querySelector('input')!).transform };
  });
  await page.evaluate(placeMasks);
  expect((await animation()).transform).toBe('none');
  await page.evaluate(removeMasks);
  expect((await animation()).playState).toBe('running');
});

it('draws an endless CSS animation that fills backwards without the animation while masks are placed, and resumes it after', async () => {
  await page.setContent(`<style>
    .dot { display: inline-block; animation: blink 1.2s infinite both }
    #second { animation-delay: -0.3s }
    @keyframes blink { 0%, 100% { opacity: 0 } 50% { opacity: 1 } }
  </style><span class="dot" id="first">LIVE</span><span class="dot" id="second">.</span>`);
  const opacities = () => page.evaluate(() => ['first', 'second'].map((id) => getComputedStyle(document.getElementById(id)!).opacity));
  await page.evaluate(placeMasks);
  expect(await opacities()).toEqual(['1', '1']);
  await page.evaluate(removeMasks);
  expect(await page.evaluate(() => document.getAnimations().map((animation) => ({ fill: animation.effect!.getTiming().fill, playState: animation.playState })))).toEqual([
    { fill: 'both', playState: 'running' },
    { fill: 'both', playState: 'running' },
  ]);
});

it('resumes an endless CSS animation where it was once masks are removed, still under the page\'s animation-play-state and without an animationend', async () => {
  await page.setContent(`<style>
    #marquee { display: inline-block }
    #ticker.live #marquee { animation: scroll 100s linear infinite }
    #ticker.paused #marquee { animation-play-state: paused }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><div id="ticker"><span id="marquee">news</span></div>`);
  const marquee = () => page.evaluate(() => {
    const animation = document.getElementById('marquee')!.getAnimations()[0]!;
    return { time: Number(animation.currentTime), playState: animation.playState };
  });
  await page.evaluate(() => {
    const element = document.getElementById('marquee')!;
    const events: string[] = [];
    Object.assign(window, { marqueeEvents: events });
    for (const type of ['animationstart', 'animationend', 'animationcancel']) element.addEventListener(type, (event) => events.push(event.type));
    document.getElementById('ticker')!.classList.add('live');
    element.getAnimations()[0]!.currentTime = 50_000;
  });
  const events = () => page.evaluate(() => (window as unknown as { marqueeEvents: string[] }).marqueeEvents);
  await expect.poll(events).toEqual(['animationstart']);
  await page.evaluate(placeMasks);
  await expect.poll(events).toEqual(['animationstart', 'animationcancel']);
  await page.evaluate(removeMasks);
  expect((await marquee()).time).toBeGreaterThanOrEqual(50_000);
  await page.evaluate(() => document.getElementById('ticker')!.classList.add('paused'));
  expect((await marquee()).playState).toBe('paused');
});

it('leaves an endless CSS animation the page removed, hid, paused, or sped up while masks were placed as the page left it', async () => {
  await page.setContent(`<style>
    .marquee { display: inline-block; animation: scroll 100s linear infinite }
    .marquee.done { animation: none }
    .marquee.paused { animation-play-state: paused }
    .closed { display: none }
    #badge { display: contents }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><span class="marquee" id="loading">loading</span><span class="marquee" id="news">news</span><span class="marquee" id="ticker">ticker</span><span class="marquee" id="feed">feed</span><div id="panel"><span class="marquee" id="spinner">spinner</span><span class="marquee" id="badge">new</span></div>`);
  await expect.poll(() => page.evaluate(() => document.getAnimations().map((animation) => animation.pending))).toEqual([false, false, false, false, false, false]);
  await page.evaluate(() => {
    const [, , ticker, feed] = document.getAnimations();
    feed!.currentTime = 50_000;
    Object.assign(window, { ticker, feed });
  });
  await page.evaluate(placeMasks);
  await page.evaluate(() => {
    document.getElementById('loading')!.classList.add('done');
    document.getElementById('news')!.classList.add('paused');
    document.getElementById('panel')!.classList.add('closed');
    const { ticker, feed } = window as unknown as { ticker: Animation; feed: Animation };
    ticker.pause();
    feed.playbackRate = 2;
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(removeMasks);
  expect(await page.evaluate(() => document.getAnimations().map((animation) => ({ id: (animation.effect as KeyframeEffect).target!.id, playState: animation.playState })))).toEqual([
    { id: 'news', playState: 'paused' },
    { id: 'ticker', playState: 'paused' },
    { id: 'feed', playState: 'running' },
  ]);
  expect(await page.evaluate(() => Number((window as unknown as { feed: Animation }).feed.currentTime))).toBeLessThan(60_000);
});

it('keeps an endless CSS animation paused once masks are removed when the page paused it in the same task as the masks', async () => {
  await page.setContent(`<style>
    #marquee { display: inline-block; animation: scroll 100s linear infinite }
    #ticker.paused #marquee { animation-play-state: paused }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><div id="ticker"><span id="marquee">news</span></div>`);
  await expect.poll(() => page.evaluate(() => document.getElementById('marquee')!.getAnimations()[0]!.pending)).toBe(false);
  await page.evaluate(`(() => { document.getElementById('ticker').classList.add('paused'); (${placeMasks.toString()})(); })()`);
  await page.evaluate(removeMasks);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await page.evaluate(() => document.getElementById('marquee')!.getAnimations()[0]!.playState)).toBe('paused');
});

it('finishes a finite CSS animation the page paused before its start while masks are placed', async () => {
  await page.setContent(`<style>
    #card { animation: reveal 1s both; animation-play-state: paused }
    @keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
  </style><div id="card">plan</div>`);
  const opacity = () => page.evaluate(() => getComputedStyle(document.getElementById('card')!).opacity);
  expect(await opacity()).toBe('0');
  await page.evaluate(placeMasks);
  expect(await opacity()).toBe('1');
  await page.evaluate(removeMasks);
});

it('leaves a scroll-driven animation at the progress its scroller gives it while masks are placed', async () => {
  await page.setContent(`<style>
    body { margin: 0 }
    #bar { position: fixed; top: 0; left: 0; width: 100%; height: 8px; transform-origin: 0 50%; animation: grow linear both; animation-timeline: scroll(root block); }
    @keyframes grow { from { transform: scaleX(0) } to { transform: scaleX(1) } }
  </style><div id="bar"></div><div style="height: 2300px"></div>`);
  await page.evaluate(() => scrollTo(0, 1_000));
  const transform = () => page.evaluate(() => getComputedStyle(document.getElementById('bar')!).transform);
  await expect.poll(transform).toBe('matrix(0.5, 0, 0, 1, 0, 0)');
  await page.evaluate(placeMasks);
  expect(await transform()).toBe('matrix(0.5, 0, 0, 1, 0, 0)');
  await page.evaluate(removeMasks);
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(transform).toBe('matrix(0, 0, 0, 1, 0, 0)');
});

it('hides a caret whose inline style sets caret-color with !important while masks are placed, and restores the style after', async () => {
  const style = 'caret-color: #ff0000 !important; font: 28px monospace';
  await page.setContent(`<input id="notes" value="Deliver after 10" style="${style}"><form id="order" style="${style}"><input name="style"></form><div id="host"></div>`);
  await page.evaluate((inline) => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<textarea style="${inline}"></textarea>`;
  }, style);
  const carets = () => page.evaluate(() => [
    getComputedStyle(document.getElementById('notes')!).caretColor,
    getComputedStyle(document.getElementById('order')!).caretColor,
    getComputedStyle(document.getElementById('host')!.shadowRoot!.querySelector('textarea')!).caretColor,
  ]);
  const styles = () => page.evaluate(() => [
    document.getElementById('notes')!.getAttribute('style'),
    document.getElementById('order')!.getAttribute('style'),
    document.getElementById('host')!.shadowRoot!.querySelector('textarea')!.getAttribute('style'),
  ]);
  expect(await carets()).toEqual(['rgb(255, 0, 0)', 'rgb(255, 0, 0)', 'rgb(255, 0, 0)']);
  await page.evaluate(placeMasks);
  expect(await carets()).toEqual(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
  await page.evaluate(() => document.getElementById('notes')!.style.setProperty('caret-color', 'transparent'));
  await page.evaluate(removeMasks);
  expect(await carets()).toEqual(['rgba(0, 0, 0, 0)', 'rgb(255, 0, 0)', 'rgb(255, 0, 0)']);
  expect((await styles()).slice(1)).toEqual([style, style]);
});

it('restores a caret whose inline !important caret-color the page set through CSSOM under a CSP that blocks style attributes', async () => {
  await page.setContent(`<meta http-equiv="Content-Security-Policy" content="style-src 'self'"><input id="notes" value="Deliver after 10">`);
  await page.evaluate(() => document.getElementById('notes')!.style.setProperty('caret-color', '#ff0000', 'important'));
  const caret = () => page.evaluate(() => getComputedStyle(document.getElementById('notes')!).caretColor);
  await page.evaluate(placeMasks);
  expect(await caret()).toBe('rgba(0, 0, 0, 0)');
  await page.evaluate(removeMasks);
  expect(await caret()).toBe('rgb(255, 0, 0)');
});
