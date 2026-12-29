//! Touches, keys, and text.

use super::protocol::{Arguments, KeyGoal, Node, Operation, Reader, Refusal, Tree, bits};
use super::tree::{Geometry, alert_button, app_of, is_covered_by_app, shown_nodes};
use super::{AndroidSession, SETTLE_SLICE, confirm};
use crate::call::Call;
use crate::settle::{BoundsTracker, Placement, Reach, Seen, covered, in_place, wait_until_in_place};
use crate::types::*;
use crate::typing::{Kept, is_form_of, kept};
use std::time::{Duration, Instant};

/// A screen where nothing was drawn for this long is not in the middle of a move.
pub(super) const STILL: Duration = Duration::from_millis(100);

/// Frames that look the same say nothing of a move for this long after the picture last changed. `UNSEEN_MS` of `Screen.java`
/// is the same limit.
const UNSEEN: Duration = Duration::from_millis(200);

/// A screen that draws on for longer than any transition has an animation of its own. A dialog takes some 450 ms to come in, and
/// Android tells where it ended up a few frames after the last one, so a wait cut short finds it where it was.
const STOPS_DRAWING: SettleParams = SettleParams { quiet_ms: 64, timeout_ms: 1_000 };

/// How long an element may be missing before it counts as gone. A window that comes in can drop its elements for a moment, and
/// an answer with time to spare lets the engine look for the element anew.
const GONE: Duration = Duration::from_secs(1);

/// Within the time Android takes two taps for a double tap, and past the 40 ms under which it ignores the second.
pub(super) const DOUBLE_TAP_MS: u32 = 80;

/// A swipe of just this length is a step through a list, not a fling, unless its caller chose the length.
const STEP_MS: u32 = 800;

/// What such a step takes. The finger slows down to a stop, so the list stays where it was dragged. At full speed to the end it
/// coasts on for longer than half a second.
const STEP_PACE_MS: u32 = 400;

/// How long a drop target has to notice what is over it.
pub(super) const REST_BEFORE_DROP_MS: u32 = 100;

/// How long a field may take to get the focus after a tap on it.
pub(super) const FOCUS: Duration = Duration::from_secs(2);

/// How long a field may take to show the text it was given.
const SHOWS: Duration = Duration::from_secs(1);

/// The keys sent in one request, so a cancelled call stops inside a long text.
const KEYS_AT_ONCE: usize = 32;

/// How long an app that redraws may have no focus for.
const FOCUS_MOVES: Duration = Duration::from_millis(300);
const KEYBOARD_OPENS: Duration = Duration::from_secs(5);
const KEYBOARD_CLOSES: Duration = Duration::from_secs(2);
/// Android starts the app that asks for a permission first, which a busy device takes seconds for.
const ALERT_APPEARS: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(32);

/// `KeyEvent.KEYCODE_*`.
pub mod keycode {
    pub const HOME: i32 = 3;
    pub const BACK: i32 = 4;
    pub const DPAD_UP: i32 = 19;
    pub const DPAD_DOWN: i32 = 20;
    pub const DPAD_LEFT: i32 = 21;
    pub const DPAD_RIGHT: i32 = 22;
    pub const DPAD_CENTER: i32 = 23;
    pub const VOLUME_UP: i32 = 24;
    pub const VOLUME_DOWN: i32 = 25;
    pub const POWER: i32 = 26;
    pub const A: i32 = 29;
    pub const TAB: i32 = 61;
    pub const ENTER: i32 = 66;
    pub const DEL: i32 = 67;
    pub const MENU: i32 = 82;
    pub const MEDIA_PLAY_PAUSE: i32 = 85;
    pub const MEDIA_STOP: i32 = 86;
    pub const MEDIA_NEXT: i32 = 87;
    pub const MEDIA_PREVIOUS: i32 = 88;
    pub const MEDIA_REWIND: i32 = 89;
    pub const MEDIA_FAST_FORWARD: i32 = 90;
    pub const ESCAPE: i32 = 111;
    pub const FORWARD_DEL: i32 = 112;
    pub const MEDIA_PLAY: i32 = 126;
    pub const MEDIA_PAUSE: i32 = 127;
    pub const SLEEP: i32 = 223;
    pub const WAKEUP: i32 = 224;
}

