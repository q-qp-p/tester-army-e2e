//! Typing a text key by key into a field or window, each key only while the keyboard is still where typing began.

use super::*;

/// How often the wait for a typed key reads the field.
pub(super) const KEY_POLL: Duration = Duration::from_millis(2);

/// The longest wait for the app to take a typed key before the next one goes.
pub(super) const KEY_SETTLE: Duration = Duration::from_millis(250);

/// The wait after a typed key when the field's length cannot be read, so its effect cannot be seen.
pub(super) const KEY_SETTLE_UNREAD: Duration = Duration::from_millis(30);

/// Types text into the focused element `entry` names.
pub(super) fn type_text(entry: &Entry, text: &str, physical: bool, deadline: Instant) -> Outcome<()> {
    let window = window_of(entry, "typing")?;
    let window_id = match entry.home {
        Home::Window(window_id) => Some(window_id),
        Home::StatusItems => None,
    };
    type_into(entry.pid, window_id, &window, Some(&entry.element), text, physical, deadline)
}

/// Types text into a window of `pid` without naming a focused control, for apps such as Calculator whose window takes
/// keystrokes with no focused accessibility element.
pub fn type_window(pid: i32, window_id: u32, text: &str, physical: bool, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    guarded(input_id, deadline, || {
        // A call given up on before it began reads nothing either.
        go("type")?;
        let window = windows::find(pid, window_id)?;
        type_into(pid, Some(window_id), &window, None, text, physical, deadline)
    })
}

/// Whether `expected` holds keyboard focus, matching `snapshot.rs`: `AXFocusedUIElement` is authoritative whenever
/// the app supplies one; only when the app supplies none does `element_focused` (reading `AXFocused` on `expected`)
/// decide.
fn matches_focus<E: PartialEq>(expected: &E, app_focused: Option<&E>, element_focused: impl FnOnce() -> Outcome<bool>) -> Outcome<bool> {
    match app_focused {
        Some(focused) => Ok(focused == expected),
        None => element_focused(),
    }
}

/// Whether `expected` holds the app's keyboard focus, falling back to `expected`'s own `AXFocused` attribute only when
/// the app reports no `AXFocusedUIElement`.
fn element_holds_focus(expected: &Element, app_focused: Option<&Element>) -> Outcome<bool> {
    matches_focus(expected, app_focused, || {
        Ok(stalled(expected.attribute("AXFocused")).map_err(|error| unread(error, "type"))?.and_then(|value| value.boolean()) == Some(true))
    })
}

/// Resolves which element will receive the next keystroke. When the app supplies `AXFocusedUIElement`, that element is
/// returned (so `Tab` within the window is followed and `AXEnabled` is checked on the new control). When the app
/// supplies no `AXFocusedUIElement` and typing targeted a specific control, that control must still report
/// `AXFocused == true`; if it lost focus, typing stops rather than sending keys to an unverified control.
fn resolve_live_target<E: Clone>(app_focused: Option<E>, expected: Option<&E>, expected_focused: impl FnOnce() -> Outcome<bool>) -> Outcome<Option<E>> {
    match app_focused {
        Some(focused) => Ok(Some(focused)),
        None => match expected {
            Some(expected) => {
                if expected_focused()? {
                    Ok(Some(expected.clone()))
                } else {
                    Err(Failure::refused(codes::ACTION_FAILED, "typing stopped: the control lost keyboard focus and the app reports no focused element"))
                }
            }
            None => Ok(None),
        },
    }
}

/// Checks whether `focused` still holds the window typing began in, pinning `typing_in` to the first confirmed focused
/// window when the initial pre-loop read returned `None` so a sheet opened by an earlier key cannot pass via parent
/// fallback (while a sheet already focused before the first key stays allowed).
fn holds_typing_window<W: PartialEq + Clone>(typing_in: &mut Option<W>, focused: Option<&W>, holds_window: impl FnOnce(&W) -> Outcome<bool>) -> Outcome<bool> {
    match typing_in.as_ref() {
        Some(start) => Ok(focused == Some(start)),
        None => match focused {
            Some(focused) => {
                if holds_window(focused)? {
                    *typing_in = Some(focused.clone());
                    Ok(true)
                } else {
                    Ok(false)
                }
            }
            None => Ok(false),
        },
    }
}

