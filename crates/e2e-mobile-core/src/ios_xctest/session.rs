//! One open device behind a runner: every decision about where to tap, when to wait, and what a gesture means is here,
//! and the runner only carries it out.

use super::client::{Client, Effect, Link, Restart};
use super::protocol::Reply;
use super::tree::{self, Capture, SPRINGBOARD};
use crate::call::Call;
use crate::driver::MobileSession;
use crate::frames::{Thumbnail, wait_until_still};
use crate::ios_tree::{alert_button, subtree_ends};
use crate::settle::{BOUNDS_GAP, BoundsTracker, Seen, wait_until_in_place};
use crate::types::*;
use crate::typing::{Kept, incomplete, kept};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How fast text is typed, in characters a second. Apps start to lose characters well above it.
const TYPING_RATE: u32 = 60;
/// The time between two keys for an app that lost some.
const SLOW_DELAY_MS: u32 = 40;
/// The same for backspaces: an app that falls behind catches up later, and loses none.
const ERASING_RATE: u32 = 250;
/// How many backspaces go at the rate of the text that follows them.
const FEW_BACKSPACES: usize = 12;
/// The most characters in one request. The runner cannot stop one it plays, so a cancel ends a long text within a second.
const TYPING_CHUNK: usize = 60;
/// How long a field may take to get the focus after a tap.
const FOCUS: Duration = Duration::from_millis(1500);
/// How long a field's value holds still once the app has taken every key.
const CAUGHT_UP: Duration = Duration::from_millis(250);
/// The same for a field that shows nothing of a text, as one does whose app is slow to take the first key.
const TAKES_NONE: Duration = Duration::from_secs(1);
/// How long an app that redraws may have no field in focus.
const REDRAWS: Duration = Duration::from_millis(300);
/// How long a field may take to show one more character before it counts as full.
const FULL: Duration = Duration::from_millis(600);
/// How many paragraphs are erased one by one before a field counts as one that cannot be emptied.
const MOST_PARAGRAPHS: usize = 12;
/// A longer text is faster to select than to erase key by key.
const MOST_BACKSPACES: usize = 200;
/// How many characters are erased from a password field that does not tell whether it is empty.
const LONGEST_SECRET: usize = 64;
/// How often everything in a password field is selected and erased before it counts as one that cannot be emptied.
const MOST_SELECTIONS: usize = 3;
/// Taps with less time between them go out as one gesture, some 100 ms apart. Taps on their own come no closer than this.
const APART: Duration = Duration::from_millis(200);
/// How long an app may take to come to the front.
const LAUNCH: Duration = Duration::from_secs(20);
/// How long an app may take to answer accessibility.
const ACCESSIBLE: Duration = Duration::from_secs(15);
/// How long WebKit takes to place a page on the screen after it was first asked about.
const WEB_PAGE: Duration = Duration::from_millis(150);
/// When to look for an alert over an app that started and is not in front.
const ALERT_AT_LAUNCH: Duration = Duration::from_millis(800);
/// When an alert or a sheet takes touches: some 100 ms after it stops moving. Accessibility says from its first frame that
/// it is in place, and iOS drops a tap until then.
const COME_IN: SettleParams = SettleParams { quiet_ms: 200, timeout_ms: 1000 };
/// How long an alert may take to come up after what the app did to ask for it.
const ALERT: Duration = Duration::from_secs(2);
/// How long a small change on the screen, such as a keyboard that leaves, may take.
const CHANGE: Duration = Duration::from_millis(1500);
/// What is good enough to compare two frames.
const MOTION_QUALITY: f64 = 0.4;