/// `KeyEvent.META_CTRL_ON | META_CTRL_LEFT_ON`.
const CTRL: i32 = 0x1000 | 0x2000;

fn key_code(key: Key) -> i32 {
    match key {
        Key::Enter => keycode::ENTER,
        Key::Backspace => keycode::DEL,
        Key::Delete => keycode::FORWARD_DEL,
        Key::Tab => keycode::TAB,
        Key::Escape => keycode::ESCAPE,
        Key::ArrowUp => keycode::DPAD_UP,
        Key::ArrowDown => keycode::DPAD_DOWN,
        Key::ArrowLeft => keycode::DPAD_LEFT,
        Key::ArrowRight => keycode::DPAD_RIGHT,
    }
}

fn button_code(button: HardwareButton) -> i32 {
    match button {
        HardwareButton::VolumeUp => keycode::VOLUME_UP,
        HardwareButton::VolumeDown => keycode::VOLUME_DOWN,
        HardwareButton::Power => keycode::POWER,
    }
}

fn remote_code(key: RemoteKey) -> i32 {
    match key {
        RemoteKey::Up => keycode::DPAD_UP,
        RemoteKey::Down => keycode::DPAD_DOWN,
        RemoteKey::Left => keycode::DPAD_LEFT,
        RemoteKey::Right => keycode::DPAD_RIGHT,
        RemoteKey::Select => keycode::DPAD_CENTER,
        RemoteKey::Back => keycode::BACK,
        RemoteKey::Menu => keycode::MENU,
        RemoteKey::Home => keycode::HOME,
        RemoteKey::Play => keycode::MEDIA_PLAY,
        RemoteKey::Pause => keycode::MEDIA_PAUSE,
        RemoteKey::PlayPause => keycode::MEDIA_PLAY_PAUSE,
        RemoteKey::Stop => keycode::MEDIA_STOP,
        RemoteKey::Rewind => keycode::MEDIA_REWIND,
        RemoteKey::FastForward => keycode::MEDIA_FAST_FORWARD,
        RemoteKey::Next => keycode::MEDIA_NEXT,
        RemoteKey::Previous => keycode::MEDIA_PREVIOUS,
    }
}

/// Milliseconds of a wait on the device, which never outlasts the call.
fn millis(limit: Duration, call: &Call) -> u32 {
    limit.min(call.remaining()).as_millis() as u32
}

/// A screen on which an element is looked for before input goes to it.
pub(super) trait Screen {
    fn read_tree(&mut self, call: &Call) -> Outcome<Tree>;

    /// The measures of the last tree.
    fn geometry(&self) -> Geometry;

    /// Whether nothing on the screen moved when the tree was read.
    fn is_quiet(&self, tree: &Tree) -> bool;

