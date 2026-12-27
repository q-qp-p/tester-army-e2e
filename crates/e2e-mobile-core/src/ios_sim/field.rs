//! Replaces what a text field holds by its keys, and makes sure that no other field gets them.
//!
//! The keys go to whatever has the focus, and the app may move that at any time. So the field is looked up again after each
//! wait and before anything is selected, deleted, or typed.

use super::hid::us_key;
use super::tree::Element;
use crate::call::Call;
use crate::types::*;
use crate::typing::{Kept, incomplete, is_form_of, kept, refused};
use std::time::{Duration, Instant};

/// Between two looks at something that changes in its own time.
pub const POLL: Duration = Duration::from_millis(40);

/// Text this long is pasted, since a field takes about 8 ms for each key.
const PASTE_FROM: usize = 300;

/// Between two keys while an app brings up the keyboard. Right after a launch, a React Native app lost some at 8 ms.
const BUSY_PACE: Duration = Duration::from_millis(12);

/// Between two keys for an app that lost some.
const SLOW_PACE: Duration = Duration::from_millis(40);

/// How long an app may take to read the keys of a keyboard. The last ones are lost when it is gone before that.
const READ: Duration = Duration::from_millis(100);

/// An app that puts its text back lets the field be empty for a moment.
const STAYS_EMPTY: Duration = Duration::from_millis(150);

/// What a field holds, next to what was typed into it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Typed {
    /// All of it, or what the app made of it.
    Whole,
    /// The start of it, without this. Until it stops changing, that is all that has arrived so far.
    Start(String),
    /// Only some of it, or in another order.
    Garbled,
    /// This, which is either the form the app gives the text or what is left of it.
    Unsure(String),
    /// What it held before.
    Old,
    Nothing,
    /// Nobody knows: the app took the focus away, or gave it to another field.
    Left,
}

/// `before` is what the field held before the fill, and `old` what it held when the text was typed.
fn compare(text: &str, before: &str, old: &str, field: &Element) -> Typed {
    // A line break at the end may have sent the text off.
    let expected = text.trim_end_matches('\n');
    let sent = expected.len() < text.len();
    if !field.is_filled() {
        if field.may_be_filled() && !expected.is_empty() {
            let holds_all = if field.is_secure() { field.value.chars().count() == expected.chars().count() } else { field.value == expected };
            if holds_all {
                return Typed::Whole;
            }
            if !field.is_secure() && field.value == before {
                return Typed::Old;
            }
        }
        return if expected.is_empty() || sent { Typed::Whole } else { Typed::Nothing };
    }
    let value = field.value.trim_end_matches('\n');
    if field.is_secure() {
        let rest: String = expected.chars().skip(value.chars().count()).collect();
        return if rest.is_empty() { Typed::Whole } else { Typed::Start(rest) };
    }
    if value != expected && value == before.trim_end_matches('\n') && !is_form_of(value, expected) {
        return Typed::Old;
    }
    match kept(value, old.trim_end_matches('\n'), expected) {
        Kept::Whole => Typed::Whole,
        Kept::Unsure => Typed::Unsure(value.to_owned()),
        Kept::Old => Typed::Old,
        Kept::Start(rest) => Typed::Start(rest.to_owned()),
        Kept::Part => Typed::Garbled,
    }
}

/// What a field is called, which it keeps while it moves and its text changes.
#[derive(Clone, Debug, PartialEq)]
struct Name {
    kind: u16,
    secure: bool,
    identifier: String,
    label: String,
    placeholder: String,
}

impl Name {
    fn of(element: &Element) -> Self {
        Self {
            kind: element.kind,
            secure: element.is_secure(),
            identifier: element.identifier.clone(),
            label: element.label.clone(),
            placeholder: element.placeholder.clone(),
        }
    }

    /// Whether this is the other name, of a field with text, once the field is empty: React Native then adds the placeholder of
    /// a field with several lines to its label.
    fn is_emptied(&self, filled: &Self) -> bool {
        let hint = self.label.strip_prefix(&filled.label);
        hint.is_some_and(|hint| filled.label.is_empty() || hint.starts_with(' ')) && Self { label: filled.label.clone(), ..self.clone() } == *filled
    }
}

/// How a field is known again on a later screen.
#[derive(Debug)]
pub struct Naming {
    name: Name,
    /// Its place among the fields that are called the same.
    position: usize,
    address: String,
    filled: bool,
}

impl Naming {
    fn of_focused(elements: &[Element]) -> Option<Self> {
        let at = elements.iter().position(|element| element.is_field() && element.is_focused())?;
        let (field, name) = (&elements[at], Name::of(&elements[at]));
        let position = elements[..at].iter().filter(|element| Name::of(element) == name).count();
        Some(Self { name, position, address: field.address.clone(), filled: field.is_filled() })
    }

    /// The field on a later screen, and `None` once another one has the focus, or none, or it hides its text no longer.
    fn find<'a>(&self, elements: &'a [Element]) -> Option<&'a Element> {
        let now = Self::of_focused(elements)?;
        let is_called_the_same = (&self.name, self.position) == (&now.name, now.position);
        focused(elements).filter(|_| is_called_the_same || (self.differs_by_hint(&now) && self.is_same_control(&now, elements)))
    }

    fn differs_by_hint(&self, now: &Self) -> bool {
        match (self.filled, now.filled) {
            (true, false) => now.name.is_emptied(&self.name),
            (false, true) => self.name.is_emptied(&now.name),
            _ => false,
        }
    }

    fn is_same_control(&self, now: &Self, elements: &[Element]) -> bool {
        if !(self.address.is_empty() || now.address.is_empty()) {
            return self.address == now.address;
        }
        let identifier = &self.name.identifier;
        !identifier.is_empty() && elements.iter().filter(|element| element.is_field() && element.identifier == *identifier).count() == 1
    }

    /// The field on another screen, whether it has the focus there or not.
    fn place<'a>(&self, elements: &'a [Element]) -> Option<&'a Element> {
        elements.iter().filter(|element| Name::of(element) == self.name).nth(self.position)
    }
}

/// The field a text is for.
#[derive(Debug)]
pub enum Target {
    Named(Naming),
    /// It hides from accessibility. The keyboard alone shows that it has the focus.
    Hidden,
}

