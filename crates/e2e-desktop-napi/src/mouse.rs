//! Physical mouse button state and move interpolation shared by the macOS and Windows backends.
//!
//! Each desktop surface identifies itself with a `holder` id (from `inputId`). When `mouseDown`
//! presses a button, the holder records the button, its monotonic event number (so macOS `Down`,
//! `Dragged`, and `Up` carry the same `MOUSE_EVENT_NUMBER`), and the last screen point posted.
//! `mouseMove` checks whether the holder has a button down to decide between plain moves and drag
//! events, and `releasePointer` releases every button still held by a holder when a test fails,
//! times out, or closes its context so the host's physical mouse button never stays stuck down.

use crate::failure::{Failure, Outcome, codes};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};

/// A physical mouse button.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

impl MouseButton {
    /// Parses a button name from the engine (`left`, `right`, or `middle`).
    pub fn parse(name: &str) -> Outcome<Self> {
        match name {
            "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            "middle" => Ok(Self::Middle),
            other => Err(Failure::refused(codes::INVALID_ARGS, format!("unknown mouse button \"{other}\"; expected left, right, or middle"))),
        }
    }

    /// Lowercase name for error messages.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Middle => "middle",
        }
    }
}

/// One held button of a holder, with the event number its press carried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HeldButton {
    pub button: MouseButton,
    pub event_number: i64,
}

#[derive(Default)]
struct HolderState {
    held: Vec<HeldButton>,
    last_point: Option<(f64, f64)>,
}

/// Per-holder mouse state across the process.
pub struct MouseTracker {
    next_event_number: i64,
    holders: HashMap<u32, HolderState>,
}

impl Default for MouseTracker {
    fn default() -> Self {
        Self { next_event_number: 1, holders: HashMap::new() }
    }
}

impl MouseTracker {
    /// Whether `holder` currently holds `button` down.
    pub fn is_held(&self, holder: u32, button: MouseButton) -> bool {
        self.holders.get(&holder).is_some_and(|state| state.held.iter().any(|entry| entry.button == button))
    }

    /// The held entry for `button`, if `holder` holds it down.
    pub fn held_button(&self, holder: u32, button: MouseButton) -> Option<HeldButton> {
        self.holders.get(&holder)?.held.iter().find(|entry| entry.button == button).copied()
    }

    /// The most recently pressed button of `holder`, which determines the drag event type on macOS.
    pub fn active_drag(&self, holder: u32) -> Option<HeldButton> {
        self.holders.get(&holder)?.held.last().copied()
    }

    /// The last screen coordinates posted for `holder`, if any.
    pub fn last_point(&self, holder: u32) -> Option<(f64, f64)> {
        self.holders.get(&holder)?.last_point
    }

    /// Reads both the active drag button and the last screen point under one lock.
    pub fn snapshot(&self, holder: u32) -> (Option<HeldButton>, Option<(f64, f64)>) {
        (self.active_drag(holder), self.last_point(holder))
    }

    /// Updates the last screen coordinates posted for `holder`.
    pub fn set_last_point(&mut self, holder: u32, point: (f64, f64)) {
        self.holders.entry(holder).or_default().last_point = Some(point);
    }

    /// Allocates a fresh monotonic event number for a `MouseDown` / `MouseDragged` / `MouseUp` sequence.
    pub fn alloc_event_number(&mut self) -> i64 {
        let number = self.next_event_number;
        self.next_event_number = self.next_event_number.wrapping_add(1).max(1);
        number
    }

    /// Records that `holder` pressed `button` at `point`.
    pub fn press(&mut self, holder: u32, button: MouseButton, event_number: i64, point: (f64, f64)) {
        let state = self.holders.entry(holder).or_default();
        state.held.retain(|entry| entry.button != button);
        state.held.push(HeldButton { button, event_number });
        state.last_point = Some(point);
    }

    /// Removes `button` from `holder`'s held set and updates `last_point` when `point` is given.
    pub fn release_one(&mut self, holder: u32, button: MouseButton, point: Option<(f64, f64)>) -> Option<HeldButton> {
        let state = self.holders.get_mut(&holder)?;
        let index = state.held.iter().position(|entry| entry.button == button)?;
        let removed = state.held.remove(index);
        if let Some(point) = point {
            state.last_point = Some(point);
        }
        Some(removed)
    }