    fn wait_still(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult>;

    /// When this session last changed something, by whatever way.
    fn changed_at(&mut self) -> &mut Instant;

    /// Adds to a failure what the session knows about it.
    fn explained(&self, failure: DriverFailure) -> DriverFailure {
        failure
    }

    /// Notes that the screen may be about to change, so the next settle and the next aim do not trust how still it was.
    fn changing<T>(&mut self, change: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        let outcome = change(self);
        *self.changed_at() = Instant::now();
        outcome.map_err(|failure| self.explained(failure))
    }

    /// The measures of the display that is on.
    fn current_geometry(&mut self, _call: &Call) -> Outcome<Geometry> {
        Ok(self.geometry())
    }

    /// Where to act, in pixels: where a tap reaches the target, or the point as given.
    fn aim(&mut self, point: Point, target: Option<&NodeTarget>, call: &Call) -> Outcome<Point> {
        match target {
            Some(target) => self.aim_at(target, call),
            None => Ok(self.current_geometry(call)?.pixels(point)),
        }
    }

    /// Where a tap reaches the target, in pixels. A control can be listed while it still slides in, so its box has to hold
    /// still first: one read tells on a screen where nothing moves. On any other, boxes that agree are not enough, since a
    /// window that comes in keeps its old ones for a while, and a list that coasts its last pixel takes a tap as a stop.
    fn aim_at(&mut self, target: &NodeTarget, call: &Call) -> Outcome<Point> {
        let (seen, quiet) = self.place_of(target, call)?;
        let viewport = self.geometry().viewport();
        let now = Instant::now();
        if quiet && let Placement::Still(rect) = BoundsTracker::new(viewport).observe(seen, now, now, true) {
            return Ok(self.geometry().pixels(rect.center()));
        }
        let mut missing: Option<Instant> = seen.is_none().then(Instant::now);
        loop {
            let held = wait_until_in_place(BoundsTracker::new(viewport), call, || {
                let seen = self.place_of(target, call)?.0;
                if seen.is_some() {
                    missing = None;
                } else if missing.get_or_insert_with(Instant::now).elapsed() >= GONE {
                    return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the element is gone from the screen", call.label())));
                }
                Ok(seen)
            })?;
            self.wait_still(&STOPS_DRAWING, call)?;
            if self.place_of(target, call)?.0.is_some_and(|now| now.reach == Reach::Open && in_place(&held, &now.rect)) {
                return Ok(self.geometry().pixels(held.center()));
            }
        }
    }

    /// The target's box and whether a tap there reaches it, and whether nothing on the screen moves.
    fn place_of(&mut self, target: &NodeTarget, call: &Call) -> Outcome<(Option<Seen>, bool)> {
        let tree = self.read_tree(call)?;
        let quiet = self.is_quiet(&tree);
        Ok((target.find(&shown_nodes(&tree, &self.geometry()), app_of(&tree.windows)).map(Seen::from), quiet))
    }

    /// Waits for an alert, and answers where the button is that `action` means.
    fn aim_at_alert(&mut self, action: AlertAction, call: &Call) -> Outcome<Point> {
        let button = call.until(ALERT_APPEARS, POLL, || {
            let nodes = shown_nodes(&self.read_tree(call)?, &self.geometry());
            Ok(alert_button(&nodes, action).map(|button| NodeTarget {
                role: button.role.clone(),
                identifier: button.identifier.clone(),
                label: button.label.clone(),
                rect: button.rect,
                parent: None,
                secure: false,
                bundle_id: None,
                content: None,
            }))
        })?;
        let button = button.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: no alert is up", call.label()))
                .with_hint("a dialog an app draws itself is not an alert: tap its button")
        })?;
        self.aim_at(&button, call)
    }
}

/// The view and the center of the target, if it is a field that has the focus and nothing else looks the same.
fn focused_target(target: &NodeTarget, nodes: &[RawNode], app: Option<&str>) -> Option<(u32, Point)> {
    let is_only = nodes.iter().filter(|node| target.is_like(node, app)).count() == 1;
    let field = target.find(nodes, app).filter(|field| is_only && field.focused && field.enabled && field.editable == Some(true))?;
    Some((field.view_id?, field.rect.center()))
}

/// The field that has the focus, unless it hides its text.
fn focused_field(tree: &Tree) -> Option<&Node> {
    let mut nodes = tree.windows.iter().flat_map(|window| &window.nodes);
    nodes.find(|node| node.has(bits::FOCUSED) && node.has(bits::EDITABLE) && !node.has(bits::PASSWORD))
}

/// What the field behind a view shows; a hint is nothing. `None` when it is gone, hides its text now, or leaves it to its children.
fn shown_in(tree: &Tree, view: u32) -> Option<&str> {
    let nodes = tree.windows.iter().find_map(|window| window.nodes.iter().position(|node| node.view == view).map(|at| &window.nodes[at..]))?;
    let (field, others) = nodes.split_first()?;
    let shown = field.text.as_deref().filter(|_| !field.has(bits::HINT_SHOWING)).unwrap_or_default();
    let is_told_by_children = shown.is_empty() && others.iter().take_while(|node| node.depth > field.depth).any(|node| node.text.is_some());
    (field.has(bits::EDITABLE) && !field.has(bits::PASSWORD) && !is_told_by_children).then_some(shown)
}

