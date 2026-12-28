//! The actions a ref takes, through UI Automation's control patterns: a
//! press is `Invoke`, a check box `Toggle`, a list item `SelectionItem`, a
//! field `Value`. Keys and text go to the control's window as posted
//! messages, or with physical input through the real keyboard; a point takes
//! the real pointer. Every action states whether a failure sent anything
//! (`failure::Delivery`).

use super::hang;
use super::input::{self, Combo, FocusKey, Pointer, Route};
use super::uia::{self, Element, UIA_E_TIMEOUT};
use super::window_list::{self, Rect};
use crate::failure::{Failure, Outcome, codes};
use crate::refs::{self, Entry};
use crate::runs::{self, TypingRun};
use std::cell::Cell;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::sleep;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Input::KeyboardAndMouse::{IsWindowEnabled, SetActiveWindow, SetFocus};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GWL_STYLE, GetDlgCtrlID, GetLastActivePopup, GetParent, GetScrollInfo, GetWindowLongW, IsChild, IsIconic, IsWindow, MSG, PM_NOREMOVE,
    PeekMessageW, PostMessageW, SB_ENDSCROLL, SB_HORZ, SB_THUMBPOSITION, SB_VERT, SC_CLOSE, SCROLLINFO, SIF_ALL, SMTO_ABORTIFHUNG, SW_RESTORE,
    SendMessageTimeoutW, SetForegroundWindow, ShowWindowAsync, WM_COMMAND, WM_CONTEXTMENU, WM_GETTEXT, WM_GETTEXTLENGTH, WM_HSCROLL, WM_SETTEXT, WM_SYSCOMMAND,
    WM_VSCROLL, WS_SYSMENU, WindowFromPoint,
};
use windows::core::{BSTR, Interface, PCWSTR};

mod pointer;
mod select;

use pointer::pointer_on;
pub use pointer::{mouse_down, mouse_move, mouse_up, pointer_at, release_pointer};
use select::{notify_selection, parent, select};

/// An action on a ref, in the macOS driver's vocabulary.
pub enum Action {
    Click,
    DoubleClick,
    RightClick,
    Focus,
    Clear,
    Check(bool),
    ScrollTo,
    Hover,
    SetValue(String),
    SelectAll,
    Select(String),
    Scroll { direction: String, pages: f64 },
    Type { text: String, physical: bool },
}

/// A sheet on the window a point was taken in. Windows has none: a dialog is a window of its own, which the point's
/// window check tells apart.
pub enum Sheet {
    None,
    Key(#[allow(dead_code)] String),
    Unnamed,
}

/// The window a point was taken in, which must still take the click when it goes.
pub struct PointTarget {
    pub pid: i32,
    pub window: u32,
    /// Read on macOS only: on Windows a dialog over the window is a window of its own, which the point check tells apart.
    #[allow(dead_code)]
    pub sheet: Sheet,
    /// The point is on a node with no ref: no control may be under it when the click goes.
    pub content: bool,
}

/// How long an `Invoke` is waited for before it counts as delivered: a press that opens a modal dialog does not answer
/// until the dialog closes.
const INVOKE_WAIT: Duration = Duration::from_millis(1_500);

/// How long an action's effect is watched for, at most.
const EFFECT_WAIT: Duration = Duration::from_millis(1_500);

/// How often it is looked for.
const POLL: Duration = Duration::from_millis(30);

/// How long an app is given to answer a message sent to it.
const IDLE_WAIT_MS: u32 = 1_000;

/// One action's run: its cancel mark and deadline, which every input it sends checks first, and the window that must take
/// input before the first one goes.
struct Guard {
    run: TypingRun,
    deadline: Instant,
    input: Cell<Option<(HWND, &'static str)>>,
}

impl Guard {
    fn new(input_id: Option<u32>, deadline: Instant) -> Self {
        Guard { run: TypingRun::start(input_id), deadline, input: Cell::new(None) }
    }

    /// Makes the first input of the run wait for `window` to take it (`window_list::takes_input`); `gone` is the code
    /// for a window that closes while it waits.
    fn needs_input(&self, window: HWND, gone: &'static str) {
        self.input.set(Some((window, gone)));
    }

    /// Fails, sending nothing, as `live` does. Before the run's first input, it waits within the run's budget for the
    /// window to take input, as an actionability wait does, and refuses the action if it never does: input posted to a
    /// control in a window a dialog has disabled would still reach the app.
    fn go(&self, what: &str) -> Outcome<()> {
        if let Some((window, gone)) = self.input.take() {
            let refuse_at = self.deadline.checked_sub(ANSWER_MARGIN).unwrap_or(self.deadline);
            while !window_list::takes_input(window) {
                if !unsafe { IsWindow(Some(window)) }.as_bool() {
                    return Err(Failure::refused(gone, format!("{what}: the window closed")));
                }
                if Instant::now() + POLL >= refuse_at {
                    return Err(Failure::refused(codes::ACTION_FAILED, format!("{what}: the window is disabled, as it is while a dialog is open over it")));
                }
                self.live(what)?;
                sleep(POLL);
            }
        }
        self.live(what)
    }

    /// Fails, sending nothing, once the caller cancelled or the deadline passed.
    fn live(&self, what: &str) -> Outcome<()> {
        if self.run.cancelled() {
            return Err(Failure::refused(codes::TIMEOUT, format!("{what}: the action was cancelled before its input was sent")));
        }
        if Instant::now() >= self.deadline {
            return Err(Failure::refused(codes::TIMEOUT, format!("{what}: the action's time ran out before its input was sent")));
        }
        Ok(())
    }
}

/// Polls `check` until it holds, `EFFECT_WAIT` passes, or the deadline does.
fn until(deadline: Instant, mut check: impl FnMut() -> bool) -> bool {
    let end = (Instant::now() + EFFECT_WAIT).min(deadline);
    loop {
        if check() {
            return true;
        }
        if Instant::now() + POLL >= end {
            return check();
        }
        sleep(POLL);
    }
}

/// The entry a ref names, while its element still stands for a control.
fn resolve(reference: &str) -> Outcome<Entry> {
    let entry =
        refs::get(reference).ok_or_else(|| Failure::refused(codes::STALE_REF, format!("{reference} is not a ref of a snapshot this driver still holds")))?;
    entry.element.alive().map_err(|code| {
        if uia::gone(code) {
            Failure::refused(codes::STALE_REF, format!("{reference}: the element no longer exists"))
        } else {
            Failure::refused(codes::APP_UNRESPONSIVE, format!("{reference}: the app did not answer")).with_details(serde_json::json!({ "retryable": true }))
        }
    })?;
    Ok(entry)
}

/// A control pattern of an element, or `None` when it does not offer it.
fn pattern<T: Interface>(element: &Element, id: UIA_PATTERN_ID) -> Option<T> {
    unsafe { element.raw().GetCurrentPatternAs::<T>(id) }.ok()
}

fn enabled(element: &Element) -> bool {
    unsafe { element.raw().CurrentIsEnabled() }.map(|enabled| enabled.as_bool()).unwrap_or(true)
}

fn bounds(element: &Element) -> Option<Rect> {
    let rect = unsafe { element.raw().CurrentBoundingRectangle() }.ok()?;
    let rect = Rect::from_rect(rect);
    (rect.width > 0.0 && rect.height > 0.0).then_some(rect)
}

/// Fails, sending nothing, for a disabled control.
fn require_enabled(element: &Element, what: &str) -> Outcome<()> {
    if enabled(element) { Ok(()) } else { Err(Failure::refused(codes::ACTION_FAILED, format!("{what}: the control is disabled"))) }
}

/// Runs one action on the element `reference` names.
pub fn act(reference: &str, action: Action, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    let entry = resolve(reference)?;
    // A hover or a scroll presses nothing, so it goes to a window that takes no input too, as on macOS.
    if !matches!(action, Action::Hover | Action::ScrollTo | Action::Scroll { .. }) {
        guard.needs_input(HWND(entry.host as _), codes::STALE_REF);
    }
    let element = &entry.element;
    match action {
        Action::Click => click(&entry, &guard),
        Action::DoubleClick => pointer_on(&entry, Pointer::DoubleTap, &guard),
        Action::Hover => pointer_on(&entry, Pointer::Hover, &guard),
        Action::RightClick => right_click(&entry, &guard),
        Action::Focus => {
            require_enabled(element, "focus")?;
            focus(element, &guard, "focus")
        }
        Action::Clear => set_text(element, "", &guard, "clear"),
        Action::SetValue(text) => set_value(element, &text, &guard),
        Action::Check(on) => check(element, on, &guard),
        Action::ScrollTo => {
            let scroll: IUIAutomationScrollItemPattern = pattern(element, UIA_ScrollItemPatternId)
                .ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, "the element cannot be scrolled into view"))?;
            guard.go("scroll into view")?;
            unsafe { scroll.ScrollIntoView() }.map_err(|error| uia::failed(&error, "scroll into view"))
        }
        Action::SelectAll => select_all(element, &guard),
        Action::Select(option) => select(element, &option, &guard),
        Action::Scroll { direction, pages } => scroll(element, &direction, pages, &guard),
        Action::Type { text, physical } => type_into(&entry, &text, physical, &guard),
    }
}

