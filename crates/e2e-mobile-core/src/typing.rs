//! What a field did with the text that was typed into it, as far as its value tells.

use crate::types::{DriverErrorCode, DriverFailure};

/// What a field shows next to the text it should hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kept<'a> {
    /// All of the text, or the form the app gives it.
    Whole,
    /// Either a form the app gives it, such as all lowercase, or what is left after keys or their Shift were lost. Typing it
    /// again into the emptied field tells: an app does the same twice.
    Unsure,
    /// Just what it held before. The app refused the text, or the keys did nothing, or the text looks the same in the form the
    /// app gives it. Only emptying the field first tells.
    Old,
    /// Its start, and what did not follow: the field is full, or lost the last keys.
    Start(&'a str),
    /// Only some of it, or all of it in another order.
    Part,
}

#[derive(PartialEq)]
enum Kind {
    Letter,
    Digit,
    Space,
    Sign,
}

fn kind(char: char) -> Kind {
    match char {
        _ if char.is_alphabetic() => Kind::Letter,
        _ if char.is_numeric() => Kind::Digit,
        _ if char.is_whitespace() => Kind::Space,
        _ => Kind::Sign,
    }
}

/// What the key of a shifted character types on a US keyboard when its Shift is lost.
fn without_shift(char: char) -> char {
    const SHIFTED: &str = "!@#$%^&*()_+{}|:\"~<>?";
    const PLAIN: &str = "1234567890-=[]\\;'`,./";
    let sign = SHIFTED.chars().zip(PLAIN.chars()).find_map(|(shifted, plain)| (shifted == char).then_some(plain));
    sign.unwrap_or_else(|| char.to_ascii_lowercase())
}

/// Whether `shown` is some of `text` in its order, by what counts as the same character, and all pairs that differ.
fn picked(shown: impl Iterator<Item = char>, text: impl Iterator<Item = char>, same: impl Fn(char, char) -> bool) -> Option<Vec<(char, char)>> {
    let mut text = text;
    let mut changed = Vec::new();
    for shown in shown {
        let typed = text.find(|typed| same(shown, *typed))?;
        if shown != typed {
            changed.push((shown, typed));
        }
    }
    Some(changed)
}

/// Whether both are one number with a fraction, which an app may write with more zeros: `1.00` for `1.0`.
fn is_padded(shown: &str, text: &str) -> bool {
    let number = |text: &str| {
        let (whole, fraction) = text.trim_start_matches(|char: char| !char.is_ascii_digit()).split_once('.')?;
        format!("{}.{fraction}", whole.replace(',', "")).parse::<f64>().ok()
    };
    number(text).is_some_and(|text| number(shown) == Some(text))
}

/// Whether a field still has its old text next to the new one or around it, so that nothing was selected.
fn keeps_old(shown: &str, old: &str, text: &str) -> bool {
    let is_typed = |rest: &str| picked(rest.chars(), text.chars(), |shown, typed| shown == typed || shown == without_shift(typed)).is_some();
    let is_around = |at: usize| old.strip_prefix(&shown[..at]).is_some_and(|rest| rest == &shown[at + text.len()..]);
    !old.is_empty()
        && ([shown.strip_prefix(old), shown.strip_suffix(old)].into_iter().flatten().any(is_typed) || shown.match_indices(text).any(|(at, _)| is_around(at)))
}

/// `old` is what the field held before, and empty for one that was cleared.
pub fn kept<'a>(shown: &str, old: &str, text: &'a str) -> Kept<'a> {
    if shown == text {
        return Kept::Whole;
    }
    if !old.is_empty() && shown == old {
        return Kept::Old;
    }
    // Keys that came late were taken for lost and typed again, so the end of the text is there twice.
    let is_doubled = shown.strip_prefix(text).is_some_and(|rest| text.ends_with(rest)) && !is_padded(shown, text);
    if is_doubled || keeps_old(shown, old, text) {
        return Kept::Unsure;
    }
    let mut rest: Vec<char> = text.chars().collect();
    if !shown.chars().all(|char| rest.iter().position(|typed| *typed == char).map(|at| rest.remove(at)).is_some()) {
        return changed(shown, text);
    }
    // A field for digits drops every space and sign, and a lost key is one of a kind that is still there.
    let takes = |char: char| shown.chars().any(|other| kind(other) == kind(char));
    let mut missing = Vec::new();
    let mut shown = shown.chars().peekable();
    for (at, char) in text.char_indices() {
        match shown.peek() {
            Some(next) if *next == char => drop(shown.next()),
            _ if !takes(char) => missing.push(char),
            None => return Kept::Start(&text[at..]),
            Some(_) => return Kept::Part,
        }
    }
    // One alone, or a letter or digit, can as well be a lost key as something the field drops.
    if missing.len() == 1 || missing.iter().any(|char| char.is_alphanumeric()) { Kept::Unsure } else { Kept::Whole }
}

