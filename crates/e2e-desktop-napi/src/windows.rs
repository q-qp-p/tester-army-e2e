//! The windows of one process: the window server's list (ids, bounds,
//! whether on screen, layer) joined with the app's accessibility windows
//! (title, focus, minimized), matched by the window server id.

use crate::ax::{self, Element};
use crate::failure::{Failure, Outcome, codes};
use core_foundation::base::TCFType;
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex};
use core_foundation_sys::base::CFTypeRef;
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_graphics::geometry::CGRect;
use core_graphics::window;
use serde::Serialize;

/// The window level menus open at (`kCGPopUpMenuWindowLevel`).
const MENU_LAYER: i64 = 101;

/// A rectangle in screen points, top-left origin.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// One entry of the window server's list.
struct ServerWindow {
    id: u32,
    pid: i32,
    layer: i64,
    bounds: Option<Rect>,
    onscreen: bool,
    title: Option<String>,
}

/// One window of the app, as `listWindows` answers.
#[derive(Serialize)]
pub struct WindowInfo {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub is_focused: bool,
    /// Focus is in a sheet or an alert on this window, not the window itself: a click at a point may land on the sheet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub sheet_focused: bool,
    /// A key naming that sheet or alert (`Element::sheet_key`): its window server id, else one for its accessibility
    /// element. A sheet that replaced it has another.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet_id: Option<String>,
    /// The app's main window (`AXMain`), which an app in the background still names while none has focus.
    pub is_main: bool,
    pub visible: bool,
    pub accessible: bool,
    pub minimized: bool,
    pub pid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Rect>,
    /// A dialog macOS itself adds to the app's windows (Siri's, on macOS 27), which a test never means by default.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub system: bool,
}

fn dictionary_value(dictionary: CFDictionaryRef, key: CFStringRefStatic) -> CFTypeRef {
    unsafe { CFDictionaryGetValue(dictionary, key as *const _) }
}

type CFStringRefStatic = core_foundation_sys::string::CFStringRef;

fn number(dictionary: CFDictionaryRef, key: CFStringRefStatic) -> Option<i64> {
    let value = dictionary_value(dictionary, key);
    if value.is_null() {
        return None;
    }
    unsafe { CFNumber::wrap_under_get_rule(value as _) }.to_i64()
}

fn boolean(dictionary: CFDictionaryRef, key: CFStringRefStatic) -> bool {
    let value = dictionary_value(dictionary, key);
    !value.is_null() && unsafe { CFBoolean::wrap_under_get_rule(value as _) }.into()
}

fn string(dictionary: CFDictionaryRef, key: CFStringRefStatic) -> Option<String> {
    let value = dictionary_value(dictionary, key);
    if value.is_null() {
        return None;
    }
    Some(unsafe { CFString::wrap_under_get_rule(value as _) }.to_string())
}

fn bounds(dictionary: CFDictionaryRef) -> Option<Rect> {
    let value = dictionary_value(dictionary, unsafe { window::kCGWindowBounds });
    if value.is_null() {
        return None;
    }
    let description: CFDictionary = unsafe { CFDictionary::wrap_under_get_rule(value as _) };
    let rect = CGRect::from_dict_representation(&description)?;
    Some(Rect { x: rect.origin.x, y: rect.origin.y, width: rect.size.width, height: rect.size.height })
}

/// Every window the window server lists, front to back.
fn server_windows() -> Vec<ServerWindow> {
    let Some(list) = window::copy_window_info(window::kCGWindowListOptionAll | window::kCGWindowListExcludeDesktopElements, window::kCGNullWindowID) else {
        return Vec::new();
    };
    let raw = list.as_concrete_TypeRef();
    let count = unsafe { CFArrayGetCount(raw) };
    let mut out = Vec::with_capacity(count.max(0) as usize);
    for index in 0..count {
        let dictionary = unsafe { CFArrayGetValueAtIndex(raw, index) } as CFDictionaryRef;
        let (Some(id), Some(pid)) = (number(dictionary, unsafe { window::kCGWindowNumber }), number(dictionary, unsafe { window::kCGWindowOwnerPID })) else {
            continue;
        };
        out.push(ServerWindow {
            id: id as u32,
            pid: pid as i32,
            layer: number(dictionary, unsafe { window::kCGWindowLayer }).unwrap_or(0),
            bounds: bounds(dictionary),
            onscreen: boolean(dictionary, unsafe { window::kCGWindowIsOnscreen }),
            title: string(dictionary, unsafe { window::kCGWindowName }),
        });
    }
    out
}

