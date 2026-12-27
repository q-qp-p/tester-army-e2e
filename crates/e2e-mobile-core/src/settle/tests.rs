use super::*;
use crate::call::CancelToken;

fn call(budget: Duration) -> Call {
    Call::new("tap", budget, CancelToken::default())
}

const VIEWPORT: ViewportSize = ViewportSize { width: 400.0, height: 800.0 };

fn button(x: f64) -> Rect {
    Rect { x, y: 700.0, width: 100.0, height: 44.0 }
}

fn open(rect: Rect) -> Option<Seen> {
    Some(Seen { rect, reach: Reach::Open })
}

#[test]
fn bounds_hold_still_after_two_equal_reads_far_enough_apart() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut tracker = BoundsTracker::new(VIEWPORT);
    assert_eq!(tracker.observe(open(button(10.0)), at(0), at(0), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(10.0)), at(5), at(5), false), Placement::Moving, "both reads may be of one frame");
    assert_eq!(tracker.observe(open(button(40.0)), at(40), at(40), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(40.3)), at(72), at(72), false), Placement::Still(button(40.3)), "less than half a point is rounding");
    assert_eq!(tracker.observe(None, at(80), at(80), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(40.0)), at(120), at(120), false), Placement::Moving, "it went away, so it starts over");
    assert_eq!(BoundsTracker::new(VIEWPORT).observe(open(button(10.0)), start, start, true), Placement::Still(button(10.0)), "the frames already proved it");
}

#[test]
fn the_time_a_read_takes_is_no_time_in_place() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut bounds = BoundsTracker::new(VIEWPORT);
    assert_eq!(bounds.observe(open(button(10.0)), at(0), at(100), false), Placement::Moving);
    assert_eq!(bounds.observe(open(button(10.0)), at(131), at(140), false), Placement::Moving);
    assert_eq!(bounds.observe(open(button(10.0)), at(132), at(140), false), Placement::Still(button(10.0)));
}

#[test]
fn a_row_that_creeps_to_a_stop_still_coasts_until_its_last_pixel() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut tracker = BoundsTracker::after_fling(VIEWPORT, at(3000));
    // The end of a gentle flick on an iPad, as it was read there.
    let tail = [(2302, 301.0), (2343, 300.5), (2387, 300.0), (2434, 299.5), (2486, 299.0), (2530, 299.0), (2580, 299.0)];
    for (ms, x) in tail {
        assert_eq!(tracker.observe(open(button(x)), at(ms), at(ms + 5), false), Placement::Moving, "at {ms} ms");
    }
    assert_eq!(tracker.observe(open(button(299.0)), at(2591), at(2596), false), Placement::Still(button(299.0)));
    assert_eq!(tracker.observe(open(button(10.0)), at(2968), at(2968), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(10.3)), at(3000), at(3000), false), Placement::Still(button(10.3)), "what drifts now does so by itself");
}

#[test]
fn an_element_a_tap_cannot_reach_never_counts_as_in_place() {
    let start = Instant::now();
    for rect in [button(-90.0), button(400.0), Rect { width: 0.0, ..button(10.0) }] {
        assert_eq!(BoundsTracker::new(VIEWPORT).observe(open(rect), start, start, true), Placement::OutOfReach);
    }
}

#[test]
fn an_element_that_never_gets_in_place_fails_with_the_reason() {
    let fails = |mut read: Box<dyn FnMut() -> Option<Seen>>| {
        let failure = wait_until_in_place(BoundsTracker::new(VIEWPORT), &call(Duration::from_millis(120)), || Ok(read())).expect_err("it is never in place");
        (failure.code, failure.message)
    };
    let mut x = 0.0;
    let sliding = move || {
        x += 3.0;
        open(button(x))
    };
    assert_eq!(fails(Box::new(sliding)), (DriverErrorCode::ElementNotActionable, "tap: the element never stopped moving".into()));
    assert_eq!(fails(Box::new(|| open(button(-90.0)))), (DriverErrorCode::ElementNotActionable, "tap: the element is off the screen".into()));
    assert_eq!(fails(Box::new(|| None)), (DriverErrorCode::ElementNotFound, "tap: the element is gone from the screen".into()));
    assert_eq!(wait_until_in_place(BoundsTracker::new(VIEWPORT), &call(Duration::from_secs(60)), || Ok(open(button(10.0)))), Ok(button(10.0)));
}

#[test]
fn an_element_that_is_disabled_or_covered_is_waited_for_and_never_tapped() {
    let start = Instant::now();
    let shut = |reach| Some(Seen { rect: button(10.0), reach });
    for (reach, why) in [
        (Reach::Disabled, "the element is disabled"),
        (Reach::Covered, "something covers the element"),
        (Reach::Dropped, "the app takes no touches while its screen changes"),
    ] {
        assert_eq!(BoundsTracker::new(VIEWPORT).observe(shut(reach), start, start, true), Placement::Blocked(reach));
        let failure =
            wait_until_in_place(BoundsTracker::new(VIEWPORT), &call(Duration::from_millis(120)), || Ok(shut(reach))).expect_err("a tap would miss it");
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
        assert!(failure.message.contains(why), "{}", failure.message);
    }
    // The call runs out inside a read, with one behind it.
    let mut first = true;
    let late = || {
        if std::mem::take(&mut first) { Ok(shut(Reach::Covered)) } else { Err(DriverFailure::new(DriverErrorCode::Timeout, "tap: out of time")) }
    };
    let failure = wait_until_in_place(BoundsTracker::new(VIEWPORT), &call(Duration::from_secs(60)), late).expect_err("it is covered");
    assert_eq!((failure.code, failure.message.as_str()), (DriverErrorCode::ElementNotActionable, "tap: something covers the element"));
    let unread = || Err(DriverFailure::new(DriverErrorCode::Timeout, "tap: out of time"));
    assert_eq!(
        wait_until_in_place(BoundsTracker::new(VIEWPORT), &call(Duration::from_secs(60)), unread).expect_err("nothing was seen").code,
        DriverErrorCode::Timeout
    );
    // The alert over it closes after a few reads.
    let mut reads = 0;
    let uncovered = || {
        reads += 1;
        Ok(if reads < 4 { shut(Reach::Covered) } else { open(button(10.0)) })
    };
    assert_eq!(wait_until_in_place(BoundsTracker::new(VIEWPORT), &call(Duration::from_secs(60)), uncovered), Ok(button(10.0)));
    assert!(reads >= 4);
}