fn letters_and_digits(text: &str) -> Vec<char> {
    text.chars().filter(|char| char.is_alphanumeric()).collect()
}

/// Whether a field that shows this can have it from the text: its letters and digits are the text's, in their order.
pub fn is_form_of(shown: &str, text: &str) -> bool {
    let (shown, text) = (letters_and_digits(shown), letters_and_digits(text));
    let folded = |shown: char, typed: char| shown.to_lowercase().eq(typed.to_lowercase());
    !shown.is_empty() && picked(shown.into_iter(), text.into_iter(), folded).is_some()
}

/// What to make of a text that has characters nobody typed.
fn changed(shown: &str, text: &str) -> Kept<'static> {
    if let Some(changed) = picked(shown.chars(), text.chars(), |shown, typed| shown == typed || shown == without_shift(typed)) {
        // An app may show capitals small, but none turns `@` into `2`.
        return if changed.iter().all(|(_, typed)| typed.is_alphabetic()) { Kept::Unsure } else { Kept::Part };
    }
    if has_other_keys(shown, text) {
        return Kept::Part;
    }
    // The spaces and signs are the app's own, and it leaves out no letter or digit of the text. One with fewer of them than the
    // text may have lost a key.
    let marks = |text: &str| text.chars().filter(|char| !char.is_alphanumeric()).count();
    let lacks_marks = marks(shown) < marks(text);
    let (shown, text) = (letters_and_digits(shown), letters_and_digits(text));
    let folded = |shown: char, typed: char| shown.to_lowercase().eq(typed.to_lowercase());
    match picked(shown.iter().copied(), text.iter().copied(), folded) {
        Some(changed) if lacks_marks || shown.len() < text.len() || changed.iter().any(|(_, typed)| typed.is_uppercase()) => Kept::Unsure,
        Some(_) => Kept::Whole,
        // A number or a date has more than one way to write it. Other text the app only adds to.
        None if !text.iter().any(|char| char.is_alphabetic()) || picked(text.into_iter(), shown.into_iter(), folded).is_some() => Kept::Whole,
        None => Kept::Part,
    }
}

/// Whether a field shows what the keys type under another layout, key for key: `yebraß1-z` for `zebra-1/y`, or `&é"` for `123`.
fn has_other_keys(shown: &str, text: &str) -> bool {
    let has_digits = |text: &str| text.chars().any(char::is_numeric);
    let has_letters = text.chars().any(char::is_alphabetic);
    // A `*` hides what was typed.
    let is_sign = |char: char| char.is_ascii_punctuation() && char != '*';
    let is_other = |(shown, typed): (char, char)| {
        shown != typed && ((is_sign(typed) && shown.is_alphabetic()) || (has_letters && !typed.is_whitespace() && is_sign(shown)))
    };
    let lost_digits = !has_letters && has_digits(text) && !has_digits(shown) && shown.chars().any(|char| char.is_alphabetic() || is_sign(char));
    lost_digits || (shown.chars().count() == text.chars().count() && shown.chars().zip(text.chars()).any(is_other))
}

/// The text did not arrive whole, though it was typed slowly too.
#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only the iOS backends ask"))]
pub fn incomplete(label: &str) -> DriverFailure {
    DriverFailure::engine(format!("{label}: the field does not hold the text as it was typed, and did not when it was typed slowly either"))
        .with_hint("check what the field accepts, and fill it with that")
        .delivered()
}