/// The app's accessibility windows, front to back, each with its window server id when it has one.
pub fn ax_windows(app: &Element) -> Outcome<Vec<(Element, Option<u32>)>> {
    // Every window, however many a document app restored: one past a fixed cap would list but never read.
    let count = app.count("AXWindows").unwrap_or(256);
    // An app that runs with no window left: asking for one element of an empty list fails, which is no stall.
    if count == 0 {
        return Ok(Vec::new());
    }
    match app.elements("AXWindows", count) {
        Ok(windows) => Ok(windows
            .into_iter()
            .map(|element| {
                let id = element.window_id();
                (element, id)
            })
            .collect()),
        Err(ax::AX_NO_VALUE | ax::AX_ATTRIBUTE_UNSUPPORTED) => Ok(Vec::new()),
        Err(ax::AX_INVALID_ELEMENT) => Err(Failure::refused(codes::APP_NOT_FOUND, "the app is no longer running")),
        Err(ax::AX_API_DISABLED) => Err(Failure::refused(codes::PERM_DENIED, "this process has no Accessibility permission")),
        Err(ax::AX_CANNOT_COMPLETE) => {
            Err(Failure::refused(codes::APP_UNRESPONSIVE, "the app did not answer its window list in time")
                .with_details(serde_json::json!({ "retryable": true })))
        }
        // An app that has no accessibility for its windows will not have it on a later read: say so, do not wait.
        Err(ax::AX_NOT_IMPLEMENTED) => Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the app does not expose its windows to accessibility")),
        Err(error) => Err(Failure::refused(codes::APP_UNRESPONSIVE, format!("reading the app's windows failed: {}", ax::describe(error)))
            .with_details(serde_json::json!({ "retryable": true }))),
    }
}

/// The developer identifiers in a small subtree, `levels` deep and at most 8 children a level.
fn identifiers(element: &Element, levels: usize) -> Vec<String> {
    let mut found = Vec::new();
    if let Some(identifier) = element.text("AXIdentifier") {
        found.push(identifier);
    }
    if levels > 0 {
        for child in element.elements("AXChildren", 8).unwrap_or_default() {
            found.extend(identifiers(&child, levels - 1));
        }
    }
    found
}

/// Whether an untitled dialog with these identifiers inside is one macOS put among the app's windows: Siri's, which
/// macOS 27 shows over an app a few seconds after a press in a SwiftUI sheet, holds only its orb, identified `siri`.
fn system_dialog(identifiers: &[String]) -> bool {
    identifiers.iter().any(|identifier| identifier.eq_ignore_ascii_case("siri"))
}

/// Whether `window` holds the app's focused window: is it, or carries it as a sheet or an alert. The app's focused window
/// is the sheet then, and keys reach the window through it. A parent the app did not answer for in time is no proof
/// either way: it fails as `AX_CANNOT_COMPLETE`.
pub fn holds_focus(focused: &Element, window: &Element) -> Result<bool, ax::AXError> {
    if focused == window {
        return Ok(true);
    }
    Ok(crate::actions::stalled(focused.attribute("AXParent"))?.and_then(|parent| parent.element().cloned()).as_ref() == Some(window))
}