/// What Xcode's tools do on the Mac that holds the device, and the runner cannot.
pub trait Host: Send + Sync {
    /// Starts an app or brings it to the front.
    fn launch(&self, params: &AppOpenParams, bundle_id: &str, call: &Call) -> Outcome<()>;
    /// Ends an app; one that does not run is left at that.
    fn terminate(&self, bundle_id: &str, call: &Call) -> Outcome<()>;
    fn install(&self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo>;
    fn uninstall(&self, bundle_id: &str, call: &Call) -> Outcome<bool>;
    fn list_apps(&self, call: &Call) -> Outcome<Vec<InstalledAppInfo>>;

    fn clear_app_data(&self, _bundle_id: &str, call: &Call) -> Outcome<()> {
        Err(unsupported(call, "an iPhone gives no access to an app's data; reinstall the app instead"))
    }

    fn set_permission(&self, _params: &PermissionParams, call: &Call) -> Outcome<()> {
        Err(unsupported(call, "an iPhone's permissions change only in Settings, or by answering the prompt"))
    }

    fn clear_keychain(&self, call: &Call) -> Outcome<()> {
        Err(unsupported(call, "an iPhone's keychain cannot be cleared"))
    }

    /// Fixes the time and signal in the status bar and waits until it shows them, or gives the real ones back. An iPhone has no
    /// way to, and shows its own.
    fn fix_status_bar(&self, _fixed: bool, _call: &Call) -> Outcome<()> {
        Ok(())
    }

    /// `None` when the runner has to read it.
    fn read_clipboard(&self, _call: &Call) -> Option<Outcome<String>> {
        None
    }

    fn is_locked(&self, call: &Call) -> Outcome<bool> {
        Err(unsupported(call, "a simulator has no lock state to read"))
    }
}

fn unsupported(call: &Call, why: &str) -> DriverFailure {
    DriverFailure::unsupported(format!("{}: {why}", call.label()))
}

pub struct Session {
    client: Client,
    host: Arc<dyn Host>,
    /// The app the session opened last.
    app: Option<String>,
    /// The last snapshot had a web page in it.
    web: bool,
    /// Screen pixels per point.
    scale: f64,
}

/// What an action does until the input goes out can be done again; what fails later cannot.
fn after_input<T>(outcome: Outcome<T>) -> Outcome<T> {
    outcome.map_err(DriverFailure::delivered)
}

/// `after_input` when some of it already went out.
fn after<T>(sent: bool, outcome: Outcome<T>) -> Outcome<T> {
    if sent { after_input(outcome) } else { outcome }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Front {
    bundle_id: String,
    pid: i64,
}

impl From<Front> for ForegroundAppInfo {
    fn from(front: Front) -> Self {
        // The runner has no process id to give when it uses public XCTest alone.
        Self { bundle_id: front.bundle_id, name: None, pid: u32::try_from(front.pid).ok().filter(|pid| *pid > 0) }
    }
}

impl Session {
    /// `start` starts the runner again. One that starts shows the home screen, so when the session has to start its runner again, the app that was open
    /// comes back to the front before the next request, which could be a tap.
    pub fn new(link: Link, scale: f64, host: Arc<dyn Host>, mut start: impl FnMut(&Call) -> Outcome<Link> + Send + 'static) -> Self {
        let starter = Arc::clone(&host);
        let restart: Restart = Box::new(move |app, call| {
            let link = start(call)?;
            if let Some(bundle_id) = app {
                let params = AppOpenParams { bundle_id: None, url: None, relaunch: false, arguments: Vec::new(), environment: Default::default() };
                starter.launch(&params, bundle_id, call)?;
                wait_for_front(&mut Client::new(link.clone(), None), bundle_id, call)?;
            }
            Ok(link)
        });
        Self { client: Client::new(link, Some(restart)), host, app: None, web: false, scale }
    }

    /// Forgets an app that was ended or removed, which a failure may have done all the same.
    fn forget<T>(&mut self, bundle_id: &str, outcome: Outcome<T>) -> Outcome<T> {
        let kept = outcome.as_ref().is_err_and(|failure| !failure.delivered);
        if !kept && self.app.as_deref() == Some(bundle_id) {
            self.app = None;
            self.client.restore = None;
        }
        outcome
    }

    fn read<T: serde::de::DeserializeOwned>(&mut self, request: Value, call: &Call) -> Outcome<T> {
        self.client.send(Effect::Read, request, call)?.read()
    }

    fn act(&mut self, request: Value, call: &Call) -> Outcome<Reply> {
        self.client.send(Effect::Act, request, call)
    }

    fn capture(&mut self, app: Option<&str>, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let mut request = json!({ "op": "snapshot", "maxChildren": params.max_children.unwrap_or(0) });
        if let Some(depth) = params.max_depth {
            request["levels"] = depth.saturating_add(1).into();
        }
        if let Some(app) = app {
            request["app"] = app.into();
        }
        loop {
            match self.read::<Capture>(request.clone(), call) {
                Ok(capture) => return Ok(capture.into_snapshot(started.elapsed().as_secs_f64() * 1000.0)),
                // An app that just started, or is busy, does not answer accessibility yet.
                Err(failure) if failure.message.contains("kAXError") && started.elapsed() < ACCESSIBLE => call.wait(BOUNDS_GAP)?,
                Err(failure) => return Err(failure),
            }
        }
    }

    /// The screen as the user sees it. While a system alert is up, SpringBoard is the app in front, and its tree holds the
    /// home screen instead of the app that the alert covers.
    fn look(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let mut front = self.capture(None, params, call)?;
        let web = tree::has_web_content(&front.nodes);
        if web && !std::mem::replace(&mut self.web, web) {
            // The first read of a web page makes WebKit prepare it, and gives frames that start at the page and not the screen.
            call.wait(WEB_PAGE)?;
            front = self.capture(None, params, call)?;
        }
        self.web = web;
        if front.app_bundle_id.as_deref() != Some(SPRINGBOARD) {
            return Ok(front);
        }
        if front.truncated && tree::alert(&front.nodes).is_none() {
            let whole = self.capture(None, &WHOLE, call)?;
            if whole.app_bundle_id.as_deref() == Some(SPRINGBOARD) && tree::alert(&whole.nodes).is_some() {
                front = whole;
            }
        }
        let Some(alert) = tree::alert(&front.nodes) else { return Ok(front) };
        let known = self.app.clone();
        let covered: Front = self.read(json!({ "op": "foreground_app", "app": known }), call)?;
        let under = match known.filter(|known| *known == covered.bundle_id) {
            Some(app) => Some(self.capture(Some(&app), params, call)?),
            None => None,
        };
        let unread = under.is_none();
        let mut shown = tree::over(under, front, alert);
        if unread {
            shown.truncated = true;
            shown.warnings.push("a system alert covers the app, whose own elements were not read".into());
        }
        shown.capture_ms = started.elapsed().as_secs_f64() * 1000.0;
        Ok(shown)
    }

    /// Where to act: the center the element has once it holds still, or the point as given.
    fn aim(&mut self, point: Point, target: Option<&NodeTarget>, call: &Call) -> Outcome<Point> {
        target.map_or(Ok(point), |target| self.place(target, call))
    }

    /// The center of an element that holds still and that a tap reaches.
    fn place(&mut self, target: &NodeTarget, call: &Call) -> Outcome<Point> {
        let mut screen = self.look(&WHOLE, call)?;
        let mut read = true;
        let rect = wait_until_in_place(BoundsTracker::new(screen.viewport), call, || {
            if !std::mem::take(&mut read) {
                screen = self.look(&WHOLE, call)?;
            }
            Ok(target.find(&screen.nodes).map(Seen::from))
        })?;
        if tree::is_presented(&screen.nodes, rect) {
            // The picture only says when, so one that cannot be read is no reason not to tap.
            match self.settle(&COME_IN, call) {
                Err(failure) if failure.code != DriverErrorCode::EngineFailure => return Err(failure),
                _ => {}
            }
        }
        Ok(rect.center())
    }

    /// Reads the screen until `found` answers, for `limit` at most.
    fn watch<T>(&mut self, limit: Duration, call: &Call, mut found: impl FnMut(&RawSnapshot) -> Option<T>) -> Outcome<Option<T>> {
        call.until(limit, BOUNDS_GAP, || Ok(found(&self.look(&WHOLE, call)?)))
    }

    fn touch(&mut self, point: Point, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "tap", "x": point.x, "y": point.y }), call).map(drop)
    }

    fn need_focus(&mut self, call: &Call) -> Outcome<()> {
        if self.watch(REDRAWS, call, has_focus)?.is_some() {
            return Ok(());
        }
        Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no field has the focus", call.label()))
            .with_hint("tap the field first, or fill it"))
    }

    /// Presses backspace `erase` times, then types. The keys go to whatever has the focus, so a text that is for one `field`
    /// goes on only while that has it.
    fn enter_text(&mut self, text: &str, erase: usize, sensitive: bool, key_delay_ms: Option<u32>, field: Option<&Filled>, call: &Call) -> Outcome<()> {
        let rate = key_delay_ms.map_or(TYPING_RATE, |delay| (1000 / delay.max(1)).max(1));
        // A cancel stops the text between two requests, so a slow one is cut into shorter parts.
        let chunk = TYPING_CHUNK.min(rate as usize);
        let backspaces = "\u{8}".repeat(erase);
        let joined = format!("{backspaces}{text}");
        let mut parts = Vec::new();
        if key_delay_ms.is_none() && erase <= FEW_BACKSPACES {
            // One request ends sooner than two, even at the slower rate.
            parts.extend(split_text(&joined, chunk).into_iter().map(|part| (part, rate)));
        } else {
            parts.push((backspaces.as_str(), ERASING_RATE));
            parts.extend(split_text(text, chunk).into_iter().map(|part| (part, rate)));
        }
        for (position, (part, rate)) in parts.into_iter().filter(|(part, _)| !part.is_empty()).enumerate() {
            if let Some(field) = field.filter(|_| position > 0) {
                after_input(self.need_field(field, call))?;
            }
            let typed = self.act(json!({ "op": "type_text", "text": part, "rate": rate, "sensitive": sensitive }), call);
            after(position > 0, typed)?;
        }
        Ok(())
    }

    fn need_field(&mut self, field: &Filled, call: &Call) -> Outcome<()> {
        let holds = |screen: &RawSnapshot| {
            let holds = field.find(screen).is_some();
            (holds || in_focus(screen).is_some()).then_some(holds)
        };
        if self.watch(REDRAWS, call, holds)? == Some(true) { Ok(()) } else { Err(lost_focus(call)) }
    }

    /// Taps a field until it has the focus, and answers the screen then. An app that still loads loses the first tap, and a
    /// second one on a field only moves its caret. A secret goes to the field at the point and to no other.
    fn focus(&mut self, before: &RawSnapshot, point: Point, sensitive: bool, call: &Call) -> Outcome<RawSnapshot> {
        let had = in_focus(before).map(|at| Naming::of(&before.nodes, at));
        let wanted = field_at(before, point).map(|at| Naming::of(&before.nodes, at));
        // The app may hand the focus to another field than the one at the point, as a search bar does. A field that had it
        // all along got it from no tap.
        let focused = |screen: &RawSnapshot| {
            let has = in_focus(screen).map(|at| Naming::of(&screen.nodes, at))?;
            let right = wanted.as_ref() == Some(&has);
            (had.as_ref() != Some(&has) || right).then(|| (right, screen.clone()))
        };
        self.touch(point, call)?;
        let mut found = after_input(self.watch(FOCUS, call, focused))?;
        if found.is_none() {
            after_input(self.touch(point, call))?;
            found = after_input(self.watch(FOCUS, call, focused))?;
        }
        if let Some((right, screen)) = found {
            if sensitive && !right {
                let why = format!("{}: a tap on the element gave another field the focus, and a secret goes to no other field", call.label());
                return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, why).with_hint("fill the field that takes the focus").delivered());
            }
            return Ok(screen);
        }
        Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: a tap on the element gave no field the focus", call.label()))
            .with_hint("fill a text field")
            .delivered())
    }

    /// Empties the field that has the focus. Four taps select a paragraph, which is all that a field of one line has.
    ///
    /// Command-A would select everything at once, but iOS takes it for a hardware keyboard's, hides its own keyboard for more
    /// than a second, and loses what is typed until then.
    fn clear_field(&mut self, field: &Filled, call: &Call) -> Outcome<()> {
        for left in (0..=MOST_PARAGRAPHS).rev() {
            let erased = left < MOST_PARAGRAPHS;
            let screen = after(erased, self.look(&WHOLE, call))?;
            let Some(found) = field.find(&screen) else { return after(erased, Err(lost_focus(call))) };
            let before = shown_text(found).to_owned();
            if before.is_empty() {
                return Ok(());
            }
            if left == 0 {
                break;
            }
            after(erased, self.erase_paragraph(overlap_center(found.rect, &screen), call))?;
            let changed = |screen: &RawSnapshot| field.find(screen).is_none_or(|found| shown_text(found) != before).then_some(());
            if after_input(self.watch(CHANGE, call, changed))?.is_none() {
                break;
            }
        }
        Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the field kept the text it had", call.label())).delivered())
    }

    fn erase_paragraph(&mut self, at: Point, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "multi_tap", "x": at.x, "y": at.y, "count": 4 }), call)?;
        after_input(self.act(json!({ "op": "type_text", "text": "\u{8}", "rate": TYPING_RATE, "sensitive": false }), call)).map(drop)
    }

    /// How many characters the password field holds, and `None` once it has no focus.
    fn secret_length(&mut self, field: &Filled, call: &Call) -> Outcome<Option<usize>> {
        let capture: Capture = self.read(json!({ "op": "snapshot", "maxChildren": 0 }), call)?;
        let length = capture.secret_length(field.point);
        Ok(length.filter(|_| field.find(&capture.into_snapshot(0.0)).is_some()))
    }

    /// Whether the password field empties while the app catches up with the keys.
    fn secret_is_gone(&mut self, field: &Filled, call: &Call) -> Outcome<bool> {
        let gone = call.until(CHANGE, BOUNDS_GAP, || {
            let length = self.secret_length(field, call)?.ok_or_else(|| lost_focus(call))?;
            Ok((length == 0).then_some(()))
        })?;
        Ok(gone.is_some())
    }

    /// Empties the password field that has the focus, and makes sure of it before anything is typed. Backspaces do for a
    /// caret at the end; one inside the text leaves what is after it, which only a selection takes along.
    ///
    /// `sensitive` is about the text to come: a runner that cannot type it says so before the old one is gone.
    fn clear_secret(&mut self, field: &Filled, sensitive: bool, call: &Call) -> Outcome<()> {
        let length = match self.secret_length(field, call)?.ok_or_else(|| lost_focus(call))? {
            0 => LONGEST_SECRET,
            length => length.min(MOST_BACKSPACES),
        };
        self.act(json!({ "op": "type_text", "text": "\u{8}".repeat(length), "rate": ERASING_RATE, "sensitive": sensitive }), call)?;
        after_input((|| {
            for _ in 0..MOST_SELECTIONS {
                if self.secret_is_gone(field, call)? {
                    return Ok(());
                }
                let screen = self.look(&WHOLE, call)?;
                let Some(found) = field.find(&screen).filter(|found| found.secure) else { return Err(lost_focus(call)) };
                self.erase_paragraph(overlap_center(found.rect, &screen), call)?;
            }
            if self.secret_is_gone(field, call)? {
                return Ok(());
            }
            Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the password field could not be emptied", call.label())))
        })())
    }

    /// Replaces what the field that has the focus holds. An app may give the focus to the next field once this one has its
    /// text, and nothing is checked, erased, or typed again from then on.
    fn replace_text(&mut self, screen: &RawSnapshot, point: Point, params: &FillParams, call: &Call) -> Outcome<()> {
        let FillParams { text, sensitive, key_delay_ms, .. } = params;
        let slowly = Some(key_delay_ms.unwrap_or_default().max(SLOW_DELAY_MS));
        let field = Filled::of(screen, point);
        let found = field.find(screen);
        if let Some(found) = found.filter(|found| found.secure) {
            // Dots may be the placeholder or a password.
            let shows_dots = found.placeholder.as_deref().is_some_and(|text| text.chars().all(|char| char == '\u{2022}'));
            return self.replace_secret(&field, !found.hint_showing || shows_dots, params, slowly, call);
        }
        // A field that shows the words of its placeholder may hold them. No key erases them unasked, since an app may leave a
        // field on a backspace that finds it empty. Text that is typed next to them shows that they were there.
        if let Some(found) = found.filter(|found| found.hint_showing && text.is_empty()) {
            // Avoid placeholder-length backspace bursts (and single-digit OTP boxes) when clearing a hint-showing field; one
            // paragraph select+delete still clears a field whose real text equals a multi-character placeholder.
            if found.value.as_deref().unwrap_or_default().chars().count() > 1 {
                self.erase_paragraph(overlap_center(found.rect, screen), call)?;
            }
            return Ok(());
        }
        let old = found.and_then(|found| found.value.as_deref()).unwrap_or_default();
        let may_be_empty = found.is_some_and(|found| found.hint_showing);
        let erase = if may_be_empty { 0 } else { old.chars().count() };
        let mut delay = *key_delay_ms;
        let mut unsure = None;
        if erase <= MOST_BACKSPACES {
            self.enter_text(text, erase, *sensitive, delay, Some(&field), call)?;
            match after_input(self.typed(text, old, &field, call))? {
                Typed::Whole => return Ok(()),
                Typed::Start(held) => return after_input(self.complete(text, &held, &field, params, call)),
                Typed::Nothing => return Err(takes_none(call).delivered()),
                Typed::KeptOld => {}
                Typed::LostKeys => delay = slowly,
                Typed::Unsure(now) => (unsure, delay) = (Some(now), slowly),
            }
        }
        after(erase <= MOST_BACKSPACES, self.clear_field(&field, call))?;
        after_input((|| {
            loop {
                self.enter_text(text, 0, *sensitive, delay, Some(&field), call)?;
                match self.typed(text, "", &field, call)? {
                    Typed::Whole => return Ok(()),
                    Typed::Start(held) => return self.complete(text, &held, &field, params, call),
                    // The app shows the same again, so that is the form it gives the text.
                    Typed::Unsure(now) if unsure.as_ref() == Some(&now) => return Ok(()),
                    Typed::Unsure(now) if unsure.is_none() => (unsure, delay) = (Some(now), slowly),
                    Typed::Nothing => return Err(takes_none(call)),
                    Typed::KeptOld | Typed::LostKeys if delay != slowly => delay = slowly,
                    Typed::KeptOld | Typed::LostKeys | Typed::Unsure(_) => return Err(incomplete(call.label())),
                }
                self.clear_field(&field, call)?;
            }
        })())
    }

    fn replace_secret(&mut self, field: &Filled, filled: bool, params: &FillParams, slowly: Option<u32>, call: &Call) -> Outcome<()> {
        let FillParams { text, sensitive, key_delay_ms, .. } = params;
        if filled {
            self.clear_secret(field, *sensitive, call)?;
        }
        let typed = self.enter_text(text, 0, *sensitive, *key_delay_ms, Some(field), call);
        after(filled, typed)?;
        after_input((|| {
            for last in [false, true] {
                let Some(held) = self.secret_too_short(text, field, call)? else { return Ok(()) };
                let next: String = text.chars().skip(held).take(1).collect();
                self.enter_text(&next, 0, *sensitive, slowly, Some(field), call)?;
                let changed = call.until(FULL, BOUNDS_GAP, || Ok(Some(self.secret_length(field, call)?).filter(|now| *now != Some(held))))?;
                // A field that is full takes no more, nor does one that lost the focus. Any other lost a key, and a password
                // does not tell which.
                if changed.flatten().is_none() {
                    return Ok(());
                }
                if !last {
                    self.clear_secret(field, *sensitive, call)?;
                    self.enter_text(text, 0, *sensitive, slowly, Some(field), call)?;
                }
            }
            Err(incomplete(call.label()))
        })())
    }

    /// Goes on with a text whose start alone the field shows. A field that is full takes not one character more, and then
    /// has all it is going to.
    fn complete(&mut self, text: &str, held: &str, field: &Filled, params: &FillParams, call: &Call) -> Outcome<()> {
        let Kept::Start(rest) = kept(held, "", text) else { return Ok(()) };
        let (next, rest) = rest.split_at(rest.chars().next().map_or(0, char::len_utf8));
        self.enter_text(next, 0, params.sensitive, params.key_delay_ms, Some(field), call)?;
        let changed = |screen: &RawSnapshot| field.find(screen).is_none_or(|found| shown_text(found) != held).then(|| field.find(screen).is_some());
        if self.watch(FULL, call, changed)? != Some(true) {
            return Ok(());
        }
        self.enter_text(rest, 0, params.sensitive, params.key_delay_ms, Some(field), call)?;
        let Typed::Unsure(now) = (match self.typed(text, "", field, call)? {
            Typed::Whole => return Ok(()),
            typed => typed,
        }) else {
            return Err(incomplete(call.label()));
        };
        // A key that was lost, or one of a kind that the field drops. All of the text typed anew tells.
        self.clear_field(field, call)?;
        let slowly = Some(params.key_delay_ms.unwrap_or_default().max(SLOW_DELAY_MS));
        self.enter_text(text, 0, params.sensitive, slowly, Some(field), call)?;
        match self.typed(text, "", field, call)? {
            Typed::Whole => Ok(()),
            Typed::Unsure(again) if again == now => Ok(()),
            _ => Err(incomplete(call.label())),
        }
    }

    /// What became of the text once the app caught up with the keys. An app may well show the new text in a form of its own,
    /// which is no reason to type it again.
    fn typed(&mut self, text: &str, old: &str, field: &Filled, call: &Call) -> Outcome<Typed> {
        let mut last: Option<(String, Instant)> = None;
        let settled = |screen: &RawSnapshot| {
            let Some(found) = field.find(screen).filter(|found| !found.secure) else { return Some(Typed::Whole) };
            let now = shown_text(found);
            // The text may be the words of the placeholder.
            if found.value.as_deref().unwrap_or_default() == text {
                return Some(Typed::Whole);
            }
            match &last {
                Some((value, since)) if value == now => {
                    let typed = compare(now, old, text);
                    let limit = if typed == Typed::Nothing { TAKES_NONE } else { CAUGHT_UP };
                    (since.elapsed() >= limit).then_some(typed)
                }
                _ => {
                    last = Some((now.to_owned(), Instant::now()));
                    None
                }
            }
        };
        Ok(self.watch(FOCUS + TAKES_NONE, call, settled)?.unwrap_or(Typed::Whole))
    }

    /// How many characters a password field holds when they are fewer than were typed. An empty one was sent off, or does
    /// not say.
    fn secret_too_short(&mut self, text: &str, field: &Filled, call: &Call) -> Outcome<Option<usize>> {
        let all = text.trim_end_matches('\n').chars().count();
        let mut last: Option<(usize, Instant)> = None;
        let settled = call.until(FOCUS, BOUNDS_GAP, || {
            let Some(held) = self.secret_length(field, call)?.filter(|held| *held < all) else { return Ok(Some(None)) };
            match last {
                Some((length, since)) if length == held => Ok((since.elapsed() >= CAUGHT_UP).then_some(Some(held).filter(|held| *held > 0))),
                _ => {
                    last = Some((held, Instant::now()));
                    Ok(None)
                }
            }
        })?;
        Ok(settled.flatten())
    }

    /// Swipes over the screen without a target.
    fn stroke(&mut self, from: Point, to: Point, hold_ms: u32, duration_ms: u32, call: &Call) -> Outcome<()> {
        let request = json!({ "op": "drag", "x": from.x, "y": from.y, "toX": to.x, "toY": to.y, "holdMs": hold_ms, "durationMs": duration_ms.max(1) });
        self.act(request, call).map(drop)
    }

    fn image(&mut self, format: ImageFormat, quality: f64, call: &Call) -> Outcome<Vec<u8>> {
        let name = if format == ImageFormat::Png { "png" } else { "jpeg" };
        Ok(self.client.send(Effect::Read, json!({ "op": "screenshot", "format": name, "quality": quality }), call)?.blob)
    }
}

