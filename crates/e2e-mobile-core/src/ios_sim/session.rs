//! One open simulator: every operation of the driver, made of the parts beside this file.

use super::ax::{Accessibility, App, draws_home};
use super::device::{
    Build, Device, Family, Keyboards, LinkPrompt, LocaleSetting, Simulators, bundle_info, bundle_of_process, claims_link, ends_within, is_running,
    privacy_services, process_name,
};
use super::field::{Focused, Keyboard, POLL, Target, Touch, check_typeable, focused, needs_paste, needs_shift, took_paste};
use super::hid::{self, Ending, Hid};
use super::pasteboard::Pasteboard;
use super::pulse::Pulse;
use super::screen::Screen;
use super::tree::{self, Element};
use super::video::{Recording, Touches};
use super::worker::{Worker, change};
use crate::call::{Call, CancelToken};
use crate::driver::{Claim, MobileSession, OpenedSession};
use crate::frames::Thumbnail;
use crate::settle::{self, BoundsTracker, Placement, Reach, Seen};
use crate::types::*;
use std::cell::Cell;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

const LOCK_STATE: &str = "com.apple.springboard.lockstate";
const SCREEN_OFF: &str = "com.apple.springboard.hasBlankedScreen";

/// A screen nothing was drawn on for this long has nothing in motion.
const AT_REST: Duration = Duration::from_millis(100);

/// How long an aimed touch waits for motion on the screen to end, when the element itself holds still.
const MOTION_LIMIT: Duration = Duration::from_millis(400);

/// How long an aimed touch waits for a view controller to come or go. UIKit's own take about half a second, and one that never
/// ends must not hold up a test.
const TRANSITION: Duration = Duration::from_secs(3);

/// How long a swipe back waits for the screen to come in. A push takes about half a second.
const PUSH_LIMIT: Duration = Duration::from_millis(1000);

/// How long a list may coast on after a fling. A touch meanwhile only stops it, and WebKit reports where its elements are
/// too seldom to tell from that whether they move.
const COAST: Duration = Duration::from_millis(3000);

/// The same after a slow swipe, which sets a list in motion only when it dragged it past its end. It springs back for about
/// 650 ms.
const SPRINGS_BACK: Duration = Duration::from_millis(1000);

/// How long after the last action a focused field may still bring the keyboard. On a screen that is pushed, one that takes the
/// focus by itself has it about 400 ms before the keyboard, which is there 1.2 s after the tap.
const CALLS_KEYBOARD: Duration = Duration::from_millis(1500);

/// How long a status bar that was set has to draw nothing to be done. It moves its icons in for up to 820 ms, with pauses of
/// up to 96 ms.
const STATUS_BAR_QUIET: Duration = Duration::from_millis(200);

/// How long a screenshot waits for that. A spinner in the app never lets the screen go quiet.
const STATUS_BAR_LIMIT: Duration = Duration::from_millis(1500);

/// How long after a tap the focus may still be where it was. A React Native app took about 100 ms.
const MOVES_FOCUS: Duration = Duration::from_millis(300);

/// The longest text that is typed as a code.
const CODE_LENGTH: usize = 12;

/// How long an app may take to answer when nothing holds it up.
const AT_ONCE: Duration = Duration::from_millis(50);

/// The same for `Pulse`, which has no work of its own to finish first.
const PULSE_AT_ONCE: Duration = Duration::from_millis(8);

/// How long one that is held up is waited for.
const HELD_UP: Duration = Duration::from_secs(3);

/// How old a snapshot may be for a touch to rely on it. An element can go without anything being drawn.
const FRESH: Duration = Duration::from_millis(500);

/// How old the last read may be for a snapshot to be made of it, when nothing was drawn since. A caller that finds an element
/// and then acts on it takes two in a row.
const SAME_MOMENT: Duration = Duration::from_millis(60);

/// How long after an input an app may show what it did without a frame that tells.
const REACTION: Duration = Duration::from_millis(100);

/// How long an element may be missing before it counts as gone. A screen that comes in can drop its elements for a moment.
const GONE: Duration = Duration::from_secs(1);

/// How long a field gets to take the focus after a tap.
const TAKES_FOCUS: Duration = Duration::from_secs(2);

/// The same for a field of a web page, before it is tapped again. A page that still loads can ignore the first tap.
const PAGE_TAKES_FOCUS: Duration = Duration::from_secs(1);

/// How long a tap waits for a web page to be drawn. WebKit drops a tap on a page it did not draw yet, though its elements are
/// there up to 400 ms before. A page may also hold only elements that look like nothing.
const PAGE_DRAWN: Duration = Duration::from_secs(2);

/// How long an app that just started may leave its first tree unanswered.
const FIRST_ANSWER: Duration = Duration::from_secs(8);

/// How long after a hardware keyboard left iOS brings the software one back for a field with the focus, also when it was
/// dismissed or called back before that. A key that dismisses it just then does nothing.
const RESTORES_KEYBOARD: Duration = Duration::from_millis(1500);

/// How long after a change of its permission iOS may take to end an app. It takes about 120 ms, and for some it never does.
const PERMISSION_END: Duration = Duration::from_millis(500);

/// How long putting a setting back may take once the call it belongs to has no time left.
const RESTORE_LIMIT: Duration = Duration::from_secs(5);

/// How long an app that a link opens gets to start, or the one before it to end.
const LINK_STARTS: Duration = Duration::from_secs(5);

pub fn boot(udid: &str, call: &Call) -> Outcome<DeviceInfo> {
    let device = Simulators::connect()?.find(udid)?;
    device.boot(call)?;
    Ok(device.info())
}

pub fn open(udid: &str, claim: Claim, call: &Call) -> Outcome<OpenedSession> {
    let touched = Arc::new(AtomicBool::new(false));
    let (id, flag) = (udid.to_owned(), touched.clone());
    let worker = Worker::start(format!("ios-sim-{udid}"), touched, claim, call, move |call| {
        let device = Simulators::connect()?.find(&id)?;
        if !device.is_booted() {
            return Err(DriverFailure::invalid_config(format!("{} is not booted", device.name())).with_hint(format!("boot it with `xcrun simctl boot {id}`")));
        }
        State::connect(device, flag, call)
    })?;
    let (device, scale) = worker.read(call, |state, _| Ok((state.device.info(), state.scale)))?;
    Ok(OpenedSession { device, unit: CoordinateUnit::Pt, scale, session: Box::new(Session(worker)) })
}

struct Session(Worker<State>);

struct State {
    device: Device,
    boot: Option<i64>,
    /// The screen held upright, in points.
    size: ViewportSize,
    scale: f64,
    tv: bool,
    touched: Arc<AtomicBool>,
    hid: Hid,
    accessibility: Accessibility,
    pulse: Pulse,
    screen: Arc<Screen>,
    pasteboard: Option<Pasteboard>,
    video: Option<Recording>,
    /// Whether the keyboard is set up for typing, which changes settings that outlive the session.
    types: bool,
    /// Whether the system ignores Shift while no hardware keyboard is attached.
    drops_shift: bool,
    /// Whether a hardware keyboard is attached right now, which hides the software one.
    attached: bool,
    /// When the hardware keyboard left, unless iOS was seen to bring the software one back by itself since.
    detached: Option<Instant>,
    /// The locale the device had before the first change, and the tag that change answered for it.
    first_locale: Option<(Option<String>, LocaleSetting)>,
    first_keyboards: FirstKeyboards,
    status_bar: StatusBar,
    /// The app that was last seen in front.
    app: Option<(i32, ForegroundAppInfo)>,
    /// The process of the app that a text is for, while it is typed.
    filled: Option<i32>,
    link_prompts: Option<Vec<LinkPrompt>>,
    /// When the last operation that acts on the device ended. What it set off may not have been drawn yet.
    acted: Instant,
    seen: Option<LastLook>,
    /// The screen as it last came to rest, and when that was seen, until the next operation that acts on the device.
    rested: Option<(Thumbnail, Instant)>,
    /// When the simulator last answered after it was held up.
    resumed: Cell<Option<Instant>>,
    /// Until when what the last swipe set in motion may go on, until a touch waited for that or the screen was seen at rest.
    in_motion: Option<Instant>,
}

/// What the last snapshot read, when it began, and how many frames had been drawn before it.
struct LastLook {
    look: Look,
    at: Instant,
    frames: u64,
}

/// One read of the app in front. Its frames are where the user sees them, in the viewport and orientation beside them.
struct Look {
    app: App,
    list: Vec<Element>,
    truncated: bool,
    keyboard_truncated: bool,
    orientation: Orientation,
    viewport: ViewportSize,
}

impl Look {
    fn shows_keyboard(&self) -> bool {
        tree::shows_keyboard(&self.list, self.viewport)
    }
}

/// Where a touch goes: as the user sees the screen, and on the screen held upright.
struct Aim {
    seen: Point,
    orientation: Orientation,
    upright: Point,
    /// What was on the screen then, when a target was looked up.
    look: Option<Look>,
}

/// Sets the keyboards of a device.
type SetKeyboards = Box<dyn Fn(&Keyboards, &Call) -> Outcome<()>>;

/// The keyboards the device had before this session changed them. They are put back when it closes, or else when its thread
/// lets go of the device: a close that ran out of time behind a stuck call never gets to it.
struct FirstKeyboards {
    saved: Option<Keyboards>,
    put_back: SetKeyboards,
}

impl FirstKeyboards {
    fn of(device: Device) -> Self {
        let put_back = move |keyboards: &Keyboards, call: &Call| if device.is_booted() { device.set_keyboards(keyboards, call) } else { Ok(()) };
        Self { saved: None, put_back: Box::new(put_back) }
    }