/// The windows of one process: every accessibility window, and every
/// normal-level window server window accessibility does not list.
pub fn list(pid: i32) -> Outcome<Vec<WindowInfo>> {
    if !crate::process::alive(pid) {
        return Err(Failure::refused(codes::APP_NOT_FOUND, format!("no process {pid} is running")));
    }
    let app = Element::application(pid);
    let accessible = ax_windows(&app)?;
    // The app's focus decides which window is focused: a stall reading it fails the list, which a retry may get past,
    // rather than list every window as unfocused.
    let focused = crate::actions::element_attribute(&app, "AXFocusedWindow", "list windows")?;
    let server: Vec<ServerWindow> = server_windows().into_iter().filter(|window| window.pid == pid).collect();
    let mut out = Vec::new();
    let mut listed = Vec::new();
    let mut unresolved = 0;
    for (element, id) in &accessible {
        let Some(id) = *id else {
            // Only a window counts: an app's AXWindows can hold other elements that never get an id (Finder's desktop, an
            // app's own AXApplication element), and they are no window the list leaves out.
            let role = element.attribute("AXRole");
            if may_be_window(role.as_ref().map(|role| role.text()).map_err(|error| *error)) {
                unresolved += 1;
            }
            continue;
        };
        let entry = server.iter().find(|window| window.id == id);
        let values = element.attributes(&["AXTitle", "AXMinimized", "AXPosition", "AXSize", "AXSubrole", "AXMain"]).unwrap_or_else(|_| vec![None; 6]);
        let title = values[0].as_ref().and_then(|value| value.text().map(str::to_owned));
        let minimized = values[1].as_ref().and_then(|value| value.boolean()).unwrap_or(false);
        let subrole = values[4].as_ref().and_then(|value| value.text());
        // Only an untitled dialog is read further: an app's own windows nearly all have titles.
        let system = subrole == Some("AXDialog") && title.as_deref().is_none_or(|title| title.trim().is_empty()) && system_dialog(&identifiers(element, 3));
        let ax_bounds = match (&values[2], &values[3]) {
            (Some(ax::Value::Point(x, y)), Some(ax::Value::Size(width, height))) => Some(Rect { x: *x, y: *y, width: *width, height: *height }),
            _ => None,
        };
        let holds = match &focused {
            Some(focused) => crate::actions::holds(focused, element, "list windows")?,
            None => false,
        };
        listed.push(id);
        out.push(WindowInfo {
            id: id.to_string(),
            title: title.or_else(|| entry.and_then(|window| window.title.clone())),
            is_focused: holds,
            sheet_focused: holds && focused.as_ref() != Some(element),
            sheet_id: focused.as_ref().filter(|focused| holds && *focused != element).map(Element::sheet_key),
            is_main: values[5].as_ref().and_then(|value| value.boolean()).unwrap_or(false),
            visible: entry.is_some_and(|window| window.onscreen),
            accessible: true,
            minimized,
            pid,
            bounds: ax_bounds.or_else(|| entry.and_then(|window| window.bounds)),
            system,
        });
    }
    for window in &server {
        // A window accessibility does not list counts only while it is on screen: AppKit keeps hidden helper windows.
        if window.layer != 0 || listed.contains(&window.id) || !window.onscreen {
            continue;
        }
        // A window the window server lists with no size is a placeholder, not something on screen.
        if window.bounds.is_none_or(|bounds| bounds.width < 1.0 || bounds.height < 1.0) {
            continue;
        }
        if window.bounds.is_some_and(|bounds| drawn_in_title_bar(bounds, &out)) {
            continue;
        }
        out.push(WindowInfo {
            id: window.id.to_string(),
            title: window.title.clone(),
            is_focused: false,
            sheet_focused: false,
            sheet_id: None,
            is_main: false,
            visible: window.onscreen,
            accessible: false,
            minimized: false,
            pid,
            bounds: window.bounds,
            system: false,
        });
    }
    complete(listed.len(), unresolved)?;
    Ok(out)
}

/// Whether an accessibility window entry with no window server id is a window the list leaves out: its role says so, or
/// the app did not answer the role in time, which may hide one, so a stall never reads as an app with no window.
fn may_be_window(role: Result<Option<&str>, ax::AXError>) -> bool {
    match role {
        Ok(role) => role == Some("AXWindow"),
        Err(error) => error == ax::AX_CANNOT_COMPLETE,
    }
}