impl Target {
    pub fn of_focused(elements: &[Element]) -> Self {
        Naming::of_focused(elements).map_or(Self::Hidden, Self::Named)
    }

    fn has_focus(&self, elements: &[Element]) -> bool {
        match self {
            Self::Named(named) => named.find(elements).is_some(),
            Self::Hidden => focused(elements).is_none(),
        }
    }
}

pub fn focused(elements: &[Element]) -> Option<&Element> {
    elements.iter().find(|element| element.is_field() && element.is_focused())
}

/// Whether the field with the focus has the text that was pasted. `is_read` tells that the app had the time to read it, which
/// has to do where nothing shows it: in no field, or in one whose placeholder is the same words.
pub fn took_paste(before: Option<&Element>, now: Option<&Element>, text: &str, is_read: bool) -> bool {
    match now {
        Some(now) if before.is_none_or(|before| before.value != now.value) => true,
        Some(now) => is_read && now.may_be_filled() && now.value == text,
        None => is_read,
    }
}

fn held_by(field: &Element) -> &str {
    if field.is_filled() { &field.value } else { "" }
}

fn lost_focus(call: &Call) -> DriverFailure {
    let message = "the field lost the focus, or changed whether it hides its text, before it was seen to hold the text";
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: {message}", call.label()))
        .with_hint("wait until the form is ready before the fill, and fill fields that move the focus on by themselves one at a time")
}

pub fn needs_shift(text: &str) -> bool {
    text.chars().filter_map(us_key).any(|(_, shifted)| shifted)
}

/// The keys go to whoever has the focus, so what cannot be typed is refused before anything is touched.
pub fn check_typeable(text: &str, sensitive: bool) -> Outcome<()> {
    if sensitive && text.chars().any(|char| us_key(char).is_none()) {
        return Err(DriverFailure::unsupported("a sensitive text can hold only what a US keyboard types, since other characters go through the clipboard"));
    }
    Ok(())
}

pub fn needs_paste(text: &str, sensitive: bool, key_delay_ms: Option<u32>) -> bool {
    let mut length = 0;
    let typeable = text.chars().inspect(|_| length += 1).all(|char| us_key(char).is_some());
    !sensitive && (!typeable || (key_delay_ms.is_none() && length >= PASTE_FROM))
}

/// What became of one more character.
pub enum More {
    Taken,
    Full,
    Left,
}

/// A tap that is to give a field the focus.
pub struct Touch<'a> {
    /// What the screen showed before it.
    pub before: &'a [Element],
    pub at: Point,
    /// Whether the field gets a secret, which may go to no other.
    pub sensitive: bool,
}

impl Touch<'_> {
    fn is_on(&self, field: &Element) -> bool {
        let Rect { x, y, width, height } = field.frame;
        (x - 1.0..=x + width + 1.0).contains(&self.at.x) && (y - 1.0..=y + height + 1.0).contains(&self.at.y)
    }

    fn is_for(&self, target: &Target) -> bool {
        matches!(target, Target::Named(named) if named.place(self.before).is_some_and(|field| self.is_on(field)))
    }
}

/// What has the focus after a tap.
pub struct Focused {
    /// How the field looked then. `None` when it hides from accessibility, and shows only by its keyboard that it has the focus.
    pub field: Option<Element>,
    pub target: Target,
    /// Whether it needed the tap.
    pub newly: bool,
}

/// A simulator as far as typing goes, and how a field is filled with that.
pub trait Keyboard: Sized {
    /// Everything the app in front shows.
    fn shown(&mut self, call: &Call) -> Outcome<Vec<Element>>;
    /// Whether the software keyboard is among what is shown.
    fn shows_keyboard(&self, shown: &[Element]) -> bool;
    /// Needs Shift.
    fn select_all(&mut self, call: &Call) -> Outcome<()>;
    /// Deletes the last line. Needs no Shift.
    fn delete_line(&mut self, call: &Call) -> Outcome<()>;
    fn backspace(&mut self, call: &Call) -> Outcome<()>;
    fn type_keys(&mut self, text: impl Iterator<Item = char>, pace: Duration, call: &Call) -> Outcome<()>;
    /// Pastes the text, and puts back what the clipboard held.
    fn paste(&mut self, text: &str, target: Option<&Target>, call: &Call) -> Outcome<()>;
    /// Whether the system ignores Shift right now.
    fn drops_shift(&self) -> bool;
    /// Runs `work` with a hardware keyboard attached. The software one is hidden meanwhile, and iOS brings it back about a
    /// second after the other left. This waits for that, since it would cover what the next touch is aimed at.
    fn with_hardware_keyboard<T>(&mut self, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T>;

    /// Looks until `done`, or for `limit`, and answers which of them ended it.
    fn until(&mut self, limit: Duration, call: &Call, mut done: impl FnMut(&mut Self, &Call) -> Outcome<bool>) -> Outcome<bool> {
        Ok(call.until(limit, POLL, || Ok(done(self, call)?.then_some(())))?.is_some())
    }

    /// Taps a field unless it has the focus, and answers what has it then, or `None` when no field took it within `limit`. The
    /// app may move the focus on before the first look after the tap, so a secret is refused when that finds it elsewhere.
    fn take_focus(&mut self, touch: &Touch<'_>, limit: Duration, call: &Call, tap: impl FnOnce(&mut Self) -> Outcome<()>) -> Outcome<Option<Focused>> {
        let earlier = focused(touch.before);
        let was = Target::of_focused(touch.before);
        if let Some(field) = earlier.filter(|field| touch.is_on(field)) {
            return Ok(Some(Focused { field: Some(field.clone()), target: was, newly: false }));
        }
        let keyboard_was = self.shows_keyboard(touch.before);
        tap(self)?;
        // A tap on a field's label may focus a field that is beside the point.
        let is_new = |field: &Element| {
            earlier.is_none_or(|earlier| (&field.identifier, &field.label, field.frame) != (&earlier.identifier, &earlier.label, earlier.frame))
        };
        let (mut field, mut target, mut keyboard_is) = (None, Target::Hidden, false);
        self.until(limit, call, |state, call| {
            let elements = state.shown(call)?;
            keyboard_is = state.shows_keyboard(&elements);
            let Some(now) = focused(&elements).filter(|field| touch.is_on(field) || is_new(field)) else { return Ok(false) };
            let has_it = Target::of_focused(&elements);
            if !touch.is_on(now) && was.has_focus(&elements) {
                // The field that had the focus before only moved (for example, a validation message shifted it).
                return Ok(false);
            }
            if touch.sensitive && !touch.is_for(&has_it) {
                return Err(lost_focus(call));
            }
            (field, target) = (Some(now.clone()), has_it);
            Ok(true)
        })?;
        let took = field.is_some() || (!touch.sensitive && keyboard_is && !keyboard_was);
        Ok(took.then_some(Focused { field, target, newly: true }))
    }

    /// Refuses to type when nothing would take the keys. A field that hides from accessibility shows by its keyboard alone. An
    /// app that redraws may have no focus for a moment.
    fn need_focus(&mut self, call: &Call) -> Outcome<()> {
        let takes_keys = self.until(Duration::from_millis(300), call, |state, call| {
            let elements = state.shown(call)?;
            Ok(focused(&elements).is_some() || state.shows_keyboard(&elements))
        })?;
        if takes_keys {
            return Ok(());
        }
        Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no field has the focus", call.label()))
            .with_hint("tap the field first, or fill it"))
    }

