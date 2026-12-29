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

/// What became of a text whose field lost the focus.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Spread {
    /// The fields show all of it.
    Whole,
    /// Nothing says that it is not there: the app may have sent it off, or left the screen.
    Unknown,
    /// This is missing at its end, and the keys go to where it belongs.
    Lacks(String),
    /// The same, but the field with the focus shows this. That is its text, or its placeholder while it is empty.
    Unclear(String),
    Lost,
}

/// The first field, and those that come after it on the same line.
fn row<'a>(fields: &'a [&'a Element]) -> impl Iterator<Item = &'a Element> {
    let frame = fields.first().map_or_else(Rect::default, |first| first.frame);
    fields.iter().copied().take_while(move |field| (field.frame.center().y - frame.center().y).abs() < frame.height / 2.0)
}

/// Whether another field is beside the first one, so that a code may be spread over them.
fn has_next(fields: &[&Element]) -> bool {
    row(fields).any(|field| !field.frame.is_empty() && !field.frame.overlaps(&fields[0].frame))
}

fn has_next_in_row(named: &Naming, elements: &[Element]) -> bool {
    let fields: Vec<&Element> = elements.iter().filter(|element| element.is_field()).collect();
    named.whereabouts(&fields).is_some_and(|first| has_next(&fields[first..]))
}

fn has_a_row(elements: &[Element]) -> bool {
    let fields: Vec<&Element> = elements.iter().filter(|element| element.is_field()).collect();
    (0..fields.len()).any(|first| has_next(&fields[first..]))
}

/// Whether the app took all that was typed of a code so far. A field that is empty did only if the focus left it.
fn took(typed: &str, named: &Naming, elements: &[Element]) -> bool {
    let waits = named.find(elements).is_some_and(|field| compare(typed, "", "", field) == Typed::Nothing);
    !waits && matches!(spread(typed, named, elements), Spread::Whole | Spread::Unknown)
}

/// What one of the fields of a code holds, where `rest` comes next. The focus leaves a box once it is filled, so one with a
/// placeholder of `0` holds a zero then.
fn held_in_row<'a>(field: &'a Element, rest: &str) -> &'a str {
    let holds_hint = !field.is_focused() && field.may_be_filled() && rest.starts_with(&field.value);
    if holds_hint { &field.value } else { held_by(field) }
}

/// What stands between the parts of a code. An app may leave it out.
const SEPARATORS: [char; 2] = ['-', ' '];

/// The rest of a text after what a box shows of it. A box may show its letters as capitals.
fn after_box<'a>(rest: &'a str, value: &str) -> Option<&'a str> {
    value.chars().try_fold(rest, |rest, shown| {
        let is_same = |typed: char| shown == typed || shown == typed.to_ascii_uppercase();
        rest.strip_prefix(is_same).or_else(|| rest.trim_start_matches(SEPARATORS).strip_prefix(is_same))
    })
}

