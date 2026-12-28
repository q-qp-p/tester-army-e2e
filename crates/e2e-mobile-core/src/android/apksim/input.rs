//! Touches, keys, and text.

use super::secrets::{Ime, LASTS, is_secret, kind_in};
use super::session::ApksimSession;
use super::tree::{Field, Views};
use crate::android::CLEANUP;
use crate::android::input::{DOUBLE_TAP_MS, FOCUS, REST_BEFORE_DROP_MS, Screen};
use crate::android::protocol::bits;
use crate::call::Call;
use crate::types::*;
use crate::typing::{Kept, kept};
use std::time::{Duration, Instant};

/// How far apart a finger tells where it is: once per frame at 60 Hz.
const STEP: Duration = Duration::from_millis(16);

/// How long a field may take to show what it was given.
const SHOWS: Duration = Duration::from_secs(1);

/// How long a field may take to show that it was emptied. What is typed next replaces what is left, so this waits for little.
const EMPTIES: Duration = Duration::from_millis(100);

const POLL: Duration = Duration::from_millis(8);

/// More than any field holds, and little enough to add to a position in it.
const ALL: u32 = 1_000_000;

/// How many fields and buttons the focus may pass until the keyboard is no longer wanted.
const MOST_TABS: usize = 2;

/// `InputType` of text that has lines, in which a tab is a character.
const MULTI_LINE: u32 = 0x2_0000;

/// The names `KeyEvent.keyCodeFromString` takes.
fn key_name(key: Key) -> &'static str {
    match key {
        Key::Enter => "ENTER",
        Key::Backspace => "DEL",
        Key::Delete => "FORWARD_DEL",
        Key::Tab => "TAB",
        Key::Escape => "ESCAPE",
        Key::ArrowUp => "DPAD_UP",
        Key::ArrowDown => "DPAD_DOWN",
        Key::ArrowLeft => "DPAD_LEFT",
        Key::ArrowRight => "DPAD_RIGHT",
    }
}

/// The pieces of a text that go out one by one, `None` for a line's end. A field of one line refuses a text with one in it,
/// and takes the key.
fn pieces(text: &str, one_by_one: bool) -> Vec<Option<String>> {
    let mut pieces = Vec::new();
    let text = text.replace("\r\n", "\n");
    for (at, line) in text.split(['\n', '\r']).enumerate() {
        if at > 0 {
            pieces.push(None);
        }
        if one_by_one {
            pieces.extend(line.chars().map(|char| Some(char.into())));
        } else if !line.is_empty() {
            pieces.push(Some(line.to_owned()));
        }
    }
    pieces
}

/// The field with the focus and the text it shows, which may be a password.
struct Focused {
    field: Field,
    text: String,
}

fn focused(views: &Views) -> Option<Focused> {
    let node = |field: &Field| &views.tree.windows[field.window].nodes[field.node];
    let field = views.fields.iter().rev().find(|field| node(field).has(bits::FOCUSED))?;
    Some(Focused { field: field.clone(), text: node(field).text.clone().unwrap_or_default() })
}

/// Where the pieces of a text go.
struct Goal {
    field: Option<Field>,
    /// A fill is for this field alone. Typing goes along with the focus, as a keyboard does.
    is_fill: bool,
}

impl Goal {
    fn is_met_by(&self, now: Option<&Field>) -> bool {
        match (&self.field, now) {
            (Some(field), Some(now)) => field.is_same(now),
            (field, now) => field.is_none() && now.is_none(),
        }
    }
}

/// What a field made of a text. The text is a password as often as not, so this says nothing of it.
fn is_whole(shown: &str, text: &str) -> bool {
    if shown.is_empty() || text.is_empty() {
        return shown.is_empty() && text.is_empty();
    }
    if shown.chars().all(|char| char == '•') && !text.contains('•') {
        return shown.chars().count() == text.chars().count();
    }
    // The signs in a number are the app's to choose, and its digits are not.
    let digits = |text: &str| text.chars().filter(|char| char.is_numeric()).collect::<String>();
    let is_number = !text.chars().any(char::is_alphabetic);
    match kept(shown, "", text) {
        Kept::Whole => true,
        Kept::Unsure => !is_number || digits(shown) == digits(text),
        _ => false,
    }
}

