//! `@e2e-dev/desktop`'s native driver: accessibility, input, launch, and
//! capture, called from the engine's JavaScript through NAPI-RS. macOS is
//! driven through its accessibility API (the modules at the crate root), and
//! Windows through UI Automation (`win`); both answer the same calls in the
//! same shapes. Every call that talks to another process runs on a blocking
//! thread and resolves with an envelope (`{ ok, data }` or `{ ok, error }`),
//! never a rejection, so the engine maps each failure onto its error
//! contract.

#![cfg(any(target_os = "macos", windows))]

#[cfg(target_os = "macos")]
mod actions;
#[cfg(target_os = "macos")]
mod ax;
#[cfg(target_os = "macos")]
mod clipboard;
mod failure;
#[cfg(target_os = "macos")]
mod input;
#[cfg(target_os = "macos")]
mod launch;
#[cfg(target_os = "macos")]
mod layout;
#[cfg(target_os = "macos")]
mod menu;
mod mouse;
mod refs;
mod roles;
mod runs;
#[cfg(target_os = "macos")]
mod snapshot;
#[cfg(target_os = "macos")]
mod status_items;
#[cfg(target_os = "macos")]
mod system;
#[cfg(target_os = "macos")]
mod windows;

#[cfg(target_os = "macos")]
mod process;

#[cfg(windows)]
mod win;

#[cfg(target_os = "macos")]
use crate::windows as window_list;
#[cfg(windows)]
use win::{actions, input, launch, process, snapshot, system, window_list};

use actions::Sheet;
use failure::{Failure, Outcome, codes, envelope};
use napi::bindgen_prelude::spawn_blocking;
use napi_derive::napi;
use serde_json::Value;
use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::sync::Once;
use std::time::{Duration, Instant};

/// How long one request to another app may take before it gives up, in seconds.
#[cfg(target_os = "macos")]
const MESSAGING_TIMEOUT_SECONDS: f32 = 1.0;

#[cfg(target_os = "macos")]
fn init() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| ax::set_global_timeout(MESSAGING_TIMEOUT_SECONDS));
}

#[cfg(windows)]
fn init() {}

fn deadline(timeout_ms: f64) -> Instant {
    Instant::now() + Duration::from_millis(timeout_ms.max(0.0) as u64)
}

/// Runs `work` on a blocking thread and answers its envelope. On macOS the work runs in an autorelease pool: a blocking
/// thread has none, and the AppKit and Foundation calls a launch makes would otherwise leak what they autorelease for as
/// long as the worker lives. On Windows the thread joins COM's multithreaded apartment, which UI Automation needs.
async fn blocking(work: impl FnOnce() -> Outcome<Value> + Send + 'static) -> Value {
    init();
    #[cfg(target_os = "macos")]
    let run = move || objc2::rc::autoreleasepool(|_| work());
    #[cfg(windows)]
    let run = move || {
        win::prepare_thread();
        work()
    };
    match spawn_blocking(run).await {
        Ok(outcome) => envelope(outcome),
        Err(error) => envelope(Err(Failure::unconfirmed(codes::INTERNAL, format!("the native call failed: {error}")))),
    }
}

fn data<T: serde::Serialize>(value: T) -> Outcome<Value> {
    serde_json::to_value(value).map_err(|error| Failure::refused(codes::INTERNAL, error.to_string()))
}

#[napi(object)]
pub struct Status {
    pub accessibility: bool,
    pub screen_recording: bool,
}

/// The permissions this process holds. The driver's version is the version of the package it ships in, which the
/// loader reads; the crate itself is never versioned.
#[napi]
pub fn status() -> Status {
    init();
    #[cfg(target_os = "macos")]
    return Status { accessibility: ax::trusted(), screen_recording: system::screen_recording() };
    // UI Automation and window capture need no permission on Windows.
    #[cfg(windows)]
    return Status { accessibility: true, screen_recording: true };
}