    /// Refuses to go on once the focus is not in the target. An app that redraws may have none for a moment.
    fn confirm(&mut self, target: &Target, call: &Call) -> Outcome<()> {
        let mut holds = false;
        self.until(Duration::from_millis(300), call, |state, call| {
            let elements = state.shown(call)?;
            holds = target.has_focus(&elements);
            Ok(holds || focused(&elements).is_some())
        })?;
        if holds { Ok(()) } else { Err(lost_focus(call)) }
    }

    /// Runs `work` with a hardware keyboard attached. That takes up to a second, in which the app may move the focus, so the
    /// target has to have it still.
    fn switched<T>(&mut self, target: Option<&Target>, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        self.with_hardware_keyboard(call, |state| {
            target.map_or(Ok(()), |target| state.confirm(target, call))?;
            work(state)
        })
    }

    /// Runs `work`, whose keys need Shift if `shifts` says so, with what the system takes for Shift to count.
    fn with_shift<T>(&mut self, shifts: bool, target: Option<&Target>, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        if !shifts || !self.drops_shift() {
            return work(self);
        }
        self.switched(target, call, |state| {
            let done = work(state)?;
            call.wait(READ)?;
            Ok(done)
        })
    }

    /// Replaces what the field holds, which has the focus.
    fn fill_field(&mut self, text: &str, params: &FillParams, on: &Focused, call: &Call) -> Outcome<()> {
        let (field, target) = (on.field.as_ref(), &on.target);
        // A field that is not known to be empty gets all it holds selected, which takes Shift too.
        // One that shows the words of its placeholder may hold them. That is seen once text is typed after them, and is taken for
        // text here only where nothing would show it.
        let hides_it = |field: &Element| field.is_secure() || text.is_empty() || needs_paste(text, params.sensitive, params.key_delay_ms);
        let mut filled = field.is_none_or(|field| field.is_filled() || (field.may_be_filled() && hides_it(field)));
        if filled && self.drops_shift() && !needs_shift(text) && field.is_some_and(Element::has_one_line) {
            filled = !self.empties(target, call)?;
        }
        self.with_shift(needs_shift(text) || filled, Some(target), call, |state| state.fill_focused(text, params, on, filled, call))
    }

    /// Deletes what a field with a single line holds, and answers whether it is empty then. An app may keep its text.
    fn empties(&mut self, target: &Target, call: &Call) -> Outcome<bool> {
        self.delete_line(call)?;
        self.until(Duration::from_millis(200), call, |state, call| {
            let Target::Named(named) = target else { return Ok(false) };
            named.find(&state.shown(call)?).map(|field| !field.is_filled()).ok_or_else(|| lost_focus(call))
        })
    }

    /// `filled` tells whether the field still holds what it did when it got the focus.
    fn fill_focused(&mut self, text: &str, params: &FillParams, on: &Focused, filled: bool, call: &Call) -> Outcome<()> {
        let (field, target) = (on.field.as_ref(), &on.target);
        let pastes = needs_paste(text, params.sensitive, params.key_delay_ms);
        if filled {
            self.select_all(call)?;
            if text.is_empty() || pastes || field.is_none_or(Element::is_secure) {
                self.clear(target, call)?;
            }
        }
        if pastes {
            return self.paste(text, Some(target), call);
        }
        let pace = Duration::from_millis(params.key_delay_ms.unwrap_or(0).into());
        // While the keyboard slides in, the app is busy, and one that sets the field's text on each key, as React Native
        // does, can lose some.
        let busy_until = Instant::now() + if on.newly { Duration::from_millis(600) } else { Duration::ZERO };
        let mut may_leave = self.enter(text, target, params.sensitive, busy_until, pace, call)?;
        let Target::Named(named) = target else { return Ok(()) };
        if text.is_empty() {
            return Ok(());
        }
        let before = field.map(|field| field.value.as_str()).unwrap_or_default();
        let mut old = before.to_owned();
        let mut unsure = None;
        let mut slowly = false;
        loop {
            let typed = self.wait_for_text(text, before, &old, named, call)?;
            let surely = matches!(typed, Typed::Unsure(_) | Typed::Old);
            match typed {
                Typed::Whole => return Ok(()),
                Typed::Left if may_leave => return Ok(()),
                Typed::Left => return Err(lost_focus(call)),
                // The app shows the same again, though Shift surely counted and the field was emptied, so that is the form it
                // gives the text.
                Typed::Unsure(now) if unsure.as_ref() == Some(&now) => return Ok(()),
                Typed::Unsure(now) if unsure.is_none() => unsure = Some(now),
                Typed::Old if !slowly => unsure = Some(before.trim_end_matches('\n').to_owned()),
                Typed::Old => return Err(refused(call.label())),
                Typed::Start(rest) => {
                    let mut rest = rest.chars();
                    match self.takes_more(rest.by_ref().take(1), named, pace, call)? {
                        More::Full => return Ok(()),
                        More::Left if named.name.secure || (params.sensitive && !rest.as_str().is_empty()) => return Err(lost_focus(call)),
                        More::Left => return Ok(()),
                        More::Taken => {}
                    }
                    // It had room for more, so it lost keys. A password does not tell which.
                    if !named.name.secure {
                        if params.sensitive {
                            self.enter_guarded(rest, named, pace.max(SLOW_PACE), call)?;
                        } else {
                            self.type_keys(rest, pace.max(SLOW_PACE), call)?;
                        }
                        match self.wait_for_text(text, "", "", named, call)? {
                            Typed::Whole | Typed::Left => return Ok(()),
                            Typed::Unsure(now) if !slowly => unsure = Some(now),
                            _ => return Err(incomplete(call.label())),
                        }
                    } else if slowly {
                        return Err(incomplete(call.label()));
                    }
                }
                Typed::Garbled | Typed::Nothing | Typed::Unsure(_) if slowly => return Err(incomplete(call.label())),
                Typed::Garbled | Typed::Nothing | Typed::Unsure(_) => {}
            }
            slowly = true;
            let again = |state: &mut Self| {
                state.select_all(call)?;
                let left = state.empty(named, call)?;
                Ok((left, state.enter(text, target, params.sensitive, Instant::now(), pace.max(SLOW_PACE), call)?))
            };
            (old, may_leave) = if surely {
                self.switched(Some(target), call, |state| {
                    let done = again(state)?;
                    call.wait(READ)?;
                    Ok(done)
                })?
            } else {
                self.with_shift(true, Some(target), call, again)?
            };
        }
    }