/// Maximum ancestor hops when an element reports no `AXWindow` attribute and ownership is checked via `AXParent`.
const MAX_WINDOW_PARENT_HOPS: usize = 64;

/// Whether `candidate`, a window element owning a focused control, belongs to the target `window` (and the pinned
/// `typing_in` window once confirmed). When typing began in a sheet (`typing_in != window`), controls inside that sheet
/// may report either the sheet or its parent `window` as their `AXWindow`.
fn matches_target_window<W: PartialEq>(candidate: &W, window: &W, typing_in: Option<&W>, holds_window: impl FnOnce(&W) -> Outcome<bool>) -> Outcome<bool> {
    match typing_in {
        Some(pinned) => Ok(candidate == pinned || candidate == window),
        None => {
            if candidate == window {
                Ok(true)
            } else {
                holds_window(candidate)
            }
        }
    }
}

/// Verifies that a native focused element `live` belongs to `window` (or its pinned `typing_in` sheet). Checks identity
/// with the target window first, then `ax_window` (`AXWindow`), and only when `AXWindow` is absent walks `ax_parent`
/// (`AXParent`) up to `MAX_WINDOW_PARENT_HOPS` so elements in another window or a status-item popover (under
/// `AXExtrasMenuBar`, in no window) are refused.
fn owns_focused_element<E: PartialEq + Clone>(
    live: &E,
    window: &E,
    typing_in: Option<&E>,
    ax_window: impl FnOnce(&E) -> Outcome<Option<E>>,
    mut ax_parent: impl FnMut(&E) -> Outcome<Option<E>>,
    holds_window: impl FnOnce(&E) -> Outcome<bool>,
) -> Outcome<bool> {
    if live == window || typing_in.is_some_and(|pinned| live == pinned) {
        return Ok(true);
    }
    if let Some(owner) = ax_window(live)? {
        return matches_target_window(&owner, window, typing_in, holds_window);
    }
    let mut current = live.clone();
    for _ in 0..MAX_WINDOW_PARENT_HOPS {
        let Some(parent) = ax_parent(&current)? else {
            return Ok(false);
        };
        if &parent == window || typing_in.is_some_and(|pinned| &parent == pinned) {
            return Ok(true);
        }
        if parent == current {
            return Ok(false);
        }
        current = parent;
    }
    Ok(false)
}

/// Whether `live` belongs to `window` (or its pinned `typing_in` sheet).
fn element_in_window(live: &Element, window: &Element, typing_in: Option<&Element>) -> Outcome<bool> {
    owns_focused_element(
        live,
        window,
        typing_in,
        |element| element_attribute(element, "AXWindow", "type"),
        |element| element_attribute(element, "AXParent", "type"),
        |owner| holds(owner, window, "type"),
    )
}