/// Gives a control the keyboard focus and waits until it holds it. A control that is a window of its own takes its
/// thread's focus in place (`in_app`), which leaves its window behind the one in front; any other, or one whose app
/// refuses that, goes through UI Automation's `SetFocus`. Either answers before the app has moved its focus, and a
/// window activated first puts the focus back on the control it last had (Windows Forms' active control), so a read
/// right after it can find the focus anywhere.
fn focus(element: &Element, guard: &Guard, what: &str) -> Outcome<()> {
    if holds_focus(element) {
        return Ok(());
    }
    guard.go(what)?;
    let moved = match element.native_window() {
        Some(hwnd) => in_app(hwnd, guard.deadline, what, |hwnd| unsafe {
            let _ = SetFocus(Some(hwnd));
        })?,
        None => false,
    };
    if !moved {
        unsafe { element.raw().SetFocus() }.map_err(|error| uia::failed(&error, what))?;
    }
    if until(guard.deadline, || holds_focus(element)) {
        Ok(())
    } else {
        Err(Failure::unconfirmed(codes::ACTION_FAILED, format!("{what}: the control did not take the keyboard focus")))
    }
}

/// Runs a focus or activation call (`SetFocus`, `SetActiveWindow`) on a window of another app as that app's own thread
/// would, without making its window the foreground one. UI Automation's `SetFocus` brings the control's window to the
/// front first, which takes the foreground window and the keyboard from the app the user has in front. Windows' focus
/// and activation calls act on the calling thread's input state only, so a thread of its own shares the app's input
/// state for the call (`AttachThreadInput`): the window becomes the active one of its app, and the foreground window
/// and the keyboard stay where they were. The call waits for the app to handle its focus messages, which an app that
/// stopped responding never does, so it is not made for an app Windows reads as hung, and is waited for as long as a
/// press is (`INVOKE_WAIT`, `hang::bounded`). A call still running then may yet reach the app: it fails as
/// unresponsive and delivered, and the helper thread stays attached until the app answers, the only one for that app.
/// False when the app's input state cannot be shared (an app that runs as administrator refuses it), and nothing was
/// sent.
fn in_app(hwnd: HWND, deadline: Instant, what: &str, call: fn(HWND)) -> Outcome<bool> {
    let theirs = window_list::owner_thread(hwnd);
    if theirs == 0 {
        return Ok(false);
    }
    if hang::hung(hwnd) {
        return Err(hang::unresponsive(format!("{what}: the app is not responding")));
    }
    let window = hwnd.0 as isize;
    let wait = INVOKE_WAIT.min(deadline.saturating_duration_since(Instant::now()));
    let attached = hang::bounded(hang::Kind::Focus, theirs as isize, wait, move || unsafe {
        // A thread needs a message queue to share input state; peeking at it makes one.
        let mut message = MSG::default();
        let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
        let ours = GetCurrentThreadId();
        if !AttachThreadInput(ours, theirs, true).as_bool() {
            return false;
        }
        call(HWND(window as *mut _));
        let _ = AttachThreadInput(ours, theirs, false);
        true
    });
    match attached {
        hang::Bounded::Done(attached) => Ok(attached),
        hang::Bounded::Busy => Err(hang::unresponsive(format!("{what}: the app has not yet answered an earlier focus change"))),
        hang::Bounded::TimedOut => Err(hang::unresponsive(format!("{what}: the app did not answer the focus change in time")).delivered()),
    }
}

/// Whether UI Automation serves an element through one of its own proxies, which run in this process: the MSAA proxy
/// over a Windows Forms control on .NET Framework, or a proxy for a Win32 control. Their patterns bring the control's window to
/// the front before they act (Windows then reports the control itself as the foreground window), so an action on such
/// a control goes another way where one acts in place.
fn proxied(element: &Element) -> bool {
    unsafe { element.raw().CurrentProviderDescription() }.is_ok_and(|description| main_provider_is_proxy(&String::from_utf16_lossy(&description)))
}

/// Whether a provider description names one of UI Automation's own proxies as the element's main provider. The
/// description names each provider with its module, as in `Main:Nested [pid:4872,providerId:0x11D02D2
/// Main(parent link):Microsoft: MSAA Proxy (unmanaged:UIAutomationCore.DLL)]; Hwnd(parent link):Microsoft: HWND Proxy
/// (unmanaged:uiautomationcore.dll)`: the first module after `Main` is the main provider's.
fn main_provider_is_proxy(description: &str) -> bool {
    let description = description.to_ascii_lowercase();
    let Some(main) = description.find("main") else { return false };
    let rest = &description[main..];
    rest.match_indices('(')
        .map(|(at, _)| &rest[at..])
        .find(|module| module.starts_with("(unmanaged:") || module.starts_with("(managed:"))
        .is_some_and(|module| module.starts_with("(unmanaged:uiautomationcore.dll)"))
}

/// The `IAccessible` of a control served by UI Automation's proxies, when it has a default action: what a press does.
fn default_action(element: &Element) -> Option<IUIAutomationLegacyIAccessiblePattern> {
    if !proxied(element) {
        return None;
    }
    let legacy: IUIAutomationLegacyIAccessiblePattern = pattern(element, UIA_LegacyIAccessiblePatternId)?;
    let action = unsafe { legacy.CurrentDefaultAction() }.ok()?;
    (!action.is_empty()).then_some(legacy)
}

/// What the thread of a detached press did.
enum Detached {
    /// The control's pattern could not be read, and nothing was sent.
    Unread(windows::core::Error),
    /// The run was cancelled, or its time ran out, before the press was sent.
    Held(Failure),
    /// The press was sent, with its answer.
    Sent(windows::core::Result<()>),
}

/// Runs a press on a thread of its own: `read` gets the control's pattern there, and `write` sends the press, once the
/// run is checked again right before it (still not cancelled, its deadline not passed, its caller still waiting). The
/// press is waited for up to `INVOKE_WAIT`. One still running then has reached the app: a press that opened a modal
/// dialog answers only once the dialog closes, and the app goes on answering messages meanwhile, so it counts as
/// done, as it does on macOS; an app that answers nothing more may be stuck in the press's handler, so the press is
/// unconfirmed (`settled`). A wait that ends before the press was sent takes it back, so it never goes after its caller
/// moved on.
fn pressed<P: 'static>(
    element: &Element,
    window: HWND,
    guard: &Guard,
    read: impl FnOnce(&Element) -> windows::core::Result<P> + Send + 'static,
    write: impl FnOnce(P) -> windows::core::Result<()> + Send + 'static,
) -> Outcome<()> {
    const WAITING: u8 = 0;
    const SENT: u8 = 1;
    const GIVEN_UP: u8 = 2;
    let state = Arc::new(AtomicU8::new(WAITING));
    let (sender, receiver) = mpsc::channel();
    let (element_for_thread, theirs, run, deadline) = (element.clone(), Arc::clone(&state), guard.run.id(), guard.deadline);
    std::thread::spawn(move || {
        super::prepare_thread();
        let pattern = match read(&element_for_thread) {
            Ok(pattern) => pattern,
            Err(error) => {
                let _ = sender.send(Detached::Unread(error));
                return;
            }
        };
        let held = if runs::cancelled(run) {
            Some(Failure::refused(codes::TIMEOUT, "click: the action was cancelled before its input was sent"))
        } else if Instant::now() >= deadline {
            Some(Failure::refused(codes::TIMEOUT, "click: the action's time ran out before its input was sent"))
        } else if theirs.compare_exchange(WAITING, SENT, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            // The caller stopped waiting and answered that nothing was sent.
            return;
        } else {
            None
        };
        let _ = sender.send(match held {
            Some(failure) => Detached::Held(failure),
            None => Detached::Sent(write(pattern)),
        });
    });
    let wait = INVOKE_WAIT.min(guard.deadline.saturating_duration_since(Instant::now()));
    match receiver.recv_timeout(wait) {
        Ok(Detached::Unread(error)) => Err(uia::refused(&error, "click")),
        Ok(Detached::Held(failure)) => Err(failure),
        Ok(Detached::Sent(Ok(()))) => Ok(()),
        // The app did not answer the press in time: it has it.
        Ok(Detached::Sent(Err(error))) if error.code() == UIA_E_TIMEOUT => settled(window, guard.deadline, "click", "the press"),
        Ok(Detached::Sent(Err(error))) => Err(uia::failed(&error, "click")),
        Err(_) => {
            if state.compare_exchange(WAITING, GIVEN_UP, Ordering::SeqCst, Ordering::SeqCst).is_err() {
                // Sent, and still running: the app has it.
                return settled(window, guard.deadline, "click", "the press");
            }
            if guard.run.cancelled() {
                Err(Failure::refused(codes::TIMEOUT, "click: the action was cancelled before its input was sent"))
            } else if Instant::now() >= guard.deadline {
                Err(Failure::refused(codes::TIMEOUT, "click: the action's time ran out before its input was sent"))
            } else {
                Err(Failure::refused(codes::APP_UNRESPONSIVE, "click: the app did not answer before the press was sent")
                    .with_details(serde_json::json!({ "retryable": true })))
            }
        }
    }
}