impl ApksimSession {
    fn finger(&mut self, phase: &str, at: Point, call: &Call) -> Outcome<()> {
        self.control.act(&format!("input {phase} {} {}", at.x as i32, at.y as i32), call).map(drop)
    }

    pub(super) fn tap_at(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.finger("tap", at, call)
    }

    pub(super) fn tap_times(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        let pause = Duration::from_millis(DOUBLE_TAP_MS.into());
        for tap in 0..params.count {
            if tap > 0 {
                call.wait(pause).map_err(DriverFailure::delivered)?;
            }
            self.finger("tap", at, call).map_err(|failure| if tap > 0 { failure.delivered() } else { failure })?;
        }
        Ok(())
    }

    /// Puts a finger down, and lifts it where `path` leaves it. One that cannot finish is taken back, so the app sees no press
    /// that never ends.
    fn with_finger(&mut self, at: Point, call: &Call, path: impl FnOnce(&mut Self) -> Outcome<Point>) -> Outcome<()> {
        let pressed = self.finger("down", at, call);
        if pressed.as_ref().is_err_and(|failure| !failure.delivered) {
            return pressed;
        }
        let done = pressed.and_then(|()| path(self)).and_then(|end| self.finger("up", end, call));
        done.map_err(|failure| {
            let _ = self.finger("cancel", at, &call.cleanup(CLEANUP));
            failure.delivered()
        })
    }

    pub(super) fn press_at(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.with_finger(at, call, |_| call.wait(Duration::from_millis(params.duration_ms.into())).map(|()| at))
    }

    /// Carries the finger in steps of its own: `input swipe` keeps the engine's socket until it is over.
    fn move_finger(&mut self, from: Point, to: Point, [hold, duration, rest]: [u32; 3], call: &Call) -> Outcome<()> {
        let [hold, duration, rest] = [hold, duration, rest].map(|ms| Duration::from_millis(ms.into()));
        let to = self.geometry.pixels(to);
        self.with_finger(from, call, |session| {
            call.wait(hold)?;
            let started = Instant::now();
            loop {
                let elapsed = started.elapsed();
                let part = if elapsed >= duration { 1.0 } else { elapsed.as_secs_f64() / duration.as_secs_f64() };
                session.finger("move", Point { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part }, call)?;
                if part >= 1.0 {
                    break;
                }
                call.wait(STEP.saturating_sub(started.elapsed() - elapsed).min(duration.saturating_sub(started.elapsed())))?;
            }
            call.wait(rest).map(|()| to)
        })
    }

    pub(super) fn swipe_between(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let from = self.geometry.pixels(params.from);
        self.move_finger(from, params.to, [0, params.duration_ms, 0], call)
    }

    pub(super) fn drag_between(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        self.move_finger(from, params.to, [params.hold_ms, params.duration_ms, REST_BEFORE_DROP_MS], call)
    }

    pub(super) fn fill_field(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        refuse_secret(params.sensitive && !params.text.is_empty(), call)?;
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        let before = self.look(call)?;
        let starts = self.ime(call)?.starts;
        self.finger("tap", at, call)?;
        // The tap may have changed the app from here on.
        self.replace_text(params, focused(&before).map(|was| was.field), at, starts, call).map_err(DriverFailure::delivered)
    }