/// A snapshot with nothing left out.
const WHOLE: SnapshotParams = SnapshotParams { interactive_only: false, max_depth: None, max_children: None, for_screenshot: None };

/// The text field at a point: the innermost, or the one with the focus around it.
fn field_at(screen: &RawSnapshot, point: Point) -> Option<usize> {
    let nodes = &screen.nodes;
    let at = nodes.iter().rposition(|node| tree::takes_text(&node.role) && node.rect.contains(point))?;
    let ends = subtree_ends(nodes);
    // Safari's address field has another inside it, which never gets the focus.
    let around = |outer: &usize| nodes[*outer].focused && tree::takes_text(&nodes[*outer].role) && at < ends[*outer];
    Some((0..at).rfind(around).unwrap_or(at))
}

/// What has the focus, other than a key of the keyboard.
fn in_focus(screen: &RawSnapshot) -> Option<usize> {
    screen.nodes.iter().rposition(|node| node.focused && !node.on_keyboard)
}

/// What an element is called, which it keeps while it moves and its text changes.
#[derive(Debug, PartialEq)]
struct Naming {
    role: String,
    identifier: Option<String>,
    label: Option<String>,
    placeholder: Option<String>,
    /// Its place among the elements that are called the same.
    position: usize,
}

impl Naming {
    fn of(nodes: &[RawNode], at: usize) -> Self {
        let node = &nodes[at];
        let alike = |other: &&RawNode| {
            other.role == node.role && other.identifier == node.identifier && other.label == node.label && other.placeholder == node.placeholder
        };
        Self {
            role: node.role.clone(),
            identifier: node.identifier.clone(),
            label: node.label.clone(),
            placeholder: node.placeholder.clone(),
            position: nodes[..at].iter().filter(alike).count(),
        }
    }
}