/// Clicks a Win32 button with a posted `BM_CLICK`. A button in a window that is not its app's active one may ignore it,
/// so that window is made the active one of its app first, in place (`in_app`), which leaves it behind the window in
/// front. A hung app is not sent a click it would take only once it recovers.
fn post_click(button: HWND, guard: &Guard) -> Outcome<()> {
    const BM_CLICK: u32 = 0x00F5;
    if hang::hung(button) {
        return Err(hang::unresponsive("click: the app is not responding"));
    }
    guard.go("click")?;
    let window = window_list::root(button);
    let activated = window_list::active_window(window_list::owner_thread(window)) != Some(window)
        && in_app(window, guard.deadline, "click", |window| unsafe {
            let _ = SetActiveWindow(window);
        })?;
    // Activation waits for the app, which may outlast a cancel or the deadline.
    guard.go("click").map_err(|failure| if activated { failure.delivered() } else { failure })?;
    unsafe { PostMessageW(Some(button), BM_CLICK, WPARAM(0), LPARAM(0)) }.map_err(|error| {
        let failure = Failure::refused(codes::ACTION_FAILED, format!("click: {}", error.message()));
        if activated { failure.delivered() } else { failure }
    })
}

/// Whether a window class is Windows' own button, which handles `BM_CLICK`: `Button`, or Windows Forms' subclass of it
/// (`WindowsForms10.BUTTON.app.0.<id>`). Another class with "button" in its name may draw a button of its own and
/// ignore the message.
fn win32_button(class: &str) -> bool {
    let class = class.to_ascii_lowercase();
    class == "button" || (class.starts_with("windowsforms") && class.contains(".button."))
}

/// The outcome of input (`taken`, such as "the press") the app took and has not answered: done when its window closed
/// (the input closed it) or the app still answers messages (a modal dialog it opened runs its own loop), else
/// unconfirmed, as the app may be stuck in the input's handler. The app is asked within `deadline` only.
fn settled(window: HWND, deadline: Instant, what: &str, taken: &str) -> Outcome<()> {
    if !unsafe { IsWindow(Some(window)) }.as_bool() {
        return Ok(());
    }
    let left = u32::try_from(deadline.saturating_duration_since(Instant::now()).as_millis()).unwrap_or(u32::MAX);
    let wait = ANSWER_WAIT_MS.min(left);
    if wait > 0 && hang::answers(window, wait) {
        Ok(())
    } else {
        Err(Failure::unconfirmed(codes::APP_UNRESPONSIVE, format!("{what}: the app took {taken} and has answered nothing since")))
    }
}

/// How long before the deadline a wait that ends in a refusal gives up: the engine cuts the call off at that same
/// deadline, and a refusal that came after it would read as input that may have reached the app.
const ANSWER_MARGIN: Duration = Duration::from_millis(200);

/// How long an app that took input is given to answer a message, to tell a modal dialog from a stuck handler.
const ANSWER_WAIT_MS: u32 = 300;

/// A press: a posted `BM_CLICK` on a Win32 button, `Invoke` on any other button, `Toggle` on a check box, `Select` on a list item or a tab, `Expand` or `Collapse` on
/// a combo box or a menu with a submenu, else the control's default action.
fn click(entry: &Entry, guard: &Guard) -> Outcome<()> {
    let element = &entry.element;
    require_enabled(element, "click")?;
    let control_type = uia::current(element.raw(), UIA_ControlTypePropertyId).ok().and_then(|value| value.int()).map(UIA_CONTROLTYPE_ID);
    // A tap on a text field puts the keyboard there.
    if control_type == Some(UIA_EditControlTypeId) && unsafe { element.raw().CurrentIsKeyboardFocusable() }.is_ok_and(|focusable| focusable.as_bool()) {
        return focus(element, guard, "click");
    }
    // A list item is chosen: a Win32 list's item also offers Invoke, which is its double click.
    if control_type == Some(UIA_ListItemControlTypeId)
        && let Some(item) = pattern::<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId)
    {
        guard.go("click")?;
        choose(element, &item).map_err(|error| uia::failed(&error, "click"))?;
        notify_selection(parent(element).as_ref());
        return Ok(());
    }
    // A button that is a window of its own takes a posted `BM_CLICK`, as from a click on it, which leaves its window
    // behind and is handled in the app's own time. A press through `IAccessible` or a pattern answers only once the app's
    // click handler returns, which for one that opens a modal dialog is once the dialog closes; until then this
    // driver's other calls to the app wait behind it, so the dialog could be neither read nor closed.
    if control_type == Some(UIA_ButtonControlTypeId)
        && let Some(hwnd) = element.native_window().filter(|hwnd| win32_button(&window_list::class_name(*hwnd)))
    {
        return post_click(hwnd, guard);
    }
    // A control UI Automation's proxies serve is pressed through its default action, which leaves its window behind.
    if default_action(element).is_some() {
        guard.go("click")?;
        return pressed(
            element,
            window_list::handle(entry.home.window()),
            guard,
            |element| unsafe { element.raw().GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId) },
            |legacy| unsafe { legacy.DoDefaultAction() },
        );
    }
    if pattern::<IUIAutomationInvokePattern>(element, UIA_InvokePatternId).is_some() {
        guard.go("click")?;
        return pressed(
            element,
            window_list::handle(entry.home.window()),
            guard,
            |element| unsafe { element.raw().GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) },
            |invoke| unsafe { invoke.Invoke() },
        );
    }
    if let Some(toggle) = pattern::<IUIAutomationTogglePattern>(element, UIA_TogglePatternId) {
        guard.go("click")?;
        return unsafe { toggle.Toggle() }.map_err(|error| uia::failed(&error, "click"));
    }
    if let Some(item) = pattern::<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId) {
        guard.go("click")?;
        return choose(element, &item).map_err(|error| uia::failed(&error, "click"));
    }
    if let Some(expand) = pattern::<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId) {
        let state = unsafe { expand.CurrentExpandCollapseState() }.map_err(|error| uia::refused(&error, "click"))?;
        guard.go("click")?;
        let outcome = if state == ExpandCollapseState_Collapsed { unsafe { expand.Expand() } } else { unsafe { expand.Collapse() } };
        return outcome.map_err(|error| uia::failed(&error, "click"));
    }
    if let Some(legacy) = pattern::<IUIAutomationLegacyIAccessiblePattern>(element, UIA_LegacyIAccessiblePatternId) {
        let action = unsafe { legacy.CurrentDefaultAction() }.map(|action| String::from_utf16_lossy(&action)).unwrap_or_default();
        if !action.is_empty() {
            guard.go("click")?;
            return unsafe { legacy.DoDefaultAction() }.map_err(|error| uia::failed(&error, "click"));
        }
    }
    Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the element takes no press"))
}

/// Selects an item, as a click on it does. An item UI Automation's proxies serve is selected through its `IAccessible`
/// with `SELFLAG_TAKESELECTION`, which moves no focus, since their `Select` brings the list's window to the front
/// first; it takes `Select` when its `IAccessible` cannot select.
fn choose(element: &Element, item: &IUIAutomationSelectionItemPattern) -> windows::core::Result<()> {
    if proxied(element)
        && let Some(legacy) = pattern::<IUIAutomationLegacyIAccessiblePattern>(element, UIA_LegacyIAccessiblePatternId)
        && unsafe { legacy.Select(SELFLAG_TAKESELECTION as i32) }.is_ok()
    {
        return Ok(());
    }
    unsafe { item.Select() }
}

/// A context menu asked of a control's own window, as a right click or the Menu key asks for it, at the control's
/// center. A control with no window of its own (WPF, UWP) takes it only through the real pointer. The request is
/// posted: when this returns it waits in the app's queue, and the menu shows once the app handles it, which the
/// engine's reads poll for.
fn right_click(entry: &Entry, guard: &Guard) -> Outcome<()> {
    let element = &entry.element;
    let hwnd = element
        .native_window()
        .ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, "the control has no window of its own to ask for its context menu"))?;
    let (x, y) = bounds(element).map(|rect| rect.center()).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the control has no place on screen"))?;
    guard.go("right click")?;
    // A right click activates the window it lands in, and an app opens its menu from its active window (Windows Forms
    // owns a context menu by it, and one opened with none is no popup of the window). The window is made the active one
    // of its app, which leaves it behind the window in front.
    let window = window_list::root(hwnd);
    let activated = window_list::active_window(window_list::owner_thread(window)) != Some(window)
        && in_app(window, guard.deadline, "right click", |window| unsafe {
            let _ = SetActiveWindow(window);
        })?;
    // Activation waits for the app, which may outlast a cancel or the deadline.
    guard.go("right click").map_err(|failure| if activated { failure.delivered() } else { failure })?;
    let point = ((y as i32 as u32 & 0xFFFF) << 16) | (x as i32 as u32 & 0xFFFF);
    unsafe { PostMessageW(Some(hwnd), WM_CONTEXTMENU, WPARAM(hwnd.0 as usize), LPARAM(point as i32 as isize)) }.map_err(|error| {
        let failure = Failure::refused(codes::ACTION_FAILED, format!("right click: {}", error.message()));
        if activated { failure.delivered() } else { failure }
    })?;
    Ok(())
}