    fn restore(&mut self, call: &Call) -> Outcome<()> {
        let Some(first) = &self.saved else { return Ok(()) };
        (self.put_back)(first, call).map_err(|failure| not_put_back("keyboards", failure))?;
        self.saved = None;
        Ok(())
    }
}

impl Drop for FirstKeyboards {
    fn drop(&mut self) {
        let _ = self.restore(&Call::new("close", RESTORE_LIMIT, CancelToken::default()));
    }
}

/// Sets the status bar of a device to a fixed look, or frees it again.
type SetStatusBar = Box<dyn Fn(bool) -> Outcome<()>>;

/// The fixed status bar of screenshots that are compared. It takes most of a second to be drawn, so it stays for the next
/// one, until something acts on the device or this goes away.
struct StatusBar {
    fixed: bool,
    set: SetStatusBar,
}

impl StatusBar {
    fn of(device: Device) -> Self {
        let set = move |fixed| match fixed {
            true => device.set_status_bar(),
            false if device.is_booted() => device.clear_status_bar(),
            false => Ok(()),
        };
        Self { fixed: false, set: Box::new(set) }
    }

    /// Answers whether it was not fixed yet, and so still has to be drawn.
    fn fix(&mut self) -> Outcome<bool> {
        if self.fixed {
            return Ok(false);
        }
        self.fixed = true;
        (self.set)(true).map(|()| true)
    }

    /// Answers whether it was fixed until now, and so still has to be drawn. One that could not be freed is freed the next time.
    fn free(&mut self) -> Outcome<bool> {
        if !self.fixed {
            return Ok(false);
        }
        (self.set)(false)?;
        self.fixed = false;
        Ok(true)
    }
}

impl Drop for StatusBar {
    fn drop(&mut self) {
        let _ = self.free();
    }
}

impl State {
    fn connect(device: Device, touched: Arc<AtomicBool>, call: &Call) -> Outcome<Self> {
        // A boot that still runs, started by someone else.
        device.boot(call)?;
        let (size, scale) = device.screen()?;
        let tv = device.family() == Some(Family::Tv);
        let hid = Hid::connect(&device, touched.clone(), call)?;
        let screen = Arc::new(Screen::connect(&device, call)?);
        let accessibility = Accessibility::connect(&device)?;
        let pulse = Pulse::connect(&device, call)?;
        let boot = device.boot_id();
        let drops_shift = !tv && device.os_version().is_some_and(|version| drops_shift(&version));
        let first_keyboards = FirstKeyboards::of(device.clone());
        let status_bar = StatusBar::of(device.clone());
        let mut state = Self {
            device,
            boot,
            size,
            scale,
            tv,
            touched,
            hid,
            accessibility,
            pulse,
            screen,
            pasteboard: None,
            video: None,
            types: tv,
            drops_shift,
            attached: false,
            detached: None,
            first_locale: None,
            first_keyboards,
            status_bar,
            app: None,
            filled: None,
            link_prompts: None,
            acted: Instant::now(),
            seen: None,
            rested: None,
            resumed: Cell::new(None),
            in_motion: None,
        };
        state.test_input(call)?;
        Ok(state)
    }

    /// Before each operation: the simulator is still up, and what is connected to it belongs to this boot.
    fn ready(&mut self, call: &Call) -> Outcome<()> {
        if !self.device.is_booted() {
            return Err(DriverFailure::engine(format!("{} shut down", self.device.name())).with_hint("boot it, and open the session again"));
        }
        if self.device.boot_id() != self.boot {
            let mut next = Self::connect(self.device.clone(), self.touched.clone(), call)?;
            next.first_locale = self.first_locale.take();
            next.video = self.video.take();
            std::mem::swap(&mut next.first_keyboards, &mut self.first_keyboards);
            *self = next;
        }
        Ok(())
    }

    /// When input may be dead, moves a finger where it does no harm and turns the volume down and up again, and looks for
    /// the screen to react to each. Touches and buttons can die apart from one another.
    fn test_input(&mut self, call: &Call) -> Outcome<()> {
        if !self.hid.is_suspect() || self.tv {
            return Ok(());
        }
        let middle = self.size.width / 2.0;
        let (from, to) = (Point { x: middle, y: self.size.height - 1.0 }, Point { x: middle, y: self.size.height - 40.0 });
        let reacts = |state: &mut Self, act: &dyn Fn(&Self) -> Outcome<()>| {
            let before = state.screen.frames();
            act(state)?;
            // Two frames, since a clock or a caret draws one now and then.
            state.until(Duration::from_secs(1), call, |state, _| Ok(state.screen.frames() > before + 1))
        };
        let touches =
            reacts(self, &|state| state.hid.drag(from, to, Duration::ZERO, Duration::from_millis(200), Ending::Rested(Duration::from_millis(200)), call))?;
        let buttons = touches && reacts(self, &|state| state.hid.click(hid::VOLUME_DOWN, call).and_then(|()| state.hid.click(hid::VOLUME_UP, call)))?;
        if !buttons {
            return Err(hid::taken_over(&self.device));
        }
        self.hid.confirm();
        Ok(())
    }

    /// Runs an operation that acts on the device, after which nothing that was read before holds. Before the first one the
    /// device keeps its own settings, since a session may open only to see whether the device is free.
    fn acting<T>(&mut self, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        // A clock that stands still is in no action's way.
        let _ = self.status_bar.free();
        if !self.types {
            self.device.set_hardware_keyboard(false)?;
            self.device.set_literal_typing(call)?;
            self.set_us_keys(call)?;
            self.types = true;
        }
        let outcome = work(self);
        self.acted = Instant::now();
        self.seen = None;
        self.rested = None;
        outcome
    }

    /// Text is typed by the keys of a US keyboard, which mean other characters under another language's layout.
    fn set_us_keys(&mut self, call: &Call) -> Outcome<()> {
        let saved = &mut self.first_keyboards.saved;
        if saved.is_none() {
            *saved = Some(self.device.keyboards(call)?);
        }
        self.device.set_us_keys(saved.as_ref().and_then(|first| first.list.as_deref()), call)
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        let result = self.come_to_rest(params, self.quiet_since_action(), call)?;
        let rests = result.settled && ms(params.quiet_ms) >= AT_REST;
        // What is too small to count as motion here, such as a row of cards that coasts on, still draws frames.
        if rests && self.quiet_for() >= AT_REST {
            self.in_motion = None;
        }
        self.rested = if rests { Some((self.screen.thumbnail()?, Instant::now())) } else { None };
        Ok(result)
    }

    /// Waits as `Screen::settle` does, but for the time in which the app was held up.
    fn come_to_rest(&self, params: &SettleParams, mut still: Duration, call: &Call) -> Outcome<SettleResult> {
        let started = Instant::now();
        let (mut held, mut frames) = (Duration::ZERO, 0);
        loop {
            let left = (ms(params.timeout_ms) + held).saturating_sub(started.elapsed());
            let params = SettleParams { quiet_ms: params.quiet_ms, timeout_ms: left.as_millis() as u32 };
            let result = self.screen.settle_unless(&params, still, || self.stalls(call), call)?;
            frames += result.frames;
            let asked = Instant::now();
            let sure = !result.settled || params.quiet_ms == 0 || self.keeps_up(call)?;
            held += asked.elapsed();
            if sure || held > HELD_UP {
                return Ok(SettleResult { settled: sure && result.settled, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames });
            }
            still = Duration::ZERO;
        }
    }

    /// Whether the app in front and what draws it answer at once. When one is held up, as on a busy Mac, nothing is drawn, and
    /// what was in motion goes on afterwards, so the screen was not at rest until then.
    fn keeps_up(&self, call: &Call) -> Outcome<bool> {
        let app = match self.accessibility.frontmost(&call.capped(HELD_UP)).or_else(|failure| timed_out(failure, call))? {
            Some(app) => self.answers_at_once(&app, call)?,
            None => true,
        };
        // Last, so that a finger that lifts next does so while touches are passed on.
        Ok(self.stalls(call)?.is_zero() && app)
    }

    fn answers_at_once(&self, app: &App, call: &Call) -> Outcome<bool> {
        Ok(self.held_up(AT_ONCE, call, |patience| self.accessibility.answers(app, patience))?.is_zero())
    }

    /// How long what draws the screen kept this waiting, if at all.
    fn stalls(&self, call: &Call) -> Outcome<Duration> {
        self.held_up(PULSE_AT_ONCE, call, |patience| self.pulse.wait(patience))
    }

    /// Waits for an answer, and tells how long it took when that was longer than `limit`.
    fn held_up<T>(&self, limit: Duration, call: &Call, ask: impl FnOnce(&Call) -> Outcome<T>) -> Outcome<Duration> {
        let asked = Instant::now();
        ask(&call.capped(HELD_UP)).map(Some).or_else(|failure| timed_out(failure, call))?;
        let took = asked.elapsed();
        if took <= limit {
            return Ok(Duration::ZERO);
        }
        self.resumed.set(Some(Instant::now()));
        Ok(took)
    }

    /// How long nothing was drawn, by an app that could.
    fn quiet_for(&self) -> Duration {
        self.resumed.get().map_or(Duration::MAX, |resumed| resumed.elapsed()).min(self.screen.quiet_for())
    }

    /// The same, but only since the last action, which may have set something in motion.
    fn quiet_since_action(&self) -> Duration {
        self.quiet_for().min(self.acted.elapsed())
    }