/// Whether a field that held `old` took the text, in whatever form the app gives it. One that is full keeps its start.
fn took(shown: &str, old: &str, text: &str) -> bool {
    // A line break at the end may have sent the text off.
    let expected = text.trim_end_matches('\n');
    if shown.is_empty() {
        return expected.len() < text.len() || expected.trim().is_empty();
    }
    if expected.is_empty() {
        // A masked field such as currency can render "$0.00" when cleared; only unchanged text means clear was ignored.
        return !old.is_empty() && shown != old;
    }
    match kept(shown, old, expected) {
        Kept::Whole | Kept::Unsure | Kept::Start(_) => true,
        Kept::Old => (is_form_of(shown, expected) && matches!(kept(shown, "", expected), Kept::Whole | Kept::Unsure)) || is_form_of(expected, shown),
        Kept::Part => false,
    }
}

impl Screen for AndroidSession {
    fn read_tree(&mut self, call: &Call) -> Outcome<Tree> {
        let tree = self.agent.tree(false, call)?;
        self.measure(tree.display);
        Ok(tree)
    }

    fn geometry(&self) -> Geometry {
        self.geometry
    }

    fn is_quiet(&self, tree: &Tree) -> bool {
        let since_change = self.changed_at.elapsed();
        let lasted = |ms: Option<u32>| ms.map(|ms| Duration::from_millis(ms.into()));
        let drew_nothing = since_change >= STILL && lasted(tree.quiet_ms).is_some_and(|quiet| quiet >= STILL);
        // A picture as old as the last change says that what it leads to did not show yet.
        drew_nothing || lasted(tree.unseen_ms).is_some_and(|unseen| unseen >= UNSEEN && unseen < since_change)
    }

    fn wait_still(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        let started = Instant::now();
        let limit = Duration::from_millis(params.timeout_ms.into());
        let (mut frames, mut first) = (0, true);
        loop {
            let left = limit.saturating_sub(started.elapsed()).min(call.remaining());
            let idle = self.changed_at.elapsed().as_millis().min(i32::MAX as u128) as u32;
            let arguments = Arguments::default().count(params.quiet_ms).count(left.min(SETTLE_SLICE).as_millis() as u32).count(idle);
            // Only the first slice starts to look anew.
            let arguments = arguments.flag(first);
            first = false;
            let answer = self.agent.request(Operation::Settle, &arguments, call)?;
            let step = Reader::new(&answer).settled()?;
            frames += step.frames;
            if step.settled || started.elapsed() >= limit {
                return Ok(SettleResult { settled: step.settled, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames });
            }
            call.check()?;
        }
    }

    fn changed_at(&mut self) -> &mut Instant {
        &mut self.changed_at
    }

    /// It is read again when another display may have come on.
    fn current_geometry(&mut self, call: &Call) -> Outcome<Geometry> {
        if self.display_switched {
            self.read_tree(call)?;
        }
        Ok(self.geometry)
    }
}

impl AndroidSession {
    fn touch(&mut self, at: Point, count: u32, interval_ms: u32, hold_ms: u32, call: &Call) -> Outcome<()> {
        let arguments = Arguments::default().float(at.x).float(at.y).count(count).count(interval_ms).count(hold_ms);
        self.agent.request(Operation::Touch, &arguments, call).map(drop)
    }

    pub(super) fn tap_at(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.touch(at, 1, 0, 0, call)
    }

    pub(super) fn tap_times(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.touch(at, params.count, DOUBLE_TAP_MS, 0, call)
    }

    pub(super) fn press_at(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.touch(at, 1, 0, params.duration_ms, call)
    }

    pub(super) fn hover_at(&mut self, point: Point, call: &Call) -> Outcome<()> {
        let at = self.current_geometry(call)?.pixels(point);
        self.agent.request(Operation::Hover, &Arguments::default().float(at.x).float(at.y), call).map(drop)
    }

    fn move_finger(&mut self, from: Point, to: Point, [hold, duration, rest]: [u32; 3], slows: bool, call: &Call) -> Outcome<()> {
        let to = self.geometry.pixels(to);
        let arguments = Arguments::default().float(from.x).float(from.y).float(to.x).float(to.y).count(hold).count(duration).count(rest).flag(slows);
        self.agent.request(Operation::Drag, &arguments, call).map(drop)
    }

