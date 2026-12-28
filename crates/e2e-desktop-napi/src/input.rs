//! Keyboard and pointer events. A key or text either goes to one process
//! (`CGEventPostToPid`, which its key window receives while the app stays in
//! the background) or, with physical input, through the HID system like a
//! real keyboard. Pointer events are always physical: a click carries only a
//! point on screen.

use crate::failure::{Failure, Outcome, codes};
use crate::mouse::{HeldButton, MouseButton};
use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::CGPoint;
use std::thread::sleep;
use std::time::Duration;

pub use crate::runs::TypingRun;

/// Where an event goes.
#[derive(Clone, Copy)]
pub enum Route {
    /// Into one process's event queue.
    Process(i32),
    /// Through the HID system, as physical input.
    Physical,
}

/// One key of a combo, its virtual key code (ANSI layout) and the character it types, if any.
struct Key {
    code: u16,
    character: Option<char>,
    /// The character the key types without Shift: a menu lists Command-Shift-1 as `1` with the Shift bit, not as `!`.
    base: Option<char>,
}

fn named_key(name: &str) -> Option<u16> {
    Some(match name {
        "return" | "enter" => 36,
        "tab" => 48,
        "space" => 49,
        "backspace" | "delete" => 51,
        "escape" | "esc" => 53,
        "forwarddelete" => 117,
        "home" => 115,
        "end" => 119,
        "pageup" => 116,
        "pagedown" => 121,
        "left" => 123,
        "right" => 124,
        "down" => 125,
        "up" => 126,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        _ => return None,
    })
}

fn character_key(character: char) -> Option<u16> {
    Some(match character {
        'a' => 0,
        's' => 1,
        'd' => 2,
        'f' => 3,
        'h' => 4,
        'g' => 5,
        'z' => 6,
        'x' => 7,
        'c' => 8,
        'v' => 9,
        'b' => 11,
        'q' => 12,
        'w' => 13,
        'e' => 14,
        'r' => 15,
        'y' => 16,
        't' => 17,
        '1' => 18,
        '2' => 19,
        '3' => 20,
        '4' => 21,
        '6' => 22,
        '5' => 23,
        '=' => 24,
        '9' => 25,
        '7' => 26,
        '-' => 27,
        '8' => 28,
        '0' => 29,
        ']' => 30,
        'o' => 31,
        'u' => 32,
        '[' => 33,
        'i' => 34,
        'p' => 35,
        'l' => 37,
        'j' => 38,
        '\'' => 39,
        'k' => 40,
        ';' => 41,
        '\\' => 42,
        ',' => 43,
        '/' => 44,
        'n' => 45,
        'm' => 46,
        '.' => 47,
        '`' => 50,
        _ => return None,
    })
}

/// What a key types with Shift held, on the US layout the key codes follow.
fn shifted(character: char) -> Option<char> {
    if character.is_ascii_lowercase() {
        return Some(character.to_ascii_uppercase());
    }
    Some(match character {
        '1' => '!',
        '2' => '@',
        '3' => '#',
        '4' => '$',
        '5' => '%',
        '6' => '^',
        '7' => '&',
        '8' => '*',
        '9' => '(',
        '0' => ')',
        '-' => '_',
        '=' => '+',
        '[' => '{',
        ']' => '}',
        '\\' => '|',
        ';' => ':',
        '\'' => '"',
        ',' => '<',
        '.' => '>',
        '/' => '?',
        '`' => '~',
        _ => return None,
    })
}

/// A parsed combo: its key and modifier flags.
pub struct Combo {
    key: Key,
    flags: CGEventFlags,
}

/// The bits accessibility writes for a menu item's modifiers besides Command (`kAXMenuItemModifier*`).
pub const MENU_SHIFT: i64 = 1;
pub const MENU_OPTION: i64 = 2;
pub const MENU_CONTROL: i64 = 4;

impl Combo {
    /// The key equivalent a menu item lists for this combo: its character and its other modifiers as accessibility
    /// writes them (`MENU_SHIFT`, `MENU_OPTION`, `MENU_CONTROL`). `None` without Command, or for a key that types no character.
    pub fn menu_equivalent(&self) -> Option<(char, i64)> {
        if !self.flags.contains(CGEventFlags::CGEventFlagCommand) {
            return None;
        }
        let character = self.key.base?;
        let mut modifiers = 0;
        for (flag, bit) in
            [(CGEventFlags::CGEventFlagShift, MENU_SHIFT), (CGEventFlags::CGEventFlagAlternate, MENU_OPTION), (CGEventFlags::CGEventFlagControl, MENU_CONTROL)]
        {
            if self.flags.contains(flag) {
                modifiers |= bit;
            }
        }
        Some((character.to_ascii_lowercase(), modifiers))
    }