    /// Whether nothing on the screen moves. What is too small to count as motion, such as a caret, still draws frames.
    fn is_at_rest(&self) -> Outcome<bool> {
        Ok(self.quiet_for() >= AT_REST
            || match &self.rested {
                Some((rested, at)) if at.elapsed() < FRESH && self.resumed.get().is_none_or(|resumed| resumed <= *at) => {
                    rested.difference(&self.screen.thumbnail()?).is_still()
                }
                _ => false,
            })
    }

    fn touch_screen_only(&self, what: &str) -> Outcome<()> {
        if self.tv {
            Err(DriverFailure::unsupported(format!("an Apple TV has no {what}")).with_hint("move the focus with context.pressRemote"))
        } else {
            Ok(())
        }
    }

    fn viewport(&self, orientation: Orientation) -> ViewportSize {
        let ViewportSize { width, height } = self.size;
        match orientation {
            Orientation::Portrait | Orientation::PortraitUpsideDown => self.size,
            Orientation::LandscapeLeft | Orientation::LandscapeRight => ViewportSize { width: height, height: width },
        }
    }

    /// The app in front and all its elements, with the way the interface faced while they were read.
    fn look(&mut self, call: &Call) -> Outcome<Look> {
        let screen = self.screen.clone();
        let (orientation, (app, mut elements)) = facing_one_way(call, || screen.orientation(), |_| self.elements(call).map(Some))?;
        if is_home(app.pid) {
            tree::face_user(&mut elements.list, orientation, self.size);
        }
        Ok(Look {
            app,
            list: elements.list,
            truncated: elements.truncated,
            keyboard_truncated: elements.keyboard_truncated,
            orientation,
            viewport: self.viewport(orientation),
        })
    }

    /// The same, once the app takes touches.
    fn look_to_touch(&mut self, call: &Call) -> Outcome<Look> {
        let started = Instant::now();
        loop {
            let look = self.look(call)?;
            if !tree::drops_touches(&look.list) || started.elapsed() >= TRANSITION {
                return Ok(look);
            }
            call.wait(POLL)?;
        }
    }

    /// An app that is busy gets until the end of the call.
    fn elements(&mut self, call: &Call) -> Outcome<(App, super::ax::Elements)> {
        loop {
            let app = self.accessibility.front(call)?;
            let answer = self.answers_at_once(&app, call).and_then(|_| self.accessibility.elements(&app, call));
            let elements = answer.and_then(|elements| match elements {
                None => call.wait(POLL).map(|()| None),
                elements => Ok(elements),
            });
            match elements {
                Ok(Some(elements)) if is_home(app.pid) && tree::only_authenticates(&elements.list) => {
                    match self.app.as_ref().map(|(pid, _)| *pid).filter(|pid| is_running(*pid)) {
                        Some(pid) => {
                            if let Some(app) = self.accessibility.application(pid, call)?
                                && let Some(elements) = self.accessibility.elements(&app, call)?
                            {
                                return Ok((app, elements));
                            }
                            call.wait(POLL)?;
                        }
                        None => return Ok((app, elements)),
                    }
                }
                Ok(Some(elements)) => return Ok((app, elements)),
                Ok(None) => {}
                Err(failure) if failure.code == DriverErrorCode::Timeout => {
                    return Err(DriverFailure { message: format!("{}: the app in front does not answer", failure.message), ..failure }
                        .with_hint("its main thread may be blocked; relaunch the app"));
                }
                Err(failure) => return Err(failure),
            }
        }
    }

    /// What an app is called, by its process.
    fn describe(&mut self, pid: i32) -> Option<ForegroundAppInfo> {
        if let Some((known, info)) = &self.app
            && *known == pid
        {
            return Some(info.clone());
        }
        let info = bundle_info(&bundle_of_process(pid)?)?;
        let info = ForegroundAppInfo { bundle_id: info.bundle_id, name: info.name, pid: u32::try_from(pid).ok() };
        if !is_home(pid) {
            self.app = Some((pid, info.clone()));
        }
        Some(info)
    }

    // Reading.

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let frames = self.screen.frames();
        let holds = |seen: &LastLook| seen.frames == frames && seen.at.elapsed() < SAME_MOMENT && seen.at.saturating_duration_since(self.acted) >= REACTION;
        let known = self.seen.take().filter(holds);
        let (look, at) = match known {
            Some(seen) => (seen.look, seen.at),
            None => (self.look(call)?, started),
        };
        let Look { orientation, viewport, .. } = look;
        let tree = tree::read(&look.list, viewport, params.interactive_only);
        let info = self.describe(look.app.pid);
        let mut truncated = look.truncated;
        let mut hidden_secure = Vec::new();
        if params.for_screenshot == Some(true) {
            let everything = call.until(Duration::MAX, POLL, || self.accessibility.everything(&look.app, call))?;
            truncated |= everything.as_ref().is_none_or(|everything| everything.truncated);
            let mut everything = everything.map(|everything| everything.list).unwrap_or_default();
            if is_home(look.app.pid) {
                tree::face_user(&mut everything, orientation, self.size);
            }
            hidden_secure = tree::secure_left_out(&look.list, &everything);
        }
        let keyboard = if look.keyboard_truncated && tree.keyboard == KeyboardInfo::Absent { KeyboardInfo::Unknown } else { tree.keyboard };
        self.seen = Some(LastLook { look, at, frames });
        Ok(RawSnapshot {
            nodes: tree.nodes,
            hidden_secure: Some(hidden_secure).filter(|fields| !fields.is_empty()),
            viewport,
            scale: self.scale,
            unit: CoordinateUnit::Pt,
            orientation,
            app_name: info.as_ref().and_then(|info| info.name.clone()),
            app_bundle_id: info.map(|info| info.bundle_id),
            keyboard,
            truncated,
            warnings: Vec::new(),
            capture_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let fixed = params.normalize_status_bar && !self.tv;
        let taken = self.show_status_bar(fixed, call).and_then(|()| self.capture(call));
        taken.map_err(|failure| also(failure, self.status_bar.free().err()))
    }

    /// Fixes the status bar or frees it, and waits until it is drawn that way.
    fn show_status_bar(&mut self, fixed: bool, call: &Call) -> Outcome<()> {
        let before = self.screen.frames();
        let changed = if fixed { self.status_bar.fix()? } else { self.status_bar.free().unwrap_or(false) };
        if changed {
            self.until(STATUS_BAR_LIMIT, call, |state, _| Ok(shows_status_bar(state.screen.frames() - before, state.screen.quiet_for())))?;
        }
        Ok(())
    }

    fn capture(&self, call: &Call) -> Outcome<ScreenshotResult> {
        let frame = self.screen.frame()?;
        call.check()?;
        let frame = frame.turned(self.screen.orientation());
        Ok(ScreenshotResult { data: frame.png()?, width: frame.width as u32, height: frame.height as u32, scale: self.scale })
    }

    // Touching.

    /// Finds where a touch goes. With a target it waits until the element is there and holds still; UIKit reports where a
    /// moving element will end up, so the screen has to be still too.
    fn aim(&mut self, point: Point, target: Option<&NodeTarget>, call: &Call) -> Outcome<Aim> {
        self.touch_screen_only("touch screen")?;
        let screen = self.screen.clone();
        let started = Instant::now();
        let (orientation, (seen, look)) = facing_one_way(
            call,
            || screen.orientation(),
            |orientation| {
                let viewport = self.viewport(orientation);
                match target {
                    Some(target) => loop {
                        let Some((point, look)) = self.locate(target, orientation, call)? else { return Ok(None) };
                        if started.elapsed() >= PAGE_DRAWN || self.draws_page(&look.list, point, orientation)? {
                            return Ok(Some((point, Some(look))));
                        }
                        call.wait(POLL)?;
                    },
                    None if viewport.contains(point) => Ok(Some((point, None))),
                    None => Err(DriverFailure::invalid_argument(format!(
                        "({}, {}) is outside the screen of {}x{} points",
                        point.x, point.y, viewport.width, viewport.height
                    ))),
                }
            },
        )?;
        Ok(Aim { seen, orientation, upright: hid::upright(seen, orientation, self.size), look })
    }

    /// Whether the screen shows anything of the web page at the point. True where there is none.
    fn draws_page(&self, elements: &[Element], point: Point, orientation: Orientation) -> Outcome<bool> {
        let areas = tree::drawn_by_page(elements, point, self.viewport(orientation).rect()).into_iter().map(|area| {
            let corner = |x, y| hid::upright(Point { x, y }, orientation, self.size);
            (corner(area.x, area.y), corner(area.x + area.width, area.y + area.height))
        });
        let areas: Vec<_> = areas.collect();
        Ok(areas.is_empty() || self.screen.draws_in(&areas, self.scale)?)
    }

    /// Where a tap reaches the target, and the look that found it there. `None` once the interface no longer faces `orientation`.
    fn locate(&mut self, target: &NodeTarget, orientation: Orientation, call: &Call) -> Outcome<Option<(Point, Look)>> {
        let viewport = self.viewport(orientation);
        let started = Instant::now();
        let (mut last, mut tap, mut turned) = (None, None, false);
        let mut missing: Option<Instant> = None;
        let in_motion = self.in_motion.take();
        // Nobody watched whether the screen could be drawn on since a swipe, so `come_to_rest` has to ask.
        let rests = in_motion.is_none() && self.is_at_rest()? && self.keeps_up(call)?;
        // Nothing was drawn since the last snapshot, so the element is where that one found it.
        let fresh = |seen: &LastLook| rests && seen.at.elapsed() < FRESH && seen.frames == self.screen.frames();
        let mut known = self.seen.take().filter(fresh).map(|seen| seen.look);
        let mut read = |state: &mut Self| {
            let look = match known.take() {
                Some(look) => look,
                None => state.look(call)?,
            };
            turned = look.orientation != orientation;
            if turned {
                return Err(DriverFailure::engine("the device turned"));
            }
            let dropped = tree::drops_touches(&look.list) && started.elapsed() < TRANSITION;
            let tree = tree::read(&look.list, viewport, false);
            let app = target.bundle_id.as_ref().and_then(|_| state.describe(look.app.pid)).map(|app| app.bundle_id);
            let found = target.find(&tree.nodes, app.as_deref());
            tap = found.map(|node| tree.taps[node.index as usize]);
            let seen = found.map(Seen::from);
            last = Some(look);
            if dropped {
                return Ok(seen.map(|seen| Seen { reach: Reach::Dropped, ..seen }));
            }
            if seen.is_some() {
                missing = None;
            } else if missing.get_or_insert_with(Instant::now).elapsed() >= GONE {
                return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the element is gone from the screen", call.label())));
            }
            Ok(seen)
        };
        let still = rests || {
            let moves = in_motion.map_or(Duration::ZERO, |end| end.saturating_duration_since(Instant::now()));
            // What a swipe set in motion draws from the moment the finger lifts. What a tap did may take a while to show.
            let (quiet, already) = if moves.is_zero() { (AT_REST / 2, Duration::ZERO) } else { (AT_REST, self.quiet_since_action()) };
            let params = SettleParams { quiet_ms: quiet.as_millis() as u32, timeout_ms: moves.max(MOTION_LIMIT).as_millis() as u32 };
            self.come_to_rest(&params, already, call)?.settled
        };
        // What still slides can be too small a part of the screen for that to show, such as a row of cards on an iPad.
        let coasts_until = in_motion.filter(|_| self.quiet_for() < AT_REST);
        let mut tracker = coasts_until.map_or_else(|| BoundsTracker::new(viewport), |end| BoundsTracker::after_fling(viewport, end));
        let began = Instant::now();
        let first = if still { read(self) } else { Ok(None) };
        let rect = first.and_then(|first| match tracker.observe(first, began, Instant::now(), coasts_until.is_none()) {
            Placement::Still(rect) => Ok(rect),
            _ => settle::wait_until_in_place(tracker, call, || read(self)),
        });
        if turned {
            return Ok(None);
        }
        rect?;
        Ok(tap.zip(last))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let from = self.aim(params.from, None, call)?;
        let to = self.aim_within(params.to, from.orientation)?;
        let over = ms(params.duration_ms);
        let stays = if over < STEP {
            self.hid.drag(from.upright, to, Duration::ZERO, over, Ending::Flung, call)?;
            false
        } else {
            let over = if over == STEP { STEP_PACE } else { over };
            self.hid.step(from.upright, to, over, &self.screen, || self.keeps_up(call), call)?
        };
        self.in_motion = Some(Instant::now() + if stays { SPRINGS_BACK } else { COAST });
        Ok(())
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        const REST: Duration = Duration::from_millis(100);
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        let to = self.aim_within(params.to, from.orientation)?;
        self.hid.drag(from.upright, to, ms(params.hold_ms), ms(params.duration_ms), Ending::Rested(REST), call)
    }

    /// Where a finger that is down ends up. It may go no further than the edge of the screen.
    fn aim_within(&self, point: Point, orientation: Orientation) -> Outcome<Point> {
        if !(point.x.is_finite() && point.y.is_finite()) {
            return Err(DriverFailure::invalid_argument("a gesture cannot end nowhere"));
        }
        let viewport = self.viewport(orientation);
        let within = Point { x: point.x.clamp(0.0, viewport.width - 1.0), y: point.y.clamp(0.0, viewport.height - 1.0) };
        Ok(hid::upright(within, orientation, self.size))
    }

    // Typing.

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let outcome = self.fill_at(params, call);
        self.filled = None;
        outcome
    }