    pub(super) fn swipe_between(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let from = self.current_geometry(call)?.pixels(params.from);
        let is_step = params.duration_ms == STEP_MS;
        let duration = if is_step { STEP_PACE_MS } else { params.duration_ms };
        self.move_finger(from, params.to, [0, duration, 0], is_step, call)
    }

    pub(super) fn drag_between(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        self.move_finger(from, params.to, [params.hold_ms, params.duration_ms, REST_BEFORE_DROP_MS], false, call)
    }

    pub(super) fn fill_field(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        if let Some(target) = &params.target
            && self.bind_focused(target, params.sensitive, call)?
        {
            return self.replace_text(params, call).map_err(DriverFailure::delivered);
        }
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        let app = params.target.as_ref().and_then(|target| target.bundle_id.as_deref()).unwrap_or_default();
        let arguments = Arguments::default().float(at.x).float(at.y).count(millis(FOCUS, call)).flag(params.sensitive).text(app);
        self.agent.request(Operation::Focus, &arguments, call)?;
        // The tap that gave the field its focus may already have gone out.
        self.replace_text(params, call).map_err(DriverFailure::delivered)
    }

    /// Whether the target has the focus already. It then takes the text without a tap, which something over it, such as the
    /// keyboard, may be in the way of. What the app itself has over it has to go first. Of several that look the same, none is
    /// known to be the target.
    fn bind_focused(&mut self, target: &NodeTarget, sensitive: bool, call: &Call) -> Outcome<bool> {
        let mut is_covered = false;
        let found = call.until(Duration::MAX, POLL, || {
            let tree = self.read_tree(call)?;
            let Some((view, at)) = focused_target(target, &shown_nodes(&tree, &self.geometry), app_of(&tree.windows)) else { return Ok(Some(None)) };
            is_covered = is_covered_by_app(&tree, view);
            Ok((!is_covered).then_some(Some((view, self.geometry.pixels(at)))))
        });
        let found = found.map_err(|failure| if is_covered && failure.code == DriverErrorCode::Timeout { covered(call) } else { failure })?;
        let Some((view, at)) = found.flatten() else { return Ok(false) };
        let arguments = Arguments::default().int(view as i32).float(at.x).float(at.y).flag(sensitive);
        match self.agent.attempt(Operation::Bind, &arguments, call)? {
            Ok(_) => Ok(true),
            Err((Refusal::NoField, _)) => Ok(false),
            Err((_, failure)) => Err(failure),
        }
    }

    fn replace_text(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let whole = if params.key_delay_ms.is_none() { params.text.as_str() } else { "" };
        // A secret is bound to its field by the device, and what it shows is never read.
        let before = if params.sensitive || params.key_delay_ms.is_some() { None } else { self.read_tree(call).ok() };
        let before = before.as_ref().and_then(focused_field).map(|field| (field.view, field.text.as_deref().filter(|_| !field.has(bits::HINT_SHOWING))));
        match self.agent.attempt(Operation::SetText, &Arguments::default().flag(params.sensitive).text(whole), call)? {
            Ok(_) if params.key_delay_ms.is_none() => {
                return before.map_or(Ok(()), |(view, old)| self.confirm_text(view, old.unwrap_or_default(), &params.text, call));
            }
            Ok(_) => {}
            // Some fields take only what a keyboard sends. The keys that empty one go to whatever has the focus, so a secret stops.
            Err((Refusal::TextRefused, _)) if !params.sensitive => {
                self.agent.key(keycode::A, CTRL, KeyGoal::FilledApp, call)?;
                self.agent.key(keycode::DEL, 0, KeyGoal::FilledApp, call)?;
            }
            Err((_, failure)) => return Err(failure),
        }
        let goal = if params.sensitive { KeyGoal::SecretField } else { KeyGoal::FilledApp };
        self.keys(&params.text, goal, params.key_delay_ms, call)
    }

