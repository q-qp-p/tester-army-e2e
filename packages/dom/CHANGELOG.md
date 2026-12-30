# @e2e-dev/dom

## 0.0.1

### Patch Changes

- Fix `toHaveValue`, `inputValue()`, `toBeChecked`, and `isChecked()` reading an `<input>`, `<select>`, or `<option>` moved into the page from a same-origin iframe as empty or unchecked. Such a control keeps the iframe's prototypes, and its value and checked state are now read like any other control's. ([#3613](https://github.com/e2e-inc/e2e/pull/3613))

- Fix `toHaveValue`, `inputValue()`, and `toBeEditable` failing with "not a form control" on a `contenteditable` editor copied or moved from another frame or window, such as a draft cloned into a print-preview popup. The editor now reads as a `textbox` whose value is its rendered text. ([#3561](https://github.com/e2e-inc/e2e/pull/3561))

- Fix `boundingBox()` measuring the original points of an SVG `<polyline>` or `<polygon>` with `vector-effect="non-scaling-stroke"` whose `points` an SVG animation such as `<set>` changes. It now measures the points the shape currently draws, as Playwright does. ([#4043](https://github.com/e2e-inc/e2e/pull/4043))

- Fix `screen.tree()` and `getByLabel()` failing when a page stores its own data in a `labels` property of an element that is not a form control, such as `card.labels = ['urgent']` on a custom element. ([#3466](https://github.com/e2e-inc/e2e/pull/3466))

- Fix `getByRole('link', { name })` on Chromium naming an image-map `<area href>` by its `title` instead of its `alt` text. The link is now named by `alt` when it has one, as in Playwright. ([#4053](https://github.com/e2e-inc/e2e/pull/4053))

- Fix `toHaveRole('link')` on an image-map `<area href>` and `toHaveRole('listbox')` on a `<datalist>` failing with `no role`. Both now read the role Playwright reads. ([#3808](https://github.com/e2e-inc/e2e/pull/3808))

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- Fix `isEnabled()`, `toBeDisabled`, `toBeEditable`, and `fill()` inside an ancestor with `aria-disabled="true"`, such as a locked `role="group"`. A `contenteditable` editor there no longer reads as disabled, and an image-map `<area href>` link and a `<datalist>` now read as disabled, as in Playwright. ([#3880](https://github.com/e2e-inc/e2e/pull/3880))

- Fix `isEnabled()`, `toBeEnabled()`, `click()`, `fill()`, `getByRole(..., { disabled: true })`, and raw `role=...[disabled]` selectors treating `aria-disabled="true"` as disabled on an element whose role does not support it, such as a `<div>`, a `<li>`, an `<a>` without `href`, or a contenteditable editor. As in Playwright, these elements are enabled. ([#3790](https://github.com/e2e-inc/e2e/pull/3790))

- Fix `inputValue()` and `toHaveValue()` reading a custom `combobox`, `textbox`, or `searchbox` that is not a native form control as `""`, so `toHaveValue('')` passed after the user picked an option. They now read the text the widget shows, such as the option a select-only combobox displays, as Chromium reports its value. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix `getByRole('banner')` and `getByRole('contentinfo')` on Chromium missing a `<header>` or `<footer>` inside an element whose `role` list starts with a non-sectioning role, such as `role="feed region"`. The element's first supported role now decides whether it scopes the landmark, as in Playwright. ([#3887](https://github.com/e2e-inc/e2e/pull/3887))

- Fix `getByRole('region')` and `getByRole('form')` skipping a `<section>` or `<form>` whose `aria-label` is blank (`aria-label=""`) on Chromium and Electron. As in Playwright, an `aria-label` or `aria-labelledby` attribute now gives it the landmark role even when its value is empty. ([#4050](https://github.com/e2e-inc/e2e/pull/4050))

- Fix `toHaveText`, `toContainText`, and `textContent()` reading an `<input type="submit">`, `type="button"`, or `type="reset"` as empty. Such an input now reads its `value`, the caption it shows, as `getByText` finds it and as Playwright's `toHaveText` reads it, so `expect(screen.getByRole('button')).toHaveText('Saving…')` passes after a form changes the caption. ([#4219](https://github.com/e2e-inc/e2e/pull/4219))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `text-transform: capitalize` that also holds an open shadow root reading words in a different case than Chromium draws them. `<button lang="ja">日本語help</button>` now reads `日本語Help`. ([#3628](https://github.com/e2e-inc/e2e/pull/3628))

- Fix `isChecked()` throwing `ACTION_FAILED` on an element inside a `role="checkbox"`, `radio`, or `switch` button that has no `aria-checked` yet. It now returns `false`, as Playwright does, and `toBeChecked()` reports the button as unchecked. ([#3879](https://github.com/e2e-inc/e2e/pull/3879))

- Fix `screen.tree()` and `toHaveRole('form')` reading a named `<form>` as a textbox on Chromium and WebKit when it holds a control named `isContentEditable`. ([#4597](https://github.com/e2e-inc/e2e/pull/4597))

- Fix `screen.tree()` showing the bare text in the body of a closed `<details>` element, such as a collapsed FAQ answer, as text on the page. The text now shows only after the details open. ([#4549](https://github.com/e2e-inc/e2e/pull/4549))

- Fix `isVisible()`, `toBeHidden()`, and `{ visible: true }` on Chromium and WebKit treating a `display: contents` element with text in the body of a closed `<details>` as visible. It is now hidden, as Firefox already reported. ([#4603](https://github.com/e2e-inc/e2e/pull/4603))

- Fix `textContent()`, `toHaveText()`, and `toContainText()` reading `""` for an element in a `content-visibility: auto` row below the fold, such as a button in a long inbox list, and leaving those rows out of the list's own text. They now read the rows' text, as Playwright does. ([#3848](https://github.com/e2e-inc/e2e/pull/3848))

- Fix `getByRole()` on Chromium naming a row or other container around a contenteditable element differently from Playwright. `<tr><td>Owner</td><td contenteditable>Bob<br>Jones</td></tr>` is now named `Owner Bob Jones`, not `Owner BobJones`, and the `aria-label` or `title` of the contenteditable element is now used in the name. ([#4107](https://github.com/e2e-inc/e2e/pull/4107))

- **Breaking:** Replace engine-defined fixtures with members on the automation context. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))
  
  #### Migration
  
  Declare the context once. Tests receive the same `context`, `context.app` and `context.screen` as the `context`, `app` and `screen` fixtures.
  
  ```ts
  import type { ContextBase, EngineExtensionOf, EngineRuntime } from '@e2e-dev/core/engine';
  
  interface PrinterContext extends ContextBase<'printer'> {
    print(): Promise<void>;
  }
  
  type PrinterRuntime = EngineRuntime<EngineExtensionOf<PrinterContext>>;
  ```
  
  Return the runtime from `start()`. Implement `print` in the handle's `extend()` hook. The `screen` and `keyboard` hooks receive a bound step factory. Read `call.screenId` in each step. Return `{ screens, primaryId, activeId }` from `screens.list()`.
  
  Implement `navigate` and `back` on the session handle. Extensions cannot replace core screen methods. If your context declares metadata fields, supply the `metadata` object even when every field is optional.
  
  When you need a concurrency limit, return `{ limit }` from `provision()`. Engines reserving devices or browsers receive `demand` and return `resources`. Each runtime receives one JSON-safe `resource` in `start`. Use the opaque `id` from `launch` to name external recordings.
  
  For a context that declares `newScreen()`, implement `screens.open` on every handle. Implement `screens.url` to provide `screen.url()`. Implement `screens.title` for a direct title read, or core uses the title from `screens.list`.
  
  Replace `expectable` and `assertScreenLocator` with ordinary context or screen reads and `expect.poll()` in tests. The runner handles polling, negation and assertion messages. The internal DOM package drops `describeExpectedUrl`.

- Improve engine isolation across navigation and startup: ([#3080](https://github.com/e2e-inc/e2e/pull/3080))
  
  - Add `APP_UNREACHABLE` to `ENGINE_ERROR_CODES` so engines classify unreachable targets directly and core attaches its recovery hint (the app's service, or how to start one) without parsing browser-specific error text.
  - Forward engine-specific `screen.navigate(url, options)` options through `EngineNavigateOptions.options` and share one `navigationLabel` rule across HTTP(S) URLs and custom-scheme deep links, so `@e2e-dev/mobile` uses core's `screen.navigate` directly.
  - Align MCP `open_session` and `e2e explore` startup to call `app.open()` whenever the engine implements `openApp`, treating an unconfigured target as nothing to open yet.

- Fix `getByRole()` giving an empty name to a button whose icon sets CSS `content: url(...) / "Dismiss"` on the element itself. The alternative text after `/` now names the element on Chromium, so `getByRole('button', { name: 'Dismiss' })` finds it, as in Playwright. ([#3920](https://github.com/e2e-inc/e2e/pull/3920))

- Fix `getByRole()` leaving out CSS alternative text after a gradient, such as `content: radial-gradient(...) / "unread"` on a button's `::after`, on Chromium. The text after `/` is now part of the name, so `getByRole('button', { name: 'Support unread' })` finds the button, as in Playwright. ([#4049](https://github.com/e2e-inc/e2e/pull/4049))

- Fix `tap()`, `toBeVisible()` and other locator reads failing with `EVALUATE_FAILED` (`RangeError: Maximum call stack size exceeded`) on a page whose DOM is nested about 1,500 levels deep, which Chromium still renders. ([#3638](https://github.com/e2e-inc/e2e/pull/3638))

- Fix `getByRole('button', { expanded: true })` not finding an open `<details role="button">`. A `<details>` element now takes its expanded state from its `open` attribute, as Playwright does. ([#3883](https://github.com/e2e-inc/e2e/pull/3883))

- Fix `toBeExpanded()` failing and `.not.toBeExpanded()` passing on an open `<details>` element. `screen.tree()` now marks it `[expanded]`, because a `<details>` element of any role takes its expanded state from its `open` attribute, as Playwright does. ([#4560](https://github.com/e2e-inc/e2e/pull/4560))

- Fix `isVisible()`, `toBeVisible()`, and `screen.tree()` treating a `display: contents` element that wraps a `<slot>` in a web component, such as a toolbar, as hidden when the slotted content is visible. ([#3471](https://github.com/e2e-inc/e2e/pull/3471))

- Check a browser engine's `app.url` in one place, so every browser engine refuses the same URLs. Requires `@e2e-dev/core` 0.27.0 or later. ([#3168](https://github.com/e2e-inc/e2e/pull/3168))

- Add optional candidate filtering to full-document semantic reads so locators skip style and layout work on non-matching elements. ([#3052](https://github.com/e2e-inc/e2e/pull/3052))

- Share the Chromium DevTools protocol connection across browser engines. ([#4389](https://github.com/e2e-inc/e2e/pull/4389))

- Share the Chromium keyboard layout across browser engines. ([#4385](https://github.com/e2e-inc/e2e/pull/4385))

- Compact compiled `dist/in-page/*.js` modules at build time with `@swc-next/transformer` to reduce the size of scripts serialized into browser documents. ([#3041](https://github.com/e2e-inc/e2e/pull/3041))

- Share the browser cache directory and the pinned ffmpeg build across browser engines. ([#4385](https://github.com/e2e-inc/e2e/pull/4385))

- Fix iframe frame selectors inside a form that has a control named `children`, which produced an invalid `nth-child(0)` path and broke reading and actions inside the frame. ([#3132](https://github.com/e2e-inc/e2e/pull/3132))

- Add `isolatedReaderScripts(channel)` for browser engines that read the page from an isolated world. Install its `receiver` in that world and its `hook` in the page before any page script runs, and evaluate `replay` in the isolated world once a paused page resumes. ([#3954](https://github.com/e2e-inc/e2e/pull/3954))

- Add `encodeJsonTransfer` and `decodeJsonTransfer` to the internal `@e2e-dev/dom` package, so the browser engines share how a read crosses the protocol. ([#2978](https://github.com/e2e-inc/e2e/pull/2978))

- Fix `getByLabel()` finding nothing, and form fields losing their `<label>` names in `screen.tree()` and `getByRole()`, on pages that replace `window.Document`, as MooTools does. ([#3419](https://github.com/e2e-inc/e2e/pull/3419))

- Fix screenshots on Chromium and Electron not stopping animations inside shadow roots, which could make two captures of the same screen differ. ([#3130](https://github.com/e2e-inc/e2e/pull/3130))

- Fix screenshots showing the text caret inside shadow roots that reset inherited styles. ([#2692](https://github.com/e2e-inc/e2e/pull/2692))

- Fix `getByRole()` filtering by a surrounding control's disabled or checked state instead of the matched element's state. `inputValue()` now reads a nested widget's own value, such as a meter inside a radio. ([#3761](https://github.com/e2e-inc/e2e/pull/3761))

- Memoize `getComputedStyle` and `getBoundingClientRect` per element during a semantic read and skip `getClientRects` when the bounding box is non-empty. ([#3038](https://github.com/e2e-inc/e2e/pull/3038))

- Fix node actions and DOM modal detection so controls behind an open modal `<dialog>` (including lower stacked and nested modals) are treated as inert consistently across reading and actions. ([#3019](https://github.com/e2e-inc/e2e/pull/3019))

- Share the in-page node operations across browser engines. ([#4472](https://github.com/e2e-inc/e2e/pull/4472))

- Fix opaque background colors whose blue channel is 0 (such as black, red, and green) being read as transparent, which dropped empty colored boxes from the observation while other colors were kept. ([#4194](https://github.com/e2e-inc/e2e/pull/4194))

- Extract the internal browser in-page reader into `@e2e-dev/dom` for `@e2e-dev/web` (no public API or behavior change). ([#2686](https://github.com/e2e-inc/e2e/pull/2686))

- Share observation tree projection from `@e2e-dev/dom` across browser engines (no public API or behavior change). ([#2691](https://github.com/e2e-inc/e2e/pull/2691))

- Add `registry` and `all` options to the internal `@e2e-dev/dom` reader for engines without element handles. ([#2690](https://github.com/e2e-inc/e2e/pull/2690))

- Fix semantic border origin scaling under CSS zoom and transforms and guard DOM reads against named `<form>` input shadowing. ([#3284](https://github.com/e2e-inc/e2e/pull/3284))

- Fix `getByRole()` mixed-state evaluation for explicit role overrides and indeterminate radios, and exclude name-prohibited roles, `aria-placeholder`, and editor placeholders from strict role accessible names. ([#3272](https://github.com/e2e-inc/e2e/pull/3272))

- Share URL glob matching across browser engines. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))

- Fix `toHaveText`, `toContainText`, and `textContent()` on a Dutch `text-transform: capitalize` element that also holds an open shadow root reading only the `i` of an initial `ij` in upper case. `<h2 lang="nl">ijsselmeer</h2>` now reads `IJsselmeer`, as Chromium draws it. ([#4134](https://github.com/e2e-inc/e2e/pull/4134))

- Fix `inputValue()` and `toHaveValue` reading a `contenteditable` editor as empty after a user presses Enter in it. The blank lines it renders are now part of its value, as `innerText` reads them; an editor holding only the `<p><br></p>` of an empty line still reads `''`. ([#3597](https://github.com/e2e-inc/e2e/pull/3597))

- Fix strict `getByRole()` naming a `contenteditable` textbox by its `placeholder` attribute in Chromium and Electron. `getByRole('textbox', { name, exact: true })` now finds such an editor only by its `aria-label`, `aria-labelledby`, or `title`, as in Playwright. The agent's observation still shows the placeholder as its name. ([#3801](https://github.com/e2e-inc/e2e/pull/3801))

- Fix `app.logs`, `screen.logs`, and `app.errors` in `@e2e-dev/electron` so they read console values and error names the same way as `@e2e-dev/web` and Playwright. ([#4385](https://github.com/e2e-inc/e2e/pull/4385))
  
  A logged object or array no longer ends with `, …`, a getter property prints as `undefined`, and an array-like value lists only its indexed items. An uncaught error reports an inherited name apart from its message, and keeps an empty own `name` empty.

- Speed up locator actions and assertions in `@e2e-dev/electron`. Fix mouse moves and scrolling that could stall for a second at a time in hidden Linux windows. ([#3031](https://github.com/e2e-inc/e2e/pull/3031))
  
  Keep locators working after a `javascript:` link replaces the document. Treat arguments after `--` as app arguments when choosing Chromium switches.

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix row, cell, and other names computed from content dropping the controls inside them: a checkbox now adds its `<label>` text and a file input adds "Choose File", so `getByRole('row', { name: 'Done Audit' })` finds a row whose checkbox is labelled "Done". ([#3469](https://github.com/e2e-inc/e2e/pull/3469))

- Fix `getByRole()` and `toHaveAccessibleName()` adding the `title` of an empty `display: contents` element to the name of the control around it, such as an empty badge wrapper slotted into a button ("Book Discount"). The element now adds nothing, as in Playwright and Chrome's accessibility tree. ([#4150](https://github.com/e2e-inc/e2e/pull/4150))

- Fix `isEnabled()`, `toBeEnabled()`, `toBeDisabled()`, `getByRole(..., { disabled: true })`, and raw `role=...[disabled]` selectors in Chromium reading a `<fieldset disabled>` itself and every option of a `<select disabled>` as disabled. As in Playwright, only the controls inside the fieldset and the select itself are disabled. ([#3674](https://github.com/e2e-inc/e2e/pull/3674))

- Fix `toHaveAccessibleName()` and `getByRole()` naming a `<figure>` or `<fieldset>` after its `<figcaption>` or `<legend>` when its `aria-labelledby` target is empty. It now gets the empty name, as in Playwright and Chrome's accessibility tree. ([#4117](https://github.com/e2e-inc/e2e/pull/4117))

- Fix `getByRole()` and `toHaveAccessibleName()` naming a control from a whole `<figure>` inside its `<label>` or `aria-labelledby` target, such as an image choice card ("Visa logo Visa card"). The figure now gives only its `<figcaption>` ("Visa card"), as in Playwright. ([#4138](https://github.com/e2e-inc/e2e/pull/4138))

- Fix `toHaveAccessibleName()` reading an unlabelled file input as `""` or its `title`, and a labelled submit, reset, or button input as its `<label>`. A file input is now `Choose File`, and a button input is its value, its `Submit` or `Reset` default, or its `title`, never its `<label>`, as Playwright reads them. `getByRole()` no longer matches a labelled `<input type="button">` with no `value` or `title` by its label. The agent's observation still shows these as before. ([`8cc79d8`](https://github.com/e2e-inc/e2e/commit/8cc79d857040e2caa143614487f7410a8b26f823))

- Fix `file:` app observations reading child frames that navigated away from blank/`srcdoc` or reporting a stale local file location. ([#2746](https://github.com/e2e-inc/e2e/pull/2746))

- Fix `fill()` on Chromium typing over a whole editor when the editor's focus handler rebuilds its content around the element you filled. `fill()` now finds the element again and fills only that part. ([#4663](https://github.com/e2e-inc/e2e/pull/4663))

- Fix `fill()`, `clear()`, `press()`, `pressSequentially()`, and `focus()` on the body of a `designMode` frame in Firefox. The keys went to the field that had focus before, or nothing changed, and the action still succeeded. The frame now takes focus and the keys. ([#4606](https://github.com/e2e-inc/e2e/pull/4606))

- Fix `tap({ position })` offsets for bordered HTML elements inside zoomed SVG foreign objects on Firefox. ([#3955](https://github.com/e2e-inc/e2e/pull/3955))

- Fix `boundingBox()` and pointer actions on stroked SVG shapes under CSS `zoom` in Firefox, which returned an unzoomed box that missed the shape. ([#4623](https://github.com/e2e-inc/e2e/pull/4623))

- Fix `toHaveText`, `toContainText`, and `textContent()` on a block styled with a `::first-letter` `text-transform` that also holds an open shadow root ignoring that transform. `<p>paid<status-mark></status-mark></p>` under `p::first-letter { text-transform: uppercase }` now reads `Paid`, as `innerText` does. ([#4071](https://github.com/e2e-inc/e2e/pull/4071))

- Fix `toHaveText`, `toContainText`, and `textContent()` on a block styled with a `::first-line` `text-transform` that also holds an open shadow root ignoring that transform. `<p>How to export data<sla-badge></sla-badge></p>` under `p::first-line { text-transform: uppercase }` now reads `HOW TO EXPORT DATA`, as `innerText` does. ([#4145](https://github.com/e2e-inc/e2e/pull/4145))

- Fix `tap()` and other element actions acting at once on a disabled form-associated custom element, such as a design-system button inside `<fieldset disabled>`, or on content inside it, while the browser drops the click. The action now waits until the element is enabled, as it does for a native `<button>`. ([#4580](https://github.com/e2e-inc/e2e/pull/4580))

- Fix `frameLocator()` on Chromium failing with `INVALID_LOCATOR` for a `<frame>` in a `<frameset>` page. It now enters the frame, as Playwright does, so locators and actions inside a legacy frameset page work. ([#4056](https://github.com/e2e-inc/e2e/pull/4056))

- Fix `screen.tree()` and the agent's observation listing nothing on a `<frameset>` page. The documents in its same-site `<frame>` elements are now listed like iframe content. ([#4544](https://github.com/e2e-inc/e2e/pull/4544))

- Fix `getByRole()` and `toHaveAccessibleName()` adding the text of an `aria-owns` target to a name when the target sits inside a hidden container. A tab with `aria-owns` that points to a badge in a `hidden` portal is now named "Events", not "Events10", as in Playwright. ([#3918](https://github.com/e2e-inc/e2e/pull/3918))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root adding a space around a hidden block. `$<div hidden="until-found">Coupon</div>120` and a `visibility: hidden` block now read `$120`, as `innerText` does. ([#4147](https://github.com/e2e-inc/e2e/pull/4147))

- Fix `toHaveAccessibleName()` reading the full name of an element hidden from the accessibility tree, such as a button under `aria-hidden="true"` or inside a `hidden` container. It now reads the empty name Playwright reads, so a name check catches an app shell left `aria-hidden` behind a closed drawer. ([#3845](https://github.com/e2e-inc/e2e/pull/3845))

- Fix `getByRole()` and `toHaveAccessibleName()` leaving out a hidden `<figcaption>` or `<legend>` when they name a cell, row, or button that holds the `<figure>` or `<fieldset>`. The hidden caption is now part of the name, so `getByRole('cell', { name: 'ACME Rising', exact: true })` finds a cell that holds a figure with the hidden caption "Rising", as Playwright does. ([#4044](https://github.com/e2e-inc/e2e/pull/4044))

- Fix `getByRole()` on Chromium adding a selected option inside a hidden group of a custom listbox to the name of the row or control around it. `getByRole('row', 'Priority New')` now finds a row whose listbox also keeps a hidden selected `Legacy` option, as Playwright does. ([#4106](https://github.com/e2e-inc/e2e/pull/4106))

- Fix `toHaveAccessibleName()` reading an empty name for a control that `getByRole()` found by its hidden `<label>`, `<legend>`, `<figcaption>`, or `<caption>`. It now reads that label's text, as Playwright does. ([#4155](https://github.com/e2e-inc/e2e/pull/4155))

- Fix `locator.isVisible()` and `toBeHidden()` for options in hidden list box groups on WebKit. ([#4280](https://github.com/e2e-inc/e2e/pull/4280))

- Fix exact `getByLabel()` missing a field whose `<label>` is hidden, such as `<label for="code" hidden>Reference code</label>`. A hidden label still labels its field, as the substring and `RegExp` forms and Playwright's `getByLabel` already read it. ([#3605](https://github.com/e2e-inc/e2e/pull/3605))

- Fix `textContent()`, `toHaveText`, and `toContainText` on a `visibility: hidden` element reading its hidden text beside a child that sets `visibility: visible`. `<div style="visibility:hidden">$3150 <span style="visibility:visible">Pending</span></div>` now reads `Pending`, as `innerText` does. ([#3635](https://github.com/e2e-inc/e2e/pull/3635))

- Fix `getByRole()` and `toHaveAccessibleName()` skipping the text of a hidden `aria-labelledby` target that has an open shadow root but does not slot that text. A button labelled by a hidden tooltip host that holds "Copy link" is now named "Copy link", as in Playwright. ([#3702](https://github.com/e2e-inc/e2e/pull/3702))

- Fix `textContent()`, `toHaveText`, and `toContainText` on an element that is not rendered and also sets `visibility: hidden` dropping text such as `<noscript>` content. `<div hidden style="visibility:hidden">Shipping help. <noscript>Enable JavaScript.</noscript></div>` now reads its full DOM text, as `innerText` does and as the same element without `visibility: hidden` already reads. ([#4072](https://github.com/e2e-inc/e2e/pull/4072))

- Fix `getByRole()` leaving out the default `Submit` name of an `<input type="image">` with no `alt`, `title`, or label when it names a row, cell, button, or link from its content. A row with `Statement` and such an image button is now `Statement Submit`, as in Playwright. ([#3802](https://github.com/e2e-inc/e2e/pull/3802))

- Fix `toBeFocused()` passing on an element in an iframe, such as the body of an iframe rich-text editor, while focus is in another document. An element now counts as focused only when its document has focus, as in Playwright. ([#3668](https://github.com/e2e-inc/e2e/pull/3668))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root dropping the line breaks of a block at the start or end of an inline child. `From<span style="display: inline-block"><b style="display: block">Kyoto</b></span>JST` now reads `From Kyoto JST`, as `innerText` does. ([#4146](https://github.com/e2e-inc/e2e/pull/4146))

- Fix Chromium screenshots showing the text caret of a field whose inline style sets `caret-color` with `!important`. Screenshots now hide that caret too, as Playwright does, and the field's inline style is restored after the capture. ([#4058](https://github.com/e2e-inc/e2e/pull/4058))

- Fix exact `getByLabel()` missing a field whose `<label>` splits one word across flex or grid items, such as `<span>계정</span><span>번호</span>`. The label now also matches as the joined word, as Playwright's `getByLabel` reads it. ([#3627](https://github.com/e2e-inc/e2e/pull/3627))

- Fix exact `getByLabel()` matching a field by its `<label>` when an `aria-label` names it, which made a page with a header `aria-label="Search"` box and a labelled member search fail with `LOCATOR_AMBIGUOUS`. A field now matches by its `aria-labelledby` text, else its `aria-label`, else its `<label>`, as Playwright's `getByLabel` reads it. ([#3664](https://github.com/e2e-inc/e2e/pull/3664))

- Fix `toHaveAccessibleName()` and `screen.tree()` reading only the visible text of a `<label>` or `<legend>` that has its own `aria-label`, `aria-labelledby`, or `title`. The control or fieldset now takes that label's accessible name, the same name `getByRole()` already matched. ([#3705](https://github.com/e2e-inc/e2e/pull/3705))

- Fix the first `getByRole()`, `getByLabel()`, or other locator read on Chromium taking tens of seconds on a page with thousands of form controls, such as a table with a checkbox and a button on each row. ([#3467](https://github.com/e2e-inc/e2e/pull/3467))

- Fix exact `getByLabel()` missing a field whose `<label>` holds an `<img alt>`, an `aria-hidden` marker, or hidden text, such as `getByLabel('Email *')` for `Email <span aria-hidden="true">*</span>`. A `<label>` or `aria-labelledby` target now matches by its text content, as Playwright's `getByLabel` reads it, and still by the text it shows. ([#3664](https://github.com/e2e-inc/e2e/pull/3664))

- Fix exact `getByLabel()` missing a field whose label marks a word break with a zero-width space or a soft hyphen (`&shy;`). `getByLabel('Coworker')` now matches `<label>Co&shy;worker</label>`, as the substring form already did. ([#3624](https://github.com/e2e-inc/e2e/pull/3624))

- Fix `getByRole()` and `toHaveAccessibleName()` reading a row or cell name from the content of a `<button>`, `<output>`, or form-associated custom element that a `<label>` names. The control now adds its label text, so `getByRole('row', { name: 'Notifications' })` finds a row whose custom switch is labelled "Notifications". ([#3701](https://github.com/e2e-inc/e2e/pull/3701))

- Fix `getByRole()` and the `role=` selector on Chromium naming a row or other content-named element by the `alt` of an `<input type="image">` inside it when that input has a `<label>`. `getByRole('row', { name: 'Invoice Download' })` now finds a row whose image button has `alt="PDF"` and is labelled "Download", as Playwright does. ([#3907](https://github.com/e2e-inc/e2e/pull/3907))

- Fix `getByRole()` naming an element whose `aria-labelledby` points to a `<fieldset>`, `<figure>`, or `<table>` from all of its content, field labels and values included. It now reads only the `<legend>`, `<figcaption>`, or `<caption>`, as Playwright does, so `<button aria-labelledby="edit address">` is `Edit Home address`. ([#3805](https://github.com/e2e-inc/e2e/pull/3805))

- Fix `getByRole('banner')` and `getByRole('contentinfo')` on Chromium finding no `<header>` or `<footer>` inside a `<section>` or `<article>` with an explicit non-sectioning role, such as `<section role="tabpanel">`. The header and footer are now page landmarks there, as in Playwright and Chrome, and `screen.tree()` reports them the same way. ([#4015](https://github.com/e2e-inc/e2e/pull/4015))

- Fix `screen.tree()` listing the fallback text of a `<canvas>`, `<video>`, or `<audio>`, such as "Your browser does not support the video tag.", which the browser never paints. ([#4591](https://github.com/e2e-inc/e2e/pull/4591))

- Fix `screen.tree()` showing an empty page when a modal `<dialog>` is open inside an `inert` ancestor. The dialog and its controls now appear, as the browser keeps them interactive. ([#3470](https://github.com/e2e-inc/e2e/pull/3470))

- Fix `getByRole()` and `screen.tree()` dropping the accessible name of an element that the page moves into a same-origin iframe after a read, as a portal does. `getByRole('button', { name })` missed such a button, so `toHaveCount(0)` passed while it was on screen. ([#4595](https://github.com/e2e-inc/e2e/pull/4595))

- Fix `toHaveAccessibleName` reading an empty name when the page defines its own `checkVisibility()` method on the element and it returns `false`, such as on a custom switch. The name read now uses the browser's own visibility check, as Playwright does. ([#4023](https://github.com/e2e-inc/e2e/pull/4023))

- Fix `inputValue()`, `toHaveValue`, `isChecked()`, and `toBeChecked` reading a `value` or `checked` accessor that the page defines on the element, such as the unmasked digits an input-mask library returns. They now read the value the field shows and its native checked state, as Playwright does. ([#3832](https://github.com/e2e-inc/e2e/pull/3832))

- Fix a native `<option>` with a `label` attribute being named by its text, so `getByRole('option', 'Compact layout')` and `screen.tree()` now name `<option label="Compact layout">Compact</option>` by its label, as Chromium and Playwright do. ([#3576](https://github.com/e2e-inc/e2e/pull/3576))

- Fix `toHaveAccessibleName()` and `getByRole()` repeating the text of a `<label>` nested inside another label of the same control, such as a toggle component inside a settings row label ("Notifications On On"). The control is now named "Notifications On", as in Playwright and Chrome's accessibility tree. ([#4131](https://github.com/e2e-inc/e2e/pull/4131))

- Fix `getByRole()` and `toHaveAccessibleName()`, and raw `role=...[name=...]` selectors on Chromium, dropping the text of a nested element that lists itself in its own `aria-labelledby`. A menu item that holds `<a id="action" aria-labelledby="action file">Download</a>` is now named "Download Report", not "Report", as in Playwright. ([#3922](https://github.com/e2e-inc/e2e/pull/3922))

- Fix `getByRole()` and `toHaveAccessibleName()` naming a cell, row, or button that holds a nested table with a `<caption>` from the nested table's cells. The nested table now adds only its caption, so `getByRole('cell', { name: 'Tracking events', exact: true })` finds a cell whose detail table has the caption "Tracking events", as Playwright does. ([#3785](https://github.com/e2e-inc/e2e/pull/3785))

- Fix `getByRole('cell', { name })` and `role=cell[name=...]` on Chromium leaving out the `summary` of a nested table without a `<caption>`. The nested table now adds its summary to the cell name, so a cell that holds `Summary <table summary="Sales by region">` is named "Summary Sales by region", as in Playwright. ([#4081](https://github.com/e2e-inc/e2e/pull/4081))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that holds an open shadow root reading the markup of a `<noscript>` fallback. `<article>Trail pack<bag-icon></bag-icon><noscript><img src="pack.jpg"></noscript></article>` now reads `Trail pack`, as `innerText` does. ([#4139](https://github.com/e2e-inc/e2e/pull/4139))

- Fix `getByRole()` and `screen.tree()` missing the links, buttons, and text an `<object>` shows as fallback when its resource fails to load. An `<object>` that shows its resource still leaves its fallback out. ([#4565](https://github.com/e2e-inc/e2e/pull/4565))

- Fix `getByRole('group', name)` and the `role=group[name="..."]` selector not finding a native `<optgroup>` by its `label` attribute. `getByRole('group', 'Friday').getByRole('option', 'Intro')` now finds the option in `<optgroup label="Friday">`, as Playwright does. ([#3740](https://github.com/e2e-inc/e2e/pull/3740))

- Fix `inputValue()` and `toHaveValue()` reading an `<option>` as its `value` attribute, whether or not it was selected, so a test aimed at an option instead of its `<select>` passed. Both now refuse an option as not a form control, as Playwright does. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix an option in a native `<select>` taking the alt text, `aria-label`, `title`, or SVG title of an icon inside it into its name, though the select does not draw the icon. `<option><img alt="Germany flag"> Deutsch</option>` is now named `Deutsch` by `getByRole()` and `toHaveAccessibleName()`, as in Playwright. ([#4047](https://github.com/e2e-inc/e2e/pull/4047))

- Fix an `<output>` inside a control's `<label>` becoming part of the control's accessible name. In `<label>Budget <input type="range"> <output>100</output></label>`, `getByRole('slider', { name: 'Budget' })` and `locator('role=slider[name="Budget"]')` now find the slider and `toHaveAccessibleName('Budget')` passes, as in Playwright. ([#3840](https://github.com/e2e-inc/e2e/pull/3840))

- Reduce runner startup time, worker memory, and worker IPC overhead by deferring browser driver, cache YAML, model adapter, and unused reporter imports until needed, fast-pathing plain `expect().toEqual()` checks, and trimming redundant worker IPC messages. ([#4363](https://github.com/e2e-inc/e2e/pull/4363))

- Fix `toHaveAccessibleName()` reading an `aria-placeholder`, a `data-placeholder`, or a rich-text editor's `placeholder` as a field's name. Such a field with no label now has the empty name Playwright reads, while a native `<input placeholder>` keeps its placeholder name. The agent's observation still shows the placeholder as its name. ([#4095](https://github.com/e2e-inc/e2e/pull/4095))

- Fix a button or link containing an icon marked `role="presentation"` or `role="none"` taking the icon's `alt` or `title` into its name, so `getByRole('button', { name: 'Close' })` and `locator('role=button[name="Close"]')` now find `<button><img role="presentation" alt="icon">Close</button>`. ([#3468](https://github.com/e2e-inc/e2e/pull/3468))

- Fix a button or link that holds an `<svg role="presentation">` or `<svg role="none">` taking the icon's `<title>` into its name, and any svg's `<desc>` text, so `getByRole('button', 'Bookmark guide')`, `toHaveAccessibleName()`, and `screen.tree()` now read `<button><svg role="presentation"><title>Star icon</title></svg>Bookmark guide</button>` as Chromium does. ([#3621](https://github.com/e2e-inc/e2e/pull/3621))

- Fix `pressSequentially()` typing at the start of a prefilled text field, textarea, or contenteditable element, or replacing its whole value on WebKit. On the web, `focus()` and `pressSequentially()` now put the caret at the end of a field that did not have focus, so the typed text is appended. ([#4546](https://github.com/e2e-inc/e2e/pull/4546))

- Fix `toHaveAccessibleName()` reading the `title` of a `<time>`, `<strong>`, `<code>`, `<mark>`, `role="generic"`, or other element whose role prohibits a name as its name. It now reads the empty name Playwright reads. The agent's observation still shows the title. ([#4097](https://github.com/e2e-inc/e2e/pull/4097))

- Fix `screen.tree()` leaving out an empty element whose only visible content comes from `::before` or `::after`, such as a close button drawn with `content: "×"` or an icon-font glyph. It is now listed as a `box` like an empty element with a background or border. ([#4599](https://github.com/e2e-inc/e2e/pull/4599))

- Fix `screen.waitForURL` and browser routes missing URLs when a query or fragment glob follows a dot segment or a literal host. For example, `/api/archive/..?page=*` now matches `/api/?page=2`. ([#3315](https://github.com/e2e-inc/e2e/pull/3315))

- Speed up `getByText()` and `filter({ hasText })` on large web pages. ([#4226](https://github.com/e2e-inc/e2e/pull/4226))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix `getByRole()` with `name` and raw `role=...[name=...]` selectors on Chromium keeping the text of a `visibility: collapse` descendant in the accessible name, so a menu item with a collapsed shortcut hint was named `Save Ctrl+S` instead of `Save`. Such text is now left out, as Playwright and Chromium's accessibility tree do. As in Playwright, an `<option>` inside a `<select>` keeps its name at any `visibility`, and raw `role=` names keep the text of a `display: contents` element, as `getByRole()` already did. ([#3878](https://github.com/e2e-inc/e2e/pull/3878))

- Fix `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` firing `animationend` on an endless CSS animation, so a page that reacts to `animationend` changed state only because of the screenshot. The page now gets `animationcancel` and then `animationstart`, as with Playwright's `animations: 'disabled'`. ([#4547](https://github.com/e2e-inc/e2e/pull/4547))

- Fix endless CSS animations on Chromium ignoring `animation-play-state` after any screenshot, so a ticker's Pause button or hover-to-pause stopped working. After `screen.screenshot()`, `locator.screenshot()`, `toHaveScreenshot()`, or an agent observation, the animation now goes on from where it was. ([#3671](https://github.com/e2e-inc/e2e/pull/3671))

- Fix `toHaveScreenshot()` on Chromium and Electron drawing an endless CSS animation that fills backwards, or has a negative delay, at a frame of the animation. A blinking badge or a bouncing loader is now drawn without the animation, as in Playwright, so a change to it fails the comparison. ([#4122](https://github.com/e2e-inc/e2e/pull/4122))

- Fix screenshots on Chromium and Electron picking up the app's own popover styles, such as a `::backdrop` rule that dimmed the image with no popover open. ([#3441](https://github.com/e2e-inc/e2e/pull/3441))

- Fix screenshots on Chromium and Electron leaving a paused CSS animation at its current frame, so a scroll-reveal section below the fold was stored invisible in a `toHaveScreenshot()` baseline. A paused finite animation now jumps to its end for the capture, and a paused endless one is drawn at its start, as a running one is, as in Playwright. ([#3889](https://github.com/e2e-inc/e2e/pull/3889))

- Fix screenshots on Chromium drawing CSS scroll-driven animations (`animation-timeline: scroll()` or `view()`) without their scroll progress. `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` now show a reading-progress bar or a `view()` fade-in as the page shows it. ([#3623](https://github.com/e2e-inc/e2e/pull/3623))

- Fix `screen.tree()` and agent observations dropping the selected option of a `<select>` with more than 60 options when that option comes after the 60th. The selected option is now listed and marked `[selected]`. ([#4594](https://github.com/e2e-inc/e2e/pull/4594))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that holds a `<select>`: on Chromium the option text no longer runs into the text before it when an open shadow root is beside the select, and on Firefox the option text is no longer dropped. `<label>Plan<select><option>Standard</option></select></label>` now reads `Plan Standard` in both browsers. ([#4070](https://github.com/e2e-inc/e2e/pull/4070))

- Fix `getByRole()` on Chromium dropping a control's own text from its name when its `aria-labelledby` lists a `<label>` for it and the control itself. `<label id="org" for="picker">Organization</label><button role="combobox" id="picker" aria-labelledby="org picker">Acme</button>` is now named `Organization Acme`, as Playwright names it. ([#3921](https://github.com/e2e-inc/e2e/pull/3921))

- Fix `getByRole()` on Chromium dropping a control's own value from its name when its `ariaLabelledByElements` lists the control itself. A combobox showing `West` with `ariaLabelledByElements = [regionLabel, combobox]` is now named `Region West`, as Playwright names it. ([#4055](https://github.com/e2e-inc/e2e/pull/4055))

- Fix `screen.tree()` leaving out `selection="..."` for a focused `contenteditable` editor inside a shadow root, such as a web component's rich text field. ([#3577](https://github.com/e2e-inc/e2e/pull/3577))

- Fix `textContent()`, `toHaveText`, and `toContainText` running the labels on both sides of a `display: block` SVG together when the element contains an open shadow root. `Urgent<svg style="display: block"></svg>High` now reads `Urgent High`, as Playwright's `innerText()` does. ([#4137](https://github.com/e2e-inc/e2e/pull/4137))

- Fix `toBeFocused()` failing on a custom element whose shadow tree holds focus, such as a field that uses `delegatesFocus`. The host now counts as focused, as it matches `:focus` and Playwright's `toBeFocused()` passes on it. ([#3668](https://github.com/e2e-inc/e2e/pull/3668))

- Fix `textContent()`, `toHaveText`, and `toContainText` adding a space where an SVG holds a `visibility="hidden"` `<text>` when the element contains an open shadow root. `JR<svg><text visibility="hidden">Kyoto</text></svg>12` now reads `JR12`, as Playwright's `innerText()` does. ([#4136](https://github.com/e2e-inc/e2e/pull/4136))

- Fix `textContent()`, `toHaveText`, and `toContainText` on Chromium joining MathML tokens when the element holds an open shadow root. `Copay <math><mn>25</mn><mo>+</mo><mn>10</mn></math> USD` now reads `Copay 25 + 10 USD`, as Playwright's `innerText()` does. ([#4141](https://github.com/e2e-inc/e2e/pull/4141))

- Fix `textContent()`, `toHaveText`, and `toContainText` reading the branches of an SVG `<switch>` that the browser does not render when the element contains an open shadow root. A `<switch>` with a French and an English `<text>` now reads only the English one in an English browser, as Playwright's `innerText()` does. ([#4143](https://github.com/e2e-inc/e2e/pull/4143))

- Fix `getByText()` on Chromium matching a shadow host whose shadow root holds the text split across its children or as bare text. `getByText('USD 42.00')` no longer matches `<x-price>` whose shadow root is `<span>USD </span><b>42.00</b>`, as in Playwright. ([#3742](https://github.com/e2e-inc/e2e/pull/3742))

- Fix `screen.tree()` leaving out text that sits directly in a shadow root, such as `attachShadow({ mode: 'open' }).innerHTML = 'Order confirmed'`, and light text slotted into a block wrapper of a web component, such as `<div><slot></slot></div>`. ([#4577](https://github.com/e2e-inc/e2e/pull/4577))

- Fix `toHaveText`, `toContainText`, and `textContent()` dropping a space or line break that an open shadow root draws between two runs of text, so `<p>Shared by<note-separator></note-separator><span>Mina</span></p>` with a root holding `' '` now reads `Shared by Mina`. ([#3588](https://github.com/e2e-inc/e2e/pull/3588))

- Fix `toHaveText`, `toContainText`, and `textContent()` missing text an open shadow root renders, which `filter({ hasText })` already matched. ([#3400](https://github.com/e2e-inc/e2e/pull/3400))
  
  A host such as `<cart-total>` now reads `Total: $5.00` instead of an empty string, so `not.toContainText` on it no longer passes by accident. Text in a closed shadow root stays unread, as in Playwright.

- Fix the first locator read or observation on Chromium taking seconds, or timing out, on a page with thousands of `content-visibility: auto` rows or closed `<details>` elements. `getByRole('button').count()` on 8,000 such rows drops from about 13 s to 0.3 s, so a `tap()` on the last row no longer times out. ([#3641](https://github.com/e2e-inc/e2e/pull/3641))

- Fix `toBeDisabled`, `getByRole({ disabled })`, actions, and `screen.tree()` reading `aria-disabled` through a component's light DOM instead of its slots. A control slotted into a shadow `<div aria-disabled="true"><slot>` is now disabled, and one slotted under `aria-disabled="false"` is enabled, as in Chromium's and WebKit's accessibility tree. ([#4661](https://github.com/e2e-inc/e2e/pull/4661))

- Fix `inputValue()`, `isChecked()`, `isEnabled()`, `isDisabled()`, `toHaveValue()`, `toBeChecked()`, `toBeEnabled()`, `toBeDisabled()`, and `toBeEditable()` reading a `<label>` itself instead of the control it labels, so a page object could `fill()` or `check()` a field through its label but not verify it. These reads now follow a label to its control and an element inside a button to that button, as actions and Playwright do. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Speed up `getByTestId()`, `getByRole()` and CSS locators on large web and Electron pages. ([#4227](https://github.com/e2e-inc/e2e/pull/4227))

- Fix `toHaveAccessibleName()` reading an empty name for a `<details>` `<summary>`. A summary now takes its name from its content, as in Playwright, and `screen.tree()` shows that name. ([#3706](https://github.com/e2e-inc/e2e/pull/3706))

- Fix `locator.boundingBox()` in Firefox and WebKit returning a box far larger than the shape for some SVG arcs with `vector-effect: non-scaling-stroke`, such as progress rings. ([#4434](https://github.com/e2e-inc/e2e/pull/4434))

- Fix `locator.boundingBox()` on Chromium leaving out the stroke of an SVG shape whose `stroke-width` uses `calc()`, so a `<line>` with `stroke-width="calc(2px + 2%)"` had a height of 0. The box now includes the stroke, as Playwright's does. ([#4102](https://github.com/e2e-inc/e2e/pull/4102))

- Fix `getByRole()` with `name` and `toHaveAccessibleName()` leaving out the `<desc>` text of a hidden SVG that names an element through `aria-labelledby`. `<button aria-labelledby="chart">` with `<svg id="chart" style="display:none"><desc>Sales</desc><text>Up 20%</text></svg>` is now named "Sales Up 20%", as in Playwright and Chrome. ([#4021](https://github.com/e2e-inc/e2e/pull/4021))

- Fix `locator.boundingBox()` on the web for a rotated SVG path with an elliptical arc and `vector-effect: non-scaling-stroke`, which was about 20 pixels off at the top. The box now follows the arc's painted extent, as Playwright's does. ([#4060](https://github.com/e2e-inc/e2e/pull/4060))

- Fix `locator.boundingBox()` on the web for an SVG shape with a percentage `stroke-width` in an `<svg>` that CSS resizes: the stroke was sized from the `width` and `height` attributes, so it came out too thin. The stroke is now sized from the CSS size of the `<svg>`, as in Playwright. ([#4103](https://github.com/e2e-inc/e2e/pull/4103))

- Fix `locator.boundingBox()` on the web leaving out the stroke of an SVG shape, so a horizontal `<line>` with a 12-pixel stroke had a height of 0. The box now includes the stroke, as Playwright's does. ([#3633](https://github.com/e2e-inc/e2e/pull/3633))

- Fix `locator.boundingBox()` on a stroked SVG shape under a CSS perspective transform, which dropped the perspective and reported a smaller box in the wrong place. The box now follows the projected shape, as Playwright's does. ([#4104](https://github.com/e2e-inc/e2e/pull/4104))

- Fix `textContent()`, `toHaveText`, and `toContainText` ignoring CSS `text-transform` on SVG `<text>` when the element read also holds an open shadow root, so a chart label styled `uppercase` reads `MON`, as it is drawn, instead of `Mon`. ([#3632](https://github.com/e2e-inc/e2e/pull/3632))

- Fix `getByRole()` and `role=` selectors on Chromium naming an SVG by the text of its child `<title>` when that `<title>` has an `aria-label`. The SVG now takes the `aria-label` as its name, as Playwright does. ([#4077](https://github.com/e2e-inc/e2e/pull/4077))

- Fix `textContent()`, `toHaveText`, and `toContainText` adding the text of an SVG `<title>` or `<desc>` inside `<text>` when the element also holds an open shadow root. `<svg><text><title>Seat</title>19C</text></svg>` now reads `19C`, as `innerText` does. ([#4073](https://github.com/e2e-inc/e2e/pull/4073))

- Fix `swipe()` and `scrollUntilVisible()` on a list taller than the short scroll pane it sits in, which first jumped the pane to its end. Swipes and taps now aim at the part of the element its scroll pane shows. ([#4610](https://github.com/e2e-inc/e2e/pull/4610))

- Fix state reads and actions on a `<label role="switch">` that wraps a checkbox stopping at the label. `isEnabled()`, `isChecked()`, `toBeDisabled()`, `click()`, and `check()` now follow the label to its checkbox, as Playwright does, so `click()` on a switch label whose checkbox is disabled waits for the checkbox to become enabled instead of passing without checking anything. ([#4125](https://github.com/e2e-inc/e2e/pull/4125))

- Fix `isEnabled()`, `isChecked()`, `toBeEnabled()`, `toBeChecked()`, `check()`, and `uncheck()` on text inside a non-button `role="switch"` element acting on the switch. They now act on the text itself, as Playwright does, so `toBeEnabled()` passes on the label text of an `aria-disabled` switch and `check()` on that text fails with "Not a checkbox or radio button". ([#3919](https://github.com/e2e-inc/e2e/pull/3919))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root adding a space after a `display: table-cell` or `table-row` child. `<span style="display: table-cell">$1800</span>/mo` now reads `$1800/mo`, and cells and rows are separated as `innerText` separates them. ([#4148](https://github.com/e2e-inc/e2e/pull/4148))

- Fix `getByRole('table', { name })`, `role=table[name=...]`, and `toHaveAccessibleName()` so a `<table>` with an empty `<caption>` has an empty name, not the name from its `title` attribute, as in Playwright. ([#4082](https://github.com/e2e-inc/e2e/pull/4082))

- Fix `getByRole('table', { name })` and `role=table[name=...]` on Chromium so a `<table>` without a `<caption>` takes its name from its `summary` attribute, as in Playwright. ([#3902](https://github.com/e2e-inc/e2e/pull/3902))

- Fix `getByText()` with a regex on Chromium dropping an element when only a deeper descendant matches. `getByText(/^Error/)` now finds both `<div>Error: <span>failed with <code>Error 500</code></span></div>` and the `<code>`, as in Playwright, because only a match in a direct child or in the element's shadow root leaves the element out. ([#3912](https://github.com/e2e-inc/e2e/pull/3912))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `-webkit-text-security` that also holds an open shadow root reading the real text. `<member-id style="-webkit-text-security: disc">AB123456</member-id>` now reads the masking dots, as `innerText` does. ([#4144](https://github.com/e2e-inc/e2e/pull/4144))

- Fix `screen.tree()` showing the original text of a `<textarea>` after it was edited or cleared. A textarea now shows only its current `value`. ([#4585](https://github.com/e2e-inc/e2e/pull/4585))

- Fix touch `dragTo()` on Chromium with `touchscreen: true` failing with `ACTION_FAILED` when the drop target is outside the viewport. It now scrolls so that the source and the drop target are both on screen before the touch, as mouse `dragTo()` does. ([#4582](https://github.com/e2e-inc/e2e/pull/4582))

- Fix `screen.tree()` dropping an element that holds its items through `aria-owns`, such as a `role="tree"` whose items a virtualized list renders elsewhere, and listing those items at the document root. The tree now lists each owned element under its owner when the owner comes first in the page and leaves it in place otherwise, as Playwright's `ariaSnapshot()` does. ([#3617](https://github.com/e2e-inc/e2e/pull/3617))

- Fix `screen.tree()` naming a labelled submit, reset, or button `<input>` by its `<label>`. The tree now shows the name that `getByRole()` matches: the input's `value`, its `Submit` or `Reset` default, or its `title`. ([#4602](https://github.com/e2e-inc/e2e/pull/4602))

- Fix `screen.tree()` leaving out everything inside an inline `<svg>`. The tree now lists the controls, links and text an SVG draws (a map pin with `role="button"`, a chart label) under the SVG's image, where `getByRole()` already found them. ([#3581](https://github.com/e2e-inc/e2e/pull/3581))

- Fix `screen.tree()` leaving out MathML formulas, such as the `x = 42` in `<math><mi>x</mi><mo>=</mo><mn>42</mn></math>` or the hidden MathML copy of a KaTeX formula. The tree now lists each formula as one node with its text, which `toHaveText()` and `getByText()` already read. ([#4600](https://github.com/e2e-inc/e2e/pull/4600))

- Fix `screen.tree()` listing a web component's slotted content beside its shadow root instead of where the slot renders it. A dialog drawn in a shadow root now holds the body and buttons slotted into it, as Chromium's accessibility tree and Playwright's `ariaSnapshot()` show them, and a light child no slot takes is left out. ([#3630](https://github.com/e2e-inc/e2e/pull/3630))

- Fix `screen.tree()` showing the characters that `-webkit-text-security` masks on screen. Text and names now read mask characters in their place, as Chromium's accessibility tree does, so `getByRole(..., { name })` matches masked content by its masks (for example `'••••'`), not by its hidden characters. ([#4583](https://github.com/e2e-inc/e2e/pull/4583))

- Fix `toHaveAccessibleName()` reading the text of a `status`, `alert`, or list item with no label as its name. An `<output>` that says `Changes saved.` now has the empty name Playwright reads, as `getByRole('status', { name: '' })` already found. The agent's observation still shows these by their text. ([#3739](https://github.com/e2e-inc/e2e/pull/3739))

- Fix `getByRole()` adding text that does not render to an accessible name in Chromium and Electron. Text inside a `content-visibility: hidden` element or the body of a closed `<details>` no longer joins a name, so a button reads `Appointments` and not `Appointments Loading` while its hidden loader is mounted, as in Playwright. The agent's observation shows these shorter names too. ([#3804](https://github.com/e2e-inc/e2e/pull/3804))

- Fix `route`, `screen.waitForURL`, and the other URL glob matchers missing a URL when a wildcard host spells out the default port. For example, `http://*.test:80/**` now matches `http://app.test/home`. ([#3499](https://github.com/e2e-inc/e2e/pull/3499))

- Fix `screen.waitForURL`, `context.route`, `waitForResponse`, and `waitForRequest` missing URLs on Chromium when a glob or an exact URL string has a `|` in its path. Chromium reports that `|` as `%7C`, and a `|` written as itself now matches both spellings. ([#4480](https://github.com/e2e-inc/e2e/pull/4480))

- Fix `frameLocator` chains reporting a visible box for an element that an outer iframe clips. Every frame around the element now clips its box, so locators and agent observations agree on what is visible. ([#3179](https://github.com/e2e-inc/e2e/pull/3179))

- Fix screen queries and `screen.tree()` on WebKit missing elements in a closed shadow root that a page attaches after `document.open()`, or that a `window.open()` popup attaches. ([#4625](https://github.com/e2e-inc/e2e/pull/4625))

- Fix `fill()` and `clear()` on a `contenteditable` element inside a shadow root in WebKit. The text stayed the same, and the action still succeeded. ([#4612](https://github.com/e2e-inc/e2e/pull/4612))

- Fix `tap()`, `click()`, and other pointer actions on an element inside a CSS-zoomed iframe in WebKit. They failed with `ACTION_FAILED` on an element nothing covered, and pressed an overlay that covered the element. The check now looks at the point the pointer lands on. ([#4630](https://github.com/e2e-inc/e2e/pull/4630))

- Fix `getByLabel()` and `getByRole()` with a `name` missing elements on a page served as `application/xhtml+xml` when a label wraps a `<select>` or `<textarea>`, or a name contains a `<br>`. They now match as on an HTML page. ([#4586](https://github.com/e2e-inc/e2e/pull/4586))

- Fix `isVisible()`, `toBeVisible()`, and `{ visible: true }` reading a checkbox or radio with no size as visible when a visible label wraps it (as in Element Plus). It now reads hidden, as Playwright reads it. `getByRole()` still finds it, `check()` still clicks it through its label, and the agent still sees it. ([#3743](https://github.com/e2e-inc/e2e/pull/3743))

- Fix `getByRole()` and `toHaveAccessibleName()` adding `aria-hidden` text to a name when the `aria-labelledby` target or `<label>` sits in a zero-size box. A shown label such as an absolutely positioned menu anchor with `width: 0; height: 0` now gives "Permissions", not "Permissions ⚙", as in Playwright. ([#3703](https://github.com/e2e-inc/e2e/pull/3703))