    fn fill_at(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let text = params.text.replace("\r\n", "\n");
        check_typeable(&text, params.sensitive)?;
        let field = self.aim_at_field(params, call)?;
        self.filled = Some(field.0.app.pid);
        let in_page = tree::is_field_of_page(&field.0.list, field.1);
        let mut focused = self.focus(&field, params.sensitive, if in_page { PAGE_TAKES_FOCUS } else { TAKES_FOCUS }, call)?;
        if focused.is_none() && in_page {
            // An app that opens takes touches before it counts as the one in front, which it does once it is in place.
            self.come_to_rest(&SettleParams { quiet_ms: AT_REST.as_millis() as u32, timeout_ms: TRANSITION.as_millis() as u32 }, Duration::ZERO, call)?;
            let field = self.aim_at_field(params, call)?;
            if self.filled == Some(field.0.app.pid) {
                focused = self.focus(&field, params.sensitive, TAKES_FOCUS, call)?;
            }
        }
        let Some(focused) = focused else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, "a tap on the element did not focus a text field")
                .with_hint("check that the element is an enabled text field"));
        };
        self.fill_field(&text, params, &focused, call)
    }

    fn aim_at_field(&mut self, params: &FillParams, call: &Call) -> Outcome<(Look, Point, Point)> {
        let Aim { seen, upright, look, .. } = self.aim(params.point, params.target.as_ref(), call)?;
        let look = match look {
            Some(look) => look,
            None => self.look(call)?,
        };
        Ok((look, seen, upright))
    }

    /// Gives the focus to the field at a point, which `aim_at_field` found there.
    fn focus(&mut self, (look, seen, upright): &(Look, Point, Point), sensitive: bool, limit: Duration, call: &Call) -> Outcome<Option<Focused>> {
        let touch = Touch { before: &look.list, at: *seen, sensitive };
        self.take_focus(&touch, limit, call, |state| state.hid.press(*upright, TAP, call))
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        let text = params.text.replace("\r\n", "\n");
        check_typeable(&text, params.sensitive)?;
        if text.is_empty() {
            return Ok(());
        }
        if !self.tv {
            self.need_focus(call)?;
        }
        if needs_paste(&text, params.sensitive, params.key_delay_ms) {
            self.paste(&text, None, call)
        } else {
            let pace = ms(params.key_delay_ms.unwrap_or(0)).max(BLIND_PACE);
            let moves = MOVES_FOCUS.saturating_sub(self.acted.elapsed());
            // A code may have a field for each character.
            let is_code = !params.sensitive && (2..=CODE_LENGTH).contains(&text.len()) && text.chars().all(|char| char.is_ascii_alphanumeric());
            self.with_shift(needs_shift(&text), None, call, |state| {
                if is_code { state.type_code(&text, moves, pace, call) } else { state.hid.type_keys(text.chars(), pace, call) }
            })
        }
    }

    fn press_key(&mut self, key: Key, call: &Call) -> Outcome<()> {
        if !self.tv && matches!(key, Key::Enter | Key::Backspace) {
            self.need_focus(call)?;
        }
        self.hid.press_key(key, call)
    }

    fn pasteboard(&mut self) -> Outcome<&mut Pasteboard> {
        match &mut self.pasteboard {
            Some(pasteboard) => Ok(pasteboard),
            none => Ok(none.insert(Pasteboard::connect(&self.device)?)),
        }
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        let touched = self.touched.clone();
        self.pasteboard()?.write(text, &touched, call)
    }

    /// Brings the software keyboard back while a hardware one is attached, if a field is there to type into, and answers
    /// whether it did.
    fn call_keyboard(&mut self, call: &Call) -> Outcome<bool> {
        let look = self.look(call)?;
        let calls = focused(&look.list).is_some() && !look.shows_keyboard();
        if calls {
            self.hid.click(hid::TOGGLE_KEYBOARD, call)?;
        }
        Ok(calls)
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        if let Some(detached) = self.detached.take() {
            call.wait(RESTORES_KEYBOARD.saturating_sub(detached.elapsed()))?;
        }
        if self.tv {
            return Ok(());
        }
        let look = self.look(call)?;
        if !look.shows_keyboard() {
            let on_its_way = CALLS_KEYBOARD.saturating_sub(self.acted.elapsed());
            if focused(&look.list).is_none() || !self.until(on_its_way, call, |state, call| Ok(state.look(call)?.shows_keyboard()))? {
                return Ok(());
            }
        }
        if self.device.family() == Some(Family::Pad) && self.press_to_hide_keyboard(call)? {
            return Ok(());
        }
        // The key toggles, and in a web page the first press can go to a keyboard that counts as hidden.
        for _ in 0..3 {
            self.hid.click(hid::TOGGLE_KEYBOARD, call)?;
            if self.until(Duration::from_millis(800), call, |state, call| Ok(!state.look(call)?.shows_keyboard()))? {
                return Ok(());
            }
        }
        Err(DriverFailure::engine("the keyboard did not go away"))
    }

    /// Dismisses the keyboard of an iPad the way a person does, and answers whether it went. The button that toggles
    /// the keyboard leaves the focus and a bar of shortcuts there, so the app does not learn that the keyboard is gone, and
    /// the next touch is spent on it.
    fn press_to_hide_keyboard(&mut self, call: &Call) -> Outcome<bool> {
        // A key that still slides in is not where its frame says.
        self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, Duration::ZERO, call)?;
        let mut look = self.look_to_touch(call)?;
        // The popover for numbers would leave the focus when it goes. A press on the field turns it into the keyboard.
        if let Some(field) = focused(&look.list).filter(|_| tree::shows_number_popover(&look.list, look.viewport)) {
            self.hid.press(hid::upright(field.frame.center(), look.orientation, self.size), TAP, call)?;
            self.until(Duration::from_millis(1000), call, |state, call| {
                let look = state.look(call)?;
                Ok(tree::hides_keyboard(&look.list, look.viewport).is_some())
            })?;
            self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, Duration::ZERO, call)?;
            look = self.look_to_touch(call)?;
        }
        let Some(point) = tree::hides_keyboard(&look.list, look.viewport) else { return Ok(!look.shows_keyboard()) };
        self.hid.press(hid::upright(point, look.orientation, self.size), TAP, call)?;
        self.until(Duration::from_millis(1500), call, |state, call| Ok(!state.look(call)?.shows_keyboard()))
    }

    // Going places.

    fn back(&mut self, call: &Call) -> Outcome<()> {
        if self.tv {
            return self.press_remote(RemoteKey::Menu, call);
        }
        let Look { list, orientation, viewport: ViewportSize { width, height }, .. } = self.look(call)?;
        let button = list.iter().rfind(|element| element.kind == tree::kind::BUTTON && element.identifier == "BackButton" && !element.frame.is_empty());
        if let Some(button) = button {
            return self.hid.press(hid::upright(button.frame.center(), orientation, self.size), TAP, call);
        }
        // While a screen comes in, a swipe from the edge can go to the navigation around it. The end of that moves too little to
        // count as motion, but still draws frames.
        self.until(PUSH_LIMIT, call, |state, _| Ok(state.quiet_for() >= AT_REST))?;
        let at = |x: f64| hid::upright(Point { x, y: height / 2.0 }, orientation, self.size);
        self.hid.drag(at(1.0), at(width * 0.8), Duration::ZERO, Duration::from_millis(200), Ending::Flung, call)
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        self.hid.click(hid::HOME, call)?;
        // iOS takes no home press under a system alert, which puts SpringBoard in front as the home screen does.
        let home = self.until(Duration::from_secs(3), call, |state, call| {
            Ok(state.accessibility.frontmost(call)?.is_some_and(|app| is_home(app.pid)) && state.foreground_app(call)?.is_none())
        })?;
        if home { Ok(()) } else { Err(DriverFailure::engine("the home screen did not show").with_hint("answer the system alert first, if one is up")) }
    }

    fn press_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        if !self.tv {
            return Err(DriverFailure::unsupported(format!("{} has no remote", self.device.name())));
        }
        let usage = hid::remote_usage(key).ok_or_else(|| DriverFailure::unsupported("the Siri Remote has no such button").with_hint("use play-pause"))?;
        self.hid.click(usage, call)
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let mut found = None;
        self.until(Duration::from_secs(2), call, |state, call| {
            let asked = state.look(call)?.list;
            found = tree::alert_button(&asked, action).map(|button| (button, asked));
            Ok(found.is_some())
        })?;
        let Some((button, asked)) = found else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, "no alert is on the screen").retryable());
        };
        self.answer(&button, &asked, call)
    }

    /// Taps a button of the alert that was in front when `asked` was read, and of no other that took its place.
    fn answer(&mut self, button: &Element, asked: &[Element], call: &Call) -> Outcome<()> {
        // It takes no touch while it still grows into place.
        self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, Duration::ZERO, call)?;
        let mut look = self.look(call)?;
        // The alert may have moved, or turned with the device, since it was found.
        if tree::same_button(&look.list, asked, button).is_none() {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("the alert went away before \"{}\" was tapped", button.label)).retryable());
        }
        // iOS drops a touch on a system alert that has just come up, so one that stayed as it was is tapped once more.
        let mut gone = false;
        for limit in [Duration::from_secs(1), Duration::from_secs(3)] {
            let Some(at) = tree::same_button(&look.list, asked, button).map(|now| now.frame.center()) else { break };
            self.hid.press(hid::upright(at, look.orientation, self.size), TAP, call)?;
            gone = self.until(limit, call, |state, call| {
                look = state.look(call)?;
                // Another alert may have waited behind it.
                Ok(!tree::same_alert(&look.list, asked))
            })?;
            if gone {
                break;
            }
        }
        if !gone {
            return Err(DriverFailure::engine(format!("the alert stayed after a tap on \"{}\"", button.label)));
        }
        // The app behind a system alert takes the front again a moment later, unless that was the home screen.
        if self.app.as_ref().is_some_and(|(pid, _)| is_running(*pid)) {
            let settled = |state: &mut Self, call: &Call| {
                let Some(front) = state.accessibility.frontmost(call)? else { return Ok(false) };
                Ok(!is_home(front.pid) || state.shows_alert(&front, call)?)
            };
            self.until(Duration::from_secs(1), call, settled)?;
        }
        Ok(())
    }

    // The lock.

    fn is_locked(&self) -> Outcome<bool> {
        Ok(self.device.notify_state(LOCK_STATE)? != 0)
    }

    fn lock(&mut self, call: &Call) -> Outcome<()> {
        self.touch_screen_only("lock")?;
        if self.is_locked()? {
            return Ok(());
        }
        self.hid.click(hid::LOCK, call)?;
        if self.until(Duration::from_secs(3), call, |state, _| state.is_locked())? { Ok(()) } else { Err(DriverFailure::engine("the device did not lock")) }
    }

    fn unlock(&mut self, call: &Call) -> Outcome<()> {
        self.touch_screen_only("lock")?;
        for _ in 0..3 {
            if self.device.notify_state(SCREEN_OFF)? != 0 {
                self.hid.click(hid::HOME, call)?;
                self.until(Duration::from_secs(2), call, |state, _| Ok(state.device.notify_state(SCREEN_OFF)? == 0))?;
                self.screen.settle(&SettleParams { quiet_ms: 100, timeout_ms: 1000 }, Duration::ZERO, call)?;
            }
            if !self.is_locked()? {
                return Ok(());
            }
            // The lock screen of an iPad turns with the device.
            let orientation = self.screen.orientation();
            let ViewportSize { width, height } = self.viewport(orientation);
            let at = |y: f64| hid::upright(Point { x: width / 2.0, y }, orientation, self.size);
            self.hid.drag(at(height - 1.0), at(height * 0.35), Duration::ZERO, Duration::from_millis(150), Ending::Flung, call)?;
            if self.until(Duration::from_secs(2), call, |state, _| Ok(!state.is_locked()?))? {
                return Ok(());
            }
        }
        Err(DriverFailure::engine("the device did not unlock").with_hint("a passcode on the simulator has to be removed in its settings"))
    }

    // Apps.

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        self.device.keep_accessible(call)?;
        let Some(bundle_id) = &params.bundle_id else {
            let url = params.url.as_deref().ok_or_else(|| DriverFailure::invalid_argument("openApp takes an app, a url, or both"))?;
            let before = self.accessibility.front(call)?.pid;
            self.open_url(url, None, call)?;
            // The app that is in front may handle the link itself, so no change is an answer too.
            self.until(Duration::from_secs(2), call, |state, call| Ok(state.accessibility.frontmost(call)?.is_some_and(|front| front.pid != before)))?;
            return self.foreground_app(call)?.ok_or_else(|| {
                DriverFailure::engine("no app opened the url").delivered().with_hint("install an app that handles it, or name the app to open")
            });
        };
        let app = self.device.app(bundle_id)?;
        // The app may be up already, and then needs no time to start.
        let warm =
            !params.relaunch && self.accessibility.frontmost(call)?.and_then(|app| self.describe(app.pid)).is_some_and(|app| app.bundle_id == *bundle_id);
        let plain = params.arguments.is_empty() && params.environment.is_empty();
        let link = params.url.as_deref().filter(|url| plain && !warm && app.bundle.as_deref().is_some_and(|bundle| claims_link(bundle, url)));
        let running = if link.is_some() { self.device.app_pid(bundle_id, call)? } else { None };
        let first_link = link.filter(|_| params.relaunch || running.is_none());
        let launch = |state: &mut Self| match first_link {
            Some(url) => state.start_with_link(bundle_id, url, call),
            None => change(&state.touched, call, || state.device.launch(bundle_id, &params.arguments, &params.environment, params.relaunch)),
        };
        let mut pid = launch(self)?;
        if !warm {
            self.wait_for_launch(pid, bundle_id, call)?;
            // On a busy Mac the request that found the app up can come too early for it, and then none gets an answer. Nor does
            // one when a test runner of Xcode's ended just before the app started, and turned accessibility off. A link may do
            // something each time it opens, so an app that one started is not started again.
            if params.relaunch && first_link.is_none() && self.never_answers(pid, call)? {
                self.device.keep_accessible(call)?;
                pid = launch(self)?;
                self.wait_for_launch(pid, bundle_id, call)?;
            }
        }
        let info = ForegroundAppInfo { bundle_id: bundle_id.clone(), name: app.info.name, pid: u32::try_from(pid).ok() };
        self.app = Some((pid, info.clone()));
        if let Some(url) = params.url.as_deref().filter(|_| first_link.is_none()) {
            self.open_url(url, None, call).map_err(DriverFailure::delivered)?;
        }
        Ok(info)
    }

    /// Starts an app that is not running, or ends it first, with a link. Many apps build the screens behind the one a link names
    /// only from the link they start with, and may lose one that comes while they start.
    fn start_with_link(&mut self, bundle_id: &str, url: &str, call: &Call) -> Outcome<i32> {
        if let Some(pid) = self.device.app_pid(bundle_id, call)? {
            change(&self.touched, call, || self.device.terminate(bundle_id))?;
            if !ends_within(pid, LINK_STARTS, call)? {
                return Err(DriverFailure::engine(format!("{bundle_id} did not end, so the link was not opened")).delivered());
            }
        }
        self.open_url(url, Some(bundle_id), call)?;
        call.until(LINK_STARTS, POLL, || self.device.app_pid(bundle_id, call))?.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::AppNotOpen, format!("the link did not start {bundle_id}"))
                .delivered()
                .with_hint("another installed app may claim the same scheme")
        })
    }

    /// Waits until the app is in front and draws. A request it gets before that may stay without an answer for good.
    fn wait_for_launch(&mut self, pid: i32, bundle_id: &str, call: &Call) -> Outcome<()> {
        call.wait(Duration::from_millis(300))?;
        let mut silent = Instant::now();
        loop {
            if !is_running(pid) {
                return Err(DriverFailure::engine(format!("{bundle_id} quit while it started")).with_hint("look for its crash report in Console"));
            }
            if let Some(front) = self.accessibility.frontmost(call)? {
                if front.pid == pid && self.accessibility.application(pid, call)?.is_some() {
                    return Ok(());
                }
                // The app may ask for a permission before its first frame.
                if is_home(front.pid) && self.shows_alert(&front, call)? {
                    return Ok(());
                }
                silent = Instant::now();
            } else {
                self.accessibility.mend(silent, call)?;
            }
            call.wait(POLL).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout => {
                    DriverFailure { message: format!("{}: {bundle_id} started and did not come to the front", failure.message), ..failure }
                }
                _ => failure,
            })?;
        }
    }

    /// Whether the app that just started answers nothing, however long it gets. A web page in it may take long for its elements.
    fn never_answers(&self, pid: i32, call: &Call) -> Outcome<bool> {
        let patience = call.capped(FIRST_ANSWER);
        loop {
            let Some(app) = self.accessibility.frontmost(&patience).or_else(|failure| timed_out(failure, call))?.filter(|app| app.pid == pid) else {
                return Ok(false);
            };
            if self.accessibility.answers(&app, &patience).map(Some).or_else(|failure| timed_out(failure, call))? == Some(true) {
                return Ok(false);
            }
            if patience.wait(POLL).is_err() {
                call.check()?;
                return Ok(is_running(pid));
            }
        }
    }

    fn shows_alert(&mut self, app: &App, call: &Call) -> Outcome<bool> {
        let elements = self.accessibility.elements(app, call)?;
        Ok(elements.is_some_and(|elements| elements.list.iter().any(|element| element.kind == tree::kind::ALERT)))
    }

    /// Opens a link, and answers the question whether to leave the app in front for the one that handles it. An app the link
    /// `starts` is up only after that question, so it ends the wait for one, also when it asks for a permission first.
    fn open_url(&mut self, url: &str, starts: Option<&str>, call: &Call) -> Outcome<()> {
        change(&self.touched, call, || self.device.open_url(url))?;
        if url.starts_with("https:") || url.starts_with("http:") {
            return Ok(());
        }
        let mut found = None;
        self.until(if starts.is_some() { LINK_STARTS } else { Duration::from_millis(1200) }, call, |state, call| {
            let Some(front) = state.accessibility.frontmost(call)? else { return Ok(false) };
            if !is_home(front.pid) {
                return Ok(starts.is_some_and(|app| state.describe(front.pid).is_some_and(|front| front.bundle_id == app)));
            }
            let asked = state.look(call)?.list;
            // Another prompt that came up just then is the test's to answer.
            let alert = asked.iter().any(|element| element.kind == tree::kind::ALERT);
            found = tree::link_button(&asked, state.link_prompts()).map(|button| (button, asked));
            Ok(found.is_some() || (alert && starts.map_or(Ok(None), |app| state.device.app_pid(app, call))?.is_some()))
        })?;
        found.map_or(Ok(()), |(button, asked)| self.answer(&button, &asked, call))
    }

    fn link_prompts(&mut self) -> &[LinkPrompt] {
        self.link_prompts.get_or_insert_with(|| self.device.link_prompts())
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let front = self.accessibility.front(call)?;
        if !is_home(front.pid) {
            return Ok(self.describe(front.pid));
        }
        // A system alert and the sheet of Face ID belong to SpringBoard, and the app behind is still the one that is open.
        let Some((_, info)) = self.app.clone().filter(|(pid, _)| is_running(*pid)) else { return Ok(None) };
        let elements = self.accessibility.elements(&front, call)?;
        let covers = |list: &[Element]| list.iter().any(|element| element.kind == tree::kind::ALERT) || tree::only_authenticates(list);
        Ok(elements.is_some_and(|elements| covers(&elements.list)).then_some(info))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let build = Build::open(&params.path, call)?;
        if params.reinstall {
            let old = params.bundle_id.as_ref().unwrap_or(&build.bundle_id);
            self.uninstall_app(old, call)?;
        }
        change(&self.touched, call, || self.device.install(&build.bundle))?;
        Ok(self.device.app(&build.bundle_id)?.info)
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        match self.device.app(bundle_id) {
            Err(failure) if failure.code == DriverErrorCode::AppNotInstalled => return Ok(false),
            found => found?,
        };
        change(&self.touched, call, || self.device.uninstall(bundle_id))?;
        Ok(true)
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.device.app(bundle_id)?;
        change(&self.touched, call, || self.device.terminate(bundle_id))
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let app = self.device.app(bundle_id)?;
        self.close_app(bundle_id, call)?;
        call.check()?;
        self.device.clear_data(&app, call)
    }

    // Settings.

    /// A permission can be several of the simulator's. iOS ends an app that runs while one changes, a moment later, so this
    /// waits for that: an app opened before it would be ended too.
    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let PermissionParams { bundle_id, permission, state } = params;
        self.device.app(bundle_id)?;
        let services = privacy_services(*permission)?;
        let opened = self.app.as_ref().filter(|(pid, info)| info.bundle_id == *bundle_id && is_running(*pid)).map(|(pid, _)| *pid);
        let running = match opened {
            None => self.device.app_pid(bundle_id, call)?,
            opened => opened,
        };
        services.iter().try_for_each(|service| change(&self.touched, call, || self.device.set_privacy(service, bundle_id, *state, call)))?;
        if let Some(pid) = running {
            ends_within(pid, PERMISSION_END, call)?;
        }
        Ok(())
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let before = self.device.locale(call)?;
        let previous = before.tag();
        // A tag cannot say all a device had set, such as a second language, so the first setting is put back as it was.
        let setting = match (&self.first_locale, locale) {
            (Some((tag, first)), locale) if tag.as_deref() == locale => first.clone(),
            (_, Some(tag)) => LocaleSetting::from_tag(tag)?,
            (_, None) => LocaleSetting::default(),
        };
        // A write that fails halfway has still changed something, which only this can put back.
        self.first_locale.get_or_insert_with(|| (previous.clone(), before.clone()));
        let touched = self.touched.clone();
        let set = change(&touched, call, || {
            self.device.set_locale(&setting, call)?;
            // The keyboard on the screen follows the language.
            if self.tv { Ok(()) } else { self.set_us_keys(call) }
        });
        if let Err(failure) = set {
            let restored = self.device.set_locale(&before, &call.cleanup(RESTORE_LIMIT));
            return Err(also(failure, restored.err().map(|failure| not_put_back("locale", failure))));
        }
        Ok(LocaleChange { previous })
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.touch_screen_only("orientation")?;
        let turns = self.screen.orientation() != orientation;
        change(&self.touched, call, || self.device.rotate(orientation))?;
        // An app that allows only some orientations stays as it is, as it does on a real device.
        if self.until(Duration::from_millis(1000), call, |state, _| Ok(state.screen.orientation() == orientation))? {
            if turns {
                // The system says that it turns up to a quarter of a second before it draws that, and a blinking caret draws a
                // frame of its own.
                let before = self.screen.frames();
                self.until(Duration::from_millis(500), call, |state, _| Ok(state.screen.frames() > before + 2))?;
            }
            self.screen.settle(&SettleParams { quiet_ms: 60, timeout_ms: 1000 }, Duration::ZERO, call)?;
        }
        Ok(())
    }

    fn check_sensor(&self, sensor: BiometricSensor) -> Outcome<&'static str> {
        let (capability, name, channel) = match sensor {
            BiometricSensor::FaceId => ("pearl-id", "Face ID", "pearl"),
            BiometricSensor::TouchId => ("touch-id", "Touch ID", "fingerTouch"),
            BiometricSensor::Fingerprint => return Err(DriverFailure::unsupported("an iOS device has faceid or touchid, not fingerprint")),
        };
        if self.device.has_capability(capability) == Some(false) {
            return Err(DriverFailure::unsupported(format!("{} has no {name}", self.device.name())));
        }
        Ok(channel)
    }

    fn start_video(&mut self, params: &VideoStartParams, call: &Call) -> Outcome<()> {
        if self.video.is_some() {
            return Err(DriverFailure::invalid_argument("a recording already runs").with_hint("stop it first"));
        }
        self.show_status_bar(false, call)?;
        let touches = params.show_touches.then(|| Touches { finger: self.hid.finger(), scale: self.scale });
        self.video = Some(Recording::start(&params.path, self.screen.clone(), touches, call)?);
        Ok(())
    }

    fn stop_video(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        Recording::end(&mut self.video, call)
    }
}

