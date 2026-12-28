//! The real pointer: a double click or a hover on a control, and a tap, double tap, secondary tap, or hover at a point,
//! which must still be the target window's when each click goes.

use super::*;
use crate::mouse::{self, MouseButton};

/// The real pointer at the center of a control: a double click or a hover, which no pattern stands for.
pub(super) fn pointer_on(entry: &Entry, kind: Pointer, guard: &Guard) -> Outcome<()> {
    let (x, y) =
        bounds(&entry.element).map(|rect| rect.center()).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the control has no place on screen"))?;
    let target = PointTarget { pid: entry.pid, window: entry.home.window(), sheet: Sheet::None, content: false };
    point(x, y, kind, guard, Some(target))
}

/// Physical pointer input at a point on screen. With `target`, the window the point was taken in is brought forward
/// first, and no click goes once another window covers the point.
pub fn pointer_at(x: f64, y: f64, kind: &str, input_id: Option<u32>, deadline: Instant, target: Option<PointTarget>) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    point(x, y, Pointer::parse(kind)?, &guard, target)
}

/// Checks during an active drag that `(x, y)` lies on a window owned by `target.pid` rather than another app.
fn app_over(x: f64, y: f64, target: &PointTarget) -> Outcome<()> {
    let under = unsafe { WindowFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) };
    let root = window_list::root(under);
    if window_list::owner_pid(root) == target.pid { Ok(()) } else { Err(Failure::refused(codes::ACTION_FAILED, "another app's window is over the point")) }
}

/// Moves the real pointer to `(x, y)` on screen, interpolating steps when dragging or when `steps` is given.
pub fn mouse_move(x: f64, y: f64, steps: Option<u32>, holder: u32, input_id: Option<u32>, deadline: Instant, target: Option<PointTarget>) -> Outcome<()> {
    let to = mouse::finite_point(x, y)?;
    let guard = Guard::new(input_id, deadline);
    let (drag, from) = mouse::snapshot(holder);
    let points = mouse::waypoints(from, to, steps, drag.is_some())?;
    let target = match target {
        Some(target) => {
            let hwnd = window_list::find(target.pid, target.window)?;
            guard.go("mouse move")?;
            if drag.is_none() {
                bring_forward(hwnd, &guard)?;
                until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || over(to.0, to.1, &target, hwnd).is_ok());
                over(to.0, to.1, &target, hwnd)?;
            } else {
                app_over(to.0, to.1, &target)?;
            }
            Some((target, hwnd))
        }
        None => None,
    };
    let last_index = points.len().saturating_sub(1);
    let mut sent = false;
    for (index, &(px, py)) in points.iter().enumerate() {
        let ready = || -> Outcome<()> {
            if let Some((target, hwnd)) = &target {
                if drag.is_some() {
                    app_over(px, py, target)?;
                } else {
                    over(px, py, target, *hwnd)?;
                }
            }
            guard.go("mouse move")
        };
        ready().map_err(|failure| if sent { failure.delivered() } else { failure })?;
        // Hold the tracker lock across the final cancel check, drag-state check, move post, and `last_point` update so
        // a timed-out drag waypoint cannot run after `mouse_up` or race with reading `last_point`.
        mouse::with_tracker(|tracker| -> Outcome<()> {
            guard.go("mouse move")?;
            if drag.is_some() && tracker.active_drag(holder) != drag {
                return Err(Failure::refused(codes::ACTION_FAILED, "the held mouse button was released while dragging"));
            }
            input::move_to(px, py)?;
            tracker.set_last_point(holder, (px, py));
            Ok(())
        })
        .map_err(|failure| if sent { failure.delivered() } else { failure })?;
        sent = true;
        sleep(Duration::from_millis(if index == last_index { 20 } else { 8 }));
    }
    Ok(())
}

