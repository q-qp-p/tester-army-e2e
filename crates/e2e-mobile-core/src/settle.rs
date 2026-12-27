//! Telling when one element on the screen has stopped moving, and whether a tap reaches it.

use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome, RawNode, Rect, ViewportSize};
use std::time::{Duration, Instant};

/// The least time between two reads of an element that prove it stopped: two frames at 60 Hz. Closer reads can see one frame twice.
pub const BOUNDS_GAP: Duration = Duration::from_millis(32);

/// The same after a fling. The row of an iPad's list that comes to rest moves by a pixel every 50 ms at the end.
const FLING_GAP: Duration = Duration::from_millis(100);

/// How far an element may drift between two reads and still count as in place, in the session's unit.
const BOUNDS_DRIFT: f64 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Placement {
    /// It moved, or was read only once so far.
    Moving,
    /// It holds still, but its center is off the screen or it has no size, so no tap reaches it.
    OutOfReach,
    /// It holds still, but it is disabled, or a tap at its center reaches something else.
    Blocked(Reach),
    Still(Rect),
}

/// Whether a tap at an element's center would act on that element.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    Open,
    Disabled,
    Covered,
    /// The app drops every touch for now, as while a screen comes in.
    Dropped,
}

/// One read of an element: where it is, and whether a tap there is one on it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Seen {
    pub rect: Rect,
    pub reach: Reach,
}

impl From<&RawNode> for Seen {
    fn from(node: &RawNode) -> Self {
        let reach = match node {
            RawNode { enabled: false, .. } => Reach::Disabled,
            RawNode { hittable: false, .. } => Reach::Covered,
            _ => Reach::Open,
        };
        Self { rect: node.rect, reach }
    }
}

/// Decides whether an element holds still, from repeated reads of its bounds. A tree can list a control while it still
/// slides in from off the screen, and a tap at that point misses it.
#[derive(Debug)]
pub struct BoundsTracker {
    viewport: ViewportSize,
    first: Option<(Rect, Instant)>,
    coasts_until: Option<Instant>,
}

impl BoundsTracker {
    pub fn new(viewport: ViewportSize) -> Self {
        Self { viewport, first: None, coasts_until: None }
    }

    /// For an element that a fling may have set in motion, until `end` at the latest. A list slows down until it moves less
    /// than `BOUNDS_DRIFT` between two reads, and a touch then still only stops it.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only `ios_sim` asks"))]
    pub fn after_fling(viewport: ViewportSize, end: Instant) -> Self {
        Self { coasts_until: Some(end), ..Self::new(viewport) }
    }

    /// Takes the next read, which took from `began` to `ended`. Bounds are still once two reads `BOUNDS_GAP` apart agree, or after
    /// one read of a screen that `screen_still` says has settled. Pass `None` when the element was not there.
    pub fn observe(&mut self, seen: Option<Seen>, began: Instant, ended: Instant, screen_still: bool) -> Placement {
        let Some(Seen { rect, reach }) = seen.filter(|seen| seen.reach != Reach::Dropped) else {
            self.first = None;
            return seen.map_or(Placement::Moving, |seen| Placement::Blocked(seen.reach));
        };
        let coasts = self.coasts_until.is_some_and(|end| began < end);
        let since = match self.first {
            Some((first, since)) if first == rect || !coasts && in_place(&first, &rect) => since,
            _ => {
                self.first = Some((rect, ended));
                ended
            }
        };
        if !screen_still && began.saturating_duration_since(since) < if coasts { FLING_GAP } else { BOUNDS_GAP } {
            return Placement::Moving;
        }
        match reach {
            _ if rect.is_empty() || !self.viewport.contains(rect.center()) => Placement::OutOfReach,
            Reach::Open => Placement::Still(rect),
            blocked => Placement::Blocked(blocked),
        }
    }
}

/// Whether two reads of an element's bounds agree.
pub fn in_place(a: &Rect, b: &Rect) -> bool {
    [(a.x, b.x), (a.y, b.y), (a.width, b.width), (a.height, b.height)].iter().all(|(a, b)| (a - b).abs() <= BOUNDS_DRIFT)
}

/// Reads an element's bounds until they hold still, and answers where a tap reaches it. One that never holds still, or
/// holds still out of reach, disabled, or covered, is `ELEMENT_NOT_ACTIONABLE` when the call runs out of time; one that is
/// not there is `ELEMENT_NOT_FOUND`.
pub fn wait_until_in_place(mut tracker: BoundsTracker, call: &Call, mut read: impl FnMut() -> Outcome<Option<Seen>>) -> Outcome<Rect> {
    let mut last = None;
    loop {
        let began = Instant::now();
        let seen = match (read(), last) {
            (Ok(seen), _) => seen,
            // Most of the wait is spent in here, and what was seen last says why the element took no tap.
            (Err(failure), Some(seen)) if failure.code == DriverErrorCode::Timeout => {
                return Err(gave_up(failure, seen, tracker.observe(seen, began, began, true), call));
            }
            (Err(failure), _) => return Err(failure),
        };
        last = Some(seen);
        let ended = Instant::now();
        let placement = tracker.observe(seen, began, ended, false);
        if let Placement::Still(rect) = placement {
            return Ok(rect);
        }
        call.wait(BOUNDS_GAP.saturating_sub(ended.elapsed())).map_err(|failure| gave_up(failure, seen, placement, call))?;
    }
}

/// Why an element took no tap by the time the call ran out, from what was seen of it last.
fn gave_up(failure: DriverFailure, seen: Option<Seen>, placement: Placement, call: &Call) -> DriverFailure {
    if failure.code != DriverErrorCode::Timeout {
        return failure;
    }
    if seen.is_none() {
        return DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the element is gone from the screen", call.label()));
    }
    let why = match placement {
        Placement::OutOfReach => "the element is off the screen",
        Placement::Blocked(Reach::Disabled) => "the element is disabled",
        Placement::Blocked(Reach::Dropped) => "the app takes no touches while its screen changes",
        Placement::Blocked(_) => return covered(call),
        Placement::Moving | Placement::Still(_) => "the element never stopped moving",
    };
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: {why}", call.label()))
}

pub fn covered(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: something covers the element", call.label()))
        .with_hint("answer the alert or close what is over it first")
}

#[cfg(test)]
mod tests;