/// Whether the screen is locked; `null` when that cannot be told.
#[napi]
pub fn screen_locked() -> Option<bool> {
    system::screen_locked()
}

/// When a process started, in microseconds since the epoch; `null` when it is not running.
#[napi]
pub fn process_started(pid: i32) -> Option<f64> {
    process::started(pid).map(|micros| micros as f64)
}

/// Every process the worker may signal that carries the launch `token`, and their descendants; `null` when the processes cannot be listed. It reads
/// every process, which takes tens of milliseconds, so it runs on a blocking thread, off the JavaScript thread.
#[napi]
pub async fn processes_carrying(token: String) -> Option<Vec<i32>> {
    spawn_blocking(move || process::carrying(&token)).await.ok().flatten()
}

/// Whether the app shows in the Dock; `null` when no app runs as `pid`. An app that does not, such as a menu bar app,
/// may run with no window at all.
#[napi]
pub fn in_dock(pid: i32) -> Option<bool> {
    #[cfg(target_os = "macos")]
    return objc2::rc::autoreleasepool(|_| launch::in_dock(pid));
    // Windows has no Dock, and no app there is read by anything but its windows.
    #[cfg(windows)]
    return process::started(pid).map(|_| true);
}

/// Drops the refs of a process that quit.
#[napi]
pub fn forget_process(pid: i32) {
    refs::forget_process(pid);
    #[cfg(target_os = "macos")]
    windows::forget_process(pid);
}

#[napi(object)]
pub struct LaunchOptions {
    pub path: Option<String>,
    pub bundle_id: Option<String>,
    pub arguments: Vec<String>,
    /// The whole environment the app is started with, beside launchd's own.
    pub environment: HashMap<String, String>,
    /// Marks the process the launch starts, as `E2E_DESKTOP_LAUNCH`.
    pub token: String,
    pub activate: bool,
    pub timeout_ms: f64,
    /// How long the search for the launched process may take once `open` has exited.
    pub claim_ms: f64,
    /// Names the launch, so `cancelInput` can stop it before it starts the app.
    pub input_id: Option<u32>,
}

/// Starts a new instance of an app.
#[napi(ts_return_type = "Promise<Envelope<Launched>>")]
pub async fn launch(options: LaunchOptions) -> Value {
    // The budget counts from the call, not from when a blocking thread picks the work up.
    let asked = Instant::now();
    blocking(move || {
        let mut environment: Vec<(String, String)> = options.environment.into_iter().collect();
        environment.sort();
        let request = launch::LaunchRequest {
            path: options.path,
            bundle_id: options.bundle_id,
            arguments: options.arguments,
            environment,
            token: options.token,
            activate: options.activate,
            timeout: Duration::from_millis(options.timeout_ms.max(0.0) as u64),
            claim: Duration::from_millis(options.claim_ms.max(0.0) as u64),
            asked,
            input_id: options.input_id,
        };
        data(launch::launch(request)?)
    })
    .await
}

#[napi(object)]
pub struct RunningOptions {
    pub path: Option<String>,
    pub bundle_id: Option<String>,
}

/// The copies of an app that run now, for a session that attaches to one rather than launching its own.
#[napi(ts_return_type = "Promise<Envelope<readonly RunningCopy[]>>")]
pub async fn running_copies(options: RunningOptions) -> Value {
    blocking(move || data(launch::running(options.path.as_deref(), options.bundle_id.as_deref())?)).await
}

/// Sends a running app that shows no window the reopen event, as a click on its Dock icon does, without bringing it
/// forward, and waits a moment for the window it opens. `started` is when the attached copy started (microseconds since
/// the epoch): a later process given the same id is refused. `inputId` names the call, so `cancelInput` stops it before
/// the event goes.
#[napi(ts_return_type = "Promise<Envelope<Reopened>>")]
pub async fn reopen(pid: i32, started: Option<f64>, input_id: Option<u32>, timeout_ms: f64) -> Value {
    let deadline = deadline(timeout_ms);
    blocking(move || data(launch::reopen(pid, started.map(|started| started as u64), input_id, deadline)?)).await
}