/// Revalidates the focused control after `AXFocusedWindow` is read. On the first key, a named control must still hold
/// focus and any live target is rechecked for window ownership and disabled state; on later keys of window-only typing,
/// a control that took focus during the window read is checked for window ownership and disabled state and replaces
/// `previous`.
#[allow(clippy::too_many_arguments)]
fn confirm_live_target<E: PartialEq + Clone>(
    first_key: bool,
    expected: Option<&E>,
    previous: Option<E>,
    confirmed_app_focused: Option<E>,
    expected_focused: impl FnOnce() -> Outcome<bool>,
    in_window: impl FnOnce(&E) -> Outcome<bool>,
    disabled: impl FnOnce(&E) -> Outcome<bool>,
) -> Outcome<(Option<E>, bool)> {
    let next = match (confirmed_app_focused, expected) {
        (Some(focused), Some(expected)) if first_key && &focused != expected => {
            return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
        }
        (Some(focused), _) => Some(focused),
        (None, Some(expected)) => {
            if expected_focused()? {
                Some(expected.clone())
            } else if first_key {
                return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
            } else {
                return Err(Failure::refused(codes::ACTION_FAILED, "typing stopped: the control lost keyboard focus and the app reports no focused element"));
            }
        }
        (None, None) => None,
    };
    let changed = next != previous;
    if (changed || first_key)
        && let Some(live) = &next
    {
        if !in_window(live)? {
            let message = if first_key {
                "the control that has keyboard focus belongs to another window or status item; nothing was typed"
            } else {
                "typing stopped: keyboard focus moved to another window or status item"
            };
            return Err(Failure::refused(codes::ACTION_FAILED, message));
        }
        if disabled(live)? {
            let message = if first_key {
                "the control that has keyboard focus is disabled; nothing was typed"
            } else {
                "the control that has keyboard focus is disabled"
            };
            return Err(Failure::refused(codes::ACTION_FAILED, message));
        }
    }
    Ok((next, changed))
}

/// Whether an accessibility element explicitly reports itself disabled (`AXEnabled == false`).
/// A stall fails so a busy app does not look enabled; any other read failure treats the element as enabled.
fn is_disabled(element: &Element) -> Outcome<bool> {
    Ok(stalled(element.attribute("AXEnabled")).map_err(|error| unread(error, "type"))?.and_then(|value| value.boolean()) == Some(false))
}