    /// Whether the combo is Copy or Cut, Command-C or Command-X with no other modifier, which an app answers by writing
    /// the general pasteboard.
    pub fn writes_clipboard(&self) -> bool {
        matches!(self.menu_equivalent(), Some(('c' | 'x', 0)))
    }
}

/// Whether a combo's key adds Shift: a capital letter does, so it types a capital, but not under Command, Control, or
/// Option, where it is its key alone, as on the web: `cmd+A` is Command-A.
fn adds_shift(character: char, flags: CGEventFlags) -> bool {
    character.is_ascii_uppercase()
        && !flags.intersects(CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagControl | CGEventFlags::CGEventFlagAlternate)
}

/// Checks that a key combo can be pressed on this Mac's keyboard layout, and sends nothing.
pub fn check_combo(combo: &str) -> Outcome<()> {
    parse_combo(combo).map(|_| ())
}

/// Parses `cmd+shift+a`: modifiers, then one key (`adds_shift` says when a capital letter adds Shift).
pub fn parse_combo(combo: &str) -> Outcome<Combo> {
    let parts: Vec<&str> = combo.split('+').collect();
    let Some((last, modifiers)) = parts.split_last() else {
        return Err(Failure::refused(codes::INVALID_ARGS, "an empty key combo"));
    };
    let mut flags = CGEventFlags::CGEventFlagNull;
    for modifier in modifiers {
        flags |= match modifier.to_ascii_lowercase().as_str() {
            "cmd" | "command" | "meta" => CGEventFlags::CGEventFlagCommand,
            "shift" => CGEventFlags::CGEventFlagShift,
            "ctrl" | "control" => CGEventFlags::CGEventFlagControl,
            "alt" | "option" => CGEventFlags::CGEventFlagAlternate,
            other => return Err(Failure::refused(codes::INVALID_ARGS, format!("\"{other}\" is not a modifier"))),
        };
    }
    let mut characters = last.chars();
    let key = match (characters.next(), characters.next()) {
        (Some(character), None) => {
            if adds_shift(character, flags) {
                flags |= CGEventFlags::CGEventFlagShift;
            }
            let lower = character.to_ascii_lowercase();
            // Checked on the character, before any key code: on another layout the US key for q types something else.
            if lower == 'q' && flags.contains(CGEventFlags::CGEventFlagCommand) {
                return Err(Failure::refused(codes::POLICY_DENIED, "Command-Q quits the app; end it with closeApp"));
            }
            let us = character_key(lower).ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("\"{character}\" has no key of its own")))?;
            // A shortcut carries only its key code, and macOS reads its character from the layout: the code must be the
            // key that types the character on this Mac's layout, in its Command layer for a Command shortcut. Text and
            // Shift keys carry their characters, as typed.
            let shortcut = flags.intersects(CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagControl | CGEventFlags::CGEventFlagAlternate);
            let code = if shortcut {
                let layer = if flags.contains(CGEventFlags::CGEventFlagCommand) { crate::layout::Layer::Command } else { crate::layout::Layer::Plain };
                let table = crate::layout::characters(layer)
                    .ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the keyboard layout could not be read, so the shortcut's key is unknown"))?;
                crate::layout::code_for(lower, &table).ok_or_else(|| {
                    Failure::refused(
                        codes::ACTION_NOT_SUPPORTED,
                        format!("no key types \"{lower}\" without Shift on this Mac's keyboard layout (on AZERTY, the digits need Shift)"),
                    )
                })?
            } else {
                us
            };
            // With Shift the key types its shifted character; one with none on the US layout is left to the app to work out.
            let typed = if flags.contains(CGEventFlags::CGEventFlagShift) { shifted(lower) } else { Some(lower) };
            Key { code, character: typed, base: Some(lower) }
        }
        _ => {
            let name = last.to_ascii_lowercase();
            let code = named_key(&name).ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("\"{last}\" is not a key")))?;
            let character = if name == "space" { Some(' ') } else { None };
            Key { code, character, base: character }
        }
    };
    Ok(Combo { key, flags })
}