    /// Waits until the tap gave a field the focus, and the keyboard its side of it. The one that had the focus before keeps it
    /// for some frames.
    fn wait_for_focus(&mut self, was: Option<Field>, at: Point, starts: u64, call: &Call) -> Outcome<(Focused, bool)> {
        let (x, y) = (at.x as i32, at.y as i32);
        let took = call.until(FOCUS, POLL, || {
            let views = self.look(call)?;
            let ime = self.ime(call)?;
            if let Some(focused) = focused(&views).filter(|_| ime.kind != 0) {
                let bounds = views.tree.windows[focused.field.window].nodes[focused.field.node].bounds;
                let is_under = (bounds.left..bounds.right).contains(&x) && (bounds.top..bounds.bottom).contains(&y);
                let is_same = was.as_ref().is_some_and(|was| was.is_same(&focused.field));
                if (is_same && is_under) || (!is_same && ime.starts > starts) {
                    return Ok(Some((focused, ime.starts > starts)));
                }
            }
            Ok(None)
        })?;
        took.ok_or_else(|| DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no text field took the focus", call.label())))
    }

    fn replace_text(&mut self, params: &FillParams, was: Option<Field>, at: Point, starts: u64, call: &Call) -> Outcome<()> {
        let (field, fresh_ime) = self.wait_for_focus(was, at, starts, call)?;
        let kind = self.ime(call)?.kind;
        if let Some(key) = field.field.key.as_ref().filter(|_| fresh_ime && is_secret(kind)) {
            self.secrets.learn(key, kind);
        }
        refuse_secret(!params.text.is_empty() && (is_secret(kind) || self.secrets.is_password(&field.field)), call)?;
        if !field.text.is_empty() {
            self.control.deliver(&format!("input delete {ALL} {ALL}"), || refused(call), call)?;
            // That spares a selection, which is a word after a second tap, and all of the text in a field that selects it.
            let mut left = self.shown(EMPTIES, call, str::is_empty)?;
            if left.as_ref().is_some_and(|(now, empty)| !empty && now.field.is_same(&field.field)) {
                self.press(Key::Backspace, call)?;
                // A field that keeps a sign of its own is never empty.
                left = self.shown(EMPTIES, call, str::is_empty)?;
            }
            if !params.text.is_empty() && !left.is_some_and(|(now, _)| now.field.is_same(&field.field)) {
                return Err(DriverFailure::new(
                    DriverErrorCode::ElementNotActionable,
                    format!("{}: the field lost the focus once it was emptied", call.label()),
                )
                .with_hint("the app moved the focus on: take a snapshot, and fill the field that has it now"));
            }
        }
        let goal = Goal { field: Some(field.field.clone()), is_fill: true };
        let kind = self.send_text(&params.text, params.key_delay_ms, goal, call)?;
        let Some((after, whole)) = self.shown(SHOWS, call, |text| is_whole(text, &params.text))? else {
            // The app moved on by itself, as one does when a code is complete.
            return Ok(());
        };
        if after.field.key != field.field.key {
            return Ok(());
        }
        if let (Some(key), Some(kind)) = (&after.field.key, kind.filter(|_| !after.text.is_empty())) {
            self.secrets.learn(key, kind);
        }
        if whole {
            return Ok(());
        }
        Err(DriverFailure::engine(format!("{}: the field kept only a part of the text, or shows its old one", call.label()))
            .with_hint("check what the field accepts, and fill it with that"))
    }

    /// Waits until the field with the focus shows what `fits`, and answers with the field and whether it does.
    fn shown(&mut self, limit: Duration, call: &Call, fits: impl Fn(&str) -> bool) -> Outcome<Option<(Focused, bool)>> {
        let asked = Instant::now();
        loop {
            let views = match self.look(call) {
                Err(failure) if failure.code == DriverErrorCode::AppNotOpen => return Ok(None),
                views => views?,
            };
            let Some(focused) = focused(&views) else { return Ok(None) };
            let fits = fits(&focused.text);
            if fits || asked.elapsed() >= limit {
                return Ok(Some((focused, fits)));
            }
            call.wait(POLL)?;
        }
    }

    /// Looks where the next piece of a text would go. The last one can have moved the focus on, be it to a password.
    fn look_again(&mut self, goal: &mut Goal, after_enter: bool, call: &Call) -> Outcome<()> {
        let mut now = focused(&self.look(call)?).map(|now| now.field);
        let has_moved = !goal.is_met_by(now.as_ref());
        // Enter is a character of a text that has lines. In any other field it can move the focus, and like the keyboard's side of
        // the move that shows some frames late.
        if !(has_moved && goal.is_fill) && (has_moved || after_enter && self.ime(call)?.kind & MULTI_LINE == 0) {
            call.wait(LASTS)?;
            now = focused(&self.look(call)?).map(|now| now.field);
        }
        if goal.is_fill && !goal.is_met_by(now.as_ref()) {
            return Err(DriverFailure::new(
                DriverErrorCode::ElementNotActionable,
                format!("{}: the field lost the focus before all of the text was in it", call.label()),
            )
            .with_hint("the app moved the focus on: take a snapshot, and fill each field with its own part"));
        }
        refuse_secret(is_secret(self.ime(call)?.kind) || now.as_ref().is_some_and(|now| self.secrets.is_password(now)), call)?;
        goal.field = now;
        Ok(())
    }

    /// Hands a text to the field with the focus as a keyboard does, and answers with the type of the field that took it.
    fn send_text(&mut self, text: &str, delay_ms: Option<u32>, mut goal: Goal, call: &Call) -> Outcome<Option<u32>> {
        let (mut kind, mut after_enter) = (None, false);
        for (at, piece) in pieces(text, delay_ms.is_some()).into_iter().enumerate() {
            let ready = match delay_ms {
                Some(delay) if at > 0 => call.wait(Duration::from_millis(delay.into())),
                _ => Ok(()),
            };
            let ready = ready.and_then(|()| {
                if at > 0 && (after_enter || delay_ms.is_some() || goal.is_fill) { self.look_again(&mut goal, after_enter, call) } else { Ok(()) }
            });
            after_enter = piece.is_none();
            let sent = ready.and_then(|()| match piece {
                Some(piece) => {
                    let answer = self.control.deliver(&format!("input text {}", serde_json::Value::from(piece)), || refused(call), call)?;
                    kind = kind_in(&answer);
                    Ok(())
                }
                None => self.press(Key::Enter, call),
            });
            sent.map_err(|failure| if at > 0 { failure.delivered() } else { failure })?;
        }
        Ok(kind)
    }

    /// Waits until the keyboard's side of the focus is the focused field's own, and not still the last one's. Answers with the
    /// field, its type, and whether it is known to be no password.
    fn settled_focus(&mut self, call: &Call) -> Outcome<(Option<Focused>, u32, bool)> {
        let started = Instant::now();
        let mut since: Option<(Ime, Goal, Instant)> = None;
        loop {
            let now = focused(&self.look(call)?);
            let ime = self.ime(call)?;
            let known = now.as_ref().and_then(|now| self.secrets.may_show(&now.field));
            if known == Some(false) || (known == Some(true) && ime.kind != 0 && !is_secret(ime.kind)) {
                return Ok((now, ime.kind, known == Some(true)));
            }
            let field = now.as_ref().map(|now| now.field.clone());
            let at = since.filter(|(last, goal, _)| *last == ime && goal.is_met_by(field.as_ref())).map_or_else(Instant::now, |(_, _, at)| at);
            since = Some((ime, Goal { field, is_fill: false }, at));
            // A field with no name of its own, or one that hides, is never known, and there the keyboard alone tells.
            let is_nameless = now.as_ref().is_none_or(|now| now.field.key.is_none());
            if (at.elapsed() >= LASTS && (is_nameless || ime.kind == 0)) || started.elapsed() >= FOCUS {
                return Ok((now, ime.kind, is_nameless && !is_secret(ime.kind)));
            }
            call.wait(POLL)?;
        }
    }

    pub(super) fn type_into_focus(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        let secret = |is: bool| refuse_secret(is && !params.text.is_empty(), call);
        secret(params.sensitive)?;
        let (before, kind, is_plain) = self.settled_focus(call)?;
        if kind == 0 {
            return Err(refused(call));
        }
        secret(!is_plain)?;
        let goal = Goal { field: before.as_ref().map(|before| before.field.clone()), is_fill: false };
        let kind = self.send_text(&params.text, params.key_delay_ms, goal, call)?;
        let (Some(before), Some(kind)) = (before, kind) else { return Ok(()) };
        // The field that shows more than it did is the one whose type came back.
        let after = self.shown(SHOWS, &call.capped(SHOWS), |text| text != before.text);
        call.check().map_err(DriverFailure::delivered)?;
        if let Ok(Some((after, true))) = after
            && after.field.key == before.field.key
            && let Some(key) = &after.field.key
        {
            self.secrets.learn(key, kind);
        }
        Ok(())
    }

    pub(super) fn press(&mut self, key: Key, call: &Call) -> Outcome<()> {
        self.key(key_name(key), call)
    }

    fn key(&mut self, name: &str, call: &Call) -> Outcome<()> {
        self.control.act(&format!("input key {name}"), call).map(drop)
    }

    pub(super) fn press_hardware(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        match button {
            HardwareButton::VolumeUp => self.key("VOLUME_UP", call),
            HardwareButton::VolumeDown => self.key("VOLUME_DOWN", call),
            HardwareButton::Power => Err(DriverFailure::unsupported(format!("{}: apksim has no power button", call.label()))),
        }
    }

    /// Moves the focus on until no field wants a keyboard. Nothing is drawn for one, and going back would leave the screen.
    pub(super) fn close_keyboard(&mut self, call: &Call) -> Outcome<()> {
        for tab in 0..MOST_TABS {
            let ime = self.ime(call).map_err(|failure| if tab > 0 { failure.delivered() } else { failure })?;
            if !ime.requested || ime.kind == 0 || ime.kind & MULTI_LINE != 0 {
                break;
            }
            self.key("TAB", call).map_err(|failure| if tab > 0 { failure.delivered() } else { failure })?;
        }
        Ok(())
    }

    /// An app ends when it goes back from its first screen, sometimes before it answered.
    pub(super) fn go_back(&mut self, call: &Call) -> Outcome<()> {
        match self.control.act("back", call) {
            Err(failure) if failure.delivered && failure.code == DriverErrorCode::AppNotOpen => Ok(()),
            answer => answer.map(drop),
        }
    }

    pub(super) fn answer_alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let at = self.aim_at_alert(action, call)?;
        self.finger("tap", at, call)
    }
}