/// Refuses a window list that holds none of the app's accessibility windows while some had no window server id yet: the
/// app has a window, and a list without it would read as an app with none, which a negative assertion could take as
/// proof. A retryable stall: the id is there a moment later.
fn complete(listed: usize, unresolved: usize) -> Outcome<()> {
    if listed == 0 && unresolved > 0 {
        return Err(Failure::refused(codes::APP_UNRESPONSIVE, format!("{unresolved} window(s) of the app have no window server id yet"))
            .with_details(serde_json::json!({ "retryable": true })));
    }
    Ok(())
}

/// Whether a window of `pid` has left both lists `list` reads: the app's accessibility windows, and the window server's
/// windows on screen, which keeps a closing window through its animation. An app that quits with its last window, as
/// Calculator does, took the window with it: its accessibility then answers nothing, so the process is asked first.
pub fn closed(pid: i32, id: u32) -> bool {
    if !crate::process::alive(pid) {
        return true;
    }
    let listed = match ax_windows(&Element::application(pid)) {
        Ok(open) => open.iter().any(|(_, window)| *window == Some(id)),
        Err(failure) => failure.code != codes::APP_NOT_FOUND,
    };
    !listed && !server_windows().iter().any(|window| window.pid == pid && window.id == id && window.onscreen)
}

/// The accessibility element of a window of `pid` by its window server id.
pub fn find(pid: i32, id: u32) -> Outcome<Element> {
    let app = Element::application(pid);
    for (element, window) in ax_windows(&app)? {
        if window == Some(id) {
            return Ok(element);
        }
    }
    if server_windows().iter().any(|window| window.pid == pid && window.id == id) {
        return Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {id} has no accessibility element"))
            .with_details(serde_json::json!({ "kind": "window_without_accessibility_element" })));
    }
    Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("the app has no window {id}")))
}

/// The windows of `pid` on screen that lie in the title bar of its window `window`: what macOS draws there as a window
/// of the app's own, such as the Window sharing button while the window is recorded. A control of the app's own is part
/// of its window and never has one.
pub fn drawn_over_title_bar(pid: i32, window: u32) -> Vec<Rect> {
    // A window accessibility lists is one of the app's own, such as a utility panel: when the list cannot be read,
    // nothing counts as drawn by macOS, and no control is left out on a guess.
    let Ok(listed) = ax_windows(&Element::application(pid)) else { return Vec::new() };
    match known_windows(listed.into_iter().map(|(_, id)| id)) {
        Some(listed) => drawn_over(pid, window, &server_windows(), &listed),
        None => Vec::new(),
    }
}

/// The ids of every window accessibility lists, or `None` when the list cannot be trusted whole: the window being read
/// is one of them, so an empty list was not read, and a window whose id is unknown could be any.
fn known_windows(ids: impl IntoIterator<Item = Option<u32>>) -> Option<Vec<u32>> {
    let ids: Vec<u32> = ids.into_iter().collect::<Option<_>>()?;
    (!ids.is_empty()).then_some(ids)
}

/// `drawn_over_title_bar` over a window list: only while `window` is on screen, as for `drawn_in_title_bar`, only
/// windows at the normal level, where macOS draws the Window sharing button (a menu the app opened there sits higher),
/// and only those accessibility does not list (`listed`): the overlay has no accessibility element, an app's window does.
fn drawn_over(pid: i32, window: u32, all: &[ServerWindow], listed: &[u32]) -> Vec<Rect> {
    let Some(outer) = all.iter().find(|candidate| candidate.id == window && candidate.onscreen).and_then(|candidate| candidate.bounds) else {
        return Vec::new();
    };
    all.iter()
        .filter(|candidate| candidate.pid == pid && candidate.id != window && candidate.onscreen && candidate.layer == 0 && !listed.contains(&candidate.id))
        .filter_map(|candidate| candidate.bounds)
        .filter(|bounds| in_title_bar(*bounds, outer))
        .collect()
}

/// The window server's bounds of one window.
pub fn server_bounds(id: u32) -> Option<Rect> {
    server_windows().into_iter().find(|window| window.id == id).and_then(|window| window.bounds)
}