impl Keyboard for State {
    /// Nothing once another app is in front, whose field may be called the same.
    fn shown(&mut self, call: &Call) -> Outcome<Vec<Element>> {
        let look = self.look(call)?;
        Ok(if self.filled.is_none_or(|app| app == look.app.pid) { look.list } else { Vec::new() })
    }

    fn shows_keyboard(&self, shown: &[Element]) -> bool {
        tree::shows_keyboard(shown, self.viewport(self.screen.orientation()))
    }

    fn select_all(&mut self, call: &Call) -> Outcome<()> {
        self.hid.select_all(self.attached, call)
    }

    fn delete_line(&mut self, call: &Call) -> Outcome<()> {
        self.hid.delete_line(call)
    }

    fn backspace(&mut self, call: &Call) -> Outcome<()> {
        self.hid.press_key(Key::Backspace, call)
    }

    fn type_key(&mut self, key: char, pace: Duration, call: &Call) -> Outcome<()> {
        self.hid.type_keys(std::iter::once(key), pace, call)
    }

    fn is_in_front(&mut self, call: &Call) -> Outcome<bool> {
        let Some(filled) = self.filled else { return Ok(true) };
        Ok(self.accessibility.front(call)?.pid == filled)
    }

    fn drops_shift(&self) -> bool {
        self.drops_shift && !self.attached
    }