/// The engine keeps a log of what is typed and writes it to the disk when the app crashes, whoever started the app. Nothing turns
/// that off.
fn refuse_secret(sensitive: bool, call: &Call) -> Outcome<()> {
    if !sensitive {
        return Ok(());
    }
    Err(DriverFailure::unsupported(format!("{}: apksim writes typed text to its crash reports, so it gets no sensitive text", call.label())).with_hint(
        "use an Android emulator for sensitive fields; a field that is no password can count as one until it had the focus, so tap it and try again",
    ))
}

fn refused(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no field with the focus takes the text", call.label()))
        .with_hint("tap a text field first, or fill it")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_end_is_a_key_and_a_slow_text_goes_out_by_characters() {
        let shown = |text: &str, slow| pieces(text, slow).into_iter().map(|piece| piece.unwrap_or_else(|| "<enter>".into())).collect::<Vec<_>>();
        assert_eq!(shown("a b\r\nc\n", false), ["a b", "<enter>", "c", "<enter>"]);
        assert_eq!(shown("zż👋", true), ["z", "ż", "👋"]);
        assert!(pieces("", false).is_empty());
    }

    #[test]
    fn a_masked_field_is_whole_when_it_has_as_many_signs() {
        assert!(is_whole("•••", "abc") && is_whole("abc", "abc"));
        assert!(!is_whole("••", "abc") && !is_whole("", "abc") && !is_whole("ab", "abc"));
        assert!(is_whole("123-456", "123456") && !is_whole("123-456", "12345678"));
    }

    #[test]
    fn a_cleared_field_is_whole_only_when_it_is_empty() {
        assert!(is_whole("", ""));
        assert!(["abc", "-", "•••"].iter().all(|left| !is_whole(left, "")));
    }
}