fn source() -> Outcome<CGEventSource> {
    CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| Failure::refused(codes::INTERNAL, "could not create an event source"))
}

fn post(event: &CGEvent, route: Route) {
    match route {
        Route::Process(pid) => event.post_to_pid(pid),
        Route::Physical => event.post(CGEventTapLocation::HID),
    }
}

/// Presses and releases one combo.
pub fn press(combo: &Combo, route: Route) -> Outcome<()> {
    let source = source()?;
    let plain = !combo.flags.intersects(CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagControl | CGEventFlags::CGEventFlagAlternate);
    for down in [true, false] {
        let event =
            CGEvent::new_keyboard_event(source.clone(), combo.key.code, down).map_err(|_| Failure::refused(codes::INTERNAL, "could not create a key event"))?;
        event.set_flags(combo.flags);
        if let (true, Some(character)) = (plain, combo.key.character) {
            event.set_string(&character.to_string());
        }
        post(&event, route);
        sleep(Duration::from_millis(4));
    }
    Ok(())
}

/// One key event's worth of text to type: one character (a surrogate pair stays whole), or Return or Tab.
#[derive(Debug, PartialEq)]
enum Piece {
    Text(Vec<u16>),
    Return,
    Tab,
}

/// Cuts text into key events, one per character as a keyboard sends them: a handler that reads each key (a field that
/// checks every digit, or moves focus after one) sees every character. A surrogate pair is one character, so it is
/// never split; a line break is Return (`\r\n` is one) and a tab is Tab.
fn pieces(text: &str) -> Vec<Piece> {
    let mut out = Vec::new();
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        out.push(match character {
            '\r' => {
                characters.next_if_eq(&'\n');
                Piece::Return
            }
            '\n' => Piece::Return,
            '\t' => Piece::Tab,
            _ => {
                let mut units = [0u16; 2];
                Piece::Text(character.encode_utf16(&mut units).to_vec())
            }
        });
    }
    out
}

/// Types text as keystrokes that carry their characters, whatever the keyboard layout (`pieces`).
/// Before each event it checks `run` and `deadline`: a cancelled run, or one out of time, sends nothing more, so keys never
/// keep going after the caller gave up, when another app may have taken the keyboard.
/// `still` is asked before each key too: a Return can open another window or app, and the keys after it must not follow
/// the keyboard there. `finished` runs once after the last key, so the caller can wait for the app to take it: a key posted
/// to the app is only in its queue, and a read right after typing would miss it.
pub fn type_text(text: &str, route: Route, run: &TypingRun, deadline: std::time::Instant, still: &dyn Fn() -> Outcome<()>, finished: &dyn Fn()) -> Outcome<()> {
    let source = source()?;
    // The key that types each character on this Mac's layout, and Shift when it takes Shift, so a control that reads the
    // key code sees the key a person would press; a character no key types keeps code 0, and its text says what it is.
    let plain = crate::layout::characters(crate::layout::Layer::Plain).unwrap_or_default();
    let shifted = crate::layout::characters(crate::layout::Layer::Shift).unwrap_or_default();
    // A stop before the first key sent nothing; after it, the keys sent stay sent.
    let mut sent = false;
    let stopped = |failure: Failure, sent: bool| {
        if sent { Failure { message: format!("{}; the text sent before then stays sent", failure.message), ..failure }.delivered() } else { failure }
    };
    for piece in pieces(text) {
        // The focus check reads the app and can take a while: the cancel and the deadline are checked after it, right
        // before the key goes.
        still().map_err(|failure| stopped(failure, sent))?;
        if run.cancelled() {
            return Err(stopped(Failure::refused(codes::TIMEOUT, "typing was cancelled"), sent));
        }
        if std::time::Instant::now() >= deadline {
            return Err(stopped(Failure::refused(codes::TIMEOUT, "typing ran out of time"), sent));
        }
        let units = match piece {
            Piece::Return | Piece::Tab => {
                let code = if piece == Piece::Tab { 48 } else { 36 };
                press(&Combo { key: Key { code, character: None, base: None }, flags: CGEventFlags::CGEventFlagNull }, route)
                    .map_err(|failure| stopped(failure, sent))?;
                sent = true;
                continue;
            }
            Piece::Text(units) => units,
        };
        sent = true;
        let (code, shift) = key_code(&units, &plain, &shifted);
        for down in [true, false] {
            let event =
                CGEvent::new_keyboard_event(source.clone(), code, down).map_err(|_| Failure::unconfirmed(codes::INTERNAL, "could not create a key event"))?;
            // Only the Shift the character takes: a key the user holds would otherwise ride along on an HID-state event and
            // turn text into a shortcut.
            event.set_flags(if shift { CGEventFlags::CGEventFlagShift } else { CGEventFlags::CGEventFlagNull });
            event.set_string_from_utf16_unchecked(&units);
            post(&event, route);
        }
        sleep(Duration::from_millis(1));
    }
    finished();
    Ok(())
}