/// Presses `button` down at `(x, y)` without releasing it, recording the held button under `holder`.
pub fn mouse_down(x: f64, y: f64, button: &str, holder: u32, input_id: Option<u32>, deadline: Instant, target: Option<PointTarget>) -> Outcome<()> {
    let to = mouse::finite_point(x, y)?;
    let button = MouseButton::parse(button)?;
    if mouse::is_held(holder, button) {
        return Err(Failure::refused(
            codes::ACTION_FAILED,
            format!("the {} mouse button is already down; release it with screen.mouse.up() first", button.as_str()),
        ));
    }
    let guard = Guard::new(input_id, deadline);
    let dragging = mouse::snapshot(holder).0.is_some();
    let target = match target {
        Some(target) => {
            let hwnd = window_list::find(target.pid, target.window)?;
            guard.go("mouse down")?;
            if !dragging {
                bring_forward(hwnd, &guard)?;
                until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || over(to.0, to.1, &target, hwnd).is_ok());
            }
            // Every new button press verifies target window ownership so a second button cannot land on an overlay window.
            over(to.0, to.1, &target, hwnd)?;
            Some((target, hwnd))
        }
        None => None,
    };
    guard.go("mouse down")?;
    input::move_to(to.0, to.1)?;
    // Recheck ownership and cursor location after moving, matching `point()`: a popup opened by the move or user cursor
    // movement in the gap must not receive the press. The move already reached the app, so failures here count as delivered.
    let after_move = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            over(to.0, to.1, target, *hwnd)?;
        }
        input::cursor_at(to.0, to.1)
    };
    after_move().map_err(Failure::delivered)?;
    // Hold the tracker lock across the final cancel check, SendInput press, and state update so a concurrent release
    // cannot observe an empty tracker before a timed-out press posts.
    mouse::with_tracker(|tracker| -> Outcome<()> {
        if tracker.is_held(holder, button) {
            return Err(Failure::delivered(Failure::refused(
                codes::ACTION_FAILED,
                format!("the {} mouse button is already down; release it with screen.mouse.up() first", button.as_str()),
            )));
        }
        guard.go("mouse down").map_err(Failure::delivered)?;
        let event_number = tracker.alloc_event_number();
        input::button_down(button).map_err(Failure::delivered)?;
        tracker.press(holder, button, event_number, to);
        Ok(())
    })?;
    sleep(Duration::from_millis(20));
    Ok(())
}

/// Releases `button` held by `holder` at the pointer's current position. A button not held by `holder` is a no-op and
/// posts no input.
pub fn mouse_up(button: &str, holder: u32, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    let button = MouseButton::parse(button)?;
    let guard = Guard::new(input_id, deadline);
    let posted = mouse::with_tracker(|tracker| -> Outcome<bool> {
        if tracker.held_button(holder, button).is_none() {
            return Ok(false);
        }
        guard.go("mouse up")?;
        input::button_up(button)?;
        tracker.release_one(holder, button, None);
        Ok(true)
    })?;
    if posted {
        sleep(Duration::from_millis(20));
    }
    Ok(())
}

/// Releases every mouse button still held by `holder` in reverse press order and clears its pointer state.
pub fn release_pointer(holder: u32) -> Outcome<u32> {
    let released = mouse::with_tracker(|tracker| -> Outcome<u32> {
        let (held, _) = tracker.held_all(holder);
        if held.is_empty() {
            tracker.clear_holder(holder);
            return Ok(0);
        }
        let mut count = 0u32;
        for item in held {
            input::button_up(item.button)?;
            tracker.release_one(holder, item.button, None);
            count += 1;
        }
        tracker.clear_holder(holder);
        Ok(count)
    })?;
    if released > 0 {
        sleep(Duration::from_millis(20));
    }
    Ok(released)
}

fn point(x: f64, y: f64, kind: Pointer, guard: &Guard, target: Option<PointTarget>) -> Outcome<()> {
    let target = match target {
        Some(target) => {
            let hwnd = window_list::find(target.pid, target.window)?;
            guard.go("point")?;
            bring_forward(hwnd, guard)?;
            // Windows reports the window in front before it shows above the window that was there: the point is given
            // a moment to become its own before the check below refuses it.
            until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || over(x, y, &target, hwnd).is_ok());
            Some((target, hwnd))
        }
        None => None,
    };
    // The point must still be the target window's, and the run still going, when the pointer moves there; and, when
    // each click goes, the pointer still there, since the user may have moved it. The move reached the app, so a
    // click that fails after it fails as delivered.
    let still = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            covered(x, y, kind, target, *hwnd)?;
        }
        guard.go("point")
    };
    still()?;
    input::move_to(x, y)?;
    let ready = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            covered(x, y, kind, target, *hwnd)?;
        }
        input::cursor_at(x, y)?;
        guard.go("point")
    };
    input::click(kind, &ready).map_err(Failure::delivered)
}