    /// Types the text, and answers whether the app may take the focus away once it has it, as one does that sends off a code
    /// after its last digit. A password field may only after it was seen to hold all the text but the last key: when the
    /// focus left earlier, the rest went elsewhere.
    fn enter(&mut self, text: &str, target: &Target, sensitive: bool, busy_until: Instant, pace: Duration, call: &Call) -> Outcome<bool> {
        match target {
            Target::Named(named) if named.name.secure => return self.enter_secret(text, named, pace, call),
            Target::Named(named) if sensitive => return self.enter_guarded(text.chars(), named, pace, call).map(|()| true),
            _ => {}
        }
        let mut keys = text.chars().peekable();
        while keys.peek().is_some() && Instant::now() < busy_until {
            self.type_keys(keys.by_ref().take(4), pace.max(BUSY_PACE), call)?;
        }
        self.type_keys(keys, pace, call)?;
        Ok(true)
    }

    /// Types a password, each key only once the field has the focus and shows the one before, so none reaches a field that the
    /// app moved on to. Stops at a key that does not show, since the field is full or the app lost it, and leaves it to the
    /// caller to tell.
    fn enter_secret(&mut self, text: &str, named: &Naming, pace: Duration, call: &Call) -> Outcome<bool> {
        for (typed, key) in text.chars().enumerate() {
            if !self.shows(named, call, |value| value.chars().count() >= typed)? {
                return Ok(false);
            }
            self.type_keys(std::iter::once(key), pace, call)?;
        }
        Ok(true)
    }

    /// Types a sensitive text into a field that shows it, each key only once the field has the focus and reacted to the one
    /// before. The app may give the text another form, or drop a key, so one that shows no change does not end it.
    fn enter_guarded(&mut self, keys: impl Iterator<Item = char>, named: &Naming, pace: Duration, call: &Call) -> Outcome<()> {
        let mut last: Option<String> = None;
        for key in keys {
            let mut now = String::new();
            self.shows(named, call, |value| {
                value.clone_into(&mut now);
                last.as_deref() != Some(value)
            })?;
            self.type_keys(std::iter::once(key), pace, call)?;
            last = Some(now);
        }
        Ok(())
    }

    /// Whether the field, which must still have the focus, comes to hold what `fits`. An app that redraws may have no focus for
    /// a moment.
    fn shows(&mut self, named: &Naming, call: &Call, mut fits: impl FnMut(&str) -> bool) -> Outcome<bool> {
        const SHOWS: Duration = Duration::from_millis(300);
        const GAP: Duration = Duration::from_millis(8);
        let mut has_focus = true;
        let shows = call.until(SHOWS, GAP, || {
            let elements = self.shown(call)?;
            let field = named.find(&elements);
            has_focus = field.is_some();
            if field.is_none() && focused(&elements).is_some() {
                return Err(lost_focus(call));
            }
            // Dots may be the placeholder or a password, whose length is checked once it is typed.
            let held = |field: &Element| if field.is_secure() && field.may_be_filled() { field.value.clone() } else { held_by(field).to_owned() };
            Ok(field.is_some_and(|field| fits(&held(field))).then_some(()))
        })?;
        if has_focus { Ok(shows.is_some()) } else { Err(lost_focus(call)) }
    }

    /// Types one more character, and answers whether the field took it. One that is full does not.
    fn takes_more(&mut self, next: impl Iterator<Item = char>, field: &Naming, pace: Duration, call: &Call) -> Outcome<More> {
        const FULL: Duration = Duration::from_millis(600);
        let value = |state: &mut Self, call: &Call| Ok(field.find(&state.shown(call)?).map(|field| field.value.clone()));
        let before = value(self, call)?;
        if before.is_none() {
            return Ok(More::Left);
        }
        self.type_keys(next, pace, call)?;
        let mut now = None;
        let changed = self.until(FULL, call, |state, call| {
            now = value(state, call)?;
            Ok(now != before)
        })?;
        Ok(match now {
            None => More::Left,
            Some(_) if changed => More::Taken,
            Some(_) => More::Full,
        })
    }

    /// Deletes what is selected, and waits until the field is empty.
    fn clear(&mut self, target: &Target, call: &Call) -> Outcome<()> {
        self.backspace(call)?;
        let empty = self.until(Duration::from_secs(1), call, |state, call| {
            let elements = state.shown(call)?;
            match target {
                Target::Named(named) => named.find(&elements).map(|field| !field.is_filled()).ok_or_else(|| lost_focus(call)),
                Target::Hidden if focused(&elements).is_some() => Err(lost_focus(call)),
                Target::Hidden => Ok(true),
            }
        })?;
        if empty { Ok(()) } else { Err(DriverFailure::engine("the field did not clear")) }
    }