/// The boxes of a code, which all have the size of the first field.
fn boxes<'a>(fields: &'a [&'a Element]) -> impl Iterator<Item = &'a Element> {
    let Rect { width, height, .. } = fields.first().map_or_else(Rect::default, |first| first.frame);
    row(fields).take_while(move |field| (field.frame.width - width).abs() < 1.0 && (field.frame.height - height).abs() < 1.0)
}

/// Whether a code goes on in a box beside the first field, which has the focus or holds some of the rest.
fn goes_on(fields: &[&Element], rest: &str) -> bool {
    let holds_some = |field: &Element| held_by(field).chars().next().is_some_and(|char| rest.contains(char));
    boxes(fields).skip(1).any(|field| field.is_focused() || holds_some(field))
}

/// Looks for the text in its field and those beside it, since a code may have a field for each digit.
fn spread(text: &str, named: &Naming, elements: &[Element]) -> Spread {
    let fields: Vec<&Element> = elements.iter().filter(|element| element.is_field()).collect();
    let Some(first) = named.whereabouts(&fields) else { return Spread::Unknown };
    // An app that sent the text off may have emptied all of them.
    let is_in_use = row(&fields[first..]).any(|field| field.is_focused() || field.is_filled());
    let value = if is_in_use { held_in_row(fields[first], text).trim_end_matches('\n') } else { "" };
    let mut count = fields.len();
    match kept(value, "", text) {
        _ if value.is_empty() => return Spread::Unknown,
        Kept::Whole => return Spread::Whole,
        Kept::Start(_) | Kept::Part => {}
        // A box with the letter of `A12` says nothing about the digits, but those after it do once the focus or a digit is there.
        Kept::Unsure if after_box(text, value).is_some_and(|rest| goes_on(&fields[first..], rest)) => count = boxes(&fields[first..]).count(),
        Kept::Unsure | Kept::Old => return Spread::Unknown,
    }
    let (mut rest, mut takes_keys, mut shows_rest) = (text, false, false);
    for field in row(&fields[first..]).take(count) {
        takes_keys = field.is_focused();
        let value = held_in_row(field, rest);
        if value.is_empty() {
            shows_rest = field.may_be_filled() && field.value == rest;
            break;
        }
        let Some(after) = after_box(rest, value) else { return Spread::Lost };
        rest = after;
        if rest.trim_start_matches(SEPARATORS).is_empty() {
            return Spread::Whole;
        }
        if takes_keys {
            break;
        }
    }
    match (takes_keys, shows_rest) {
        (true, true) => Spread::Unclear(rest.to_owned()),
        (true, false) => Spread::Lacks(rest.to_owned()),
        (false, _) => Spread::Lost,
    }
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

    /// The same control among fields, whatever it holds now.
    fn whereabouts(&self, fields: &[&Element]) -> Option<usize> {
        let by_address = || fields.iter().position(|field| field.address == self.address);
        let by_name = || fields.iter().enumerate().filter(|(_, field)| Name::of(field) == self.name).nth(self.position).map(|(at, _)| at);
        Some(&self.address).filter(|address| !address.is_empty()).and_then(|_| by_address()).or_else(by_name)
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
            // The screen of an app has at least the app. One with nothing is of another app.
            Self::Hidden => !elements.is_empty() && focused(elements).is_none(),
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
    fn type_key(&mut self, key: char, pace: Duration, call: &Call) -> Outcome<()>;
    /// Whether the app that gets filled is still in front. Always when none is.
    fn is_in_front(&mut self, call: &Call) -> Outcome<bool>;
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

    /// Keys go to whichever app is in front, so each that changes a text comes after this.
    fn need_front(&mut self, call: &Call) -> Outcome<()> {
        if self.is_in_front(call)? { Ok(()) } else { Err(lost_focus(call)) }
    }

    fn type_keys(&mut self, mut text: impl Iterator<Item = char>, pace: Duration, call: &Call) -> Outcome<()> {
        text.try_for_each(|key| {
            self.need_front(call)?;
            self.type_key(key, pace, call)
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
        self.need_front(call)?;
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
            self.need_front(call)?;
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
        let may_be_code = params.key_delay_ms.is_some() && !params.sensitive;
        let mut unsent = "";
        let mut may_leave = match target {
            // What it leaves out is missing in the field, which is looked at next.
            Target::Named(named) if may_be_code && !named.name.secure && has_next_in_row(named, &self.shown(call)?) => {
                unsent = self.enter_code(text, named, pace, call)?;
                true
            }
            _ => self.enter(text, target, params.sensitive, busy_until, pace, call)?,
        };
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
                Typed::Left if may_leave && params.sensitive => return Ok(()),
                Typed::Left if may_leave => return self.follow_all(text, unsent, named, pace, call),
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
                        More::Left if params.sensitive => return Ok(()),
                        More::Left => return self.follow_all(text, if unsent.is_empty() { "" } else { rest.as_str() }, named, pace, call),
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
                            Typed::Left if !params.sensitive => return self.follow_all(text, "", named, pace, call),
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
            (slowly, unsent) = (true, "");
            let again = |state: &mut Self| {
                state.need_front(call)?;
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

    /// Types a text that may have a field for each character, which moves the focus on in its own time. So each key waits until
    /// the one before shows. Stops after one that does not, and answers with the rest.
    fn enter_code<'a>(&mut self, text: &'a str, named: &Naming, pace: Duration, call: &Call) -> Outcome<&'a str> {
        const SHOWS: Duration = Duration::from_millis(300);
        for (at, key) in text.char_indices() {
            if at > 0 && !self.until(SHOWS, call, |state, call| Ok(took(&text[..at], named, &state.shown(call)?)))? {
                return Ok(&text[at..]);
            }
            self.type_keys(std::iter::once(key), pace, call)?;
        }
        Ok("")
    }

    /// Types what may be a code into whatever has the focus, and follows it over the fields that it may be spread over.
    /// The last tap may still move the focus into them for `moves`, and the field that had it before shows it until then.
    fn type_code(&mut self, text: &str, moves: Duration, pace: Duration, call: &Call) -> Outcome<()> {
        let mut elements = Vec::new();
        self.until(moves, call, |state, call| {
            elements = state.shown(call)?;
            Ok(!has_a_row(&elements) || Naming::of_focused(&elements).is_some_and(|named| has_next_in_row(&named, &elements)))
        })?;
        let is_empty = focused(&elements).is_some_and(|field| !field.is_filled() && !field.is_secure());
        let named = Naming::of_focused(&elements).filter(|named| is_empty && has_next_in_row(named, &elements));
        let Some(named) = named else { return self.type_keys(text.chars(), pace, call) };
        let rest = self.enter_code(text, &named, pace, call)?;
        match self.settled_text(text, "", "", &named, call)? {
            Typed::Left => {
                let unsent = self.follow(text, rest, &named, pace, call)?;
                self.type_keys(unsent.chars(), pace, call)
            }
            Typed::Start(rest) => self.type_keys(rest.chars(), pace, call),
            Typed::Whole => Ok(()),
            // The app may not take what was typed so far. Whoever types blindly looks at the field themselves.
            _ => self.type_keys(rest.chars(), pace, call),
        }
    }

    /// Makes sure of a text whose field lost the focus before it was seen to hold all of it. An app with a field for each digit
    /// loses the keys that come before its next field has the focus, so those are typed again, one at a time.
    ///
    /// `unsent` is the end of the text that was not typed so far. Answers with what is left of it once the fields are gone.
    fn follow(&mut self, text: &str, unsent: &str, named: &Naming, pace: Duration, call: &Call) -> Outcome<String> {
        const UNCHANGED: Duration = Duration::from_millis(300);
        let text = text.trim_end_matches('\n');
        let (mut found, mut refused, mut unsent) = (Spread::Lost, 0, unsent.to_owned());
        loop {
            let (earlier, mut since) = (found.clone(), Instant::now());
            self.until(Duration::from_secs(5), call, |state, call| {
                let now = spread(text, named, &state.shown(call)?);
                if now != found {
                    (found, since) = (now, Instant::now());
                }
                Ok(matches!(found, Spread::Whole | Spread::Unknown) || since.elapsed() >= UNCHANGED)
            })?;
            refused = if found == earlier { refused + 1 } else { 0 };
            match &found {
                Spread::Whole => return Ok(String::new()),
                Spread::Unknown => return Ok(unsent),
                Spread::Unclear(_) if unsent.is_empty() => return Ok(unsent),
                Spread::Lacks(rest) | Spread::Unclear(rest) if refused < 2 => {
                    self.type_keys(rest.chars().take(1), pace, call)?;
                    if rest.len() <= unsent.len() {
                        unsent = rest.chars().skip(1).collect();
                    }
                }
                _ => return Err(lost_focus(call)),
            }
        }
    }

    /// The same for a fill, which fails when a key was never typed.
    fn follow_all(&mut self, text: &str, unsent: &str, named: &Naming, pace: Duration, call: &Call) -> Outcome<()> {
        if self.follow(text, unsent, named, pace, call)?.is_empty() { Ok(()) } else { Err(incomplete(call.label())) }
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
        self.need_front(call)?;
        self.backspace(call)?;
        let empty = self.until(Duration::from_secs(1), call, |state, call| {
            let elements = state.shown(call)?;
            match target {
                Target::Named(named) => named.find(&elements).map(|field| !field.is_filled()).ok_or_else(|| lost_focus(call)),
                Target::Hidden if target.has_focus(&elements) => Ok(true),
                Target::Hidden => Err(lost_focus(call)),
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
        self.need_front(call)?;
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

    /// Like `settled_text`, for a field that has to show something.
    fn wait_for_text(&mut self, text: &str, before: &str, old: &str, named: &Naming, call: &Call) -> Outcome<Typed> {
        match self.settled_text(text, before, old, named, call)? {
            Typed::Nothing => Err(DriverFailure::engine("the field did not take the text")),
            typed => Ok(typed),
        }
    }

    /// Waits until the field holds what was typed, or no longer changes.
    fn settled_text(&mut self, text: &str, before: &str, old: &str, named: &Naming, call: &Call) -> Outcome<Typed> {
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
        Ok(typed)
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
        /// Whether the engine knows that the text is a secret.
        sensitive: bool,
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
        /// Where the focus goes after one look, as after a tap.
        moves_to: Option<usize>,
        /// Which of all the keys gets lost.
        loses: Option<usize>,
        /// What the first field adds to its label while it is empty.
        hint: &'static str,
        /// What the first field, and one beside it, shows as its value while it is empty.
        placeholder: &'static str,
        /// Vertical offset applied to all fields, simulating a banner pushing the form down.
        shift: f64,
        keyboard: bool,
        /// Whether another app is in front, so that nothing of this one shows.
        is_away: bool,
        /// The number of keys after which another app comes to the front.
        leaves_after: Option<usize>,
        /// Whether the second field is beside the first one, as one for the next digit of a code is.
        in_a_row: bool,
    }

    impl Form {
        fn holding(value: &str) -> Self {
            Self {
                secure: false,
                sensitive: false,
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
                moves_to: None,
                loses: None,
                hint: "",
                placeholder: "",
                shift: 0.0,
                keyboard: true,
                is_away: false,
                leaves_after: None,
                in_a_row: false,
            }
        }

        fn elements(&self) -> Vec<Element> {
            let field = |at: usize| {
                let secure = at == 0 && self.secure;
                let has_placeholder = at == 0 || self.in_a_row;
                let (x, y) = if self.in_a_row { (200.0 * at as f64, 0.0) } else { (0.0, 100.0 * at as f64) };
                Element {
                    kind: if secure { kind::SECURE_TEXT_FIELD } else { kind::TEXT_FIELD },
                    traits: if at == self.focus { EDITING } else { 0 },
                    identifier: at.to_string(),
                    label: if at == 0 && self.values[0].is_empty() { self.hint.into() } else { String::new() },
                    address: format!("0x{at}"),
                    frame: Rect { x, y: y + self.shift, width: 200.0, height: 50.0 },
                    placeholder: if has_placeholder { self.placeholder.into() } else { String::new() },
                    value: if has_placeholder && self.values[at].is_empty() {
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
            // The engine paces a code.
            let key_delay_ms = text.chars().all(|char| char.is_ascii_digit()).then_some(80);
            let params = FillParams { point: Point { x: 0.0, y: 0.0 }, target: None, text: text.into(), sensitive: self.sensitive, key_delay_ms };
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
            let elements = if self.is_away { Vec::new() } else { self.elements() };
            self.focus = self.moves_to.take().unwrap_or(self.focus);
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

        fn type_key(&mut self, key: char, _pace: Duration, _call: &Call) -> Outcome<()> {
            if self.loses != Some(self.keys) {
                self.change(|value| value.push(key));
            }
            self.keys += 1;
            self.is_away |= self.leaves_after == Some(self.keys);
            Ok(())
        }

        fn is_in_front(&mut self, _call: &Call) -> Outcome<bool> {
            Ok(!self.is_away)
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
            let mut form = Form { secure: true, sensitive: true, on_switch, ..Form::holding("old") };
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
            let mut form = Form { secure: true, sensitive: true, focus: 9, ..Form::holding("") };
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
            let mut form = Form { secure: true, sensitive: true, placeholder: "•••", drops_shift, ..Form::holding("abc") };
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
        let mut form = Form { secure: true, sensitive: true, full: 4, ..Form::holding("") };
        let failure = form.fill("secret12").expect_err("the rest went to the other field");
        assert_eq!((failure.code, form.values), (DriverErrorCode::ElementNotActionable, ["secr".to_owned(), String::new()]), "no key after that is typed");
        // It lost a key before the last one, so what was sent off is not the password.
        let mut form = Form { secure: true, sensitive: true, full: 3, loses: Some(1), ..Form::holding("") };
        assert_eq!(form.fill("1234").expect_err("only 134 was sent off").code, DriverErrorCode::ElementNotActionable);
        let mut form = Form { secure: true, sensitive: true, full: 4, ..Form::holding("") };
        form.fill("1234").expect("the last digit sends it off");
        assert_eq!(form.values, ["1234".to_owned(), String::new()]);
        // The engine took it for a code, as the field hid its text only later.
        let mut form = Form { secure: true, sensitive: false, in_a_row: true, full: 2, ..Form::holding("") };
        form.fill("1234").expect_err("the app moved on after two keys");
        assert_eq!(form.values, ["12".to_owned(), String::new()]);
    }

    #[test]
    fn a_box_that_holds_the_digit_of_its_placeholder_is_not_empty_once_the_focus_left_it() {
        let mut form = Form { in_a_row: true, placeholder: "0", ..Form::holding("") };
        let mut boxes = form.elements();
        boxes.push(Element { identifier: "2".into(), address: "0x2".into(), frame: Rect { x: 400.0, ..boxes[1].frame }, ..boxes[1].clone() });
        form.values[0] = "1".into();
        let named = Naming::of_focused(&boxes).unwrap();
        for (at, value) in ["1", "0", "0"].into_iter().enumerate() {
            boxes[at] = Element { value: value.into(), traits: if at == 2 { EDITING } else { 0 }, ..boxes[at].clone() };
        }
        assert_eq!(spread("10", &named, &boxes), Spread::Whole);
        assert_eq!(spread("1023", &named, &boxes), Spread::Lacks("23".into()));
        // The focus is still there, so the zero may be only the placeholder.
        (boxes[1].traits, boxes[2].traits) = (EDITING, 0);
        assert_eq!(spread("102", &named, &boxes), Spread::Lacks("02".into()));
        assert_eq!(spread("10", &named, &boxes), Spread::Unclear("0".into()));
        // So does the first one, unless the app emptied them all.
        for (at, value) in ["0", "1", "0"].into_iter().enumerate() {
            boxes[at] = Element { value: value.into(), traits: if at == 2 { EDITING } else { 0 }, ..boxes[at].clone() };
        }
        assert_eq!([spread("01", &named, &boxes), spread("0123", &named, &boxes)], [Spread::Whole, Spread::Lacks("23".into())]);
        (boxes[1].value, boxes[2].traits) = ("0".into(), 0);
        assert_eq!(spread("0123", &named, &boxes), Spread::Unknown);
        // The last box keeps the focus.
        let mut form = Form { full: 1, in_a_row: true, placeholder: "0", ..Form::holding("") };
        form.fill("10").expect("all keys were typed");
        assert_eq!(form.values, ["1".to_owned(), "0".to_owned()]);
    }

    #[test]
    fn keys_that_the_app_leaves_out_do_not_keep_the_rest_of_a_typed_text_back() {
        let call = Call::new("type", Duration::from_secs(60), CancelToken::default());
        let mut form = Form { in_a_row: true, loses: Some(0), ..Form::holding("") };
        form.type_code("a12", Duration::ZERO, Duration::ZERO, &call).expect("the field takes digits only");
        assert_eq!(form.values[0], "12");
    }

    #[test]
    fn a_text_that_its_field_did_not_take_in_full_before_it_lost_the_focus_goes_on_beside_it_or_fails() {
        for loses in [None, Some(1), Some(2)] {
            let mut form = Form { full: 1, in_a_row: true, loses, ..Form::holding("") };
            form.fill("567").unwrap_or_else(|failure| panic!("without key {loses:?}: {}", failure.message));
            assert_eq!(form.values, ["5".to_owned(), "67".to_owned()]);
        }
        let mut form = Form { full: 4, ..Form::holding("") };
        form.fill("1234").expect("the last digit sends it off");
        let call = Call::new("type", Duration::from_secs(60), CancelToken::default());
        let mut form = Form { full: 1, in_a_row: true, loses: Some(1), ..Form::holding("") };
        form.type_code("567", Duration::ZERO, Duration::ZERO, &call).expect("it goes to whatever has the focus");
        assert_eq!(form.values, ["5".to_owned(), "67".to_owned()]);
        // The tap before it moves the focus a moment later.
        let mut form = Form { focus: 9, moves_to: Some(0), full: 1, in_a_row: true, loses: Some(1), ..Form::holding("") };
        form.type_code("567", Duration::from_secs(5), Duration::ZERO, &call).expect("it waits for the focus");
        assert_eq!(form.values, ["5".to_owned(), "67".to_owned()]);
        // Without a field beside it nothing is looked at, whatever became of the keys.
        let mut form = Form { loses: Some(0), ..Form::holding("") };
        form.type_code("567", Duration::ZERO, Duration::ZERO, &call).expect("it is typed blindly");
        assert_eq!(form.values[0], "67");
        let mut form = Form { full: 4, in_a_row: true, loses: Some(2), ..Form::holding("") };
        assert_eq!(form.fill("abcde").expect_err("it lacks a letter in the middle").code, DriverErrorCode::ElementNotActionable);
        let mut form = Form { full: 4, ..Form::holding("") };
        assert_eq!(form.fill("12345").expect_err("the rest went to a field of its own").code, DriverErrorCode::ElementNotActionable);
    }

    #[test]
    fn a_digit_that_a_code_with_letters_lost_between_its_boxes_is_typed_again_or_fails() {
        let mut form = Form { full: 1, in_a_row: true, loses: Some(3), ..Form::holding("") };
        form.fill("A123").expect("the last digit is typed again");
        assert_eq!(form.values, ["A".to_owned(), "123".to_owned()]);
        let mut form = Form { full: 1, in_a_row: true, loses: Some(1), ..Form::holding("") };
        assert_eq!(form.fill("A123").expect_err("the boxes hold A23").code, DriverErrorCode::ElementNotActionable);
        assert_eq!(form.values, ["A".to_owned(), "23".to_owned()]);
        // Boxes that show capitals hold the code all the same.
        let mut form = Form { full: 1, in_a_row: true, shows: |_, next| next.to_uppercase(), ..Form::holding("") };
        form.fill("a123").expect("the boxes hold all of it");
        assert_eq!(form.values, ["A".to_owned(), "123".to_owned()]);
    }

    #[test]
    fn a_separator_that_the_app_leaves_out_of_a_code_is_not_missing() {
        let mut form = Form { full: 1, in_a_row: true, loses: Some(1), ..Form::holding("") };
        form.fill("A-123").expect("the boxes hold every letter and digit");
        assert_eq!((form.values.clone(), form.keys), (["A".to_owned(), "123".to_owned()], 5));
        let named = Naming::of_focused(&Form::holding("").elements()).unwrap();
        form.values[1] = "12".into();
        assert_eq!(spread("A-123", &named, &form.elements()), Spread::Lacks("3".into()));
    }

    #[test]
    fn a_field_that_is_not_a_box_of_the_code_gets_no_key_again() {
        let named = Naming::of_focused(&Form::holding("").elements()).unwrap();
        let form = Form { focus: 1, in_a_row: true, values: ["A".into(), "1".into()], ..Form::holding("") };
        let mut elements = form.elements();
        assert_eq!(spread("A12", &named, &elements), Spread::Lacks("2".into()));
        // The code ends there, whatever comes after it.
        let next = Element {
            traits: EDITING,
            address: "0x2".into(),
            identifier: "2".into(),
            value: String::new(),
            frame: Rect { x: 600.0, ..elements[1].frame },
            ..elements[1].clone()
        };
        elements.push(next);
        (elements[1].traits, elements[2].frame.width) = (0, 400.0);
        assert_eq!(spread("A12", &named, &elements), Spread::Lost);
        elements[1].frame.width = 400.0;
        elements[2].frame.width = 200.0;
        assert_eq!(spread("A12", &named, &elements), Spread::Unknown);
    }

    #[test]
    fn a_code_whose_fields_went_away_before_all_of_it_was_typed_is_not_filled() {
        let call = Call::new("fill", Duration::from_secs(60), CancelToken::default());
        let mut form = Form { in_a_row: true, ..Form::holding("") };
        let named = Naming::of_focused(&form.elements()).unwrap();
        form.focus = 9;
        form.follow_all("567", "", &named, Duration::ZERO, &call).expect("all of it was typed, and the app may have sent it off");
        let failure = form.follow_all("567", "67", &named, Duration::ZERO, &call).expect_err("two keys were never typed");
        assert_eq!((failure.code, form.keys), (DriverErrorCode::EngineFailure, 0));
        // A key that showed late was typed twice, so the fields have all of it sooner.
        let mut form = Form { focus: 1, in_a_row: true, values: ["1".into(), "00".into()], ..Form::holding("") };
        form.follow_all("100", "0", &named, Duration::ZERO, &call).expect("the fields show all of it");
        assert_eq!(form.keys, 0);
        // The rest is typed into the fields that are still there.
        let mut form = Form { focus: 1, in_a_row: true, ..Form::holding("5") };
        form.follow_all("567", "67", &named, Duration::ZERO, &call).expect("the second field takes the rest");
        assert_eq!(form.values, ["5".to_owned(), "67".to_owned()]);
    }

    #[test]
    fn a_field_that_hides_gets_no_key_once_another_app_is_in_front() {
        let call = Call::new("fill", Duration::from_secs(60), CancelToken::default());
        Form { focus: 9, ..Form::holding("") }.confirm(&Target::Hidden, &call).expect("no other field has the focus");
        let on = Focused { field: None, target: Target::Hidden, newly: true };
        let params = FillParams { point: Point { x: 0.0, y: 0.0 }, target: None, text: "Ada".into(), sensitive: false, key_delay_ms: None };
        // Shift is confirmed at first, and what is selected is deleted without it.
        for drops_shift in [true, false] {
            let mut form = Form { is_away: true, drops_shift, ..Form::holding("") };
            let failure = form.fill_field("Ada", &params, &on, &call).expect_err("the field is not on the screen");
            assert_eq!((failure.code, form.keys), (DriverErrorCode::ElementNotActionable, 0));
        }
    }

    #[test]
    fn a_plain_text_stops_at_the_key_before_which_another_app_came_to_the_front() {
        // A code with a field for each digit waits for each key to show, which none does in the other app.
        for (text, in_a_row) in [("Ada Lovelace", false), ("1234", true)] {
            let mut form = Form { leaves_after: Some(2), in_a_row, ..Form::holding("") };
            let failure = form.fill(text).expect_err("the rest would go to the other app");
            assert_eq!((failure.code, form.keys), (DriverErrorCode::ElementNotActionable, 2), "{text}");
        }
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