    /// Lists every button still held by `holder` in reverse press order (LIFO), alongside its last point.
    pub fn held_all(&self, holder: u32) -> (Vec<HeldButton>, Option<(f64, f64)>) {
        match self.holders.get(&holder) {
            Some(state) => (state.held.iter().rev().copied().collect(), state.last_point),
            None => (Vec::new(), None),
        }
    }

    /// Drops `holder`'s entry once its cleanup is finished.
    pub fn clear_holder(&mut self, holder: u32) {
        self.holders.remove(&holder);
    }
}

static TRACKER: LazyLock<Mutex<MouseTracker>> = LazyLock::new(|| Mutex::new(MouseTracker::default()));

fn lock() -> MutexGuard<'static, MouseTracker> {
    TRACKER.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Runs `f` with exclusive access to the process-wide `MouseTracker` so final cancellation checks, synchronous HID
/// button posts, and button-state transitions execute atomically with respect to concurrent releases.
pub fn with_tracker<R>(f: impl FnOnce(&mut MouseTracker) -> R) -> R {
    let mut guard = lock();
    f(&mut guard)
}

/// Whether `holder` currently holds `button` down.
pub fn is_held(holder: u32, button: MouseButton) -> bool {
    lock().is_held(holder, button)
}

/// Reads `holder`'s active drag button and last screen point together.
pub fn snapshot(holder: u32) -> (Option<HeldButton>, Option<(f64, f64)>) {
    lock().snapshot(holder)
}

/// Validates that a coordinate pair is finite.
pub fn finite_point(x: f64, y: f64) -> Outcome<(f64, f64)> {
    if !x.is_finite() || !y.is_finite() {
        return Err(Failure::refused(codes::INVALID_ARGS, "mouse coordinates must be finite numbers"));
    }
    Ok((x, y))
}

/// Maximum explicit `steps` accepted by `mouseMove`, bounding both memory allocation and event loop duration.
pub const MAX_STEPS: u32 = 1_000;

/// Computes waypoints from `from` to `to`.
///
/// When `steps` is omitted:
/// - with no button held (`dragging == false`), returns `[to]`;
/// - while dragging from a known prior point more than 0.5 pt away, interpolates 2..=10 steps so
///   AppKit and SwiftUI drag recognizers observe motion across their drag thresholds.
///
/// When `from` is `None` (the first move for a holder), returns `[to]` directly so a multi-step
/// move never interpolates from wherever the host cursor sat outside the app window.
pub fn waypoints(from: Option<(f64, f64)>, to: (f64, f64), steps: Option<u32>, dragging: bool) -> Outcome<Vec<(f64, f64)>> {
    let count = match steps {
        Some(0) => return Err(Failure::refused(codes::INVALID_ARGS, "steps must be at least 1")),
        Some(n) if n > MAX_STEPS => {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("steps must be at most {MAX_STEPS}")));
        }
        Some(n) => n as usize,
        None if dragging => match from {
            Some((fx, fy)) => {
                let distance = (to.0 - fx).hypot(to.1 - fy);
                if distance > 0.5 { ((distance / 15.0).ceil() as usize).clamp(2, 10) } else { 1 }
            }
            None => 1,
        },
        None => 1,
    };
    let Some((fx, fy)) = from.filter(|_| count > 1) else {
        return Ok(vec![to]);
    };
    let mut points = Vec::with_capacity(count);
    for step in 1..count {
        let ratio = (step as f64) / (count as f64);
        points.push((fx + (to.0 - fx) * ratio, fy + (to.1 - fy) * ratio));
    }
    points.push(to);
    Ok(points)
}

#[cfg(test)]
mod tests {
    use super::{HeldButton, MouseButton, MouseTracker, finite_point, waypoints};

    #[test]
    fn parses_mouse_buttons_and_rejects_unknown_names() {
        assert_eq!(MouseButton::parse("left").unwrap(), MouseButton::Left);
        assert_eq!(MouseButton::parse("right").unwrap(), MouseButton::Right);
        assert_eq!(MouseButton::parse("middle").unwrap(), MouseButton::Middle);
        assert_eq!(MouseButton::parse("side").unwrap_err().code, crate::failure::codes::INVALID_ARGS);
    }