/// Sets a text field's whole text through the Value pattern.
fn set_text(element: &Element, text: &str, guard: &Guard, what: &str) -> Outcome<()> {
    require_enabled(element, what)?;
    let wide = super::text_arg(text, what)?;
    let value: IUIAutomationValuePattern =
        pattern(element, UIA_ValuePatternId).ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("{what}: the control holds no text")))?;
    if unsafe { value.CurrentIsReadOnly() }.is_ok_and(|read_only| read_only.as_bool()) {
        return Err(Failure::refused(codes::ACTION_FAILED, format!("{what}: the field is read-only")));
    }
    // A field UI Automation's proxies serve takes its text through its `IAccessible`, which leaves its window behind. It
    // is focused first, in place, as their `SetValue` focuses it: a key pressed next goes to the field.
    let legacy = proxied(element).then(|| pattern::<IUIAutomationLegacyIAccessiblePattern>(element, UIA_LegacyIAccessiblePatternId)).flatten();
    guard.go(what)?;
    match legacy {
        Some(legacy) => {
            if let Some(hwnd) = element.native_window() {
                let focused = in_app(hwnd, guard.deadline, what, |hwnd| unsafe {
                    let _ = SetFocus(Some(hwnd));
                })?;
                // Focusing waits for the app, which may outlast a cancel or the deadline.
                guard.go(what).map_err(|failure| if focused { failure.delivered() } else { failure })?;
            }
            unsafe { legacy.SetValue(PCWSTR(wide.as_ptr())) }.map_err(|error| uia::failed(&error, what))
        }
        None => unsafe { value.SetValue(&BSTR::from(text)) }.map_err(|error| uia::failed(&error, what)),
    }
}

/// Sets a value: a field's text, or a slider's or a spinner's number.
fn set_value(element: &Element, text: &str, guard: &Guard) -> Outcome<()> {
    if let Some(range) = pattern::<IUIAutomationRangeValuePattern>(element, UIA_RangeValuePatternId)
        && pattern::<IUIAutomationValuePattern>(element, UIA_ValuePatternId)
            .is_none_or(|value| unsafe { value.CurrentIsReadOnly() }.is_ok_and(|read_only| read_only.as_bool()))
    {
        let number: f64 = text.trim().parse().map_err(|_| Failure::refused(codes::INVALID_ARGS, format!("\"{text}\" is not a number the control takes")))?;
        require_enabled(element, "set the value")?;
        guard.go("set the value")?;
        return unsafe { range.SetValue(number) }.map_err(|error| uia::failed(&error, "set the value"));
    }
    set_text(element, text, guard, "set the value")
}

/// Checks or unchecks a check box, toggling it until it shows the state asked for (a three-state box passes through
/// its mixed state), or selects a radio button.
fn check(element: &Element, on: bool, guard: &Guard) -> Outcome<()> {
    require_enabled(element, "check")?;
    if let Some(toggle) = pattern::<IUIAutomationTogglePattern>(element, UIA_TogglePatternId) {
        let wanted = if on { ToggleState_On } else { ToggleState_Off };
        // A box UI Automation's proxies serve toggles through its default action, which leaves its window behind.
        let legacy = default_action(element);
        let press = || match &legacy {
            Some(legacy) => unsafe { legacy.DoDefaultAction() },
            None => unsafe { toggle.Toggle() },
        };
        let read = || unsafe { toggle.CurrentToggleState() }.ok();
        let mut state = unsafe { toggle.CurrentToggleState() }.map_err(|error| uia::refused(&error, "check"))?;
        // A press moves the box one state on (a three-state box passes through its mixed state), so it takes up to
        // three; each waits for the box to show its new state, and a press that changed nothing ends it.
        for attempt in 0..3 {
            if state == wanted {
                return Ok(());
            }
            if attempt == 0 {
                guard.go("check")?;
                // A dialog may have set the box while this waited, and pressing it then would undo that.
                state = read().unwrap_or(state);
                if state == wanted {
                    return Ok(());
                }
                guard.live("check")?;
            } else if guard.run.cancelled() || Instant::now() >= guard.deadline {
                return Err(Failure::unconfirmed(codes::TIMEOUT, "check: the action was cancelled or ran out of time before the box showed its state"));
            }
            press().map_err(|error| if attempt == 0 { uia::failed(&error, "check") } else { uia::failed(&error, "check").delivered() })?;
            let before = state;
            let mut now = None;
            if !until(guard.deadline, || {
                now = read();
                now.is_some_and(|now| now != before)
            }) {
                return Err(Failure::unconfirmed(codes::ACTION_FAILED, "check: the box did not change its state when pressed"));
            }
            state = now.unwrap_or(before);
        }
        if state == wanted {
            return Ok(());
        }
        return Err(Failure::unconfirmed(codes::ACTION_FAILED, "the box did not take the state asked for"));
    }
    if let Some(item) = pattern::<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId) {
        let selected = unsafe { item.CurrentIsSelected() }.map_err(|error| uia::refused(&error, "check"))?.as_bool();
        if selected == on {
            return Ok(());
        }
        if !on {
            return Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "a radio button is unchecked by checking another"));
        }
        guard.go("check")?;
        // A radio button UI Automation's proxies serve is pressed through its default action, which leaves its window behind.
        if let Some(legacy) = default_action(element) {
            return unsafe { legacy.DoDefaultAction() }.map_err(|error| uia::failed(&error, "check"));
        }
        return unsafe { item.Select() }.map_err(|error| uia::failed(&error, "check"));
    }
    Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the element has no checked state"))
}

/// Selects a field's whole text: the Text pattern's document range, else an edit control's own message.
fn select_all(element: &Element, guard: &Guard) -> Outcome<()> {
    if let Some(text) = pattern::<IUIAutomationTextPattern>(element, UIA_TextPatternId) {
        let range = unsafe { text.DocumentRange() }.map_err(|error| uia::refused(&error, "select all"))?;
        guard.go("select all")?;
        return unsafe { range.Select() }.map_err(|error| uia::failed(&error, "select all"));
    }
    if let Some(hwnd) = element.native_window()
        && window_list::class_name(hwnd).to_ascii_lowercase().contains("edit")
    {
        const EM_SETSEL: u32 = 0x00B1;
        guard.go("select all")?;
        let mut result = 0usize;
        let sent = unsafe { SendMessageTimeoutW(hwnd, EM_SETSEL, WPARAM(0), LPARAM(-1), SMTO_ABORTIFHUNG, IDLE_WAIT_MS, Some(&mut result)) };
        return if sent.0 == 0 { Err(Failure::unconfirmed(codes::ACTION_FAILED, "the field did not answer the selection")) } else { Ok(()) };
    }
    Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the control has no text to select"))
}

/// Sends a message to a control of another app and waits for its answer, or `None` when the app did not answer.
fn ask(hwnd: HWND, message: u32, wparam: usize, lparam: isize) -> Option<isize> {
    let mut result = 0usize;
    let sent = unsafe { SendMessageTimeoutW(hwnd, message, WPARAM(wparam), LPARAM(lparam), SMTO_ABORTIFHUNG, IDLE_WAIT_MS, Some(&mut result)) };
    (sent.0 != 0).then_some(result as isize)
}

/// Scrolls a container by `pages` of its view in `direction`, through the Scroll pattern.
fn scroll(element: &Element, direction: &str, pages: f64, guard: &Guard) -> Outcome<()> {
    let scroll: IUIAutomationScrollPattern =
        pattern(element, UIA_ScrollPatternId).ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, "the element does not scroll"))?;
    let vertical = matches!(direction, "up" | "down");
    let sign = if matches!(direction, "down" | "right") {
        1.0
    } else if matches!(direction, "up" | "left") {
        -1.0
    } else {
        return Err(Failure::refused(codes::INVALID_ARGS, format!("no scroll direction \"{direction}\"")));
    };
    let read = |what: &str| {
        Failure::refused(codes::APP_UNRESPONSIVE, format!("scroll: the app did not answer {what}")).with_details(serde_json::json!({ "retryable": true }))
    };
    let (scrollable, percent, view) = unsafe {
        if vertical {
            (
                scroll.CurrentVerticallyScrollable().map_err(|_| read("whether it scrolls"))?,
                scroll.CurrentVerticalScrollPercent().map_err(|_| read("where it is"))?,
                scroll.CurrentVerticalViewSize().map_err(|_| read("its view"))?,
            )
        } else {
            (
                scroll.CurrentHorizontallyScrollable().map_err(|_| read("whether it scrolls"))?,
                scroll.CurrentHorizontalScrollPercent().map_err(|_| read("where it is"))?,
                scroll.CurrentHorizontalViewSize().map_err(|_| read("its view"))?,
            )
        }
    };
    if !scrollable.as_bool() {
        return Err(Failure::refused(
            codes::ACTION_NOT_SUPPORTED,
            format!("the element does not scroll {}", if vertical { "vertically" } else { "horizontally" }),
        ));
    }
    let target = scroll_target(percent, view, sign * pages);
    guard.go("scroll")?;
    if proxied(element)
        && let Some(hwnd) = element.native_window()
        && let Some(outcome) = scroll_in_place(hwnd, vertical, target)
    {
        return outcome;
    }
    let outcome = if vertical {
        unsafe { scroll.SetScrollPercent(UIA_ScrollPatternNoScroll, target) }
    } else {
        unsafe { scroll.SetScrollPercent(target, UIA_ScrollPatternNoScroll) }
    };
    outcome.map_err(|error| uia::failed(&error, "scroll"))
}