/// The windows of a process.
#[napi(ts_return_type = "Promise<Envelope<readonly RawWindow[]>>")]
pub async fn list_windows(pid: i32) -> Value {
    blocking(move || data(window_list::list(pid)?)).await
}

#[napi(object)]
pub struct SnapshotOptions {
    pub pid: i32,
    pub window_id: String,
    pub max_depth: u32,
    pub interactive: bool,
    /// Read the items of a long list that are out of view too, after the rest of the window, as far as the node budget
    /// and the deadline go; without it they are left out and counted (`elided`). The Windows backend reads every item
    /// it reaches in order, either way.
    pub offscreen_items: bool,
    pub timeout_ms: f64,
}

fn window_id(id: &str) -> Outcome<u32> {
    id.parse::<u32>().map_err(|_| Failure::refused(codes::WINDOW_NOT_FOUND, format!("\"{id}\" is not a window id")))
}

#[cfg(target_os = "macos")]
fn request(pid: i32, max_depth: u32, interactive: bool, offscreen_items: bool, deadline: Instant) -> snapshot::Request {
    snapshot::Request { pid, max_depth: max_depth as usize, interactive, offscreen_items, deadline }
}

/// One window's accessibility tree.
#[napi(ts_return_type = "Promise<Envelope<RawSnapshot>>")]
pub async fn snapshot(options: SnapshotOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let window = window_id(&options.window_id)?;
        #[cfg(target_os = "macos")]
        let read = snapshot::snapshot(request(options.pid, options.max_depth, options.interactive, options.offscreen_items, deadline), window);
        #[cfg(windows)]
        let read = snapshot::snapshot(snapshot::Request {
            pid: options.pid,
            window,
            max_depth: options.max_depth as usize,
            interactive: options.interactive,
            deadline,
        });
        data(read?)
    })
    .await
}

#[napi(object)]
pub struct StatusItemsOptions {
    pub pid: i32,
    pub max_depth: u32,
    pub interactive: bool,
    /// Read the items of a long list in an open menu or popover that are out of view too, as `SnapshotOptions` does
    /// for a window; without it they are left out and counted (`elided`).
    pub offscreen_items: bool,
    pub timeout_ms: f64,
}

/// The app's status items in the menu bar, as a snapshot of their own: an `application` holding a `menubar` of one
/// node per item, with its open menu or the popover it shows. `null` when the app shows none, as every app on Windows
/// does: its notification area icons are not read.
#[napi(ts_return_type = "Promise<Envelope<RawSnapshot | null>>")]
pub async fn status_items(options: StatusItemsOptions) -> Value {
    #[cfg(target_os = "macos")]
    {
        let deadline = deadline(options.timeout_ms);
        blocking(move || data(status_items::snapshot(request(options.pid, options.max_depth, options.interactive, options.offscreen_items, deadline))?)).await
    }
    #[cfg(windows)]
    {
        let _ = options;
        envelope(Ok(Value::Null))
    }
}

#[napi(object)]
pub struct ActOptions {
    /// The ref a snapshot handed out.
    pub r#ref: String,
    /// `click`, `doubleClick`, `rightClick`, `focus`, `clear`, `check`, `uncheck`, `scrollTo`, `hover`, `setValue`, `selectAll`, `select`, `scroll`, or `type`.
    pub action: String,
    pub value: Option<String>,
    pub direction: Option<String>,
    pub pages: Option<f64>,
    pub physical: Option<bool>,
    /// Names this action's run, so `cancelInput` can stop it before it sends input.
    pub input_id: Option<u32>,
    pub timeout_ms: f64,
}