    /// Android takes the text for the field, and the app's own filter or watcher may still drop it or put the old one back.
    fn confirm_text(&mut self, view: u32, old: &str, text: &str, call: &Call) -> Outcome<()> {
        let shows = call.until(SHOWS, POLL, || match self.read_tree(call) {
            Ok(tree) => Ok(shown_in(&tree, view).is_none_or(|shown| took(shown, old, text)).then_some(())),
            // The text is in, and a screen that cannot be read says nothing against that.
            Err(failure) if failure.code == DriverErrorCode::EngineFailure => Ok(Some(())),
            Err(failure) => Err(failure),
        })?;
        shows.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the field did not keep the text it was given", call.label()))
                .with_hint("check what the field accepts, and fill it with that")
        })
    }

    pub(super) fn type_into_focus(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        if params.sensitive {
            return Err(DriverFailure::unsupported(format!(
                "{}: a secret goes only into a field that is named, and never to whatever has the focus",
                call.label()
            ))
            .with_hint("fill the field instead of typing into it"));
        }
        if params.text.is_empty() {
            return Ok(());
        }
        self.need_focus(call)?;
        self.keys(&params.text, KeyGoal::Focus, params.key_delay_ms, call)
    }

    /// Refuses to type when nothing would take the keys, which Android drops without a word. A field that hides from
    /// accessibility shows by its keyboard alone.
    fn need_focus(&mut self, call: &Call) -> Outcome<()> {
        let takes_keys = call.until(FOCUS_MOVES, POLL, || {
            let focused = |node: &Node| node.has(bits::FOCUSED) && node.has(bits::EDITABLE);
            let is_ready = self.keyboard_shown(call)? || self.read_tree(call)?.windows.iter().flat_map(|window| &window.nodes).any(focused);
            Ok(is_ready.then_some(()))
        })?;
        takes_keys.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no field has the focus", call.label()))
                .with_hint("tap the field first, or fill it")
        })
    }

    /// Types with keys, and pastes what no key types. A paste goes over the clipboard, which a secret must not.
    fn keys(&mut self, text: &str, goal: KeyGoal, delay_ms: Option<u32>, call: &Call) -> Outcome<()> {
        let size = match delay_ms {
            Some(_) => 1,
            None if text.is_ascii() => KEYS_AT_ONCE,
            None => usize::MAX,
        };
        let mut typed = false;
        for (at, run) in runs(text, size).enumerate() {
            let sent = match delay_ms {
                Some(delay) if at > 0 => call.wait(Duration::from_millis(delay.into())),
                _ => Ok(()),
            };
            let sent = sent.and_then(|()| self.type_or_paste(run, goal, call));
            sent.map_err(|failure| if typed { failure.delivered() } else { failure })?;
            typed = true;
        }
        Ok(())
    }

    fn type_or_paste(&mut self, text: &str, goal: KeyGoal, call: &Call) -> Outcome<()> {
        match self.agent.attempt(Operation::Type, &Arguments::default().int(goal as i32).text(text), call)? {
            Ok(_) => Ok(()),
            Err((Refusal::Unspellable, _)) if goal == KeyGoal::SecretField => Err(DriverFailure::invalid_argument(format!(
                "{}: no key types some characters of this secret, and a secret is never put on the clipboard",
                call.label()
            ))
            .with_hint("fill the field instead of typing into it")),
            Err((Refusal::Unspellable, _)) => self.agent.request(Operation::Paste, &Arguments::default().int(goal as i32).text(text), call).map(drop),
            Err((_, failure)) => Err(failure),
        }
    }

    /// Enter also presses a button that has the focus, as on a TV, and an app may listen for it with no field on the screen.
    pub(super) fn press(&mut self, key: Key, call: &Call) -> Outcome<()> {
        if key == Key::Backspace {
            self.need_focus(call)?;
        }
        self.agent.key(key_code(key), 0, KeyGoal::Focus, call)
    }

    pub(super) fn press_hardware(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        if self.is_tv() {
            return Err(DriverFailure::unsupported(format!("{}: a TV has no hardware buttons; press its remote's", call.label())));
        }
        self.agent.key(button_code(button), 0, KeyGoal::Focus, call)
    }

    pub(super) fn press_on_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        if !self.is_tv() {
            return Err(DriverFailure::unsupported(format!("{}: the device is not an Android TV", call.label())));
        }
        self.agent.key(remote_code(key), 0, KeyGoal::Focus, call)
    }

    fn keyboard_shown(&mut self, call: &Call) -> Outcome<bool> {
        let answer = self.agent.request(Operation::Keyboard, &Arguments::default(), call)?;
        Reader::new(&answer).flag()
    }

    /// Whether an app asked for the keyboard, which takes some hundred milliseconds from there to show a window.
    fn keyboard_requested(&mut self, call: &Call) -> Outcome<bool> {
        Ok(self.device.shell("dumpsys input_method | grep -m 1 -o 'mInputShown=true'", call)?.text().contains("mInputShown=true"))
    }

    /// Goes back once, which closes the keyboard and nothing else while it is up. One that a field just asked for is on its way
    /// in, and would come up after a look that found none.
    pub(super) fn close_keyboard(&mut self, call: &Call) -> Outcome<()> {
        if !self.keyboard_shown(call)? {
            let requested = self.keyboard_requested(call)?;
            if !requested || call.until(KEYBOARD_OPENS, POLL, || Ok(self.keyboard_shown(call)?.then_some(())))?.is_none() {
                return Ok(());
            }
        }
        self.agent.key(keycode::BACK, 0, KeyGoal::Focus, call)?;
        let missing = DriverFailure::engine(format!("{}: the keyboard is still up", call.label()));
        confirm(call, KEYBOARD_CLOSES, POLL, missing, || Ok(!self.keyboard_shown(call)?))
    }

    pub(super) fn answer_alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let at = self.aim_at_alert(action, call)?;
        self.touch(at, 1, 0, 0, call)
    }
}