/// The key a typed character takes on a layout, and whether it takes Shift: the key that types it with no modifier, else
/// the one that types it with Shift, else code 0 with no Shift.
fn key_code(units: &[u16], plain: &[(u16, char)], shifted: &[(u16, char)]) -> (u16, bool) {
    let mut decoded = char::decode_utf16(units.iter().copied());
    let (Some(Ok(character)), None) = (decoded.next(), decoded.next()) else { return (0, false) };
    if let Some(code) = crate::layout::code_for(character, plain) {
        return (code, false);
    }
    crate::layout::code_for(character, shifted).map_or((0, false), |code| (code, true))
}

/// What a pointer does at a point.
pub enum Pointer {
    Move,
    Click { right: bool, count: i64 },
}

/// Moves the real pointer to a point on screen, and clicks there. `proceed` is asked before the move (with 0) and
/// before each click (with its number, from 1), so nothing more is sent once the caller gave up; a failure after the
/// move may have reached the app.
pub fn pointer(x: f64, y: f64, action: Pointer, proceed: &dyn Fn(i64) -> Outcome<()>) -> Outcome<()> {
    let source = source()?;
    let point = CGPoint::new(x, y);
    let make = |kind: CGEventType, button: CGMouseButton| {
        CGEvent::new_mouse_event(source.clone(), kind, point, button).map_err(|_| Failure::refused(codes::INTERNAL, "could not create a pointer event"))
    };
    let moved = make(CGEventType::MouseMoved, CGMouseButton::Left)?;
    proceed(0)?;
    moved.post(CGEventTapLocation::HID);
    sleep(Duration::from_millis(30));
    let Pointer::Click { right, count } = action else { return Ok(()) };
    let (down, up, button) = if right {
        (CGEventType::RightMouseDown, CGEventType::RightMouseUp, CGMouseButton::Right)
    } else {
        (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp, CGMouseButton::Left)
    };
    for click in 1..=count {
        let events = [make(down, button), make(up, button)];
        let [Ok(pressed), Ok(released)] = events else { return Err(Failure::unconfirmed(codes::INTERNAL, "could not create a pointer event")) };
        // Each click checks the caller still wants it; a button pressed is always released.
        proceed(click).map_err(Failure::delivered)?;
        for event in [pressed, released] {
            event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, click);
            event.post(CGEventTapLocation::HID);
            sleep(Duration::from_millis(15));
        }
    }
    Ok(())
}

/// CoreGraphics event types and button for a physical mouse button: `(down, dragged, up, button)`.
fn mouse_types(button: MouseButton) -> (CGEventType, CGEventType, CGEventType, CGMouseButton) {
    match button {
        MouseButton::Left => (CGEventType::LeftMouseDown, CGEventType::LeftMouseDragged, CGEventType::LeftMouseUp, CGMouseButton::Left),
        MouseButton::Right => (CGEventType::RightMouseDown, CGEventType::RightMouseDragged, CGEventType::RightMouseUp, CGMouseButton::Right),
        MouseButton::Middle => (CGEventType::OtherMouseDown, CGEventType::OtherMouseDragged, CGEventType::OtherMouseUp, CGMouseButton::Center),
    }
}

/// Current hardware cursor location on screen, used as a fallback if a held button must be released without a stored point.
pub fn current_cursor_point() -> Option<(f64, f64)> {
    let source = source().ok()?;
    let event = CGEvent::new(source).ok()?;
    let location = event.location();
    Some((location.x, location.y))
}