/// One action on the element a ref names.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn act(options: ActOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let text = || options.value.clone().ok_or_else(|| Failure::refused(codes::INVALID_ARGS, format!("{} needs a value", options.action)));
        let action = match options.action.as_str() {
            "click" => actions::Action::Click,
            "doubleClick" => actions::Action::DoubleClick,
            "rightClick" => actions::Action::RightClick,
            "focus" => actions::Action::Focus,
            "clear" => actions::Action::Clear,
            "check" => actions::Action::Check(true),
            "uncheck" => actions::Action::Check(false),
            "scrollTo" => actions::Action::ScrollTo,
            "hover" => actions::Action::Hover,
            "setValue" => actions::Action::SetValue(text()?),
            "selectAll" => actions::Action::SelectAll,
            "select" => actions::Action::Select(text()?),
            "scroll" => actions::Action::Scroll { direction: options.direction.clone().unwrap_or_else(|| "down".into()), pages: options.pages.unwrap_or(0.5) },
            "type" => actions::Action::Type { text: text()?, physical: options.physical.unwrap_or(false) },
            other => return Err(Failure::refused(codes::INVALID_ARGS, format!("no action \"{other}\""))),
        };
        actions::act(&options.r#ref, action, options.input_id, deadline)?;
        Ok(serde_json::json!({}))
    })
    .await
}

/// A fresh id for one call's input (`act`, `typeText`, `press`, `pointer`, `mouseMove`, `mouseDown`, `mouseUp`, `launch`, `reopen`, `focusWindow`, `closeWindow`), unique in the process: every Node worker
/// thread shares the addon, and with it the ids `cancelInput` reaches.
#[napi]
pub fn input_id() -> u32 {
    runs::next_input_id()
}

/// Stops the call (`act`, `typeText`, `press`, `pointer`, `mouseMove`, `mouseDown`, `mouseUp`, `launch`, `reopen`, `focusWindow`, `closeWindow`) that was given `inputId`: it sends no input from then on, though what it sent stays sent.
#[napi]
pub fn cancel_input(input_id: u32) {
    runs::cancel_input(input_id);
}

#[napi(object)]
pub struct TypeTextOptions {
    pub pid: i32,
    pub window_id: String,
    pub text: String,
    pub physical: bool,
    /// Names this typing run, so `cancelInput` can stop it before it sends more keys.
    pub input_id: Option<u32>,
    pub timeout_ms: f64,
}

/// Types text as keystrokes into a window of `pid`, without naming a focused control.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn type_text(options: TypeTextOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let window = window_id(&options.window_id)?;
        actions::type_window(options.pid, window, &options.text, options.physical, options.input_id, deadline)?;
        Ok(serde_json::json!({}))
    })
    .await
}

#[napi(object)]
pub struct PressOptions {
    pub pid: i32,
    pub window_id: String,
    /// A combo such as `cmd+a` or `return`.
    pub combo: String,
    pub physical: bool,
    /// A ref whose element must still hold the app's focus when the key goes: a locator's control.
    pub focused_ref: Option<String>,
    /// Whether Select All, Copy, Cut, and Paste into an app in the background are done on its focused text through
    /// accessibility, without physical input on macOS. The press then answers the text a Copy or Cut took as `copied`,
    /// which the caller keeps for a later `paste`. Off unless set: a caller that keeps no copied text gets the key.
    pub background_edits: Option<bool>,
    /// The text a Paste into an app in the background inserts: what the session copied last. The system clipboard is never read.
    pub paste: Option<String>,
    /// Names this press, so `cancelInput` can stop it before it sends the key.
    pub input_id: Option<u32>,
    /// Names the session pressing, an id from `inputId`: before a Copy or Cut the general pasteboard is saved, and
    /// `releaseClipboard` with the same id puts it back. macOS only; the Windows backend keeps no clipboard.
    pub clipboard_holder: Option<u32>,
    pub timeout_ms: f64,
}