    /// Deletes what is selected in a field that is typed into again, and answers what it shows then: nothing, or something
    /// else than it did, as a field for an amount may. One that shows the same refuses every change.
    fn empty(&mut self, named: &Naming, call: &Call) -> Outcome<String> {
        let value = |state: &mut Self, call: &Call| {
            let elements = state.shown(call)?;
            named.find(&elements).map(|field| held_by(field).to_owned()).ok_or_else(|| lost_focus(call))
        };
        let before = value(self, call)?;
        self.backspace(call)?;
        let (mut now, mut since) = (before.clone(), None);
        let emptied = self.until(Duration::from_secs(1), call, |state, call| {
            now = value(state, call)?;
            since = if now.is_empty() { since.or_else(|| Some(Instant::now())) } else { None };
            Ok(since.is_some_and(|since| since.elapsed() >= STAYS_EMPTY))
        })?;
        let changed = !named.name.secure && now != before;
        if emptied || changed { Ok(now) } else { Err(refused(call.label())) }
    }

    /// Waits until the field holds what was typed, or no longer changes.
    fn wait_for_text(&mut self, text: &str, before: &str, old: &str, named: &Naming, call: &Call) -> Outcome<Typed> {
        const UNCHANGED: Duration = Duration::from_millis(300);
        const EMPTY: Duration = Duration::from_millis(1000);
        let mut last: Option<(String, Instant)> = None;
        let mut typed = Typed::Garbled;
        self.until(Duration::from_secs(5), call, |state, call| {
            let elements = state.shown(call)?;
            let Some(field) = named.find(&elements) else {
                typed = Typed::Left;
                return Ok(true);
            };
            typed = compare(text, before, old, field);
            let since = match &last {
                Some((value, since)) if *value == field.value => *since,
                _ => Instant::now(),
            };
            last = Some((field.value.clone(), since));
            let looks_empty = typed == Typed::Nothing || (typed == Typed::Old && !field.is_filled());
            Ok(typed == Typed::Whole || since.elapsed() >= if looks_empty { EMPTY } else { UNCHANGED })
        })?;
        if typed == Typed::Nothing { Err(DriverFailure::engine("the field did not take the text")) } else { Ok(typed) }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tree::kind;
    use super::*;
    use crate::call::CancelToken;

    const EDITING: u64 = 1 << 21;

    #[test]
    fn a_secret_never_goes_through_the_clipboard() {
        let long = "a".repeat(PASTE_FROM);
        for (text, sensitive, pastes) in [("abc", false, false), ("zażółć", false, true), (&long, false, true), (&long, true, false)] {
            assert_eq!(needs_paste(text, sensitive, None), pastes, "{} characters", text.len());
        }
        // One key at a time was asked for.
        assert!(!needs_paste(&long, false, Some(20)));
        let refused = check_typeable("hasło-ż", true).expect_err("it has characters no key types");
        assert_eq!(refused.code, DriverErrorCode::UnsupportedCapability);
        assert!(!refused.message.contains("has\u{142}o"));
        assert!(check_typeable("hasło-ż", false).is_ok());
        assert_eq!(["jane.doe/1", "Jane", "a@b", "zażółć"].map(needs_shift), [false, true, true, false]);
    }

    #[test]
    fn a_field_is_told_from_the_one_the_app_moves_on_to() {
        let screen = |focused: usize, top: f64| -> Vec<Element> {
            let digit = |at: usize| Element {
                kind: kind::TEXT_FIELD,
                traits: if at == focused { EDITING } else { 0 },
                frame: Rect { x: 60.0 * at as f64, y: top, width: 50.0, height: 50.0 },
                value: (at + 1).to_string(),
                ..Default::default()
            };
            (0..3).map(digit).collect()
        };
        let named = Naming::of_focused(&screen(1, 400.0)).expect("a field has the focus");
        assert_eq!(named.find(&screen(1, 200.0)).map(|field| field.value.as_str()), Some("2"), "the keyboard moved it up");
        assert_eq!((named.find(&screen(2, 200.0)), named.find(&screen(9, 200.0))), (None, None));
    }

    #[test]
    fn a_field_whose_label_takes_its_placeholder_is_the_same_one_only_while_nothing_else_changed() {
        let field = |label: &str, value: &str| Element {
            kind: kind::TEXT_VIEW,
            traits: EDITING,
            label: label.into(),
            value: value.into(),
            address: "0x1".into(),
            ..Default::default()
        };
        let named = |field: &Element| Naming::of_focused(std::slice::from_ref(field)).expect("it has the focus");
        let is_same = |before: &Element, now: &Element| named(before).find(std::slice::from_ref(now)).is_some();
        let (filled, empty) = (field("Bio", "Hi"), field("Bio About you", ""));
        assert!(is_same(&filled, &empty) && is_same(&empty, &filled));
        assert!(is_same(&field("", "Hi"), &field("About you", "")), "it has no label of its own");
        let secure = |element: &Element| Element { traits: element.traits | 1 << 24, ..element.clone() };
        assert!(!is_same(&secure(&filled), &empty) && !is_same(&filled, &secure(&empty)), "it hides its text no longer, or does now");
        assert!(!is_same(&filled, &field("Biography", "")) && !is_same(&filled, &field("Bio About you", "Hi")), "a view that shows another field now");
        assert!(!is_same(&filled, &Element { address: "0x2".into(), ..empty.clone() }), "another field");
        // Without an address the identifier tells, unless another field has the same.
        let by = |identifier: &str, element: &Element| Element { address: String::new(), identifier: identifier.into(), ..element.clone() };
        assert!(is_same(&by("bio", &filled), &by("bio", &empty)));
        assert!(!is_same(&by("", &filled), &by("", &empty)));
        assert!(named(&by("bio", &filled)).find(&[by("bio", &empty), Element { traits: 0, ..by("bio", &filled) }]).is_none());
    }

    #[test]
    fn only_text_that_lost_characters_is_typed_again() {
        let field = |kind, value: &str| Element { kind, value: value.into(), placeholder: "Name".into(), ..Default::default() };
        let read = |text: &str, value: &str| compare(text, "", "", &field(kind::TEXT_FIELD, value));
        assert_eq!(read("q -- 42", "q -- 42"), Typed::Whole);
        assert_eq!(read("q -- 42", "q -- 2"), Typed::Garbled);
        assert_eq!(read("q -- 42", "q --42 "), Typed::Garbled);
        assert_eq!((read("q", ""), read("q", "Name")), (Typed::Nothing, Typed::Nothing));
        // What the app formats or changes, and what it sent off.
        assert_eq!(read("5551234", "555-1234"), Typed::Whole);
        assert_eq!(read("ab1", "AB1"), Typed::Whole);
        assert_eq!(read("hello\n", ""), Typed::Whole);
        assert_eq!(read("Ada", "ada"), Typed::Unsure("ada".into()));
        // A field that is full, unless keys are still on their way.
        assert_eq!(read("123456", "1234"), Typed::Start("56".into()));
        let secret = |value: &str| compare("1234", "", "", &field(kind::SECURE_TEXT_FIELD, value));
        assert_eq!((secret("••••"), secret("•••"), secret("")), (Typed::Whole, Typed::Start("4".into()), Typed::Nothing));
    }

    #[test]
    fn an_unchanged_field_took_the_paste_only_where_its_placeholder_is_the_same_words() {
        let field =
            |value: &str, placeholder: &str| Element { kind: kind::TEXT_FIELD, value: value.into(), placeholder: placeholder.into(), ..Default::default() };
        let took = |before: &Element, now: &Element, is_read| took_paste(Some(before), Some(now), "żółć", is_read);
        assert!(took(&field("Name", "Name"), &field("żółć", "Name"), false));
        let (hint, held) = (field("żółć", "żółć"), field("żółć", "Name"));
        assert_eq!((took(&hint, &hint, false), took(&hint, &hint, true)), (false, true));
        assert!(!took(&held, &held, true), "it held the text before, and refused the paste");
        assert_eq!([false, true].map(|is_read| took_paste(None, None, "żółć", is_read)), [false, true]);
    }

    /// A form whose first field has the focus and is filled. A second, plain field is below it.
    struct Form {
        secure: bool,
        values: [String; 2],
        focus: usize,
        selected: bool,
        drops_shift: bool,
        switches: usize,
        keys: usize,
        /// What the first field shows once it was to change from one text to another.
        shows: fn(&str, &str) -> String,
        /// What the app does on its own when the hardware keyboard is attached for that many times.
        on_switch: fn(&mut Self, usize),
        /// The length at which the first field hands the focus on.
        full: usize,
        /// The text the first field gets back after one look at it.
        put_back: Option<String>,
        /// Which of all the keys gets lost.
        loses: Option<usize>,
        /// What the first field adds to its label while it is empty.
        hint: &'static str,
        /// What the first field shows as its value while it is empty.
        placeholder: &'static str,
        /// Vertical offset applied to all fields, simulating a banner pushing the form down.
        shift: f64,
        keyboard: bool,
    }

    impl Form {
        fn holding(value: &str) -> Self {
            Self {
                secure: false,
                values: [value.into(), String::new()],
                focus: 0,
                selected: false,
                drops_shift: true,
                switches: 0,
                keys: 0,
                shows: |_, next| next.into(),
                on_switch: |_, _| {},
                full: usize::MAX,
                put_back: None,
                loses: None,
                hint: "",
                placeholder: "",
                shift: 0.0,
                keyboard: true,
            }
        }

        fn elements(&self) -> Vec<Element> {
            let field = |at: usize| {
                let secure = at == 0 && self.secure;
                Element {
                    kind: if secure { kind::SECURE_TEXT_FIELD } else { kind::TEXT_FIELD },
                    traits: if at == self.focus { EDITING } else { 0 },
                    identifier: at.to_string(),
                    label: if at == 0 && self.values[0].is_empty() { self.hint.into() } else { String::new() },
                    address: format!("0x{at}"),
                    frame: Rect { x: 0.0, y: 100.0 * at as f64 + self.shift, width: 200.0, height: 50.0 },
                    placeholder: if at == 0 { self.placeholder.into() } else { String::new() },
                    value: if at == 0 && self.values[0].is_empty() {
                        self.placeholder.into()
                    } else if secure {
                        "•".repeat(self.values[at].chars().count())
                    } else {
                        self.values[at].clone()
                    },
                    ..Default::default()
                }
            };
            vec![field(0), field(1)]
        }

        fn change(&mut self, edit: impl FnOnce(&mut String)) {
            let now = self.values[self.focus].clone();
            let mut next = if std::mem::take(&mut self.selected) { String::new() } else { now.clone() };
            edit(&mut next);
            self.values[self.focus] = if self.focus == 0 { (self.shows)(&now, &next) } else { next };
            if self.focus == 0 && self.values[0].chars().count() >= self.full {
                self.focus = 1;
            }
        }

        fn fill(&mut self, text: &str) -> Outcome<()> {
            let call = Call::new("fill", Duration::from_secs(60), CancelToken::default());
            let params = FillParams { point: Point { x: 0.0, y: 0.0 }, target: None, text: text.into(), sensitive: self.secure, key_delay_ms: None };
            let elements = self.elements();
            let on = Focused { field: focused(&elements).cloned(), target: Target::of_focused(&elements), newly: false };
            self.fill_field(text, &params, &on, &call)
        }

        /// Fills the first field after a tap on it, which moves the focus as `tap` does.
        fn tap_and_fill(&mut self, text: &str, sensitive: bool, tap: fn(&mut Self)) -> Outcome<()> {
            let call = Call::new("fill", Duration::from_secs(60), CancelToken::default());
            let (before, at) = (self.elements(), Point { x: 100.0, y: 25.0 });
            let params = FillParams { point: at, target: None, text: text.into(), sensitive, key_delay_ms: None };
            let touch = Touch { before: &before, at, sensitive };
            let taps = |form: &mut Self| {
                tap(form);
                Ok(())
            };
            match self.take_focus(&touch, Duration::ZERO, &call, taps)? {
                Some(focused) => self.fill_field(text, &params, &focused, &call),
                None => Err(DriverFailure::engine("no field took the focus")),
            }
        }
    }

    impl Keyboard for Form {
        fn shown(&mut self, _call: &Call) -> Outcome<Vec<Element>> {
            let elements = self.elements();
            if self.values[0].is_empty()
                && let Some(value) = &self.put_back
            {
                self.values[0].clone_from(value);
            }
            Ok(elements)
        }

        fn shows_keyboard(&self, _shown: &[Element]) -> bool {
            self.keyboard
        }

        fn select_all(&mut self, _call: &Call) -> Outcome<()> {
            self.selected = true;
            Ok(())
        }

        fn delete_line(&mut self, _call: &Call) -> Outcome<()> {
            self.change(String::clear);
            Ok(())
        }

        fn backspace(&mut self, _call: &Call) -> Outcome<()> {
            let selected = self.selected;
            self.change(|value| {
                if !selected {
                    value.pop();
                }
            });
            Ok(())
        }

        fn type_keys(&mut self, text: impl Iterator<Item = char>, _pace: Duration, _call: &Call) -> Outcome<()> {
            for char in text {
                if self.loses != Some(self.keys) {
                    self.change(|value| value.push(char));
                }
                self.keys += 1;
            }
            Ok(())
        }

        fn paste(&mut self, _text: &str, _target: Option<&Target>, _call: &Call) -> Outcome<()> {
            Err(DriverFailure::unsupported("no clipboard"))
        }

        fn drops_shift(&self) -> bool {
            self.drops_shift
        }

        fn with_hardware_keyboard<T>(&mut self, _call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
            self.switches += 1;
            (self.on_switch)(self, self.switches);
            let before = std::mem::replace(&mut self.drops_shift, false);
            let done = work(self);
            self.drops_shift = before;
            done
        }
    }

    #[test]
    fn keys_need_a_field_with_the_focus_or_a_keyboard_for_one_that_hides() {
        let call = Call::new("type", Duration::from_secs(60), CancelToken::default());
        for (focus, keyboard, takes_keys) in [(9, false, false), (0, false, true), (9, true, true)] {
            let mut form = Form { focus, keyboard, ..Form::holding("") };
            let code = form.need_focus(&call).err().map(|failure| failure.code);
            assert_eq!(code, (!takes_keys).then_some(DriverErrorCode::ElementNotActionable), "focus {focus}, keyboard {keyboard}");
        }
    }

    #[test]
    fn a_form_that_changes_while_the_keyboard_is_attached_gets_no_key() {
        let moves: fn(&mut Form, usize) = |form, _| form.focus = 1;
        let blurs: fn(&mut Form, usize) = |form, _| form.focus = 9;
        let reveals: fn(&mut Form, usize) = |form, _| form.secure = false;
        for on_switch in [moves, blurs, reveals] {
            let mut form = Form { secure: true, on_switch, ..Form::holding("old") };
            let failure = form.fill("Secret1!").expect_err("the password has no field to go to");
            assert_eq!((failure.code, form.switches, form.keys), (DriverErrorCode::ElementNotActionable, 1, 0));
            assert_eq!((form.values, form.selected), (["old".to_owned(), String::new()], false));
            assert!(!failure.message.contains("Secret1!"));
        }
    }

    #[test]
    fn a_password_whose_focus_moved_on_before_the_first_look_goes_nowhere() {
        let moves_on: fn(&mut Form) = |form| form.focus = 1;
        let reveals: fn(&mut Form) = |form| (form.focus, form.secure) = (0, false);
        for tap in [moves_on, reveals] {
            let mut form = Form { secure: true, focus: 9, ..Form::holding("") };
            let failure = form.tap_and_fill("secret12", true, tap).expect_err("the field it was for has no focus");
            assert_eq!((failure.code, form.keys, form.values), (DriverErrorCode::ElementNotActionable, 0, [String::new(), String::new()]));
        }
        // Either field may get a secret when it is the one that was tapped.
        for secure in [true, false] {
            let mut form = Form { secure, focus: 1, ..Form::holding("") };
            form.tap_and_fill("secret12", true, |form| form.focus = 0).expect("the tapped field has the focus");
            assert_eq!(form.values, ["secret12".to_owned(), String::new()]);
        }
    }

    #[test]
    fn a_react_native_field_with_several_lines_is_cleared_and_filled_and_its_secret_goes_to_no_other() {
        let of = |value: &str| Form { hint: "Tell us a bit about yourself", focus: 1, ..Form::holding(value) };
        let taps: fn(&mut Form) = |form| form.focus = 0;
        for sensitive in [false, true] {
            for (old, text) in [("One cool hacker", ""), ("", "secret"), ("old", "secret")] {
                let mut form = of(old);
                form.tap_and_fill(text, sensitive, taps).unwrap_or_else(|failure| panic!("{text} over {old}: {}", failure.message));
                assert_eq!(form.values, [text.to_owned(), String::new()]);
            }
        }
        let mut form = Form { full: 4, ..of("") };
        let failure = form.tap_and_fill("secret12", true, taps).expect_err("the app moved on after four keys");
        assert_eq!((failure.code, form.values), (DriverErrorCode::ElementNotActionable, ["secr".to_owned(), String::new()]));
    }

    #[test]
    fn text_that_is_the_same_as_the_placeholder_is_replaced_too() {
        for drops_shift in [true, false] {
            for text in ["ada", "Ada", "Name", ""] {
                let mut form = Form { placeholder: "Name", drops_shift, ..Form::holding("Name") };
                form.fill(text).unwrap_or_else(|failure| panic!("{text}: {}", failure.message));
                assert_eq!(form.values[0], text);
            }
            let mut form = Form { secure: true, placeholder: "•••", drops_shift, ..Form::holding("abc") };
            form.fill("secret12").expect("dots are no sign of an empty field");
            assert_eq!(form.values[0], "secret12");
        }
        // An empty field gets the text alone, whatever it looks like.
        for text in ["ada", "tame"] {
            let mut form = Form { placeholder: "tame", ..Form::holding("") };
            form.fill(text).expect("it is empty");
            assert_eq!((form.values[0].as_str(), form.keys, form.switches), (text, text.len(), 0));
        }
    }

    #[test]
    fn a_retry_goes_to_the_same_field_or_nowhere() {
        // The text needs no Shift, so the keyboard is attached only once a key was lost.
        let mut form = Form { loses: Some(1), on_switch: |form, _| form.focus = 1, ..Form::holding("") };
        let failure = form.fill("tester").expect_err("the field has no focus");
        assert_eq!((failure.code, form.values), (DriverErrorCode::ElementNotActionable, ["tster".to_owned(), String::new()]));
        let mut form = Form { loses: Some(1), ..Form::holding("") };
        form.fill("tester").expect("it is typed again");
        assert_eq!(form.values[0], "tester");
    }

    #[test]
    fn a_lost_only_space_is_typed_again_and_a_sign_the_field_drops_is_no_failure() {
        // The last case loses the last key, and the end typed after it leaves the space out.
        for (text, lost) in [("john smith", 4), ("hello.", 5), ("john smith", 9)] {
            let mut form = Form { loses: Some(lost), ..Form::holding("") };
            form.fill(text).expect("it is typed again");
            assert_eq!(form.values[0], text);
        }
        let digits: fn(&str, &str) -> String = |_, next| next.chars().filter(char::is_ascii_digit).collect();
        for lost in [None, Some(4)] {
            let mut form = Form { shows: digits, loses: lost, ..Form::holding("") };
            form.fill("12-34").expect("the field takes digits alone");
            assert_eq!(form.values[0], "1234");
        }
    }

    #[test]
    fn a_password_that_lost_its_field_on_the_way_is_no_success_unless_its_last_key_sent_it_off() {
        let mut form = Form { secure: true, full: 4, ..Form::holding("") };
        let failure = form.fill("secret12").expect_err("the rest went to the other field");
        assert_eq!((failure.code, form.values), (DriverErrorCode::ElementNotActionable, ["secr".to_owned(), String::new()]), "no key after that is typed");
        // It lost a key before the last one, so what was sent off is not the password.
        let mut form = Form { secure: true, full: 3, loses: Some(1), ..Form::holding("") };
        assert_eq!(form.fill("1234").expect_err("only 134 was sent off").code, DriverErrorCode::ElementNotActionable);
        let mut form = Form { secure: true, full: 4, ..Form::holding("") };
        form.fill("1234").expect("the last digit sends it off");
        assert_eq!(form.values, ["1234".to_owned(), String::new()]);
    }

    #[test]
    fn a_sensitive_text_in_a_plain_field_goes_to_no_other() {
        let taps: fn(&mut Form) = |form| form.focus = 0;
        let mut form = Form { focus: 1, full: 4, ..Form::holding("") };
        let failure = form.tap_and_fill("secret12", true, taps).expect_err("the app moved on after four keys");
        assert_eq!((failure.code, form.values), (DriverErrorCode::ElementNotActionable, ["secr".to_owned(), String::new()]));
        let mut form = Form { focus: 1, full: 4, ..Form::holding("") };
        form.tap_and_fill("1234", true, taps).expect("the last digit sends it off");
        assert_eq!(form.values, ["1234".to_owned(), String::new()]);
        // The retry and the end of a text are typed the same way.
        for lost in [1, 5] {
            let mut form = Form { focus: 1, loses: Some(lost), ..Form::holding("") };
            form.tap_and_fill("secret", true, taps).expect("what was lost is typed again");
            assert_eq!(form.values, ["secret".to_owned(), String::new()]);
        }
    }

    #[test]
    fn the_keyboard_is_attached_only_for_shift_or_for_text_that_stays() {
        let deletes: fn(&str, &str) -> String = |_, next| next.into();
        // An amount that is never empty.
        let amount: fn(&str, &str) -> String = |_, next| if next.is_empty() { "0".into() } else { next.into() };
        for (shows, text, switches) in [(deletes, "ada", 0), (deletes, "", 0), (deletes, "Ada", 1), (amount, "12", 1)] {
            let mut form = Form { shows, ..Form::holding("old") };
            form.fill(text).unwrap_or_else(|failure| panic!("{text}: {}", failure.message));
            assert_eq!((form.values[0].as_str(), form.switches), (text, switches));
        }
    }

    #[test]
    fn a_field_that_keeps_its_old_text_is_a_failure() {
        let refuses: fn(&str, &str) -> String = |now, _| now.into();
        let restores: fn(&str, &str) -> String = |now, next| if next.is_empty() { String::new() } else { now.into() };
        for (shows, put_back) in [(refuses, None), (restores, Some("12".to_owned()))] {
            // What it holds is also the start of the second text, as in a field that is full.
            for text in ["21", "123"] {
                let mut form = Form { shows, put_back: put_back.clone(), ..Form::holding("12") };
                let failure = form.fill(text).expect_err("it still holds 12");
                assert_eq!((failure.code, form.values[0].as_str()), (DriverErrorCode::ElementNotActionable, "12"), "{text}");
            }
        }
    }

    #[test]
    fn a_field_that_shows_the_new_text_in_the_form_of_the_old_one_is_filled() {
        for (old, text, shown) in [("ADA", "ada", "ADA"), ("BOB", "ada", "ADA"), ("ADA", "Ada", "ADA")] {
            let mut form = Form { shows: |_, next| next.to_uppercase(), ..Form::holding(old) };
            form.fill(text).unwrap_or_else(|failure| panic!("{text} over {old}: {}", failure.message));
            assert_eq!(form.values[0], shown);
        }
    }

    #[test]
    fn a_previously_focused_field_that_only_moved_is_not_overwritten() {
        let mut form = Form::holding("keep");
        let call = Call::new("fill", Duration::from_secs(5), CancelToken::default());
        let before = form.shown(&call).unwrap();
        let touch = Touch { before: &before, at: Point { x: 100.0, y: 125.0 }, sensitive: false };
        let moved = form
            .take_focus(&touch, Duration::from_millis(40), &call, |form| {
                // Tapping field B leaves focus in field A, which shifts down when a banner appears above it.
                form.shift = 40.0;
                Ok(())
            })
            .unwrap();
        assert!(moved.is_none(), "shifting the previously focused field must not count as newly focused");
        assert_eq!(form.values, ["keep", ""]);
    }
}