/// Where a scroll by `pages` of the view ends, as a percent of the scrollable range. `ScrollPercent` runs over the range
/// the content scrolls (the content less the view), and `ViewSize` is the view as a percent of the whole content, so a
/// page is `view / (100 - view)` of the range, as macOS reckons a page against the content less the view. A view
/// UI Automation does not report (no size, or the whole content) moves a quarter of the range per page.
fn scroll_target(percent: f64, view: f64, pages: f64) -> f64 {
    let page = if view > 0.0 && view < 100.0 { view / (100.0 - view) * 100.0 } else { 25.0 };
    (percent + pages * page).clamp(0.0, 100.0)
}

/// Scrolls a control that is a window of its own to `percent` of its range with its own scroll messages, as the end
/// of a drag of its scroll box does, which leaves its window behind: UI Automation's proxies bring the window to the
/// front before they scroll. `None`, with nothing sent, when the window has no scroll bar of its own to read (one that
/// is a control of its own) or a position the message cannot carry; `None` too when the control took the messages and
/// stayed where it was, as one that reads the position only from a drag in progress does: the Scroll pattern scrolls
/// those.
fn scroll_in_place(hwnd: HWND, vertical: bool, percent: f64) -> Option<Outcome<()>> {
    let bar = if vertical { SB_VERT } else { SB_HORZ };
    let read = || {
        let mut info = SCROLLINFO { cbSize: size_of::<SCROLLINFO>() as u32, fMask: SIF_ALL, ..Default::default() };
        unsafe { GetScrollInfo(hwnd, bar, &mut info) }.ok().map(|()| info)
    };
    let info = read()?;
    let span = (info.nMax - info.nMin + 1 - info.nPage as i32).max(0);
    let position = info.nMin + (percent / 100.0 * f64::from(span)).round() as i32;
    if !(0..=0xFFFF).contains(&position) {
        return None;
    }
    if position == info.nPos {
        return Some(Ok(()));
    }
    let message = if vertical { WM_VSCROLL } else { WM_HSCROLL };
    for command in [SB_THUMBPOSITION.0 as usize | (position as usize) << 16, SB_ENDSCROLL.0 as usize] {
        if ask(hwnd, message, command, 0).is_none() {
            return Some(Err(Failure::unconfirmed(codes::ACTION_FAILED, "scroll: the control did not answer")));
        }
    }
    read().is_some_and(|after| after.nPos != info.nPos).then_some(Ok(()))
}

/// Whether the thread focus `focus` still belongs to the native control `expected` (`expected` itself or a child window
/// inside it, such as an editable combo box's text field).
fn matches_native_focus(expected: HWND, focus: Option<HWND>, is_child: impl FnOnce(HWND, HWND) -> bool) -> bool {
    focus.is_some_and(|focus| focus == expected || is_child(expected, focus))
}

/// Whether a control holds its app's keyboard focus. A control that is a window of its own holds it when its thread's
/// focus is that window or one inside it (an editable combo box's field), which Windows keeps while the app is in the
/// background; UI Automation's flag lags a focus change, so the control that just lost the focus still reads as
/// holding it. Any other control holds it by UI Automation's flag.
fn holds_focus(element: &Element) -> bool {
    if let Some(hwnd) = element.native_window() {
        return matches_native_focus(hwnd, window_list::focus_window(window_list::owner_thread(hwnd)), |parent, child| {
            unsafe { IsChild(parent, child) }.as_bool()
        });
    }
    unsafe { element.raw().CurrentHasKeyboardFocus() }.is_ok_and(|focused| focused.as_bool())
}

/// Types text into a focused control without moving focus back to it: if focus moved since the snapshot (for example
/// in a window activation or delete handler), typing is refused instead of calling `SetFocus`.
fn type_into(entry: &Entry, text: &str, physical: bool, guard: &Guard) -> Outcome<()> {
    let hwnd = window_list::find(entry.pid, entry.home.window())?;
    type_in_window(entry.pid, entry.home.window(), hwnd, Some(&entry.element), text, physical, guard)
}

/// Outcome of checking whether `hwnd` still owns keyboard input for background window-level typing, and which HWND
/// should receive the next posted key.
#[derive(Debug, PartialEq, Eq)]
enum WindowKeyTarget {
    /// Post to this HWND (`hwnd` itself or a focused child inside it).
    Post(HWND),
    /// Another window on the thread or in the same process holds the keyboard.
    NotKeyWindow,
}

/// Resolves the posted-key target for `hwnd` given the thread's active and focused windows and the current foreground
/// window's owning process and top-level root.
fn background_key_target(
    hwnd: HWND,
    pid: i32,
    active: Option<HWND>,
    focus: Option<HWND>,
    focus_root: Option<HWND>,
    foreground_pid: Option<i32>,
    foreground_root: Option<HWND>,
) -> WindowKeyTarget {
    if active.is_some_and(|active| active != hwnd) {
        return WindowKeyTarget::NotKeyWindow;
    }
    if focus.is_some() && focus_root != Some(hwnd) {
        return WindowKeyTarget::NotKeyWindow;
    }
    if foreground_pid == Some(pid) && foreground_root != Some(hwnd) {
        return WindowKeyTarget::NotKeyWindow;
    }
    WindowKeyTarget::Post(focus.unwrap_or(hwnd))
}

/// Whether `hwnd` itself (or a child control inside it, never an owned dialog or other top-level window) holds the
/// foreground for physical window-level typing.
fn exact_foreground(hwnd: HWND, foreground_root: Option<HWND>) -> bool {
    foreground_root == Some(hwnd)
}

/// Validates physical typing for `hwnd`: checks exact foreground ownership, runs `validate` (which may wait on UI
/// Automation and observe thread state), and rechecks exact foreground ownership immediately after so a foreground
/// switch during UIA never sends physical keys to another app or an owned dialog. Returns the validated route, the
/// thread state from `validate`, and the exact foreground HWND confirmed by that final check.
fn resolve_physical_route<S>(
    hwnd: HWND,
    validate: impl FnOnce() -> Outcome<S>,
    read_foreground: impl Fn() -> Option<(HWND, HWND)>,
) -> Outcome<(Route, S, HWND)> {
    if !exact_foreground(hwnd, read_foreground().map(|(_, root)| root)) {
        return Err(Failure::refused(codes::ACTION_FAILED, "type: another window came to the front"));
    }
    let state = validate()?;
    let Some((foreground, root)) = read_foreground() else {
        return Err(Failure::refused(codes::ACTION_FAILED, "type: another window came to the front"));
    };
    if !exact_foreground(hwnd, Some(root)) {
        return Err(Failure::refused(codes::ACTION_FAILED, "type: another window came to the front"));
    }
    Ok((Route::Physical, state, foreground))
}

/// Resolves the posted-key target for background typing from a single observation of thread/foreground state,
/// rejecting focus shifts away from `require_initial_native` before key 1 while preserving per-key retargeting after
/// key 1 (for example after `Tab`).
#[allow(clippy::too_many_arguments)]
fn resolve_background_route(
    hwnd: HWND,
    pid: i32,
    active: Option<HWND>,
    focus: Option<HWND>,
    focus_root: Option<HWND>,
    foreground_pid: Option<i32>,
    foreground_root: Option<HWND>,
    require_initial_native: Option<HWND>,
    is_child: impl FnOnce(HWND, HWND) -> bool,
    takes_input: impl FnOnce(HWND) -> bool,
) -> Outcome<Route> {
    match background_key_target(hwnd, pid, active, focus, focus_root, foreground_pid, foreground_root) {
        WindowKeyTarget::NotKeyWindow => Err(not_key_window()),
        WindowKeyTarget::Post(target) => {
            if let Some(expected) = require_initial_native
                && !matches_native_focus(expected, focus, is_child)
            {
                return Err(Failure::refused(codes::ACTION_FAILED, "type: the control lost the keyboard focus"));
            }
            if !takes_input(target) {
                return Err(Failure::refused(codes::ACTION_FAILED, "type: the control that has keyboard focus is disabled"));
            }
            Ok(Route::Window(target))
        }
    }
}

fn not_key_window() -> Failure {
    Failure::refused(codes::ACTION_FAILED, "the window is not the app's key window, so keys sent to the app would land elsewhere")
        .with_details(serde_json::json!({ "cause": "exact_window_focus_unconfirmed" }))
}

/// Types text into a window of `pid` without naming a focused control: posted to the control that holds its thread's
/// focus (or the window itself) only while `hwnd` is the app's key window, or with physical input through the real
/// keyboard into `hwnd` itself brought forward.
pub fn type_window(pid: i32, window: u32, text: &str, physical: bool, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    // A call given up on before it began reads nothing either.
    guard.live("type")?;
    let hwnd = window_list::find(pid, window)?;
    guard.needs_input(hwnd, codes::WINDOW_NOT_FOUND);
    type_in_window(pid, window, hwnd, None, text, physical, &guard)
}

/// How long Windows typing waits after a posted `Tab` or `Return` for the app to process a focus or window change
/// before resolving the next key's target.
const FOCUS_KEY_SETTLE: Duration = Duration::from_millis(100);

/// How often `FOCUS_KEY_SETTLE` polls the app's thread focus and foreground window.
const FOCUS_KEY_POLL: Duration = Duration::from_millis(2);

/// Tracks whether `Tab` or `Return` previously left focus unchanged on the current target so repeated newlines in a
/// multiline edit box (or tabs in an editor) drop from `FOCUS_KEY_SETTLE` to `FOCUS_KEY_POLL`, resetting whenever
/// focus or active window changes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FocusKeySettle {
    quiet_tab: bool,
    quiet_return: bool,
}