fn type_into(pid: i32, window_id: Option<u32>, window: &Element, element: Option<&Element>, text: &str, physical: bool, deadline: Instant) -> Outcome<()> {
    // Text sent to the app goes to its key window, which must be the one the field is in, as for `press`.
    if !physical {
        key_window(pid, window)?;
    }
    // The app owns focus: typing goes into the field that holds it (or the window when none is named) and never moves
    // focus back to it (a delete's handler, or a window coming forward, may have moved it on).
    let route = if physical {
        raise(pid, window)?;
        Route::Physical
    } else {
        Route::Process(pid)
    };
    // Each key goes only while the window that held the keyboard when typing began still does: a Return that opened another
    // window, a sheet on this one included, or another app must not take the rest of the text with it. A field in a sheet
    // that was there from the start keeps its sheet. Read before the field's own check, so a window a focus handler opens
    // after it shows as a change at the first key, and one it opened before fails that check. If this initial read
    // returns `None`, `holds_typing_window` pins the exact window confirmed on the first key so later keys cannot fall
    // back to parent-window matching for a newly opened sheet.
    let initial_window = element_attribute(&Element::application(pid), "AXFocusedWindow", "type")?;
    if let Some(start) = &initial_window
        && !holds(start, window, "type")?
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "another window took the keyboard before typing began, so nothing was typed"));
    }
    let typing_in = std::cell::RefCell::new(initial_window);
    // Coming forward can run a handler that opens a sheet or another window, and the app can move focus on: the keys
    // would then go there. When typing targets a specific control, it must hold the app's focus before the first key;
    // whenever a native focused element exists, verify it belongs to the target window (not another window or a
    // status-item popover) and is enabled even when typing through the window (for example below `maxDepth`).
    let initial_focus = element_attribute(&Element::application(pid), "AXFocusedUIElement", "type")?;
    if let Some(expected) = element
        && !element_holds_focus(expected, initial_focus.as_ref())?
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
    }
    if let Some(live) = initial_focus.as_ref()
        && !element_in_window(live, window, typing_in.borrow().as_ref())?
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "the control that has keyboard focus belongs to another window or status item; nothing was typed"));
    }
    if let Some(target) = initial_focus.as_ref().or(element)
        && is_disabled(target)?
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "the control that has keyboard focus is disabled; nothing was typed"));
    }
    // What an element holds, in characters, as the app answers it: a change says the app took the key sent last.
    let length = |element: &Element| match element.attribute("AXNumberOfCharacters") {
        Ok(Value::Number(count)) => Some(count),
        _ => None,
    };
    let focused_element = || Element::application(pid).element("AXFocusedUIElement");
    // The same read for a check a key waits on: a stall fails it, as a retry may get past it, never as focus that moved.
    let focused_checked = || element_attribute(&Element::application(pid), "AXFocusedUIElement", "type");
    // The element that held the keyboard when the last key went, and its length then; unset before the first key. It is
    // the field typing began in until a Tab, or a code field's next box, takes the keys within the window.
    let sent_to: std::cell::RefCell<Option<(Option<Element>, Option<f64>)>> = std::cell::RefCell::new(None);
    // Set once a key showed no change in its whole wait: a field that drops or caps characters would spend the wait on
    // every key after it, so the rest get the short one.
    let quiet = std::cell::Cell::new(false);
    // A key posted to the app is in its queue, not yet handled: wait until the element it went to shows it, or focus
    // moved, so a window the key opened (a handler on the text, a Return) holds the keyboard by the time the next check
    // reads it, and the text has landed by the time typing answers.
    let taken_last = |last: &Option<(Option<Element>, Option<f64>)>| {
        if let Some((target, before)) = last {
            let settle = deadline.min(Instant::now() + if quiet.get() { KEY_SETTLE_UNREAD } else { KEY_SETTLE });
            match (target, *before) {
                (Some(target), Some(count)) => {
                    // A fine poll of its own: the app takes a key within a millisecond or two, and `until`'s coarse one
                    // would add its whole interval to every key.
                    let taken = || {
                        length(target) != Some(count)
                            || match focused_element() {
                                Some(focused) => &focused != target,
                                None => target.boolean("AXFocused") == Some(false),
                            }
                    };
                    let mut seen = taken();
                    while !seen && Instant::now() < settle {
                        sleep(KEY_POLL);
                        seen = taken();
                    }
                    if !seen {
                        quiet.set(true);
                    }
                }
                _ => sleep(KEY_SETTLE_UNREAD.min(settle.saturating_duration_since(Instant::now()))),
            }
        }
    };
    let still = || -> Outcome<()> {
        let last = sent_to.borrow().clone();
        taken_last(&last);
        // The element the key will reach, read before the checks below, so nothing reads the app between them and the
        // key: focus that moves while they run is caught by them, not followed. A stall fails the check so a busy app
        // never looks enabled or focused, and a control that disables itself (or takes focus while disabled) after an
        // earlier key stops typing before the next key goes.
        let app_focused = focused_checked()?;
        if last.is_none()
            && let Some(expected) = element
            && !element_holds_focus(expected, app_focused.as_ref())?
        {
            return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
        }
        let mut target = resolve_live_target(app_focused, element, || match element {
            Some(expected) => element_holds_focus(expected, None),
            None => Ok(false),
        })?;
        let mut count = target.as_ref().and_then(&length);
        if let Some(target) = &target {
            if !element_in_window(target, window, typing_in.borrow().as_ref())? {
                let message = if last.is_none() {
                    "the control that has keyboard focus belongs to another window or status item; nothing was typed"
                } else {
                    "typing stopped: keyboard focus moved to another window or status item"
                };
                return Err(Failure::refused(codes::ACTION_FAILED, message));
            }
            if is_disabled(target)? {
                return Err(Failure::refused(codes::ACTION_FAILED, "the control that has keyboard focus is disabled"));
            }
        }
        let focused = element_attribute(&Element::application(pid), "AXFocusedWindow", "type")?;
        let held = holds_typing_window(&mut typing_in.borrow_mut(), focused.as_ref(), |focused| holds(focused, window, "type"))?;
        let forward = !physical || frontmost(pid)?;
        if held && forward {
            if last.is_none() || element.is_none() {
                // Re-read focus after `AXFocusedWindow` (which waits on the app): before the first key a handler may
                // have moved focus to another field, and on the window-only path a disabled or foreign-window control
                // may have taken focus during the window read.
                let confirmed = focused_checked()?;
                let (next_target, changed) = confirm_live_target(
                    last.is_none(),
                    element,
                    target,
                    confirmed,
                    || match element {
                        Some(expected) => element_holds_focus(expected, None),
                        None => Ok(false),
                    },
                    |live| element_in_window(live, window, typing_in.borrow().as_ref()),
                    is_disabled,
                )?;
                target = next_target;
                if changed {
                    let rechecked = element_attribute(&Element::application(pid), "AXFocusedWindow", "type")?;
                    if !holds_typing_window(&mut typing_in.borrow_mut(), rechecked.as_ref(), |focused| holds(focused, window, "type"))? {
                        let what = if element.is_some() { "the field's window" } else { "the window" };
                        return Err(Failure::refused(codes::ACTION_FAILED, format!("typing stopped: {what} lost the keyboard to another window or app")));
                    }
                    count = target.as_ref().and_then(&length);
                }
                // Those reads wait on the app too, and a physical key goes to whatever app is frontmost: the frontmost
                // check is the last read before it, as for `press`, so another app that came forward meanwhile is still
                // caught.
                if physical && !frontmost(pid)? {
                    let message = if last.is_none() {
                        "another app came forward before typing began, so nothing was typed"
                    } else {
                        "typing stopped: the window lost the keyboard to another window or app"
                    };
                    return Err(Failure::refused(codes::ACTION_FAILED, message));
                }
            }
            if last.is_none()
                && let Some(window_id) = window_id
            {
                go("type")?;
                windows::record_window_action(pid, window_id, None);
            }
            sent_to.replace(Some((target, count)));
            Ok(())
        } else {
            let what = if element.is_some() { "the field's window" } else { "the window" };
            Err(Failure::refused(codes::ACTION_FAILED, format!("typing stopped: {what} lost the keyboard to another window or app")))
        }
    };
    CURRENT.with(|current| match current.borrow().as_ref() {
        Some((run, _)) => input::type_text(text, route, run, deadline, &still, &|| taken_last(&sent_to.borrow().clone())),
        None => Err(Failure::refused(codes::INTERNAL, "type ran outside an action")),
    })
}