/// The field that a text goes into, told from every other one for as long as it keeps the focus.
struct Filled {
    /// What had the focus when the text was typed: the field, or something around it.
    holder: Option<Naming>,
    point: Point,
}

impl Filled {
    fn of(screen: &RawSnapshot, point: Point) -> Self {
        Self { holder: in_focus(screen).map(|at| Naming::of(&screen.nodes, at)), point }
    }

    /// The field on a later screen, and `None` once something else has the focus, or nothing.
    fn find<'a>(&self, screen: &'a RawSnapshot) -> Option<&'a RawNode> {
        let holder = in_focus(screen).map(|at| Naming::of(&screen.nodes, at));
        if holder == self.holder { active_field(screen, self.point) } else { None }
    }
}

fn takes_none(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the field took none of the text", call.label()))
        .with_hint("check what the field accepts, and fill it with that")
}

/// Whether the field at a point is the one a text is for. A secret goes to that alone, and only while it still hides it.
fn is_meant(screen: &RawSnapshot, point: Point, params: &FillParams) -> bool {
    let Some(target) = &params.target else { return true };
    let nodes = &screen.nodes;
    let Some(found) = target.find(nodes).filter(|found| found.rect.contains(point)) else { return false };
    if !params.sensitive {
        return true;
    }
    let Some(field) = field_at(screen, point) else { return !tree::takes_text(&target.role) };
    let ends = subtree_ends(nodes);
    let holds = |outer: usize, inner: usize| (outer..ends[outer]).contains(&inner);
    let is_same = nodes.iter().position(|node| std::ptr::eq(node, found)).is_some_and(|at| holds(at, field) || holds(field, at));
    (is_same || !tree::takes_text(&target.role)) && (nodes[field].secure || target.role != "SecureTextField")
}