    #[test]
    fn tracks_held_buttons_in_lifo_order_isolated_per_holder() {
        let mut tracker = MouseTracker::default();
        let n1 = tracker.alloc_event_number();
        let n2 = tracker.alloc_event_number();
        assert_eq!((n1, n2), (1, 2));

        tracker.press(10, MouseButton::Left, n1, (100.0, 50.0));
        tracker.press(10, MouseButton::Right, n2, (120.0, 50.0));
        tracker.press(20, MouseButton::Middle, 3, (300.0, 400.0));

        assert!(tracker.is_held(10, MouseButton::Left));
        assert!(tracker.is_held(10, MouseButton::Right));
        assert!(!tracker.is_held(10, MouseButton::Middle));
        assert_eq!(tracker.active_drag(10), Some(HeldButton { button: MouseButton::Right, event_number: n2 }));
        assert_eq!(tracker.last_point(10), Some((120.0, 50.0)));

        // Releasing right leaves left as the active drag button.
        assert_eq!(tracker.release_one(10, MouseButton::Right, Some((130.0, 55.0))), Some(HeldButton { button: MouseButton::Right, event_number: n2 }));
        assert_eq!(tracker.active_drag(10), Some(HeldButton { button: MouseButton::Left, event_number: n1 }));
        assert_eq!(tracker.last_point(10), Some((130.0, 55.0)));

        // Pressing right again and reading held_all returns LIFO order without disturbing holder 20.
        let n3 = tracker.alloc_event_number();
        tracker.press(10, MouseButton::Right, n3, (140.0, 60.0));
        let (all, last) = tracker.held_all(10);
        assert_eq!(all, vec![HeldButton { button: MouseButton::Right, event_number: n3 }, HeldButton { button: MouseButton::Left, event_number: n1 }]);
        assert_eq!(last, Some((140.0, 60.0)));

        tracker.clear_holder(10);
        assert!(!tracker.is_held(10, MouseButton::Left));
        assert!(tracker.is_held(20, MouseButton::Middle));
    }

    #[test]
    fn interpolates_waypoints_for_drags_and_explicit_steps() {
        // Plain move defaults to one step directly to target.
        assert_eq!(waypoints(Some((0.0, 0.0)), (100.0, 0.0), None, false).unwrap(), vec![(100.0, 0.0)]);
        // Dragging interpolates between 2 and 10 steps ending at exact destination.
        let short = waypoints(Some((0.0, 0.0)), (10.0, 0.0), None, true).unwrap();
        assert_eq!(short.len(), 2);
        assert_eq!(short.last(), Some(&(10.0, 0.0)));
        let long = waypoints(Some((0.0, 0.0)), (500.0, 0.0), None, true).unwrap();
        assert_eq!(long.len(), 10);
        assert_eq!(long.last(), Some(&(500.0, 0.0)));
        // Zero-distance drag sends one event.
        assert_eq!(waypoints(Some((50.0, 50.0)), (50.0, 50.0), None, true).unwrap(), vec![(50.0, 50.0)]);
        // Explicit steps override default, including steps = 1 while dragging.
        assert_eq!(waypoints(Some((0.0, 0.0)), (100.0, 0.0), Some(1), true).unwrap(), vec![(100.0, 0.0)]);
        assert_eq!(waypoints(Some((0.0, 0.0)), (100.0, 20.0), Some(4), false).unwrap(), vec![(25.0, 5.0), (50.0, 10.0), (75.0, 15.0), (100.0, 20.0)]);
        // steps = 0 and steps > MAX_STEPS are refused; missing origin jumps directly to target.
        assert_eq!(waypoints(None, (100.0, 20.0), Some(4), false).unwrap(), vec![(100.0, 20.0)]);
        assert_eq!(waypoints(Some((0.0, 0.0)), (10.0, 10.0), Some(0), false).unwrap_err().code, crate::failure::codes::INVALID_ARGS);
        assert_eq!(waypoints(Some((0.0, 0.0)), (10.0, 10.0), Some(super::MAX_STEPS + 1), false).unwrap_err().code, crate::failure::codes::INVALID_ARGS);
        assert_eq!(finite_point(f64::NAN, 0.0).unwrap_err().code, crate::failure::codes::INVALID_ARGS);
    }
}