#[cfg(test)]
mod tests {
    use super::{confirm_live_target, holds_typing_window, matches_focus, owns_focused_element, resolve_live_target, type_window};
    use crate::failure::{Delivery, Failure, codes};
    use crate::runs::cancel_input;
    use std::time::{Duration, Instant};

    #[test]
    fn falls_back_to_element_axfocused_only_when_app_reports_no_focused_element() {
        assert!(matches_focus(&1, Some(&1), || panic!("should not read AXFocused")).unwrap());
        assert!(!matches_focus(&1, Some(&2), || panic!("should not read AXFocused")).unwrap());
        assert!(matches_focus(&1, None, || Ok(true)).unwrap());
        assert!(!matches_focus(&1, None, || Ok(false)).unwrap());
        let stall = matches_focus(&1, None, || Err(Failure::refused(codes::APP_UNRESPONSIVE, "stalled"))).expect_err("propagates stall");
        assert_eq!(stall.code, codes::APP_UNRESPONSIVE);
    }

    #[test]
    fn stops_typing_when_element_only_focus_moves_without_app_focused_element() {
        assert_eq!(resolve_live_target(Some(2), Some(&1), || panic!("uses app focus")).unwrap(), Some(2));
        assert_eq!(resolve_live_target(None, Some(&1), || Ok(true)).unwrap(), Some(1));
        assert_eq!(resolve_live_target::<i32>(None, None, || panic!("no expected element")).unwrap(), None);
        let lost = resolve_live_target(None, Some(&1), || Ok(false)).expect_err("must stop when element-only focus moves");
        assert_eq!(lost.code, codes::ACTION_FAILED);
    }