    fn with_hardware_keyboard<T>(&mut self, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        if self.attached {
            return work(self);
        }
        let mut focus = false;
        // It may still be on its way in for a field that just got the focus.
        let shown = self.until(Duration::from_millis(300), call, |state, call| {
            let look = state.look(call)?;
            focus = focused(&look.list).is_some();
            Ok(look.shows_keyboard())
        })?;
        self.device.set_hardware_keyboard(true)?;
        self.attached = true;
        // The software keyboard leaves once the app knows about the other one, and takes its keys from then on.
        let known = self.until(Duration::from_millis(600), call, |state, call| Ok(!state.look(call)?.shows_keyboard()));
        let left = matches!(known, Ok(true));
        let done = known.and_then(|_| work(self));
        // By itself the software keyboard comes back a second after the other one left, and at once when this key calls it.
        // The key sends it away when it is up, and does something else on an iPad.
        let called = if done.is_ok() && shown && left && focus && self.device.family() != Some(Family::Pad) { self.call_keyboard(call) } else { Ok(false) };
        self.attached = false;
        let detached = self.device.set_hardware_keyboard(false);
        self.detached = Some(Instant::now());
        let done = done?;
        detached?;
        let called = called?;
        if shown {
            let back = self.until(Duration::from_secs(2), call, |state, call| {
                let look = state.look(call)?;
                Ok(look.shows_keyboard() || (focus && focused(&look.list).is_none()))
            })?;
            if back && !called {
                self.detached = None;
            }
        }
        Ok(done)
    }