impl FocusKeySettle {
    fn wait_for(self, key: FocusKey) -> Duration {
        let quiet = match key {
            FocusKey::Tab => self.quiet_tab,
            FocusKey::Return => self.quiet_return,
        };
        if quiet { FOCUS_KEY_POLL } else { FOCUS_KEY_SETTLE }
    }

    fn record(&mut self, key: FocusKey, changed: bool) {
        if changed {
            self.quiet_tab = false;
            self.quiet_return = false;
        } else {
            match key {
                FocusKey::Tab => self.quiet_tab = true,
                FocusKey::Return => self.quiet_return = true,
            }
        }
    }
}

/// Validates a UIA focused element belonging to the target process: refuses when its native window belongs to another
/// window of the app, and refuses when a focused element inside `hwnd` is disabled.
fn check_uia_focused_element(hwnd: HWND, focused_root: Option<HWND>, in_target_foreground: bool, is_enabled: impl FnOnce() -> bool) -> Outcome<()> {
    let same_window = match focused_root {
        Some(root) if root == hwnd => true,
        Some(_) => {
            return Err(Failure::refused(codes::ACTION_FAILED, "type: the control that has keyboard focus belongs to another window"));
        }
        None => in_target_foreground,
    };
    if same_window && !is_enabled() {
        return Err(Failure::refused(codes::ACTION_FAILED, "type: the control that has keyboard focus is disabled"));
    }
    Ok(())
}

/// Shared implementation for control-targeted (`element = Some`) and window-level (`element = None`) typing.
/// Never steals or restores focus with `SetFocus`: when `element` is given, it must still hold keyboard focus before
/// the first key, and each subsequent key checks key-window/foreground ownership and disabled state.
fn type_in_window(pid: i32, window: u32, hwnd: HWND, element: Option<&Element>, text: &str, physical: bool, guard: &Guard) -> Outcome<()> {
    if let Some(el) = element {
        require_enabled(el, "type")?;
    }
    guard.go("type")?;
    let moved = if physical {
        let moved = !exact_foreground(hwnd, window_list::foreground().map(window_list::root));
        bring_forward(hwnd, guard)?;
        moved
    } else {
        false
    };
    let after = |failure: Failure| if moved { failure.delivered() } else { failure };
    // When this thread reports no active window of its own, check whether another window of the same process (for
    // example on another UI thread) is focused.
    if !physical {
        let thread = window_list::owner_thread(hwnd);
        if window_list::active_window(thread).is_none() && window_list::list(pid)?.iter().any(|other| other.is_focused && other.id != window.to_string()) {
            return Err(not_key_window());
        }
    }
    let check_uia_disabled = || -> Outcome<()> {
        if let Ok(automation) = uia::automation()
            && let Ok(focused) = unsafe { automation.GetFocusedElement() }
            && unsafe { focused.CurrentProcessId() }.ok() == Some(pid)
        {
            let focused = Element::new(focused);
            let focused_root = focused.native_window().map(window_list::root);
            let in_target_foreground = physical || exact_foreground(hwnd, window_list::foreground().map(window_list::root));
            check_uia_focused_element(hwnd, focused_root, in_target_foreground, || enabled(&focused))?;
        }
        Ok(())
    };
    // Tracks whether the first key has already passed its initial validation, the active/focus/foreground snapshot
    // before each key, and whether an earlier Tab/Return left focus unchanged on the current target.
    let sent_any = Cell::new(false);
    let last_state: Cell<(Option<HWND>, Option<HWND>, Option<HWND>)> = Cell::new((None, None, None));
    let focus_settle = Cell::new(FocusKeySettle::default());
    let record_state = |next: (Option<HWND>, Option<HWND>, Option<HWND>)| {
        if sent_any.get() && last_state.get() != next {
            focus_settle.set(FocusKeySettle::default());
        }
        last_state.set(next);
    };
    let resolve_route = |require_initial_focus: bool| -> Outcome<Route> {
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err(Failure::refused(codes::WINDOW_NOT_FOUND, "type: the window closed"));
        }
        if !window_list::takes_input(hwnd) {
            return Err(Failure::refused(codes::ACTION_FAILED, "type: the window is disabled, as it is while a dialog is open over it"));
        }
        let expected_native = if require_initial_focus { element.and_then(Element::native_window) } else { None };
        let check_element = || -> Outcome<()> {
            if let Some(el) = element {
                let focused = holds_focus(el);
                if require_initial_focus && !focused {
                    return Err(Failure::refused(codes::ACTION_FAILED, "type: the control lost the keyboard focus"));
                }
                if focused && !enabled(el) {
                    return Err(Failure::refused(codes::ACTION_FAILED, "type: the control that has keyboard focus is disabled"));
                }
            }
            Ok(())
        };
        let thread = window_list::owner_thread(hwnd);
        if physical {
            let (route, (active, focus), foreground) = resolve_physical_route(
                hwnd,
                || {
                    // Revalidate UIA enabled state first, then verify the requested control and final thread focus
                    // before the final foreground check so focus shifts during UIA cannot redirect key 1.
                    check_uia_disabled()?;
                    check_element()?;
                    let active = window_list::active_window(thread);
                    let focus = window_list::focus_window(thread);
                    if let Some(expected) = expected_native
                        && !matches_native_focus(expected, focus, |parent, child| unsafe { IsChild(parent, child) }.as_bool())
                    {
                        return Err(Failure::refused(codes::ACTION_FAILED, "type: the control lost the keyboard focus"));
                    }
                    if let Some(target) = focus.filter(|focus| window_list::root(*focus) == hwnd)
                        && !window_list::takes_input(target)
                    {
                        return Err(Failure::refused(codes::ACTION_FAILED, "type: the control that has keyboard focus is disabled"));
                    }
                    Ok((active, focus))
                },
                || window_list::foreground().map(|fg| (fg, window_list::root(fg))),
            )?;
            record_state((active, focus, Some(foreground)));
            Ok(route)
        } else {
            // Always revalidate UIA enabled state before checking the requested control and reading the final HWND
            // route, so logical UIA controls sharing one host HWND are checked on every key and focus shifts during
            // UIA cannot redirect key 1 to another child.
            check_uia_disabled()?;
            check_element()?;
            let active = window_list::active_window(thread);
            let focus = window_list::focus_window(thread);
            let focus_root = focus.map(window_list::root);
            let foreground = window_list::foreground();
            let foreground_root = foreground.map(window_list::root);
            let foreground_pid = foreground.map(window_list::owner_pid);
            record_state((active, focus, foreground));
            resolve_background_route(
                hwnd,
                pid,
                active,
                focus,
                focus_root,
                foreground_pid,
                foreground_root,
                expected_native,
                |parent, child| unsafe { IsChild(parent, child) }.as_bool(),
                window_list::takes_input,
            )
        }
    };
    let after_focus_key = |key: FocusKey| {
        let (before_active, before_focus, before_foreground) = last_state.get();
        let mut state = focus_settle.get();
        let settle = guard.deadline.min(Instant::now() + state.wait_for(key));
        let thread = window_list::owner_thread(hwnd);
        let mut changed = false;
        while Instant::now() < settle && !guard.run.cancelled() {
            sleep(FOCUS_KEY_POLL);
            changed = !unsafe { IsWindow(Some(hwnd)) }.as_bool()
                || !window_list::takes_input(hwnd)
                || window_list::focus_window(thread) != before_focus
                || window_list::active_window(thread) != before_active
                || window_list::foreground() != before_foreground;
            if changed {
                break;
            }
        }
        if !guard.run.cancelled() {
            state.record(key, changed);
            focus_settle.set(state);
        }
    };
    // Validate once before the loop so an empty text still refuses stale focus, an inactive window, or a disabled control.
    resolve_route(true).map_err(after)?;
    let still = || -> Outcome<Route> {
        let route = resolve_route(!sent_any.get())?;
        sent_any.set(true);
        Ok(route)
    };
    input::type_text(text, &guard.run, guard.deadline, &still, &after_focus_key).map_err(after)
}