/// Checks that a key combo can be pressed on this computer's keyboard layout, the way `press` reads it, and sends nothing: a
/// caller that moves focus first can refuse a combo the layout cannot type before anything changed.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn check_combo(combo: String) -> Value {
    blocking(move || {
        input::check_combo(&combo)?;
        Ok(serde_json::json!({}))
    })
    .await
}

/// Presses a key combo into a window. A Copy or Cut done in an app in the background answers the text it took as
/// `copied`, which is never put on the system clipboard.
#[napi(ts_return_type = "Promise<Envelope<Pressed>>")]
pub async fn press(options: PressOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let window = window_id(&options.window_id)?;
        #[cfg(target_os = "macos")]
        let copied = {
            let edits = match options.background_edits {
                Some(true) => actions::BackgroundEdits::On { paste: options.paste.as_deref() },
                _ => actions::BackgroundEdits::Off,
            };
            let send = |before_send: &mut dyn FnMut() -> Outcome<()>| {
                actions::press(
                    options.pid,
                    window,
                    &options.combo,
                    options.physical,
                    options.focused_ref.as_deref(),
                    edits,
                    options.input_id,
                    deadline,
                    before_send,
                )
            };
            match options.clipboard_holder.filter(|_| input::parse_combo(&options.combo).is_ok_and(|combo| combo.writes_clipboard())) {
                Some(holder) => clipboard::around_press(holder, deadline, send)?,
                None => send(&mut || Ok(()))?,
            }
        };
        #[cfg(windows)]
        let copied = actions::press(
            options.pid,
            window,
            &options.combo,
            options.physical,
            options.focused_ref.as_deref(),
            options.paste.as_deref(),
            options.input_id,
            deadline,
        )?;
        Ok(match copied {
            Some(copied) => serde_json::json!({ "copied": copied }),
            None => serde_json::json!({}),
        })
    })
    .await
}

/// Ends the hold of `holder` (a `clipboardHolder` given to `press`) on the clipboard. Once no session holds it, the
/// clipboard saved before the first Copy or Cut goes back, unless something other than a session's key wrote it since.
/// Answers whether it went back. Never reports what the clipboard holds. The Windows backend keeps none.
#[napi(ts_return_type = "Promise<Envelope<{ readonly restored: boolean }>>")]
pub async fn release_clipboard(holder: u32) -> Value {
    blocking(move || {
        #[cfg(target_os = "macos")]
        let restored = clipboard::release(holder)? == clipboard::Released::Restored;
        #[cfg(windows)]
        let restored = {
            let _ = holder;
            false
        };
        Ok(serde_json::json!({ "restored": restored }))
    })
    .await
}

/// Brings a window and its app forward. `inputId` names it, so `cancelInput` stops it before it changes the focus.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn focus_window(pid: i32, window_id_text: String, input_id: Option<u32>, timeout_ms: Option<f64>) -> Value {
    let deadline = deadline(timeout_ms.unwrap_or(60_000.0));
    blocking(move || {
        actions::focus_window(pid, window_id(&window_id_text)?, input_id, deadline)?;
        Ok(serde_json::json!({}))
    })
    .await
}

/// Closes a window as its close button does. `inputId` names it, so `cancelInput` stops it before the button is pressed.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn close_window(pid: i32, window_id_text: String, input_id: Option<u32>, timeout_ms: Option<f64>) -> Value {
    let deadline = deadline(timeout_ms.unwrap_or(60_000.0));
    blocking(move || {
        actions::close_window(pid, window_id(&window_id_text)?, input_id, deadline)?;
        Ok(serde_json::json!({}))
    })
    .await
}