    /// Command+V works only while a hardware keyboard is attached.
    fn paste(&mut self, text: &str, target: Option<&Target>, call: &Call) -> Outcome<()> {
        let before = self.look(call)?;
        let clipboard = self.pasteboard()?.read(call)?;
        let pasted = self.write_clipboard(text, call).and_then(|()| {
            self.switched(target, call, |state| {
                state.hid.paste(call)?;
                let read_by = Instant::now() + Duration::from_millis(400);
                // The app reads the clipboard when it handles the keys, so it has to hold the text until then.
                let landed = state.until(Duration::from_secs(2), call, |state, call| {
                    let now = state.look(call)?;
                    Ok(took_paste(focused(&before.list), focused(&now.list), text, Instant::now() > read_by))
                })?;
                if landed { Ok(()) } else { Err(DriverFailure::engine("the field did not take the text")) }
            })
        });
        // Also after a cancel, for which the call has no time left.
        let after = call.cleanup(Duration::from_secs(2));
        let restored = self.write_clipboard(clipboard.as_deref().unwrap_or_default(), &after);
        pasted.and(restored)
    }
}

/// How long the finger of a tap rests.
const TAP: Duration = Duration::from_millis(30);

/// Between two keys that nothing checks afterwards. Slow enough for an app that handles each on another thread.
const BLIND_PACE: Duration = Duration::from_millis(16);

/// From this long on a swipe is a step through a list, not a fling. A list that coasts goes further than the step, and a
/// row can go past between two of them.
const STEP: Duration = Duration::from_millis(800);

/// What a swipe of just that length takes, which is a step of `scrollUntilVisible` unless its caller chose another. The finger
/// goes as far and stops as softly, so the list rests where it would after the full time. From about 250 ms down it coasts.
const STEP_PACE: Duration = Duration::from_millis(400);

fn not_put_back(what: &str, failure: DriverFailure) -> DriverFailure {
    DriverFailure { message: format!("the {what} the device had could not be put back: {}", failure.message), ..failure }
}

/// The first failure, which also tells of one that came while cleaning up after it.
fn also(failure: DriverFailure, cleanup: Option<DriverFailure>) -> DriverFailure {
    match cleanup {
        Some(cleanup) => DriverFailure { message: format!("{}; {}", failure.message, cleanup.message), ..failure },
        None => failure,
    }
}

fn ms(duration: u32) -> Duration {
    Duration::from_millis(duration.into())
}

/// No answer, when it was only the shorter budget of one step that ran out, and not the call's.
fn timed_out<T>(failure: DriverFailure, call: &Call) -> Outcome<Option<T>> {
    call.check()?;
    if failure.code == DriverErrorCode::Timeout { Ok(None) } else { Err(failure) }
}

/// On iOS 26, a key pressed with Shift arrives without it unless a hardware keyboard is attached: `A` types `a`, and a
/// selection only moves the caret. Command arrives either way. iOS 27 needs no keyboard, and older systems count as iOS 26,
/// since attaching one does no harm.
fn drops_shift(os_version: &str) -> bool {
    os_version.split('.').next().and_then(|major| major.parse::<u32>().ok()).is_some_and(|major| major < 27)
}

/// Whether the process is the one that draws the home screen.
fn is_home(pid: i32) -> bool {
    process_name(pid).is_some_and(|name| draws_home(&name))
}

/// Runs `read` until the interface faces the same way before and after it, since frames that were read while the device
/// turned belong to neither way. `read` answers `None` when it noticed the turn itself.
fn facing_one_way<T>(call: &Call, facing: impl Fn() -> Orientation, mut read: impl FnMut(Orientation) -> Outcome<Option<T>>) -> Outcome<(Orientation, T)> {
    loop {
        let before = facing();
        if let Some(answer) = read(before)?
            && facing() == before
        {
            return Ok((before, answer));
        }
        call.wait(POLL)?;
    }
}

macro_rules! read {
    ($session:expr, $call:expr, |$state:ident, $budget:ident| $work:expr) => {
        $session.0.read($call, move |$state, $budget| {
            $state.ready($budget)?;
            $work
        })
    };
}

macro_rules! act {
    ($session:expr, $call:expr, |$state:ident, $budget:ident| $work:expr) => {
        $session.0.act($call, move |$state, $budget| {
            $state.ready($budget)?;
            $state.acting($budget, |$state| $work)
        })
    };
}

/// Runs a setting that is one call to the device.
macro_rules! set {
    ($session:expr, $call:expr, |$state:ident| $work:expr) => {
        act!($session, $call, |$state, call| change(&$state.touched, call, || $work))
    };
}