fn lost_focus(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the field lost the focus while its text was replaced", call.label()))
}

/// The field that has the focus. A field may move as the keyboard comes up, so the point it was tapped at comes second.
fn active_field(screen: &RawSnapshot, point: Point) -> Option<&RawNode> {
    screen.nodes.iter().rfind(|node| node.focused && tree::takes_text(&node.role)).or_else(|| field_at(screen, point).map(|at| &screen.nodes[at]))
}

/// What a field holds; a placeholder is nothing.
fn shown_text(field: &RawNode) -> &str {
    field.value.as_deref().filter(|_| !field.hint_showing).unwrap_or_default()
}

/// The middle of the part of a field that is on the screen and above the keyboard.
fn overlap_center(field: Rect, screen: &RawSnapshot) -> Point {
    let bottom = match screen.keyboard {
        KeyboardInfo::Visible { frame } if frame.y > field.y => frame.y,
        _ => screen.viewport.height,
    };
    let (top, bottom) = (field.y.max(0.0), (field.y + field.height).min(bottom));
    Point { x: field.center().x, y: (top + bottom) / 2.0 }
}

/// What a field that should hold `text` alone has in it.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Typed {
    /// All of the text, or what the app made of it.
    Whole,
    /// The start of the text, which this is.
    Start(String),
    /// The end of the old text after it, or the old text alone.
    KeptOld,
    /// Only some of the text, or all of it in another order.
    LostKeys,
    Nothing,
    /// This, which is either the form the app gives the text or what is left of it.
    Unsure(String),
}

fn compare(now: &str, old: &str, text: &str) -> Typed {
    // A line break at the end sends the text off, or leaves the field.
    let (typed, text) = (text, text.trim_end_matches('\n'));
    if now == text {
        return Typed::Whole;
    }
    if now.is_empty() {
        return if text.len() < typed.len() || text.trim().is_empty() { Typed::Whole } else { Typed::Nothing };
    }
    if now.strip_prefix(text).is_some_and(|rest| old.ends_with(rest)) {
        return Typed::KeptOld;
    }
    match kept(now, old, text) {
        Kept::Whole => Typed::Whole,
        Kept::Unsure => Typed::Unsure(now.to_owned()),
        Kept::Old => Typed::KeptOld,
        Kept::Start(_) => Typed::Start(now.to_owned()),
        Kept::Part => Typed::LostKeys,
    }
}