/// Whether a window accessibility does not list lies in the title bar of one it does list that is on screen. macOS
/// draws a control into a window's title bar as a window of the app's own (the Window sharing button while the window
/// is recorded): it is part of that window, not one of the app's. A minimized window's remembered frame, or another
/// window accessibility does not list, has no title bar on screen to hold it.
fn drawn_in_title_bar(bounds: Rect, listed: &[WindowInfo]) -> bool {
    listed.iter().any(|outer| outer.accessible && outer.visible && outer.bounds.is_some_and(|outer| in_title_bar(bounds, outer)))
}

/// How far below a window's top edge its title bar and a toolbar unified with it reach, in points.
const TITLE_BAR_POINTS: f64 = 60.0;

/// Whether `inner` lies wholly in the title bar band of `outer`: inside its frame and within `TITLE_BAR_POINTS` of its
/// top, so a window shorter than the band holds nothing below its own bottom edge.
fn in_title_bar(inner: Rect, outer: Rect) -> bool {
    inner.x >= outer.x
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y >= outer.y
        && inner.y + inner.height <= outer.y + outer.height.min(TITLE_BAR_POINTS)
}

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// One on-screen menu-layer window of a process: its window server id and bounds.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MenuWindow {
    pub id: u32,
    pub bounds: Option<Rect>,
}

/// How long after a driver action on a window a newly appearing menu-layer window is attributed to that window.
const POPUP_ACTION_WINDOW: Duration = Duration::from_secs(3);

#[derive(Default)]
struct PopupOwnership {
    /// Menu window server id -> `(owning regular window server id, originating control)`, kept while that menu window
    /// stays on screen.
    owners: HashMap<u32, (u32, Option<Element>)>,
    /// Most recent driver action on a regular window: `(window_id, control, menu_ids_open_before, timestamp)`.
    recent_action: Option<(u32, Option<Element>, Vec<u32>, Instant)>,
}

impl PopupOwnership {
    fn record_action(&mut self, window_id: u32, control: Option<Element>, open_menu_ids: Vec<u32>, now: Instant) {
        // Bind any menus opened by the previous action before overwriting `recent_action`, so an immediate follow-up
        // call (e.g. `tap()` then `selectOption()` without an intermediate snapshot) still sees who opened them.
        let _ = self.resolve(&open_menu_ids, now);
        self.recent_action = Some((window_id, control, open_menu_ids, now));
    }

    fn bind(&mut self, current_menu_ids: &[u32], now: Instant) {
        let _ = self.resolve(current_menu_ids, now);
    }

    fn resolve(&mut self, current_menu_ids: &[u32], now: Instant) -> HashMap<u32, (u32, Option<Element>)> {
        self.owners.retain(|mwid, _| current_menu_ids.contains(mwid));
        if let Some((window_id, control, pre_existing, at)) = &self.recent_action {
            if now.saturating_duration_since(*at) <= POPUP_ACTION_WINDOW {
                for &mwid in current_menu_ids {
                    if !self.owners.contains_key(&mwid) && !pre_existing.contains(&mwid) {
                        self.owners.insert(mwid, (*window_id, control.clone()));
                    }
                }
            } else {
                self.recent_action = None;
            }
        }
        self.owners.clone()
    }
}

fn popup_ownership() -> &'static Mutex<HashMap<i32, PopupOwnership>> {
    static OWNERS: OnceLock<Mutex<HashMap<i32, PopupOwnership>>> = OnceLock::new();
    OWNERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Records that the driver is about to send an input to `window_id` of `pid` (optionally on `control`), so any new
/// menu-layer window that opens immediately after can be tied to `window_id` and `control` for the menu's lifetime.
pub fn record_window_action(pid: i32, window_id: u32, control: Option<Element>) {
    let open_ids: Vec<u32> = menu_windows_in(pid, &server_windows()).into_iter().map(|win| win.id).collect();
    if let Ok(mut map) = popup_ownership().lock() {
        map.entry(pid).or_default().record_action(window_id, control, open_ids, Instant::now());
    }
}

/// Binds any newly opened on-screen menu-layer windows of `pid` to the most recent recorded window action immediately,
/// so the binding persists for the menu's lifetime even if the first later snapshot arrives after `POPUP_ACTION_WINDOW`.
pub fn bind_open_menus(pid: i32) {
    let current_ids: Vec<u32> = menu_windows_in(pid, &server_windows()).into_iter().map(|win| win.id).collect();
    if let Ok(mut map) = popup_ownership().lock()
        && let Some(entry) = map.get_mut(&pid)
    {
        entry.bind(&current_ids, Instant::now());
    }
}