/// Splits a text into runs of `size` characters.
fn runs(text: &str, size: usize) -> impl Iterator<Item = &str> {
    let mut rest = text;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let end = rest.char_indices().nth(size).map_or(rest.len(), |(at, _)| at);
        let (run, left) = rest.split_at(end);
        rest = left;
        Some(run)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_is_split_between_characters_and_loses_none() {
        assert_eq!(runs("zażółć", 2).collect::<Vec<_>>(), ["za", "żó", "łć"]);
        assert_eq!(runs("héllo 👋", usize::MAX).collect::<Vec<_>>(), ["héllo 👋"]);
        assert_eq!(runs("", 1).count(), 0);
    }

    /// From `android.view.KeyEvent`, whose codes never change.
    #[test]
    fn keys_have_the_codes_android_gives_them() {
        assert_eq!([Key::Enter, Key::Backspace, Key::Delete, Key::Tab, Key::Escape].map(key_code), [66, 67, 112, 61, 111]);
        assert_eq!([Key::ArrowUp, Key::ArrowDown, Key::ArrowLeft, Key::ArrowRight].map(key_code), [19, 20, 21, 22]);
        assert_eq!([HardwareButton::VolumeUp, HardwareButton::VolumeDown, HardwareButton::Power].map(button_code), [24, 25, 26]);
        let remote = [RemoteKey::Select, RemoteKey::Back, RemoteKey::Menu, RemoteKey::Home, RemoteKey::Play, RemoteKey::Pause, RemoteKey::PlayPause];
        assert_eq!(remote.map(remote_code), [23, 4, 82, 3, 126, 127, 85]);
        let media = [RemoteKey::Stop, RemoteKey::Rewind, RemoteKey::FastForward, RemoteKey::Next, RemoteKey::Previous];
        assert_eq!(media.map(remote_code), [86, 89, 90, 87, 88]);
    }

    #[test]
    fn keeping_old_text_only_passes_when_it_is_a_form_of_what_was_requested() {
        assert!(!took("123", "123", ""), "clearing a field that kept its old text must fail");
        assert!(took("$0.00", "$12.50", ""), "clearing a masked currency field that resets to $0.00 passes");
        assert!(!took("123", "123", "999"), "reverting a numeric fill to old digits must fail");
        assert!(took("123-456", "123-456", "123456"), "keeping the same formatted value still passes");
        assert!(took("5.00", "5.00", "5"), "refilling a field already showing a longer formatted value passes");
        assert!(took("+1 (555) 123-4567", "+1 (555) 123-4567", "5551234567"), "refilling a formatted phone number passes");
    }
}