/// Everything the alert on the screen says, since the next one may have the same title. Empty when none is up.
fn alert_text(screen: &RawSnapshot) -> Vec<(&str, Option<&str>)> {
    let nodes = &screen.nodes;
    let alert = tree::alert(nodes).map(|at| &nodes[at..subtree_ends(nodes)[at]]).unwrap_or_default();
    alert.iter().map(|node| (node.role.as_str(), node.label.as_deref())).collect()
}

fn has_focus(screen: &RawSnapshot) -> Option<()> {
    let shown = matches!(screen.keyboard, KeyboardInfo::Visible { .. });
    (shown || in_focus(screen).is_some()).then_some(())
}

/// Waits until the app is in front, or behind nothing but a system alert.
fn wait_for_front(client: &mut Client, bundle_id: &str, call: &Call) -> Outcome<Front> {
    let started = Instant::now();
    let front = call.until(LAUNCH, Duration::from_millis(15), || {
        let front: Front = client.send(Effect::Read, json!({ "op": "foreground_app" }), call)?.read()?;
        if front.bundle_id == bundle_id {
            return Ok(Some(front));
        }
        // SpringBoard is in front while the app opens too, when the app already says it is in the foreground.
        if front.bundle_id != SPRINGBOARD || started.elapsed() <= ALERT_AT_LAUNCH {
            return Ok(None);
        }
        // Neither may answer while the two change places, which is no alert.
        let screen = client.send(Effect::Read, json!({ "op": "snapshot" }), call).and_then(|reply| reply.read::<Capture>());
        let covered: Front = client.send(Effect::Read, json!({ "op": "foreground_app", "app": bundle_id }), call)?.read()?;
        let alert = screen.is_ok_and(|screen| tree::alert(&screen.into_snapshot(0.0).nodes).is_some());
        Ok(Some(covered).filter(|covered| alert && covered.bundle_id == bundle_id))
    })?;
    front.ok_or_else(|| {
        DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: {bundle_id} started and did not come to the front", call.label()))
            .with_hint("the app may have crashed as it started")
    })
}

/// Splits text into parts of `most` characters or fewer, after a space when there is one, so that no accent or joined emoji
/// is torn from its letter.
fn split_text(text: &str, most: usize) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut rest = text;
    while let Some((limit, _)) = rest.char_indices().nth(most) {
        let at = rest[..limit].rfind(char::is_whitespace).map_or(limit, |space| space + rest[space..].chars().next().map_or(1, char::len_utf8));
        let (part, after) = rest.split_at(at);
        parts.push(part);
        rest = after;
    }
    if !rest.is_empty() {
        parts.push(rest);
    }
    parts
}

/// Which button of an alert to press. The label decides, since iOS puts the button that agrees on either side; in a
/// language it does not know, the place that iOS gives it most often does.
fn answer(labels: &[&str], action: AlertAction) -> Option<usize> {
    let last = labels.len().checked_sub(1)?;
    alert_button(labels, action).or(Some(match action {
        // Two buttons are side by side, the one that agrees last. More are in a column, the one that cancels last.
        AlertAction::Accept if last > 1 => 0,
        AlertAction::Dismiss if last < 2 => 0,
        AlertAction::Accept | AlertAction::Dismiss => last,
    }))
}

/// The size of an image, from its header.
fn image_size(data: &[u8]) -> Option<(u32, u32)> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        let word = |at: usize| Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?));
        return Some((word(16)?, word(20)?));
    }
    let mut at = 2;
    loop {
        let [0xFF, marker, high, low] = *data.get(at..at + 4)? else { return None };
        if matches!(marker, 0xC0..=0xC3) {
            let half = |at: usize| Some(u32::from(u16::from_be_bytes(data.get(at..at + 2)?.try_into().ok()?)));
            return Some((half(at + 7)?, half(at + 5)?));
        }
        at += 2 + usize::from(u16::from_be_bytes([high, low]));
    }
}

/// A free point to start a drag from that pushes the keyboard down: in a scroller, above the keyboard, on no control.
fn drag_start(screen: &RawSnapshot, keyboard: Rect) -> Option<Point> {
    let nodes = &screen.nodes;
    let scrollers: Vec<Rect> = nodes.iter().filter(|node| node.scrollable && !node.on_keyboard).map(|node| node.rect).collect();
    let control =
        |node: &&RawNode| !node.on_keyboard && (tree::takes_text(&node.role) || matches!(node.role.as_str(), "Button" | "Switch" | "Slider" | "Link"));
    let controls: Vec<Rect> = nodes.iter().filter(control).map(|node| node.rect).collect();
    let free = |point: Point| scrollers.iter().any(|rect| rect.contains(point)) && !controls.iter().any(|rect| rect.contains(point));
    (1..12)
        .map(|step| keyboard.y - 16.0 * f64::from(step))
        .take_while(|y| *y > screen.viewport.height * 0.15)
        .flat_map(|y| [0.5, 0.25, 0.75, 0.1, 0.9].map(|x| Point { x: screen.viewport.width * x, y }))
        .find(|point| free(*point))
}