/// The window a point was taken in, which must still take the click when it goes.
#[napi(object)]
pub struct PointerTarget {
    pub pid: i32,
    pub window_id: String,
    /// Whether a sheet on the window held its focus when the point was taken.
    pub sheet: bool,
    /// That sheet's key, as `listWindows` gave it (`sheet_id`): another sheet in its place, or one with no key, does not
    /// take the click.
    pub sheet_id: Option<String>,
    /// The point is on a node with no ref, which takes no click of its own: no control may be under it when it goes.
    pub content: Option<bool>,
}

/// Converts an optional NAPI `PointerTarget` into the internal `actions::PointTarget`.
fn parse_pointer_target(target: Option<PointerTarget>) -> Outcome<Option<actions::PointTarget>> {
    match target {
        Some(target) => {
            let sheet = match (target.sheet, target.sheet_id) {
                (false, _) => Sheet::None,
                (true, Some(key)) => Sheet::Key(key),
                (true, None) => Sheet::Unnamed,
            };
            Ok(Some(actions::PointTarget { pid: target.pid, window: window_id(&target.window_id)?, sheet, content: target.content.unwrap_or(false) }))
        }
        None => Ok(None),
    }
}

/// Physical pointer input at a point on screen: `tap`, `doubleTap`, `secondaryTap`, or `hover`. `inputId` names it, so
/// `cancelInput` stops what it has yet to send. With `target`, no click goes once another window, a new sheet, or
/// another app took the focus from that window.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn pointer(x: f64, y: f64, kind: String, input_id: Option<u32>, timeout_ms: Option<f64>, target: Option<PointerTarget>) -> Value {
    // No budget given: the call sends at once, as before `timeoutMs` was passed.
    let deadline = deadline(timeout_ms.unwrap_or(60_000.0));
    blocking(move || {
        let target = parse_pointer_target(target)?;
        actions::pointer_at(x, y, &kind, input_id, deadline, target)?;
        Ok(serde_json::json!({}))
    })
    .await
}

#[napi(object)]
pub struct MouseMoveOptions {
    pub x: f64,
    pub y: f64,
    /// Number of pointer events along the path from the last point to `(x, y)`. Default: `1` when no button is held, or interpolated steps while dragging.
    pub steps: Option<u32>,
    /// Names the session holding the pointer (an id from `inputId`), so held buttons send drag events and `releasePointer` can release them on cleanup.
    pub pointer_holder: u32,
    /// Names this move, so `cancelInput` can stop it before it sends input.
    pub input_id: Option<u32>,
    pub timeout_ms: f64,
    pub target: Option<PointerTarget>,
}

/// Moves the real pointer to `(x, y)` on screen, sending drag events while `pointerHolder` holds a mouse button down.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn mouse_move(options: MouseMoveOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let target = parse_pointer_target(options.target)?;
        actions::mouse_move(options.x, options.y, options.steps, options.pointer_holder, options.input_id, deadline, target)?;
        Ok(serde_json::json!({}))
    })
    .await
}

#[napi(object)]
pub struct MouseDownOptions {
    pub x: f64,
    pub y: f64,
    /// `left`, `right`, or `middle`.
    pub button: String,
    /// Names the session holding the pointer (an id from `inputId`).
    pub pointer_holder: u32,
    /// Names this press, so `cancelInput` can stop it before it sends input.
    pub input_id: Option<u32>,
    pub timeout_ms: f64,
    pub target: Option<PointerTarget>,
}

/// Presses a physical mouse button down at `(x, y)` without releasing it.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn mouse_down(options: MouseDownOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let target = parse_pointer_target(options.target)?;
        actions::mouse_down(options.x, options.y, &options.button, options.pointer_holder, options.input_id, deadline, target)?;
        Ok(serde_json::json!({}))
    })
    .await
}

#[napi(object)]
pub struct MouseUpOptions {
    /// `left`, `right`, or `middle`.
    pub button: String,
    /// Names the session holding the pointer (an id from `inputId`).
    pub pointer_holder: u32,
    /// Names this release, so `cancelInput` can stop it before it sends input.
    pub input_id: Option<u32>,
    pub timeout_ms: f64,
}