/// Presses a key combo into a window. A key alone is posted to the control that holds the window's focus, which the
/// app handles in the background, and so is a capital letter; any other combo with a modifier needs the keyboard's own
/// state, so it goes only with physical input, through the real keyboard into the window brought forward. Without it,
/// such a combo is refused even when the window happens to be in front, so a test does the same wherever it runs. `focused_ref` names a control that must still hold the focus when the key goes.
/// The key is queued for the app when this returns, not yet handled; the engine's reads poll for its effect, as they
/// do on macOS, where events posted to an app are handled later too.
/// `_paste` is for macOS, where a Paste into an app in the background is done through accessibility; this answers no
/// copied text, since a Copy here goes through the keyboard.
#[allow(clippy::too_many_arguments)]
pub fn press(
    pid: i32,
    window: u32,
    combo: &str,
    physical: bool,
    focused_ref: Option<&str>,
    _paste: Option<&str>,
    input_id: Option<u32>,
    deadline: Instant,
) -> Outcome<Option<String>> {
    let guard = Guard::new(input_id, deadline);
    let combo: Combo = input::parse_combo(combo)?;
    let hwnd = window_list::find(pid, window)?;
    guard.needs_input(hwnd, codes::WINDOW_NOT_FOUND);
    let focused = focused_ref.map(resolve).transpose()?;
    let lost_focus = || Failure::refused(codes::ACTION_FAILED, "press: the control no longer holds the keyboard focus");
    if focused.as_ref().is_some_and(|entry| !holds_focus(&entry.element)) {
        return Err(lost_focus());
    }
    if physical {
        guard.go("press")?;
        // Bringing the window forward activates it, which the app hears of: a failure after that may have reached it.
        let moved = !in_front(hwnd);
        bring_forward(hwnd, &guard)?;
        let after = |failure: Failure| if moved { failure.delivered() } else { failure };
        // Activation takes time, and the app's handler may move its focus: the focus, the front window, and the run are
        // checked again right before the keys go, the run last, since the focus read can wait on UI Automation.
        if focused.as_ref().is_some_and(|entry| !holds_focus(&entry.element)) {
            return Err(after(lost_focus()));
        }
        if !in_front(hwnd) {
            return Err(after(Failure::refused(codes::ACTION_FAILED, "press: another window came to the front")));
        }
        guard.go("press").map_err(after)?;
        input::press_physical(&combo).map_err(after)?;
    } else if combo.held() {
        return Err(Failure::refused(
            codes::ACTION_NOT_SUPPORTED,
            "a key combo with a modifier (other than Shift with a letter) needs the real keyboard, which only desktop({ physicalInput: true }) uses",
        ));
    } else {
        guard.go("press")?;
        if focused.as_ref().is_some_and(|entry| !holds_focus(&entry.element)) {
            return Err(lost_focus());
        }
        guard.live("press")?;
        let target = window_list::focus_window(window_list::owner_thread(hwnd)).filter(|focus| window_list::root(*focus) == hwnd).unwrap_or(hwnd);
        input::post_key(target, &combo)?;
    }
    Ok(None)
}

/// Whether the window, or a window of its app it owns or is owned by, is the one in front, the one physical keys go to.
fn in_front(hwnd: HWND) -> bool {
    window_list::foreground().is_some_and(|foreground| window_list::root_owner(foreground) == window_list::root_owner(hwnd))
}

/// Brings a window forward and makes it the one keys go to, or fails. Nothing waits on an app with no time limit: a
/// window Windows reads as hung is refused, a minimized one is restored without waiting for it (`ShowWindowAsync`), and the step
/// that shares the front app's input state runs bounded (`hang::bounded`), since that app may not respond either. The
/// run is checked between the steps; a failure after Windows was asked to bring the window forward may yet reach the
/// app.
fn bring_forward(hwnd: HWND, guard: &Guard) -> Outcome<()> {
    const WHAT: &str = "bring the window forward";
    if hang::hung(hwnd) {
        return Err(hang::unresponsive(format!("{WHAT}: the app is not responding")));
    }
    let forward = || {
        let foreground = window_list::foreground();
        foreground == Some(hwnd)
            || foreground.is_some_and(|foreground| window_list::root_owner(foreground) == hwnd || unsafe { GetLastActivePopup(hwnd) } == foreground)
    };
    let within = |wait: u64| (Instant::now() + Duration::from_millis(wait)).min(guard.deadline);
    if unsafe { IsIconic(hwnd) }.as_bool() {
        unsafe {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
        }
    }
    if forward() {
        return Ok(());
    }
    unsafe {
        let _ = SetForegroundWindow(hwnd);
    }
    if !until(within(300), forward) {
        guard.go(WHAT).map_err(Failure::delivered)?;
        // Windows lets only the app in front give the foreground away. A thread that shares the front app's input
        // state may, which is how a tool brings another app forward; calls made while it shares that state wait on the
        // front app too.
        let front = window_list::foreground();
        if front.is_some_and(hang::hung) {
            return Err(hang::unresponsive(format!("{WHAT}: the window in front is not responding, so it cannot give the foreground away")).delivered());
        }
        let theirs = front.map(window_list::owner_thread).unwrap_or(0);
        let window = hwnd.0 as isize;
        let wait = Duration::from_millis(1_000).min(guard.deadline.saturating_duration_since(Instant::now()));
        let shared = hang::bounded(hang::Kind::Forward, 0, wait, move || unsafe {
            let hwnd = HWND(window as *mut _);
            let ours = GetCurrentThreadId();
            // A thread needs a message queue to share input state; peeking at it makes one.
            let mut message = MSG::default();
            let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
            let attached = theirs != 0 && theirs != ours && AttachThreadInput(ours, theirs, true).as_bool();
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            if attached {
                let _ = AttachThreadInput(ours, theirs, false);
            }
        });
        match shared {
            hang::Bounded::Done(()) => {}
            hang::Bounded::Busy => {
                return Err(hang::unresponsive(format!("{WHAT}: an earlier attempt still waits on an app that does not respond")).delivered());
            }
            hang::Bounded::TimedOut => return Err(hang::unresponsive(format!("{WHAT}: an app did not answer in time")).delivered()),
        }
    }
    if !until(within(500), forward) {
        guard.go(WHAT).map_err(Failure::delivered)?;
        // UI Automation bounds its own calls (`uia::automation`'s timeouts).
        if let Ok(automation) = uia::automation()
            && let Ok(window) = unsafe { automation.ElementFromHandle(hwnd) }
        {
            let _ = unsafe { window.SetFocus() };
        }
    }
    if until(within(500), forward) { Ok(()) } else { Err(Failure::refused(codes::ACTION_FAILED, "Windows did not bring the window forward")) }
}

/// Brings a window and its app forward.
pub fn focus_window(pid: i32, window: u32, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    let hwnd = window_list::find(pid, window)?;
    guard.go("bring the window forward")?;
    bring_forward(hwnd, &guard)
}

/// Closes a window as its close button does (the system menu's Close), and waits for it to go.
pub fn close_window(pid: i32, window: u32, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    guard.go("close the window")?;
    let hwnd = window_list::find(pid, window)?;
    if unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 } & WS_SYSMENU.0 == 0 {
        return Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the window has no close button"));
    }
    if !unsafe { IsWindowEnabled(hwnd) }.as_bool() {
        return Err(Failure::refused(codes::ACTION_FAILED, "the window is disabled, as it is while a dialog is open over it"));
    }
    unsafe { PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(SC_CLOSE as usize), LPARAM(0)) }
        .map_err(|error| Failure::refused(codes::ACTION_FAILED, format!("close the window: {}", error.message())))?;
    if until(guard.deadline, || window_list::closed(pid, window)) {
        return Ok(());
    }
    Err(Failure::unconfirmed(codes::ACTION_FAILED, "the window stayed open after its close button was pressed; it may be asking to save its changes"))
}

#[cfg(test)]
mod tests {
    use super::{
        FOCUS_KEY_POLL, FOCUS_KEY_SETTLE, FocusKey, FocusKeySettle, Route, WindowKeyTarget, background_key_target, check_uia_focused_element, exact_foreground,
        main_provider_is_proxy, matches_native_focus, resolve_background_route, resolve_physical_route, scroll_target, type_window, win32_button,
    };
    use crate::failure::{Delivery, Failure, codes};
    use crate::runs::cancel_input;
    use std::cell::Cell;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::HWND;

    fn hwnd(id: usize) -> HWND {
        HWND(id as *mut _)
    }

    #[test]
    fn resolves_background_key_target_and_refuses_inactive_windows() {
        let a = hwnd(0x100);
        let b = hwnd(0x200);
        let child_a = hwnd(0x101);
        let child_b = hwnd(0x201);
        // Active window A with no focused child posts to A itself.
        assert_eq!(background_key_target(a, 42, Some(a), None, None, Some(99), Some(hwnd(0x900))), WindowKeyTarget::Post(a));
        // Active window A with focused child inside A posts to the child.
        assert_eq!(background_key_target(a, 42, Some(a), Some(child_a), Some(a), Some(99), Some(hwnd(0x900))), WindowKeyTarget::Post(child_a));
        // Background single-window app with no active/focus yet posts to A.
        assert_eq!(background_key_target(a, 42, None, None, None, Some(99), Some(hwnd(0x900))), WindowKeyTarget::Post(a));
        // Another window B is active on the same thread -> refused.
        assert_eq!(background_key_target(a, 42, Some(b), None, None, Some(99), Some(hwnd(0x900))), WindowKeyTarget::NotKeyWindow);
        // Focused child belongs to B -> refused.
        assert_eq!(background_key_target(a, 42, None, Some(child_b), Some(b), Some(99), Some(hwnd(0x900))), WindowKeyTarget::NotKeyWindow);
        // Another window of the same process is foreground -> refused.
        assert_eq!(background_key_target(a, 42, None, None, None, Some(42), Some(b)), WindowKeyTarget::NotKeyWindow);
    }