/// Integer pixel delta between two consecutive pointer coordinates, computed from rounded endpoints so accumulated
/// `NSEvent.deltaX`/`deltaY` equals the total rounded displacement with zero drift across interpolated steps.
fn rounded_delta(from: f64, to: f64) -> i64 {
    (to.round() - from.round()) as i64
}

/// Moves the real pointer through `points`, posting `MouseMoved` when no button is held and `*MouseDragged` when `drag`
/// holds one. `before` runs outside the tracker lock before each waypoint (for AX hit testing); `commit` runs the final
/// cancellation check, HID post, and `last_point` update atomically under the tracker lock so a concurrent `mouse_up`
/// or `release_pointer` never races with a timed-out drag waypoint.
pub fn mouse_move(
    points: &[(f64, f64)],
    start: Option<(f64, f64)>,
    drag: Option<HeldButton>,
    before: impl Fn(usize, (f64, f64)) -> Outcome<()>,
    commit: impl Fn((f64, f64), &dyn Fn()) -> Outcome<()>,
) -> Outcome<()> {
    let source = source()?;
    let mut prev = start.unwrap_or_else(|| points.first().copied().unwrap_or((0.0, 0.0)));
    let last_index = points.len().saturating_sub(1);
    let mut sent = false;
    for (index, &(x, y)) in points.iter().enumerate() {
        let (kind, cg_button) = match drag {
            Some(held) => {
                let (_, dragged, _, button) = mouse_types(held.button);
                (dragged, button)
            }
            None => (CGEventType::MouseMoved, CGMouseButton::Left),
        };
        let event = CGEvent::new_mouse_event(source.clone(), kind, CGPoint::new(x, y), cg_button).map_err(|_| {
            if sent {
                Failure::unconfirmed(codes::INTERNAL, "could not create a pointer event")
            } else {
                Failure::refused(codes::INTERNAL, "could not create a pointer event")
            }
        })?;
        event.set_integer_value_field(EventField::MOUSE_EVENT_DELTA_X, rounded_delta(prev.0, x));
        event.set_integer_value_field(EventField::MOUSE_EVENT_DELTA_Y, rounded_delta(prev.1, y));
        if let Some(held) = drag {
            event.set_integer_value_field(EventField::MOUSE_EVENT_NUMBER, held.event_number);
            if held.button == MouseButton::Middle {
                event.set_integer_value_field(EventField::MOUSE_EVENT_BUTTON_NUMBER, 2);
            }
        }
        before(index, (x, y)).map_err(|failure| if sent { failure.delivered() } else { failure })?;
        commit((x, y), &|| event.post(CGEventTapLocation::HID)).map_err(|failure| if sent { failure.delivered() } else { failure })?;
        sent = true;
        prev = (x, y);
        sleep(Duration::from_millis(if index == last_index { 20 } else { 8 }));
    }
    Ok(())
}

/// Posts a physical mouse-down event at `point` without sleeping so callers can hold the tracker lock across the
/// cancellation check, HID post, and state update and sleep after unlocking.
pub fn post_mouse_down(point: (f64, f64), button: MouseButton, event_number: i64) -> Outcome<()> {
    let source = source()?;
    let (down, _, _, cg_button) = mouse_types(button);
    let event = CGEvent::new_mouse_event(source, down, CGPoint::new(point.0, point.1), cg_button)
        .map_err(|_| Failure::refused(codes::INTERNAL, "could not create a pointer event"))?;
    event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, 1);
    event.set_integer_value_field(EventField::MOUSE_EVENT_NUMBER, event_number);
    if button == MouseButton::Middle {
        event.set_integer_value_field(EventField::MOUSE_EVENT_BUTTON_NUMBER, 2);
    }
    event.post(CGEventTapLocation::HID);
    Ok(())
}