/// Releases a physical mouse button held by `pointerHolder` at its last posted point. A button not held by `pointerHolder` is a no-op.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn mouse_up(options: MouseUpOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        actions::mouse_up(&options.button, options.pointer_holder, options.input_id, deadline)?;
        Ok(serde_json::json!({}))
    })
    .await
}

/// Releases every physical mouse button still held by `holder` (a `pointerHolder` given to `mouseDown`) and clears its
/// pointer state. Answers how many buttons were released.
#[napi(ts_return_type = "Promise<Envelope<{ readonly released: number }>>")]
pub async fn release_pointer(holder: u32) -> Value {
    blocking(move || {
        let released = actions::release_pointer(holder)?;
        Ok(serde_json::json!({ "released": released }))
    })
    .await
}

/// Every item of an app's menu bar, with their submenus, read with the menus closed.
#[napi(ts_return_type = "Promise<Envelope<readonly RawMenuItem[]>>")]
pub async fn menu_bar(pid: i32, timeout_ms: f64) -> Value {
    let deadline = deadline(timeout_ms);
    #[cfg(target_os = "macos")]
    return blocking(move || data(menu::read(pid, deadline)?)).await;
    #[cfg(windows)]
    return no_menu_bar(pid, deadline);
}

#[napi(object)]
pub struct MenuLevelOptions {
    pub pid: i32,
    /// One title per level from the menu bar down, each matched exactly; empty for the menu bar's own items.
    pub path: Vec<String>,
    pub timeout_ms: f64,
}

/// The items of one menu of an app's menu bar, the one a path of titles opens, read with the menus closed and without
/// reading any other menu.
#[napi(ts_return_type = "Promise<Envelope<readonly RawMenuLevelItem[]>>")]
pub async fn menu_level(options: MenuLevelOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    #[cfg(target_os = "macos")]
    return blocking(move || data(menu::level(options.pid, &options.path, deadline)?)).await;
    #[cfg(windows)]
    return no_menu_bar(options.pid, deadline);
}

#[napi(object)]
pub struct MenuClickOptions {
    pub pid: i32,
    /// One title per level from the menu bar down, each matched exactly: `["File", "Save"]`.
    pub path: Vec<String>,
    /// Per level of `path`, the titles of every item the caller read there; a level that reads otherwise now is refused.
    pub titles: Vec<Vec<String>>,
    /// Names this press, so `cancelInput` can stop it before the item is pressed.
    pub input_id: Option<u32>,
    pub timeout_ms: f64,
}

/// Presses the menu item a path of titles names, as choosing it from the open menu does, with the menus closed.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn menu_click(options: MenuClickOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    #[cfg(target_os = "macos")]
    return blocking(move || {
        menu::click(options.pid, &options.path, &options.titles, options.input_id, deadline)?;
        Ok(serde_json::json!({}))
    })
    .await;
    #[cfg(windows)]
    return no_menu_bar(options.pid, deadline);
}

/// A Windows app has no menu bar of the system's: each window draws its own menu, if any.
#[cfg(windows)]
fn no_menu_bar(_pid: i32, _deadline: Instant) -> Value {
    envelope(Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the menu bar is read and clicked on macOS only")))
}

#[napi(object)]
pub struct ScreenshotOptions {
    pub window_id: String,
    pub path: String,
    pub timeout_ms: f64,
}

/// Captures a window into a PNG file; answers the display's scale.
#[napi(ts_return_type = "Promise<Envelope<{ readonly scale_factor: number }>>")]
pub async fn screenshot(options: ScreenshotOptions) -> Value {
    let deadline = deadline(options.timeout_ms);
    blocking(move || {
        let scale = system::screenshot(window_id(&options.window_id)?, &options.path, deadline)?;
        Ok(serde_json::json!({ "scale_factor": scale }))
    })
    .await
}