    #[test]
    fn background_route_validates_initial_named_control_and_preserves_tab_retargeting() {
        let a = hwnd(0x100);
        let child_a = hwnd(0x101);
        let child_a_edit = hwnd(0x102);
        let child_b = hwnd(0x103);
        let other = hwnd(0x900);

        assert!(matches_native_focus(child_a, Some(child_a), |_, _| false));
        assert!(matches_native_focus(child_a, Some(child_a_edit), |parent, child| parent == child_a && child == child_a_edit));
        assert!(!matches_native_focus(child_a, Some(child_b), |_, _| false));
        assert!(!matches_native_focus(child_a, None, |_, _| false));

        // Key 1: focus redirected to another child during UIA must be refused instead of posting to child_b.
        let redirected = resolve_background_route(a, 42, Some(a), Some(child_b), Some(a), Some(99), Some(other), Some(child_a), |_, _| false, |_| true)
            .expect_err("key 1 must refuse focus shift to another child");
        assert_eq!(redirected.code, codes::ACTION_FAILED);

        // Key 1: exact match or child inside the requested control (e.g. combo box edit) succeeds.
        let exact = resolve_background_route(a, 42, Some(a), Some(child_a), Some(a), Some(99), Some(other), Some(child_a), |_, _| false, |_| true)
            .expect("key 1 exact control");
        assert!(matches!(exact, Route::Window(target) if target == child_a));
        let nested = resolve_background_route(
            a,
            42,
            Some(a),
            Some(child_a_edit),
            Some(a),
            Some(99),
            Some(other),
            Some(child_a),
            |parent, child| parent == child_a && child == child_a_edit,
            |_| true,
        )
        .expect("key 1 nested child control");
        assert!(matches!(nested, Route::Window(target) if target == child_a_edit));

        // Subsequent keys (require_initial_native = None): per-key retargeting (e.g. after Tab) routes to child_b.
        let tabbed = resolve_background_route(a, 42, Some(a), Some(child_b), Some(a), Some(99), Some(other), None, |_, _| false, |_| true)
            .expect("key 2+ retargets after Tab");
        assert!(matches!(tabbed, Route::Window(target) if target == child_b));
    }

    #[test]
    fn exact_foreground_accepts_only_target_window_and_rejects_owned_dialogs() {
        let a = hwnd(0x100);
        let dialog = hwnd(0x200);
        assert!(exact_foreground(a, Some(a)));
        assert!(!exact_foreground(a, Some(dialog)));
        assert!(!exact_foreground(a, None));
    }

    #[test]
    fn physical_route_rechecks_foreground_after_uia_and_stops_on_disabled_control() {
        let a = hwnd(0x100);
        let child_a = hwnd(0x101);
        let other = hwnd(0x900);
        let current_fg = Cell::new(Some((a, a)));
        // Another app comes forward while UIA is reading: physical route must refuse.
        let switched = resolve_physical_route(
            a,
            || {
                current_fg.set(Some((other, other)));
                Ok((Some(a), Some(child_a)))
            },
            || current_fg.get(),
        )
        .expect_err("foreground switched during UIA");
        assert_eq!(switched.code, codes::ACTION_FAILED);

        // Foreground stays on `a`, but logical UIA control reports disabled.
        let disabled =
            resolve_physical_route::<()>(a, || Err(Failure::refused(codes::ACTION_FAILED, "disabled")), || Some((a, a))).expect_err("disabled control");
        assert_eq!(disabled.code, codes::ACTION_FAILED);

        // Foreground stays on `a` (child HWND rooted at `a`) and returns that exact validated foreground observation.
        let (route, state, fg) = resolve_physical_route(a, || Ok((Some(a), Some(child_a))), || Some((child_a, a))).expect("valid physical route");
        assert!(matches!(route, Route::Physical));
        assert_eq!(state, (Some(a), Some(child_a)));
        assert_eq!(fg, child_a);
    }

    #[test]
    fn focus_key_settle_drops_to_poll_after_unchanged_key_and_resets_on_change() {
        let mut settle = FocusKeySettle::default();
        assert_eq!(settle.wait_for(FocusKey::Return), FOCUS_KEY_SETTLE);
        assert_eq!(settle.wait_for(FocusKey::Tab), FOCUS_KEY_SETTLE);

        // Return inside a multiline edit box leaves focus unchanged: subsequent Returns use the short poll, while Tab
        // still gets the full settle window.
        settle.record(FocusKey::Return, false);
        assert_eq!(settle.wait_for(FocusKey::Return), FOCUS_KEY_POLL);
        assert_eq!(settle.wait_for(FocusKey::Tab), FOCUS_KEY_SETTLE);

        // Once Tab moves focus to another control, both Return and Tab reset to the full settle window.
        settle.record(FocusKey::Tab, true);
        assert_eq!(settle.wait_for(FocusKey::Return), FOCUS_KEY_SETTLE);
        assert_eq!(settle.wait_for(FocusKey::Tab), FOCUS_KEY_SETTLE);

        // Tab leaving focus unchanged drops Tab to the short poll.
        settle.record(FocusKey::Tab, false);
        assert_eq!(settle.wait_for(FocusKey::Tab), FOCUS_KEY_POLL);
        assert_eq!(settle.wait_for(FocusKey::Return), FOCUS_KEY_SETTLE);
    }

    #[test]
    fn uia_focus_check_refuses_other_window_and_disabled_controls() {
        let a = hwnd(0x100);
        let b = hwnd(0x200);
        // Native focused element owned by another window of the same app is refused even if enabled.
        let other = check_uia_focused_element(a, Some(b), false, || panic!("other window must fail before enabled check")).expect_err("other window");
        assert_eq!(other.code, codes::ACTION_FAILED);
        // Same window enabled succeeds; disabled refuses.
        assert!(check_uia_focused_element(a, Some(a), false, || true).is_ok());
        assert_eq!(check_uia_focused_element(a, Some(a), false, || false).expect_err("disabled").code, codes::ACTION_FAILED);
        // Windowless UIA focus checks enabled only when target window is in foreground / physical.
        assert!(check_uia_focused_element(a, None, false, || panic!("background unrelated")).is_ok());
        assert_eq!(check_uia_focused_element(a, None, true, || false).expect_err("disabled logical").code, codes::ACTION_FAILED);
        assert!(check_uia_focused_element(a, None, true, || true).is_ok());
    }

    #[test]
    fn refuses_window_typing_cancelled_or_expired_before_reading_the_app() {
        let later = Instant::now() + Duration::from_secs(60);
        cancel_input(1_000_089);
        let cancelled = type_window(-1, 1, "12+34", false, Some(1_000_089), later).expect_err("cancelled");
        assert_eq!(cancelled.code, codes::TIMEOUT);
        assert_eq!(cancelled.delivery, Delivery::NotDelivered);

        let expired = type_window(-1, 1, "12+34", false, None, Instant::now()).expect_err("expired");
        assert_eq!(expired.code, codes::TIMEOUT);
        assert_eq!(expired.delivery, Delivery::NotDelivered);
    }

    #[test]
    fn posts_a_click_to_windows_own_button_classes_only() {
        assert!(win32_button("Button"));
        assert!(win32_button("WindowsForms10.BUTTON.app.0.141b42a_r6_ad1"));
        assert!(!win32_button("MyCustomButton"));
        assert!(!win32_button("ToolbarButtonHost"));
    }

    #[test]
    fn scrolls_a_page_of_the_view_over_the_scrollable_range() {
        // Content of 2000 px in a 1000 px view: the view is half the content, and one page is the whole range.
        assert_eq!(scroll_target(0.0, 50.0, 1.0), 100.0);
        // Content of 4000 px in a 1000 px view: a page is a third of the 3000 px range.
        assert!((scroll_target(0.0, 25.0, 1.0) - 100.0 / 3.0).abs() < 1e-9);
        assert!((scroll_target(50.0, 25.0, -0.5) - (50.0 - 50.0 / 3.0)).abs() < 1e-9);
        assert_eq!(scroll_target(90.0, 25.0, 1.0), 100.0);
        assert_eq!(scroll_target(10.0, 25.0, -1.0), 0.0);
        assert_eq!(scroll_target(0.0, 0.0, 1.0), 25.0);
    }

    #[test]
    fn names_ui_automations_own_proxies_as_the_main_provider() {
        let msaa = "[pid:14632,providerId:0x11D02D2 Main:Nested [pid:4872,providerId:0x11D02D2 Main(parent link):Microsoft: MSAA Proxy (unmanaged:UIAutomationCore.DLL)]; Nonclient:Microsoft: Non-Client Proxy (unmanaged:uiautomationcore.dll); Hwnd(parent link):Microsoft: HWND Proxy (unmanaged:uiautomationcore.dll)]";
        assert!(main_provider_is_proxy(msaa));
        let win32 = "[pid:1,providerId:0x2 Main:Microsoft: Edit Proxy (unmanaged:uiautomationcore.dll); Hwnd(parent link):Microsoft: HWND Proxy (unmanaged:uiautomationcore.dll)]";
        assert!(main_provider_is_proxy(win32));
    }

    #[test]
    fn leaves_an_apps_own_provider_alone() {
        let wpf = "[pid:1,providerId:0x2 Main:Nested [pid:3,providerId:0x2 Main:WPF (managed:PresentationCore.dll)]; Hwnd(parent link):Microsoft: HWND Proxy (unmanaged:uiautomationcore.dll)]";
        assert!(!main_provider_is_proxy(wpf));
        let native = "[pid:1,providerId:0x2 Main:Nested [pid:3,providerId:0x2 Main:(unmanaged:Notepad.exe)]; Hwnd(parent link):Microsoft: HWND Proxy (unmanaged:uiautomationcore.dll)]";
        assert!(!main_provider_is_proxy(native));
        assert!(!main_provider_is_proxy(""));
    }
}