/// Posts a physical mouse-up event for `held` at `point` without sleeping.
pub fn post_mouse_up(point: (f64, f64), held: HeldButton) -> Outcome<()> {
    let source = source()?;
    let (_, _, up, cg_button) = mouse_types(held.button);
    let event = CGEvent::new_mouse_event(source, up, CGPoint::new(point.0, point.1), cg_button)
        .map_err(|_| Failure::refused(codes::INTERNAL, "could not create a pointer event"))?;
    event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, 1);
    event.set_integer_value_field(EventField::MOUSE_EVENT_NUMBER, held.event_number);
    if held.button == MouseButton::Middle {
        event.set_integer_value_field(EventField::MOUSE_EVENT_BUTTON_NUMBER, 2);
    }
    event.post(CGEventTapLocation::HID);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Combo, Key, MENU_CONTROL, MENU_OPTION, MENU_SHIFT, Piece, TypingRun, parse_combo, pieces};
    use crate::runs::cancel_input;
    use core_graphics::event::CGEventFlags;

    fn text(units: &Piece) -> String {
        match units {
            Piece::Text(units) => String::from_utf16(units).expect("a key event holds a whole character"),
            other => panic!("expected text, got {other:?}"),
        }
    }

    #[test]
    fn gives_a_typed_character_the_key_that_types_it_on_the_layout() {
        let units = |text: &str| text.encode_utf16().collect::<Vec<_>>();
        // A US layout's a and b keys, and their Shift layer; no key types an emoji.
        let us = [(0, 'a'), (11, 'b')];
        let us_shifted = [(0, 'A'), (11, 'B')];
        assert_eq!(super::key_code(&units("b"), &us, &us_shifted), (11, false));
        assert_eq!(super::key_code(&units("a"), &us, &us_shifted), (0, false));
        assert_eq!(super::key_code(&units("B"), &us, &us_shifted), (11, true));
        assert_eq!(super::key_code(&units("😀"), &us, &us_shifted), (0, false));
        // French AZERTY types a on the key a US keyboard has for q.
        assert_eq!(super::key_code(&units("a"), &[(12, 'a'), (0, 'q')], &[]), (12, false));
    }

    #[test]
    fn sends_one_character_per_key_event_and_keeps_a_surrogate_pair_in_one() {
        let typed = pieces("12😀x");
        assert_eq!(typed.iter().map(text).collect::<Vec<_>>(), ["1", "2", "😀", "x"]);
        assert!(matches!(&typed[2], Piece::Text(units) if units.len() == 2));
    }

    #[test]
    fn presses_return_once_for_a_windows_line_break() {
        assert_eq!(
            pieces("a\r\nb\nc\rd\te"),
            [
                Piece::Text("a".encode_utf16().collect()),
                Piece::Return,
                Piece::Text("b".encode_utf16().collect()),
                Piece::Return,
                Piece::Text("c".encode_utf16().collect()),
                Piece::Return,
                Piece::Text("d".encode_utf16().collect()),
                Piece::Tab,
                Piece::Text("e".encode_utf16().collect()),
            ]
        );
    }

    #[test]
    fn types_the_shifted_character_of_a_shift_combo() {
        // No Command, Control, or Option combo: those read the machine's keyboard layout, which a test cannot count on.
        for (combo, typed) in [("shift+a", Some('A')), ("A", Some('A')), ("shift+1", Some('!')), ("a", Some('a'))] {
            let parsed = parse_combo(combo).unwrap_or_else(|_| panic!("{combo} parses"));
            assert_eq!(parsed.key.character, typed, "{combo}");
        }
        assert!(parse_combo("shift+a").unwrap().flags.contains(CGEventFlags::CGEventFlagShift));
        // A lone capital types a capital; under Command, Control, or Option it is its key alone, as on the web.
        assert!(parse_combo("A").unwrap().flags.contains(CGEventFlags::CGEventFlagShift));
        assert!(!super::adds_shift('A', CGEventFlags::CGEventFlagCommand));
        assert!(!super::adds_shift('A', CGEventFlags::CGEventFlagControl));
        assert!(!super::adds_shift('A', CGEventFlags::CGEventFlagAlternate));
        assert!(!super::adds_shift('a', CGEventFlags::CGEventFlagNull));
    }

    #[test]
    fn says_nothing_was_sent_when_typing_stops_before_its_first_key() {
        use crate::failure::{Delivery, Failure, codes};
        let later = std::time::Instant::now() + std::time::Duration::from_secs(60);
        // A pid no process has: nothing below may reach it.
        let route = super::Route::Process(-1);
        let finished = std::cell::Cell::new(0);
        let count = || finished.set(finished.get() + 1);
        let lost = super::type_text("ab", route, &TypingRun::start(None), later, &|| Err(Failure::refused(codes::ACTION_FAILED, "lost the keyboard")), &count);
        assert_eq!(lost.expect_err("stopped").delivery, Delivery::NotDelivered);
        cancel_input(1_000_041);
        let cancelled = super::type_text("ab", route, &TypingRun::start(Some(1_000_041)), later, &|| Ok(()), &count);
        assert_eq!(cancelled.expect_err("cancelled").delivery, Delivery::NotDelivered);
        // Typing that stopped waits for no last key.
        assert_eq!(finished.get(), 0);
    }

    #[test]
    fn calls_finished_once_for_empty_text() {
        let later = std::time::Instant::now() + std::time::Duration::from_secs(60);
        let finished = std::cell::Cell::new(0);
        // No text sends no key, and still answers once the wait for the last one ran.
        super::type_text("", super::Route::Process(-1), &TypingRun::start(None), later, &|| Ok(()), &|| finished.set(finished.get() + 1)).expect("typed");
        assert_eq!(finished.get(), 1);
    }

    #[test]
    fn gives_the_menu_equivalent_of_a_command_shortcut_only() {
        // Built by hand, not parsed: parsing a Command combo reads this Mac's keyboard layout, and on AZERTY no key types 1
        // without Shift.
        let combo = |base: Option<char>, flags: CGEventFlags| Combo { key: Key { code: 0, character: base, base }, flags };
        let cmd = CGEventFlags::CGEventFlagCommand;
        assert_eq!(combo(Some('b'), cmd).menu_equivalent(), Some(('b', 0)));
        assert_eq!(combo(Some('t'), cmd | CGEventFlags::CGEventFlagShift).menu_equivalent(), Some(('t', MENU_SHIFT)));
        assert_eq!(combo(Some('1'), cmd | CGEventFlags::CGEventFlagShift).menu_equivalent(), Some(('1', MENU_SHIFT)));
        assert_eq!(combo(Some(' '), cmd).menu_equivalent(), Some((' ', 0)));
        assert_eq!(combo(Some('w'), cmd | CGEventFlags::CGEventFlagAlternate).menu_equivalent(), Some(('w', MENU_OPTION)));
        assert_eq!(combo(Some('f'), cmd | CGEventFlags::CGEventFlagControl).menu_equivalent(), Some(('f', MENU_CONTROL)));
        assert_eq!(combo(Some('b'), CGEventFlags::CGEventFlagControl).menu_equivalent(), None);
        assert_eq!(combo(None, cmd).menu_equivalent(), None);
        // What parsing gives a key: its unshifted character, and none for a key that types none.
        assert_eq!(parse_combo("shift+1").unwrap().key.base, Some('1'));
        assert_eq!(parse_combo("space").unwrap().key.base, Some(' '));
        assert_eq!(parse_combo("cmd+left").unwrap().key.base, None);
    }

    #[test]
    fn tells_copy_and_cut_from_other_shortcuts() {
        // Built by hand, as above: parsing a Command combo reads this Mac's keyboard layout.
        let combo = |base: char, flags: CGEventFlags| Combo { key: Key { code: 0, character: Some(base), base: Some(base) }, flags };
        let cmd = CGEventFlags::CGEventFlagCommand;
        assert!(combo('c', cmd).writes_clipboard());
        assert!(combo('x', cmd).writes_clipboard());
        assert!(!combo('v', cmd).writes_clipboard());
        // Copy Style and a Control-C are other commands.
        assert!(!combo('c', cmd | CGEventFlags::CGEventFlagAlternate).writes_clipboard());
        assert!(!combo('c', CGEventFlags::CGEventFlagControl).writes_clipboard());
    }

    #[test]
    fn refuses_command_q_however_it_is_written() {
        for combo in ["cmd+q", "command+Q", "meta+q"] {
            assert!(parse_combo(combo).is_err(), "{combo}");
        }
        // Control-Q is no quit; whether it resolves depends on the layout this Mac has.
        assert!(parse_combo("ctrl+q").err().is_none_or(|failure| failure.code != crate::failure::codes::POLICY_DENIED));
    }

    #[test]
    fn accumulates_exact_rounded_delta_across_small_interpolated_steps() {
        // 10 pt spread over 30 sub-pixel steps (0.333 pt each) must still sum to 10, not 0.
        let points = crate::mouse::waypoints(Some((100.0, 20.0)), (110.0, 20.0), Some(30), true).unwrap();
        let mut prev = 100.0;
        let mut total = 0;
        for (x, _) in points {
            total += super::rounded_delta(prev, x);
            prev = x;
        }
        assert_eq!(total, 10);
    }
}