/// Drops cached popup ownership state for a process that quit.
pub fn forget_process(pid: i32) {
    if let Ok(mut map) = popup_ownership().lock() {
        map.remove(&pid);
    }
}

/// Resolves driver-recorded owning regular window ids and originating controls for the currently on-screen menu-layer
/// windows of `pid`.
pub fn resolve_menu_owners(pid: i32, current_menu_ids: &[u32]) -> HashMap<u32, (u32, Option<Element>)> {
    if let Ok(mut map) = popup_ownership().lock() {
        if current_menu_ids.is_empty() {
            if let Some(entry) = map.get_mut(&pid) {
                entry.owners.clear();
            }
            return HashMap::new();
        }
        return map.entry(pid).or_default().resolve(current_menu_ids, Instant::now());
    }
    HashMap::new()
}

/// How many menus `pid` has open on screen: windows at the menu level.
pub fn open_menus(pid: i32) -> usize {
    menu_windows_in(pid, &server_windows()).len()
}

/// Every on-screen menu-layer window of `pid` along with the bounds of `pid`'s on-screen non-menu windows, read from
/// one window-server snapshot so detached popup menus can be discovered and attributed to their owning window.
pub fn menu_windows_and_regular(pid: i32) -> (Vec<MenuWindow>, Vec<(u32, Rect)>) {
    let all = server_windows();
    (menu_windows_in(pid, &all), regular_window_bounds_in(pid, &all))
}

fn menu_windows_in(pid: i32, all: &[ServerWindow]) -> Vec<MenuWindow> {
    all.iter()
        .filter(|window| window.pid == pid && window.layer == MENU_LAYER && window.onscreen)
        .map(|window| MenuWindow { id: window.id, bounds: window.bounds })
        .collect()
}

fn regular_window_bounds_in(pid: i32, all: &[ServerWindow]) -> Vec<(u32, Rect)> {
    all.iter()
        .filter(|window| window.pid == pid && window.layer != MENU_LAYER && window.onscreen)
        .filter_map(|window| window.bounds.map(|bounds| (window.id, bounds)))
        .collect()
}

/// Whether `pid` (or its optional `MenuBarAgent` host) has any menu open on screen, in a single window-server scan.
pub fn has_open_menu(pid: i32, host_pid: Option<i32>) -> bool {
    server_windows().into_iter().any(|window| (window.pid == pid || host_pid == Some(window.pid)) && window.layer == MENU_LAYER && window.onscreen)
}

#[cfg(test)]
mod tests {
    use super::{
        MENU_LAYER, MenuWindow, Rect, ServerWindow, WindowInfo, complete, drawn_in_title_bar, drawn_over, in_title_bar, known_windows, may_be_window,
        menu_windows_in, regular_window_bounds_in, system_dialog,
    };
    use crate::ax;

    #[test]
    fn reads_a_window_drawn_into_another_window_s_title_bar_as_part_of_it() {
        let window = Rect { x: 414.0, y: 329.0, width: 900.0, height: 512.0 };
        // The Window sharing button macOS 27 draws while the window is recorded.
        assert!(in_title_bar(Rect { x: 430.0, y: 345.0, width: 66.0, height: 20.0 }, window));
        // A helper window the app opens over its content (Calculator's mode picker) is a window of its own.
        assert!(!in_title_bar(Rect { x: 500.0, y: 400.0, width: 468.0, height: 101.0 }, window));
        assert!(!in_title_bar(Rect { x: 430.0, y: 345.0, width: 66.0, height: 60.0 }, window));
        assert!(!in_title_bar(Rect { x: 1300.0, y: 345.0, width: 66.0, height: 20.0 }, window));
        // A window shorter than the band, such as a 30-point panel, holds nothing below its own bottom edge.
        let short = Rect { height: 30.0, ..window };
        assert!(!in_title_bar(Rect { x: 430.0, y: 365.0, width: 66.0, height: 20.0 }, short));
        assert!(in_title_bar(Rect { x: 430.0, y: 333.0, width: 66.0, height: 20.0 }, short));
    }