/// Fails, sending nothing, unless the window under a point is the target's (`over`); and, for a point on content with no
/// ref, unless no control is under it, read or not.
fn covered(x: f64, y: f64, kind: Pointer, target: &PointTarget, hwnd: HWND) -> Outcome<()> {
    // UI Automation can wait on the app, so the window under the point is read after it.
    if target.content && kind != Pointer::Hover {
        content_free(control_at(x, y))?;
    }
    over(x, y, target, hwnd)
}

/// Whether a click on content may go, by what the element under the point read as: not when a control is there, and
/// not when it could not be read, since one may be there.
fn content_free(control: Outcome<bool>) -> Outcome<()> {
    match control {
        Ok(false) => Ok(()),
        Ok(true) => Err(Failure::refused(codes::ACTION_FAILED, "a control is now under the point")),
        Err(failure) => Err(failure),
    }
}

/// Fails, sending nothing, unless the window under a point is the target's: the window itself, one it owns, or a popup
/// that shows over it.
fn over(x: f64, y: f64, target: &PointTarget, hwnd: HWND) -> Outcome<()> {
    let under = unsafe { WindowFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) };
    let root = window_list::root(under);
    // A popup of the app takes the click only when it shows over this window, as the snapshot the point came from
    // read it, even when this window owns it: one over another window of the app is no part of this one.
    let ours = root == hwnd
        || if window_list::transient(root) {
            window_list::owner_pid(root) == target.pid && window_list::popup_of(root, hwnd)
        } else {
            window_list::root_owner(root) == hwnd
        };
    if !ours {
        return Err(Failure::refused(codes::ACTION_FAILED, "another window is over the point"));
    }
    Ok(())
}

/// Whether the element under a point may take a press of its own (`takes_press`). An element that cannot be read may be
/// one, so it fails (`unread`), as on macOS.
fn control_at(x: f64, y: f64) -> Outcome<bool> {
    let failed = |error: windows::core::Error| unread(error.code(), &error.message());
    let automation = uia::automation()?;
    let element = unsafe { automation.ElementFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) }.map_err(failed)?;
    let offers = [
        UIA_IsInvokePatternAvailablePropertyId,
        UIA_IsTogglePatternAvailablePropertyId,
        UIA_IsSelectionItemPatternAvailablePropertyId,
        UIA_IsExpandCollapsePatternAvailablePropertyId,
    ]
    .into_iter()
    .map(|property| uia::current(&element, property).map(|value| value.boolean().unwrap_or(false)).map_err(failed));
    takes_press(offers, || uia::current(&element, UIA_ControlTypePropertyId).map(|value| value.int()).map_err(failed))
}

/// Whether an element takes a press of its own: it offers one of the patterns `offers` reads in turn (Invoke, Toggle,
/// SelectionItem, or ExpandCollapse, whatever its role), or its control type is one a click acts on (`PRESSED_TYPES`).
/// Each read goes to the app, so the reads stop at the first that answers; one that fails, fails. A control UI
/// Automation's proxies serve may offer none of those patterns: a Windows Forms combo box offers no ExpandCollapse, yet
/// a click on it opens its list. This is wider than the controls the snapshot gives a ref for a press, on purpose: a
/// click this lets through could press one.
fn takes_press(offers: impl IntoIterator<Item = Outcome<bool>>, control_type: impl FnOnce() -> Outcome<Option<i32>>) -> Outcome<bool> {
    for offered in offers {
        if offered? {
            return Ok(true);
        }
    }
    Ok(control_type()?.is_some_and(|control_type| PRESSED_TYPES.iter().any(|pressed| pressed.0 == control_type)))
}

/// The refusal for an element under the point that could not be read: retryable `APP_UNRESPONSIVE` when the app did
/// not answer in time, else `ACTION_FAILED`. Nothing was sent either way.
fn unread(code: windows::core::HRESULT, message: &str) -> Failure {
    if uia::stalled(code) {
        hang::unresponsive("the app did not answer what is under the point, so no click was sent")
    } else {
        Failure::refused(codes::ACTION_FAILED, format!("what is under the point could not be read, so no click was sent: {message}"))
    }
}