    #[test]
    fn pins_first_confirmed_window_so_later_sheet_cannot_pass_parent_fallback() {
        // Initial pre-loop read returned None; key 1 confirms main window (1) and pins it.
        let mut typing_in = None;
        assert!(holds_typing_window(&mut typing_in, Some(&1), |w| Ok(*w == 1 || *w == 2)).unwrap());
        assert_eq!(typing_in, Some(1));
        // Key 1 opened a sheet (2) whose parent is 1: later keys must reject it instead of falling back to holds().
        assert!(!holds_typing_window(&mut typing_in, Some(&2), |_| panic!("pinned window must not call holds")).unwrap());
        assert!(holds_typing_window(&mut typing_in, Some(&1), |_| panic!("pinned window must not call holds")).unwrap());

        // A sheet (2) that was already focused on key 1 is pinned and stays allowed for subsequent keys.
        let mut sheet_typing = None;
        assert!(holds_typing_window(&mut sheet_typing, Some(&2), |w| Ok(*w == 1 || *w == 2)).unwrap());
        assert_eq!(sheet_typing, Some(2));
        assert!(holds_typing_window(&mut sheet_typing, Some(&2), |_| panic!("pinned sheet must not call holds")).unwrap());
        assert!(!holds_typing_window(&mut sheet_typing, Some(&1), |_| panic!("pinned sheet must not call holds")).unwrap());

        // Unrelated window or missing focus does not pin `typing_in`.
        let mut unpinned = None;
        assert!(!holds_typing_window(&mut unpinned, Some(&3), |w| Ok(*w == 1)).unwrap());
        assert_eq!(unpinned, None);
        assert!(!holds_typing_window(&mut unpinned, None, |_| panic!("missing focus must not call holds")).unwrap());
        assert_eq!(unpinned, None);
    }

    #[test]
    fn verifies_native_focused_element_belongs_to_target_window() {
        // Element is the target window itself -> owned without reading AXWindow.
        assert!(
            owns_focused_element(&1, &1, Some(&1), |_| panic!("no AXWindow needed"), |_| panic!("no AXParent needed"), |_| panic!("no holds needed")).unwrap()
        );

        // Element inside the target window via AXWindow -> owned.
        assert!(owns_focused_element(&10, &1, Some(&1), |_| Ok(Some(1)), |_| panic!("no AXParent needed"), |_| panic!("no holds needed")).unwrap());

        // Element inside a sheet that was focused from the start (typing_in = Some(2)) may report either the sheet or
        // its parent window (1) as AXWindow.
        assert!(owns_focused_element(&20, &1, Some(&2), |_| Ok(Some(2)), |_| panic!("no AXParent"), |_| panic!("no holds")).unwrap());
        assert!(owns_focused_element(&20, &1, Some(&2), |_| Ok(Some(1)), |_| panic!("no AXParent"), |_| panic!("no holds")).unwrap());

        // Element inside a newly opened sheet (2) after typing began in window (1) -> refused.
        assert!(!owns_focused_element(&20, &1, Some(&1), |_| Ok(Some(2)), |_| panic!("no AXParent"), |_| panic!("no holds")).unwrap());

        // Element in another normal window or a status-item popover with its own window (3) -> refused.
        assert!(!owns_focused_element(&30, &1, Some(&1), |_| Ok(Some(3)), |_| panic!("no AXParent"), |_| panic!("no holds")).unwrap());
        assert!(!owns_focused_element(&30, &1, None, |_| Ok(Some(3)), |_| panic!("no AXParent"), |w| Ok(*w == 1)).unwrap());

        // Element in a status-item popover with no AXWindow whose AXParent chain leads to AXExtrasMenuBar (99) -> None -> refused.
        let status_parent = |node: &i32| match *node {
            40 => Ok(Some(41)), // AXPopover
            41 => Ok(Some(99)), // AXExtrasMenuBar
            _ => Ok(None),
        };
        assert!(!owns_focused_element(&40, &1, Some(&1), |_| Ok(None), status_parent, |_| panic!("no holds")).unwrap());

        // Custom element inside the target window with no AXWindow whose AXParent chain reaches window (1) -> owned.
        let window_parent = |node: &i32| match *node {
            50 => Ok(Some(51)),
            51 => Ok(Some(1)),
            _ => Ok(None),
        };
        assert!(owns_focused_element(&50, &1, Some(&1), |_| Ok(None), window_parent, |_| panic!("no holds")).unwrap());

        // A stall reading AXWindow fails closed as APP_UNRESPONSIVE.
        let stall = owns_focused_element(
            &60,
            &1,
            Some(&1),
            |_| Err(Failure::refused(codes::APP_UNRESPONSIVE, "stalled")),
            |_| panic!("no AXParent"),
            |_| panic!("no holds"),
        )
        .expect_err("propagates stall");
        assert_eq!(stall.code, codes::APP_UNRESPONSIVE);
    }