    #[test]
    fn counts_only_a_normal_window_over_the_title_bar_of_a_window_on_screen_as_drawn_there() {
        let server = |id: u32, layer: i64, onscreen: bool, bounds: Rect| ServerWindow { id, pid: 7, layer, bounds: Some(bounds), onscreen, title: None };
        let frame = Rect { x: 414.0, y: 329.0, width: 900.0, height: 512.0 };
        let sharing = Rect { x: 430.0, y: 345.0, width: 66.0, height: 20.0 };
        assert_eq!(drawn_over(7, 1, &[server(1, 0, true, frame), server(2, 0, true, sharing)], &[1]), [sharing]);
        // A menu the app opened in the band sits at the menu level, above the windows.
        assert!(drawn_over(7, 1, &[server(1, 0, true, frame), server(2, MENU_LAYER, true, sharing)], &[1]).is_empty());
        // A minimized window's remembered frame has no title bar on screen.
        assert!(drawn_over(7, 1, &[server(1, 0, false, frame), server(2, 0, true, sharing)], &[1]).is_empty());
        // Another app's window is not this app's.
        assert!(drawn_over(7, 1, &[server(1, 0, true, frame), ServerWindow { pid: 8, ..server(2, 0, true, sharing) }], &[1]).is_empty());
        // An accessibility list that was not read, or that names a window it gives no id, says nothing.
        assert_eq!(known_windows([Some(1), Some(2)]), Some(vec![1, 2]));
        assert_eq!(known_windows([]), None);
        assert_eq!(known_windows([Some(1), None]), None);
        // A utility panel of the app's own in the band is one accessibility lists: it is not macOS's.
        assert!(drawn_over(7, 1, &[server(1, 0, true, frame), server(2, 0, true, sharing)], &[1, 2]).is_empty());
    }

    #[test]
    fn leaves_out_only_a_window_in_the_title_bar_of_a_listed_window_on_screen() {
        let frame = Rect { x: 414.0, y: 329.0, width: 900.0, height: 512.0 };
        let sharing = Rect { x: 430.0, y: 345.0, width: 66.0, height: 20.0 };
        let window = |accessible: bool, visible: bool| WindowInfo {
            id: "1".into(),
            title: None,
            is_focused: false,
            sheet_focused: false,
            sheet_id: None,
            is_main: false,
            visible,
            accessible,
            minimized: !visible,
            pid: 1,
            bounds: Some(frame),
            system: false,
        };
        assert!(drawn_in_title_bar(sharing, &[window(true, true)]));
        assert!(!drawn_in_title_bar(sharing, &[window(true, false)]), "a minimized window's frame holds nothing on screen");
        assert!(!drawn_in_title_bar(sharing, &[window(false, true)]), "a window accessibility does not list holds nothing");
        assert!(!drawn_in_title_bar(sharing, &[]));
    }

    #[test]
    fn counts_an_entry_whose_role_the_app_did_not_answer_as_a_window() {
        assert!(may_be_window(Ok(Some("AXWindow"))));
        assert!(!may_be_window(Ok(Some("AXApplication"))), "an app's own element in its windows");
        assert!(!may_be_window(Ok(None)));
        assert!(may_be_window(Err(ax::AX_CANNOT_COMPLETE)), "a stall may hide a window");
        assert!(!may_be_window(Err(ax::AX_FAILURE)), "a role the element does not have");
    }

    #[test]
    fn refuses_a_window_list_that_left_out_every_window_it_could_not_name() {
        assert!(complete(0, 0).is_ok(), "an app with no window");
        assert!(complete(2, 1).is_ok(), "another window was listed");
        let stall = complete(0, 1).expect_err("the only window has no id yet");
        assert_eq!(stall.code, crate::failure::codes::APP_UNRESPONSIVE);
        assert_eq!(stall.details.and_then(|details| details.get("retryable").cloned()), Some(serde_json::json!(true)));
    }

