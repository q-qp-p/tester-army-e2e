/**
 * `@e2e-dev/bidi/engine`: the `bidi()` factory and its types, without
 * `test`, so a program that drives a browser with `@e2e-dev/core` never loads
 * the test runner. The main entry re-exports all of it beside `test`.
 */

export { bidi } from './engine.ts';
export type { BidiEngine } from './engine.ts';
/** The engine factory again, as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { bidi as default } from './engine.ts';
export type { BidiOptions, ViewportSize } from './options.ts';
export type { BrowserName } from './install/index.ts';
export type { Dialog, DialogHandler } from './dialogs.ts';
export type { BidiApp, BidiBrowser, BidiBrowserExpectation, BidiBrowserTab, BidiFixtures, Cookie, CookieFields, CookieFilter, FrameScreen } from './fixtures.ts';