impl MobileSession for Session {
    fn close(&mut self, call: &Call) -> Outcome<()> {
        // The recording needs a moment to finish its file.
        let closed = self.0.read(call, |state, call| {
            let stopped = if state.video.is_some() { state.stop_video(call).map(drop) } else { Ok(()) };
            let restored = state.first_keyboards.restore(&call.cleanup(RESTORE_LIMIT));
            let freed = state.status_bar.free().map(drop);
            let failures = [stopped, restored, freed].into_iter().filter_map(Result::err);
            failures.reduce(|first, next| also(first, Some(next))).map_or(Ok(()), Err)
        });
        self.0.stop(call.remaining().max(Duration::from_millis(500)));
        closed
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        let params = params.clone();
        act!(self, call, |state, call| state.open_app(&params, call))
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, call| state.close_app(&bundle_id, call))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let params = params.clone();
        act!(self, call, |state, call| state.install_app(&params, call))
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, call| state.uninstall_app(&bundle_id, call))
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        read!(self, call, |state, _call| Ok(state.device.apps()?.into_iter().map(|app| app.info).collect()))
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, call| state.clear_app_data(&bundle_id, call))
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        read!(self, call, |state, call| state.foreground_app(call))
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let params = params.clone();
        read!(self, call, |state, call| state.snapshot(&params, call))
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let params = params.clone();
        read!(self, call, |state, call| state.screenshot(&params, call))
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        let params = params.clone();
        read!(self, call, |state, call| state.settle(&params, call))
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| {
            let aim = state.aim(params.point, params.target.as_ref(), call)?;
            state.hid.press(aim.upright, TAP, call)
        })
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        const DOUBLE_TAP: Duration = Duration::from_millis(60);
        let params = params.clone();
        act!(self, call, |state, call| {
            let aim = state.aim(params.point, params.target.as_ref(), call)?;
            for tap in 0..params.count {
                if tap > 0 {
                    call.wait(DOUBLE_TAP)?;
                }
                state.hid.press(aim.upright, TAP, call)?;
            }
            Ok(())
        })
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| {
            let aim = state.aim(params.point, params.target.as_ref(), call)?;
            state.hid.press(aim.upright, ms(params.duration_ms), call)
        })
    }

    fn hover(&mut self, _point: Point, _call: &Call) -> Outcome<()> {
        Err(DriverFailure::unsupported("an iOS simulator has no pointer to hover with"))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.swipe(&params, call))
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.drag(&params, call))
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.fill(&params, call))
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.type_text(&params, call))
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        let key = params.key;
        act!(self, call, |state, call| state.press_key(key, call))
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.dismiss_keyboard(call))
    }

    fn back(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.back(call))
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.home(call))
    }

    /// Nothing on the screen answers a volume button, so a test could not tell that one worked.
    fn press_button(&mut self, button: HardwareButton, _call: &Call) -> Outcome<()> {
        let refused = DriverFailure::unsupported("an iOS simulator has no hardware buttons to press");
        Err(if button == HardwareButton::Power { refused.with_hint("lock it with context.lock()") } else { refused })
    }

    fn press_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.press_remote(key, call))
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.alert(action, call))
    }

    fn shake(&mut self, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.post("com.apple.UIKit.SimulatorShake"))
    }

    fn lock(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.lock(call))
    }

    fn unlock(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.unlock(call))
    }

    fn is_locked(&mut self, call: &Call) -> Outcome<bool> {
        read!(self, call, |state, _call| state.is_locked())
    }

    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.set_permission(&params, call))
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        let params = *params;
        set!(self, call, |state| state.device.set_location(&params))
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| change(&state.touched, call, || state.device.clear_location(call)))
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.set_appearance(appearance))
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let locale = locale.map(str::to_owned);
        act!(self, call, |state, call| state.set_locale(locale.as_deref(), call))
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.set_orientation(orientation, call))
    }

    fn set_wifi(&mut self, enabled: bool, _call: &Call) -> Outcome<()> {
        if enabled { Ok(()) } else { Err(shares_network()) }
    }

    fn set_airplane_mode(&mut self, enabled: bool, _call: &Call) -> Outcome<()> {
        if enabled { Err(shares_network()) } else { Ok(()) }
    }

    fn fold(&mut self, _pose: FoldPose, call: &Call) -> Outcome<()> {
        read!(self, call, |state, _call| Err(DriverFailure::unsupported(format!("{} does not fold", state.device.name()))))
    }

    fn biometric(&mut self, params: &BiometricParams, call: &Call) -> Outcome<()> {
        let BiometricParams { sensor, result } = *params;
        set!(self, call, |state| {
            let verdict = if result == BiometricMatch::Match { "match" } else { "nomatch" };
            state.check_sensor(sensor).and_then(|channel| state.device.post(&format!("com.apple.BiometricKit_Sim.{channel}.{verdict}")))
        })
    }

    fn enroll_biometric(&mut self, params: &EnrollBiometricParams, call: &Call) -> Outcome<()> {
        let EnrollBiometricParams { sensor, enrolled } = *params;
        set!(self, call, |state| state.check_sensor(sensor).and_then(|_| state.device.enroll_biometrics(enrolled)))
    }

    fn clear_keychain(&mut self, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.reset_keychain())
    }

    fn read_clipboard(&mut self, call: &Call) -> Outcome<String> {
        read!(self, call, |state, call| Ok(state.pasteboard()?.read(call)?.unwrap_or_default()))
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        let text = text.to_owned();
        act!(self, call, |state, call| state.write_clipboard(&text, call))
    }

    fn start_video(&mut self, params: &VideoStartParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        read!(self, call, |state, call| state.start_video(&params, call))
    }

    fn stop_video(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        // Also after the simulator shut down, for what was recorded until then.
        self.0.read(call, State::stop_video)
    }
}

fn shares_network() -> DriverFailure {
    DriverFailure::unsupported("an iOS simulator shares this Mac's network, which it cannot turn off")
}

/// Whether a status bar is on the screen as it was set, `frames` after that and when nothing was drawn for `quiet`.
fn shows_status_bar(frames: u64, quiet: Duration) -> bool {
    frames > 0 && quiet >= STATUS_BAR_QUIET
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn a_status_bar_is_shown_once_its_icons_are_in_place() {
        // The last frames an iPad drew after its status bar was set, in ms. One taken at the first pause was not yet the final one.
        let drawn = [583u32, 596, 627, 645, 666, 762];
        let shown = (0..).find(|now| {
            let before: Vec<u32> = drawn.into_iter().filter(|at| at <= now).collect();
            shows_status_bar(before.len() as u64, ms(now - before.last().unwrap_or(&0)))
        });
        assert!(shown.is_some_and(|shown| shown > 762 && ms(shown) < STATUS_BAR_LIMIT), "{shown:?}");
    }

    #[test]
    fn a_fixed_status_bar_is_set_once_for_all_screenshots_and_freed_once() {
        let (sent, asked) = mpsc::channel();
        let set = move |fixed| sent.send(fixed).map_err(|_| DriverFailure::engine("nobody listens"));
        let mut bar = StatusBar { fixed: false, set: Box::new(set) };
        assert_eq!([bar.fix(), bar.fix()], [Ok(true), Ok(false)]);
        assert_eq!([bar.free(), bar.free()], [Ok(true), Ok(false)]);
        assert_eq!(bar.fix(), Ok(true));
        drop(bar);
        assert_eq!(asked.iter().collect::<Vec<_>>(), [true, false, true, false]);

        let tries = Cell::new(0);
        let fails_once = move |_| if tries.replace(tries.get() + 1) == 0 { Err(DriverFailure::engine("no answer")) } else { Ok(()) };
        let mut bar = StatusBar { fixed: true, set: Box::new(fails_once) };
        assert_eq!([bar.free().is_err(), bar.free() == Ok(true), bar.free() == Ok(false)], [true; 3], "it is freed the next time");
    }

    #[test]
    fn shift_needs_a_hardware_keyboard_before_ios_27() {
        assert_eq!(["18.6", "26.2", "26.5.1", "27.0", "28"].map(drops_shift), [true, true, true, false, false]);
    }

    fn emoji() -> Keyboards {
        Keyboards { list: Some("(emoji)".into()), expanded: None }
    }

    /// The keyboards a device had, and what was put back so far. The first `failures` tries fail.
    fn keyboards(failures: usize) -> (FirstKeyboards, mpsc::Receiver<Keyboards>) {
        let (sent, put_back) = mpsc::channel();
        let tries = Cell::new(0);
        let put_back_by = move |keyboards: &Keyboards, _: &Call| {
            tries.set(tries.get() + 1);
            if tries.get() <= failures {
                return Err(DriverFailure::engine("no answer"));
            }
            sent.send(keyboards.clone()).map_err(|_| DriverFailure::engine("nobody listens"))
        };
        (FirstKeyboards { saved: Some(emoji()), put_back: Box::new(put_back_by) }, put_back)
    }

    #[test]
    fn keyboards_that_were_put_back_stay_so_and_a_failed_try_is_told_and_made_again() {
        let call = Call::new("close", Duration::from_secs(60), CancelToken::default());
        let (mut first, put_back) = keyboards(0);
        assert_eq!(first.restore(&call), Ok(()));
        drop(first);
        assert_eq!(put_back.iter().collect::<Vec<_>>(), [emoji()], "once");
        let (mut first, put_back) = keyboards(1);
        let failure = first.restore(&call).expect_err("no answer");
        assert_eq!(failure.message, "the keyboards the device had could not be put back: no answer");
        drop(first);
        assert_eq!(put_back.iter().count(), 1);
    }

    #[test]
    fn a_close_that_ends_behind_a_stuck_call_still_puts_the_keyboards_back_before_the_device_is_free() {
        let device = Arc::new(());
        let (kept, call) = (Arc::downgrade(&device), |ms| Call::new("close", Duration::from_millis(ms), CancelToken::default()));
        let (sent, put_back) = mpsc::channel();
        let mut worker = Worker::start("test".into(), Arc::default(), device, &call(5000), move |_| {
            let put_back = move |_: &Keyboards, _: &Call| sent.send(kept.strong_count()).map_err(|_| DriverFailure::engine("nobody listens"));
            Ok(FirstKeyboards { saved: Some(Keyboards::default()), put_back: Box::new(put_back) })
        })
        .unwrap_or_else(|failure| panic!("{failure}"));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release, stuck) = mpsc::channel::<()>();
        let cancel = CancelToken::default();
        let stop_action = cancel.clone();
        let stopper = std::thread::spawn(move || {
            started_rx.recv().expect("the action starts");
            stop_action.cancel();
        });
        let action_call = Call::new("action", Duration::from_secs(5), cancel);
        let failure = worker
            .act(&action_call, move |_, _| {
                let _ = started_tx.send(());
                stuck.recv().map_err(|_| DriverFailure::engine("lost"))
            })
            .expect_err("it is stuck");
        stopper.join().unwrap();
        assert_eq!(failure.code, DriverErrorCode::Cancelled);
        let closed = worker.read(&call(30), |first: &mut FirstKeyboards, call| first.restore(call)).expect_err("the thread is busy");
        assert_eq!(closed.code, DriverErrorCode::Timeout);
        worker.stop(Duration::ZERO);
        assert!(put_back.try_recv().is_err(), "the stuck call still has the device");
        release.send(()).expect("it still waits");
        assert_eq!(put_back.recv_timeout(Duration::from_secs(5)), Ok(1), "the claim is held meanwhile");
    }

    #[test]
    fn a_device_that_turns_while_its_target_is_found_is_read_again() {
        use Orientation::{LandscapeRight, Portrait};
        let call = Call::new("tap", Duration::from_secs(60), CancelToken::default());
        // It turns once during a read that notices, and once during one that does not.
        let faces = std::cell::RefCell::new([LandscapeRight, LandscapeRight].into_iter());
        let mut read = Vec::new();
        let found = facing_one_way(
            &call,
            || faces.borrow_mut().next().unwrap_or(Portrait),
            |orientation| {
                read.push(orientation);
                // The point is on the screen either way, so only the orientation tells that it is stale.
                Ok((read.len() > 1).then_some(Point { x: 200.0, y: 300.0 }))
            },
        );
        assert_eq!(found, Ok((Portrait, Point { x: 200.0, y: 300.0 })));
        assert_eq!(read, [LandscapeRight, LandscapeRight, Portrait]);
    }
}