impl MobileSession for Session {
    /// The runner stays, so the next session on the device starts in a millisecond; it ends itself when none comes.
    fn close(&mut self, _call: &Call) -> Outcome<()> {
        Ok(())
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        let Some(bundle_id) = params.bundle_id.as_deref() else {
            let url = params.url.as_deref().ok_or_else(|| DriverFailure::invalid_argument(format!("{}: bundleId or url is needed", call.label())))?;
            self.act(json!({ "op": "open_url", "url": url }), call)?;
            // The app that takes the link is not known before it is in front.
            let front: Front = after_input(self.read(json!({ "op": "foreground_app" }), call))?;
            return Ok(front.into());
        };
        let fresh = params.relaunch || !params.arguments.is_empty() || !params.environment.is_empty();
        let mut acted = false;
        if fresh || params.url.is_none() {
            self.host.launch(params, bundle_id, call)?;
            acted = true;
        }
        if let Some(url) = params.url.as_deref() {
            let opened = self.act(json!({ "op": "open_url", "url": url, "app": bundle_id }), call);
            after(acted, opened)?;
        }
        self.app = Some(bundle_id.to_owned());
        self.client.restore.clone_from(&self.app);
        let front = after_input(wait_for_front(&mut self.client, bundle_id, call))?;
        // An app answers accessibility once its first screen is up, and loses a tap that comes before.
        after_input(self.capture(None, &SnapshotParams { max_depth: Some(1), ..WHOLE }, call))?;
        Ok(front.into())
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let closed = self.host.terminate(bundle_id, call);
        self.forget(bundle_id, closed)
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        self.host.install(params, call)
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        let removed = self.host.uninstall(bundle_id, call);
        self.forget(bundle_id, removed)
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        self.host.list_apps(call)
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let cleared = self.host.clear_app_data(bundle_id, call);
        self.forget(bundle_id, cleared)
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let mut front: Front = self.read(json!({ "op": "foreground_app" }), call)?;
        if front.bundle_id == SPRINGBOARD {
            // An alert puts SpringBoard in front of the app. An app that leaves for the home screen says for a moment that it is
            // still there, so the alert decides.
            let known = self.app.clone();
            if known.is_none() || tree::alert(&self.capture(None, &WHOLE, call)?.nodes).is_none() {
                return Ok(None);
            }
            front = self.read(json!({ "op": "foreground_app", "app": known }), call)?;
            if front.bundle_id == SPRINGBOARD {
                return Ok(None);
            }
        }
        Ok(Some(front.into()))
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let mut screen = self.look(params, call)?;
        if params.interactive_only {
            tree::keep_interactive(&mut screen.nodes);
        }
        Ok(screen)
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let quality = f64::from(params.quality.unwrap_or(70).clamp(1, 100)) / 100.0;
        let data = if params.normalize_status_bar {
            let host = Arc::clone(&self.host);
            let taken = host.fix_status_bar(true, call).and_then(|()| self.image(params.format, quality, call));
            // A call that was cancelled may have fixed it, and still has to give the real one back.
            let restore = call.cleanup(Duration::from_secs(5));
            let restored = host.fix_status_bar(false, &restore);
            let data = taken?;
            restored?;
            data
        } else {
            self.image(params.format, quality, call)?
        };
        let (width, height) = image_size(&data).ok_or_else(|| DriverFailure::engine(format!("{}: the runner sent no image", call.label())))?;
        Ok(ScreenshotResult { data, width, height, scale: self.scale, format: params.format })
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        wait_until_still(params, call, || Thumbnail::from_jpeg(&self.image(ImageFormat::Jpeg, MOTION_QUALITY, call)?))
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let point = self.aim(params.point, params.target.as_ref(), call)?;
        self.touch(point, call)
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        let point = self.aim(params.point, params.target.as_ref(), call)?;
        let Some(interval) = params.interval_ms.map(|interval| Duration::from_millis(interval.into())).filter(|interval| *interval >= APART) else {
            return self.act(json!({ "op": "multi_tap", "x": point.x, "y": point.y, "count": params.count.max(1) }), call).map(drop);
        };
        for count in 0..params.count.max(1) {
            if count > 0 {
                after_input(call.wait(interval))?;
            }
            after(count > 0, self.touch(point, call))?;
        }
        Ok(())
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let point = self.aim(params.point, params.target.as_ref(), call)?;
        self.act(json!({ "op": "long_press", "x": point.x, "y": point.y, "holdMs": params.duration_ms }), call).map(drop)
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        self.stroke(params.from, params.to, 0, params.duration_ms, call)
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        self.stroke(from, params.to, params.hold_ms, params.duration_ms, call)
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let point = self.aim(params.point, params.target.as_ref(), call)?;
        let screen = self.look(&WHOLE, call)?;
        if !is_meant(&screen, point, params) {
            let why = format!("{}: another element took the place of the field, or it no longer hides its text", call.label());
            return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, why).with_hint("wait until the form is ready before the fill"));
        }
        if field_at(&screen, point).is_some_and(|at| screen.nodes[at].focused) {
            self.replace_text(&screen, point, params, call)?;
        } else {
            let screen = self.focus(&screen, point, params.sensitive, call)?;
            after_input(self.replace_text(&screen, point, params, call))?;
        }
        Ok(())
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        if params.text.is_empty() {
            return Ok(());
        }
        self.need_focus(call)?;
        self.enter_text(&params.text, 0, params.sensitive, params.key_delay_ms, None, call)
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        if matches!(params.key, Key::Enter | Key::Backspace) {
            self.need_focus(call)?;
        }
        self.act(json!({ "op": "press_key", "key": params.key }), call).map(drop)
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        let screen = self.look(&WHOLE, call)?;
        let KeyboardInfo::Visible { frame } = screen.keyboard else { return Ok(()) };
        let gone = |screen: &RawSnapshot| (!matches!(screen.keyboard, KeyboardInfo::Visible { .. })).then_some(());
        let mut sent = false;
        // In a web page the first press can go to a keyboard that already counts as hidden.
        for _ in 0..2 {
            match after(sent, self.act(json!({ "op": "toggle_keyboard" }), call)) {
                Ok(_) if after_input(self.watch(CHANGE, call, gone))?.is_some() => return Ok(()),
                Ok(_) => sent = true,
                Err(failure) if failure.code == DriverErrorCode::UnsupportedCapability => break,
                Err(failure) => return Err(failure),
            }
        }
        let closes = |node: &&RawNode| {
            let label = node.label.as_deref().unwrap_or_default().to_lowercase();
            let hides = matches!(label.as_str(), "hide keyboard" | "dismiss keyboard");
            // The return key can say "done" too, and submits a form.
            let done = label == "done" && node.role == "Button" && !node.on_keyboard && (node.rect.y + node.rect.height - frame.y).abs() < 60.0;
            node.enabled && !node.rect.is_empty() && (hides || done)
        };
        if let Some(button) = screen.nodes.iter().find(closes) {
            after(sent, self.touch(button.rect.center(), call))?;
            sent = true;
            if after_input(self.watch(CHANGE, call, gone))?.is_some() {
                return Ok(());
            }
        }
        if let Some(from) = drag_start(&screen, frame) {
            let to = Point { x: from.x, y: screen.viewport.height - 8.0 };
            after(sent, self.stroke(from, to, 0, 300, call))?;
            sent = true;
            if after_input(self.watch(CHANGE, call, gone))?.is_some() {
                return Ok(());
            }
        }
        let failure = DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: this screen has no way to hide the keyboard", call.label()));
        after(sent, Err(failure.with_hint("press Enter, or tap an empty part of the screen")))
    }

    /// Presses the navigation bar's back button, or swipes from the left edge where there is none.
    fn back(&mut self, call: &Call) -> Outcome<()> {
        let screen = self.look(&WHOLE, call)?;
        let nodes = &screen.nodes;
        let named = nodes.iter().find(|node| node.identifier.as_deref() == Some("BackButton") && node.hittable);
        let leading = || {
            let bar = nodes.iter().rposition(|node| node.role == "NavigationBar" && !node.rect.is_empty())?;
            nodes[bar..subtree_ends(nodes)[bar]]
                .iter()
                .find(|node| node.role == "Button" && node.hittable && node.rect.center().x < screen.viewport.width / 4.0)
        };
        if let Some(button) = named.or_else(leading) {
            return self.touch(button.rect.center(), call);
        }
        let y = screen.viewport.height / 2.0;
        self.stroke(Point { x: 1.0, y }, Point { x: screen.viewport.width * 0.8, y }, 0, 250, call)
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "home" }), call)?;
        // The app stays in front until it has shrunk into its icon. iOS takes no home press under a system alert, which puts
        // SpringBoard in front as the home screen does.
        let left = call.until(CHANGE, BOUNDS_GAP, || Ok(self.foreground_app(call)?.is_none().then_some(())));
        if after_input(left)?.is_some() {
            self.client.restore = None;
            return Ok(());
        }
        Err(DriverFailure::engine(format!("{}: the app stayed in front", call.label())).with_hint("answer the system alert first, if one is up").delivered())
    }

    fn press_button(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "press_button", "button": button }), call).map(drop)
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let up = |screen: &RawSnapshot| tree::alert(&screen.nodes).map(|at| (at, screen.clone()));
        let Some((at, screen)) = self.watch(ALERT, call, up)? else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: no alert is on the screen", call.label())).retryable());
        };
        let alert = &screen.nodes[at..subtree_ends(&screen.nodes)[at]];
        let buttons: Vec<&RawNode> = alert.iter().filter(|node| node.role == "Button" && node.enabled && !node.rect.is_empty()).collect();
        let labels: Vec<&str> = buttons.iter().map(|button| button.label.as_deref().unwrap_or_default()).collect();
        let Some(chosen) = answer(&labels, action) else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the alert has no button", call.label())));
        };
        let target = NodeTarget {
            role: buttons[chosen].role.clone(),
            identifier: buttons[chosen].identifier.clone(),
            label: buttons[chosen].label.clone(),
            rect: buttons[chosen].rect,
            parent: None,
            secure: false,
            content: None,
        };
        let shown = alert_text(&screen);
        // An alert grows as it appears, and a tap on its first frame misses the button.
        let point = self.place(&target, call)?;
        // Another alert may offer the same button for something else.
        if alert_text(&self.look(&WHOLE, call)?) != shown {
            let label = target.label.unwrap_or_default();
            let why = format!("{}: the alert went away before \"{label}\" was tapped", call.label());
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, why).retryable());
        }
        // iOS drops a touch on a system alert that has just come up, so one that stayed as it was is tapped once more.
        for again in [false, true] {
            after(again, self.touch(point, call))?;
            let gone = |screen: &RawSnapshot| (alert_text(screen) != shown).then_some(());
            if after_input(self.watch(CHANGE, call, gone))?.is_some() {
                return Ok(());
            }
        }
        let label = target.label.unwrap_or_default();
        Err(DriverFailure::engine(format!("{}: the alert stayed after a tap on \"{label}\"", call.label())).delivered())
    }

    fn is_locked(&mut self, call: &Call) -> Outcome<bool> {
        self.host.is_locked(call)
    }

    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        self.host.set_permission(params, call)
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "set_location", "latitude": params.latitude, "longitude": params.longitude }), call).map(drop)
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "clear_location" }), call).map(drop)
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "set_appearance", "dark": appearance == Appearance::Dark }), call).map(drop)
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        let raw = match orientation {
            Orientation::Portrait => 1,
            Orientation::PortraitUpsideDown => 2,
            Orientation::LandscapeLeft => 3,
            Orientation::LandscapeRight => 4,
        };
        self.act(json!({ "op": "set_orientation", "orientation": raw }), call).map(drop)
    }

    fn clear_keychain(&mut self, call: &Call) -> Outcome<()> {
        self.host.clear_keychain(call)
    }

    fn read_clipboard(&mut self, call: &Call) -> Outcome<String> {
        if let Some(read) = self.host.read_clipboard(call) {
            return read;
        }
        self.read(json!({ "op": "clipboard_read" }), call)
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        self.act(json!({ "op": "clipboard_write", "text": text }), call).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_text_is_split_after_a_space_and_loses_nothing() {
        assert_eq!(split_text("one two three", 5), ["one ", "two ", "three"]);
        assert_eq!(split_text("abcdefgh", 3), ["abc", "def", "gh"]);
        let family = "ab \u{1f469}\u{200d}\u{1f469}\u{200d}\u{1f467}";
        assert_eq!(split_text(family, 6), ["ab ", &family[3..]]);
        assert_eq!(split_text("", 5), [""; 0]);
    }

    #[test]
    fn an_alert_is_answered_by_its_labels_and_then_by_its_layout() {
        let both = |labels: &[&str]| (answer(labels, AlertAction::Accept), answer(labels, AlertAction::Dismiss));
        // The one a simulator's driver presses as well.
        assert_eq!(both(&["Allow Once", "Allow While Using App", "Don\u{2019}t Allow"]), (Some(1), Some(2)));
        assert_eq!(both(&["OK"]), (Some(0), Some(0)));
        // Labels in a language it does not know.
        assert_eq!(both(&["Abbrechen", "Weiter"]), (Some(1), Some(0)));
        assert_eq!(both(&["Eins", "Zwei", "Abbrechen"]), (Some(0), Some(2)));
        assert_eq!(both(&[]), (None, None));
    }

    #[test]
    fn a_field_keeps_old_text_only_when_its_end_is_still_there() {
        assert_eq!([compare("newtext", "old text", "new"), compare("old", "old", "new")], [Typed::KeptOld, Typed::KeptOld]);
        assert_eq!([compare("new", "old", "new"), compare("", "old", "new\n"), compare("new", "", "new\n")], [Typed::Whole, Typed::Whole, Typed::Whole]);
        assert_eq!([compare("", "old", "new"), compare("", "", "123")], [Typed::Nothing, Typed::Nothing], "the field dropped every key");
        // The app formats what was typed.
        assert_eq!(compare("(555) 123", "777", "555123"), Typed::Whole);
        assert_eq!((compare("tster", "", "tester"), compare("test", "", "tester")), (Typed::LostKeys, Typed::Start("test".into())));
        assert_eq!(compare("ada", "", "Ada"), Typed::Unsure("ada".into()));
    }

    #[test]
    fn the_size_of_an_image_is_in_its_header() {
        let png = [b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".as_slice(), &1206u32.to_be_bytes(), &2622u32.to_be_bytes()].concat();
        assert_eq!(image_size(&png), Some((1206, 2622)));
        let jpeg = b"\xff\xd8\xff\xe0\0\x04ab\xff\xc0\0\x11\x08\x0a\x3e\x04\xb6\x03";
        assert_eq!(image_size(jpeg), Some((1206, 2622)));
        assert_eq!(image_size(&jpeg[..12]), None);
        assert_eq!(image_size(b""), None);
    }
}