    #[test]
    fn tells_siri_from_an_app_dialog() {
        assert!(system_dialog(&["siri".into()]));
        assert!(!system_dialog(&["confirm-delete".into(), "ok".into()]));
        assert!(!system_dialog(&[]));
    }

    #[test]
    fn lists_only_onscreen_menu_layer_windows_for_pid() {
        let rect = Rect { x: 10.0, y: 20.0, width: 100.0, height: 80.0 };
        let win = |id: u32, pid: i32, layer: i64, onscreen: bool, bounds: Option<Rect>| ServerWindow { id, pid, layer, bounds, onscreen, title: None };
        let windows = [
            win(1, 7, 0, true, Some(rect)),
            win(2, 7, MENU_LAYER, true, Some(rect)),
            win(3, 7, MENU_LAYER, false, Some(rect)),
            win(4, 8, MENU_LAYER, true, Some(rect)),
            win(5, 7, MENU_LAYER, true, None),
        ];
        assert_eq!(menu_windows_in(7, &windows), vec![MenuWindow { id: 2, bounds: Some(rect) }, MenuWindow { id: 5, bounds: None }]);
        assert_eq!(regular_window_bounds_in(7, &windows), vec![(1, rect)]);
        assert!(menu_windows_in(9, &windows).is_empty());
    }

    #[test]
    fn tracks_driver_opened_popup_window_ownership_for_its_lifetime() {
        use super::{POPUP_ACTION_WINDOW, PopupOwnership};
        use std::time::{Duration, Instant};

        let mut state = PopupOwnership::default();
        let t0 = Instant::now();
        // Action on Window 20 with no open menus.
        state.record_action(20, None, vec![], t0);
        // New menu 101 appears -> attributed to Window 20.
        let owners = state.resolve(&[101], t0 + Duration::from_millis(50));
        assert_eq!(owners.get(&101).map(|(wid, _)| *wid), Some(20));
        // Even after POPUP_ACTION_WINDOW elapses, menu 101 keeps its owner while on screen.
        let later = t0 + POPUP_ACTION_WINDOW + Duration::from_secs(1);
        assert_eq!(state.resolve(&[101], later).get(&101).map(|(wid, _)| *wid), Some(20));
        // A later action on Window 10 while menu 101 is still open does not steal menu 101.
        state.record_action(10, None, vec![101], later);
        let both = state.resolve(&[101, 102], later + Duration::from_millis(50));
        assert_eq!(both.get(&101).map(|(wid, _)| *wid), Some(20));
        assert_eq!(both.get(&102).map(|(wid, _)| *wid), Some(10));
        // Once menus close, their bindings are pruned.
        assert!(state.resolve(&[], later + Duration::from_millis(100)).is_empty());
    }

    #[test]
    fn binds_opened_menu_at_action_so_late_first_snapshot_retains_owner() {
        use super::{POPUP_ACTION_WINDOW, PopupOwnership};
        use std::time::{Duration, Instant};

        let t0 = Instant::now();
        let after_window = t0 + POPUP_ACTION_WINDOW + Duration::from_secs(5);

        // Without binding at the opening action, a first snapshot after POPUP_ACTION_WINDOW expires `recent_action`.
        let mut unbound = PopupOwnership::default();
        unbound.record_action(20, None, vec![], t0);
        assert!(unbound.resolve(&[101], after_window).is_empty());

        // Binding right after the menu opens preserves ownership for the menu's lifetime, even when the first snapshot
        // comes well after POPUP_ACTION_WINDOW.
        let mut bound = PopupOwnership::default();
        bound.record_action(20, None, vec![], t0);
        bound.bind(&[101], t0 + Duration::from_millis(80));
        assert_eq!(bound.resolve(&[101], after_window).get(&101).map(|(wid, _)| *wid), Some(20));

        // Binding while no menu is on screen yet does not discard a still-fresh `recent_action`.
        let mut delayed = PopupOwnership::default();
        delayed.record_action(30, None, vec![], t0);
        delayed.bind(&[], t0 + Duration::from_millis(80));
        assert_eq!(delayed.resolve(&[202], t0 + Duration::from_millis(500)).get(&202).map(|(wid, _)| *wid), Some(30));
    }
}