/// The control types a click acts on, whatever patterns the control offers.
const PRESSED_TYPES: [UIA_CONTROLTYPE_ID; 13] = [
    UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId,
    UIA_EditControlTypeId,
    UIA_HyperlinkControlTypeId,
    UIA_ListItemControlTypeId,
    UIA_MenuItemControlTypeId,
    UIA_RadioButtonControlTypeId,
    UIA_SliderControlTypeId,
    UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId,
    UIA_TabItemControlTypeId,
    UIA_TreeItemControlTypeId,
];

#[cfg(test)]
mod tests {
    use super::{content_free, takes_press, unread};
    use crate::failure::{Delivery, Failure, Outcome, codes};
    use windows::Win32::Foundation::E_FAIL;
    use windows::Win32::UI::Accessibility::{
        UIA_ComboBoxControlTypeId, UIA_EditControlTypeId, UIA_ListItemControlTypeId, UIA_PaneControlTypeId, UIA_TextControlTypeId,
    };

    #[test]
    fn counts_a_control_by_its_patterns_or_by_its_type() {
        let none = || [false; 4].map(Ok);
        let of = |control_type: i32| move || Ok(Some(control_type));
        // A Windows Forms combo box offers no pattern a press uses through its proxy; its type counts it.
        assert!(takes_press(none(), of(UIA_ComboBoxControlTypeId.0)).unwrap());
        assert!(takes_press(none(), of(UIA_EditControlTypeId.0)).unwrap());
        assert!(takes_press(none(), of(UIA_ListItemControlTypeId.0)).unwrap());
        // Any one pattern counts, whatever the type.
        assert!(takes_press([false, false, true, false].map(Ok), of(UIA_TextControlTypeId.0)).unwrap());
        assert!(takes_press([false, false, false, true].map(Ok), || Ok(None)).unwrap());
        // Content: a label or a pane that offers none.
        assert!(!takes_press(none(), of(UIA_TextControlTypeId.0)).unwrap());
        assert!(!takes_press(none(), of(UIA_PaneControlTypeId.0)).unwrap());
        assert!(!takes_press(none(), || Ok(None)).unwrap());
    }

    #[test]
    fn stops_reading_at_the_first_pattern_offered_and_fails_on_a_read_before_it() {
        let failure = || Err(Failure::refused(codes::APP_UNRESPONSIVE, "stalled"));
        // Reads after a pattern that answers are not made, so they cannot fail it.
        let after: Vec<Outcome<bool>> = vec![Ok(true), failure()];
        assert!(takes_press(after, || panic!("no control type is read")).unwrap());
        // A read that fails before any answer fails the check: the element may be a control.
        let before: Vec<Outcome<bool>> = vec![Ok(false), failure(), Ok(true)];
        assert_eq!(takes_press(before, || Ok(None)).expect_err("unread").code, codes::APP_UNRESPONSIVE);
        let control_type = takes_press([false; 4].map(Ok), || Err(Failure::refused(codes::ACTION_FAILED, "no type")));
        assert_eq!(control_type.expect_err("unread").code, codes::ACTION_FAILED);
    }

    #[test]
    fn refuses_a_content_click_on_a_control_or_on_an_element_it_cannot_read() {
        assert!(content_free(Ok(false)).is_ok());
        let control = content_free(Ok(true)).expect_err("a control is under the point");
        assert_eq!((control.code, control.delivery), (codes::ACTION_FAILED, Delivery::NotDelivered));
        let read = content_free(Err(Failure::refused(codes::APP_UNRESPONSIVE, "stalled"))).expect_err("an unread element may be a control");
        assert_eq!(read.code, codes::APP_UNRESPONSIVE);
    }

    #[test]
    fn reads_a_stalled_read_as_a_retryable_unresponsive_app() {
        let stalled = unread(crate::win::uia::UIA_E_TIMEOUT, "timed out");
        assert_eq!((stalled.code, stalled.delivery), (codes::APP_UNRESPONSIVE, Delivery::NotDelivered));
        assert_eq!(stalled.details, Some(serde_json::json!({ "retryable": true })));
        let failed = unread(E_FAIL, "Unspecified error");
        assert_eq!((failed.code, failed.delivery), (codes::ACTION_FAILED, Delivery::NotDelivered));
        assert!(failed.message.ends_with("Unspecified error"));
    }
}