    #[test]
    fn revalidates_focused_control_window_ownership_and_disabled_state_after_window_read() {
        // Window-only path: a disabled control taking focus during AXFocusedWindow is refused on key 1 and later keys.
        let key1 = confirm_live_target(true, None, None, Some(2), || panic!("no expected"), |_| Ok(true), |el| Ok(*el == 2))
            .expect_err("refuses disabled control on key 1");
        assert_eq!(key1.code, codes::ACTION_FAILED);
        let key2 = confirm_live_target(false, None, Some(1), Some(2), || panic!("no expected"), |_| Ok(true), |el| Ok(*el == 2))
            .expect_err("refuses disabled control on key 2");
        assert_eq!(key2.code, codes::ACTION_FAILED);

        // Window-only path: an enabled focused control belonging to a status popover or another window is refused on key 1 and key 2+.
        let foreign_key1 = confirm_live_target(true, None, None, Some(9), || panic!("no expected"), |_| Ok(false), |_| panic!("foreign fails before disabled"))
            .expect_err("refuses foreign focused control on key 1");
        assert_eq!(foreign_key1.code, codes::ACTION_FAILED);
        let foreign_key2 =
            confirm_live_target(false, None, Some(1), Some(9), || panic!("no expected"), |_| Ok(false), |_| panic!("foreign fails before disabled"))
                .expect_err("refuses foreign focused control on key 2");
        assert_eq!(foreign_key2.code, codes::ACTION_FAILED);

        // Window-only path: unchanged control on key 2+ skips redundant ownership and AXEnabled reads.
        assert_eq!(
            confirm_live_target(false, None, Some(1), Some(1), || panic!("no expected"), |_| panic!("unchanged"), |_| panic!("unchanged")).unwrap(),
            (Some(1), false)
        );
        // Window-only path: newly focused enabled control in the target window updates target and flags changed.
        assert_eq!(confirm_live_target(false, None, None, Some(2), || panic!("no expected"), |_| Ok(true), |_| Ok(false)).unwrap(), (Some(2), true));

        // Named control path on key 1: focus moving to another control or control becoming disabled is refused.
        let moved =
            confirm_live_target(true, Some(&1), Some(1), Some(2), || panic!("app focus authoritative"), |_| Ok(true), |_| Ok(false)).expect_err("focus moved");
        assert_eq!(moved.code, codes::ACTION_FAILED);
        let disabled =
            confirm_live_target(true, Some(&1), Some(1), Some(1), || panic!("app focus authoritative"), |_| Ok(true), |_| Ok(true)).expect_err("disabled");
        assert_eq!(disabled.code, codes::ACTION_FAILED);
    }

    #[test]
    fn refuses_window_typing_cancelled_or_expired_before_reading_the_app() {
        let later = Instant::now() + Duration::from_secs(60);
        cancel_input(1_000_088);
        let cancelled = type_window(-1, 1, "12+34", false, Some(1_000_088), later).expect_err("cancelled");
        assert_eq!(cancelled.code, codes::TIMEOUT);
        assert_eq!(cancelled.delivery, Delivery::NotDelivered);

        let expired = type_window(-1, 1, "12+34", false, None, Instant::now()).expect_err("expired");
        assert_eq!(expired.code, codes::TIMEOUT);
        assert_eq!(expired.delivery, Delivery::NotDelivered);
    }
}