/// The field shows what it did before, though it was to be emptied first.
#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only `ios_sim` asks"))]
pub fn refused(label: &str) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{label}: the field kept the text it had, and did not take the new one"))
        .with_hint("check what the field accepts, and fill it with that")
        .delivered()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lost_key_is_told_from_a_full_field_and_from_the_form_an_app_gives_the_text() {
        let whole = [("tester", "tester"), ("(555) 123", "555123"), ("NEW", "new"), ("555123", "(555) 123"), ("123", "1-2-3"), ("anna", "anna  ")];
        for (shown, text) in whole {
            assert_eq!(kept(shown, "", text), Kept::Whole, "{shown} of {text}");
        }
        assert_eq!([kept("1234", "", "123456"), kept("555123", "", "(555) 123-45")], [Kept::Start("56"), Kept::Start("45")]);
        for (shown, text) in [("tster", "tester"), ("ester", "tester"), ("tesetr", "tester"), ("124", "1234"), ("ab c", "a b c")] {
            assert_eq!(kept(shown, "", text), Kept::Part, "{shown} of {text}");
        }
    }

    #[test]
    fn the_only_digit_space_or_sign_of_a_text_does_not_go_missing_unseen() {
        let unseen =
            [("user@example.com", "user1@example.com"), ("JohnSmith", "John Smith"), ("SHOUTIT", "shout it"), ("Hello", "Hello!"), ("123", "abc 1-2-3")];
        for (shown, text) in unseen {
            assert_eq!(kept(shown, "", text), Kept::Unsure, "{shown} of {text}");
        }
    }

    #[test]
    fn keys_that_were_typed_twice_are_not_taken_for_what_an_app_adds() {
        for (shown, text) in [("say \"hi\" nowhi\" now", "say \"hi\" now"), ("abcc", "abc"), ("100", "10"), ("1.2.00", "1.2.0"), ("1,000.55", "1,000.5")] {
            assert_eq!(kept(shown, "", text), Kept::Unsure, "{shown} of {text}");
        }
        for (shown, text) in [("12 kg", "12"), ("1.00", "1.0"), ("$1.50", "$1.5"), ("$1,000.00", "$1,000.0")] {
            assert_eq!(kept(shown, "", text), Kept::Whole, "{shown} of {text}");
        }
    }

    #[test]
    fn text_that_lost_its_shift_is_never_taken_for_the_form_an_app_gives_it() {
        for (shown, text) in [("ada", "Ada"), ("grace hopper", "Grace Hopper"), ("ada Lovelace", "Ada Lovelace"), ("ada", "A da")] {
            assert_eq!(kept(shown, "", text), Kept::Unsure, "{shown} of {text}");
        }
        for (shown, text) in [("ad", "Ada"), ("jane2shop.com", "jane@shop.com"), ("jane2shop.com", "Jane@Shop.com"), ("hi1", "Hi!"), ("a-b", "a_b")] {
            assert_eq!(kept(shown, "", text), Kept::Part, "{shown} of {text}");
        }
    }

    #[test]
    fn the_keys_of_another_layout_are_no_form_an_app_gives_the_text() {
        let typed = [
            ("yebraß1-z", "zebra-1/y"),
            ("wébrq)&!y", "zebra-1/y"),
            ("ㅋ듁ㅁ-1/ㅛ", "zebra-1/y"),
            ("ぜbらー1・y", "zebra-1/y"),
            ("httpsÖ--e2e.dev", "https://e2e.dev"),
            ("snake?case", "snake_case"),
            ("item(", "item5"),
            ("&é\"", "123"),
            ("1ß2", "1-2"),
        ];
        for (shown, text) in typed {
            assert_eq!(kept(shown, "", text), Kept::Part, "{shown} of {text}");
        }
        // What an app adds, and what it writes in its own way.
        for (shown, text) in [("Ada Lovelace", "ada"), ("$1,000.00", "1000"), ("say “hi”", "say \"hi\""), ("hello-world", "hello world")] {
            assert_eq!(kept(shown, "", text), Kept::Whole, "{shown} of {text}");
        }
        assert_eq!(kept("***", "", "a12"), Kept::Unsure, "a mask");
    }

    #[test]
    fn a_format_hides_neither_a_lost_key_nor_the_old_text() {
        assert_eq!([kept("555-123", "", "5551234"), kept("$1,00", "", "1000"), kept("555-1234", "", "5551234")], [Kept::Unsure, Kept::Unsure, Kept::Whole]);
        assert_eq!(kept("Dec 24, 2026", "", "2026-12-24"), Kept::Whole, "a text of the app's own");
        let old = "grace hopper";
        for shown in ["grace hopperAda", "grace hopperada", "Adagrace hopper", "grace Adahopper"] {
            assert_eq!(kept(shown, old, "Ada"), Kept::Unsure, "{shown}");
        }
        assert_eq!((kept(old, old, "Ada"), kept("Ada", old, "Ada")), (Kept::Old, Kept::Whole));
    }

    #[test]
    fn an_old_text_that_came_back_is_told_from_a_new_one_in_the_same_form() {
        for (shown, text) in [("ADA", "ada"), ("555-1234", "5551234"), ("1234", "123456")] {
            assert!(is_form_of(shown, text), "{shown} of {text}");
        }
        for (shown, text) in [("12", "21"), ("34", "12"), ("Bob", "Ada"), ("-", "+")] {
            assert!(!is_form_of(shown, text), "{shown} of {text}");
        }
    }
}
