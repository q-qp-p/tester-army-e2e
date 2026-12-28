//! What a call answers: its data, or a failure with a code and whether
//! anything reached the app. The JavaScript side translates the code onto
//! the engine's error contract, and reads `delivery` to tell an input that
//! was refused from one that may have landed.

use serde_json::{Value, json};

/// Whether a failed input may have reached the app.
///
/// The line is drawn at the app's content: text typed, a value set, a press,
/// a selection, an item chosen, focus moved into a control, or a list
/// scrolled to bring a control into view. Bringing a
/// window forward, and opening a list's menu that closed again with nothing
/// chosen, change nothing the app keeps, so a failure after only those is
/// still `NotDelivered`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    /// Nothing reached the app's content, so the caller may try another way.
    NotDelivered,
    /// Something was sent, and its effect could not be confirmed.
    Unknown,
}

/// A failure, with a code from the closed list the JavaScript side maps.
#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
    pub delivery: Delivery,
    pub details: Option<Value>,
}

impl Failure {
    /// A failure that sent nothing.
    pub fn refused(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), delivery: Delivery::NotDelivered, details: None }
    }

    /// A failure after input may have reached the app.
    pub fn unconfirmed(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), delivery: Delivery::Unknown, details: None }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    /// The same failure, marked as one that may have reached the app.
    pub fn delivered(mut self) -> Self {
        self.delivery = Delivery::Unknown;
        self
    }

    pub fn timeout(what: &str) -> Self {
        Self::refused(codes::TIMEOUT, format!("{what} ran out of time"))
    }
}

/// Every code a failure carries.
pub mod codes {
    pub const STALE_REF: &str = "STALE_REF";
    pub const ELEMENT_NOT_FOUND: &str = "ELEMENT_NOT_FOUND";
    pub const ACTION_NOT_SUPPORTED: &str = "ACTION_NOT_SUPPORTED";
    pub const ACTION_FAILED: &str = "ACTION_FAILED";
    pub const APP_NOT_FOUND: &str = "APP_NOT_FOUND";
    pub const WINDOW_NOT_FOUND: &str = "WINDOW_NOT_FOUND";
    pub const APP_UNRESPONSIVE: &str = "APP_UNRESPONSIVE";
    // Windows asks for no permission.
    #[cfg_attr(windows, allow(dead_code))]
    pub const PERM_DENIED: &str = "PERM_DENIED";
    pub const POLICY_DENIED: &str = "POLICY_DENIED";
    pub const TIMEOUT: &str = "TIMEOUT";
    pub const INVALID_ARGS: &str = "INVALID_ARGS";
    pub const INTERNAL: &str = "INTERNAL";
}

pub type Outcome<T> = Result<T, Failure>;

/// How many available option labels a missing-option error lists before summarizing the rest.
pub const MAX_LISTED_OPTIONS: usize = 20;

/// Maximum Unicode scalar values shown for a single listed option label before truncating with `…`.
pub const MAX_LISTED_OPTION_CHARS: usize = 80;

fn truncate_option_label(label: &str) -> String {
    let mut chars = label.chars();
    let prefix: String = chars.by_ref().take(MAX_LISTED_OPTION_CHARS).collect();
    if chars.next().is_some() { format!("{prefix}…") } else { prefix }
}

/// Formats a missing-option failure message, appending a deduplicated, bounded list of non-empty
/// available option labels when any exist.
pub fn missing_option_message(subject: &str, wanted: &str, available: &[String]) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut unique: Vec<&str> = Vec::new();
    for raw in available {
        if raw.trim().is_empty() {
            continue;
        }
        if seen.insert(raw.as_str()) {
            unique.push(raw.as_str());
        }
    }
    let base = format!("{subject} has no option \"{wanted}\"");
    if unique.is_empty() {
        return base;
    }
    let shown: Vec<String> = unique.iter().take(MAX_LISTED_OPTIONS).map(|label| format!("\"{}\"", truncate_option_label(label))).collect();
    let extra = unique.len().saturating_sub(MAX_LISTED_OPTIONS);
    if extra > 0 { format!("{base} (available: {}, and {extra} more)", shown.join(", ")) } else { format!("{base} (available: {})", shown.join(", ")) }
}

/// The envelope a call resolves with: `{ ok, data }` or `{ ok, error }`.
pub fn envelope(outcome: Outcome<Value>) -> Value {
    match outcome {
        Ok(data) => json!({ "ok": true, "data": data }),
        Err(failure) => {
            let delivery = match failure.delivery {
                Delivery::NotDelivered => "not_delivered",
                Delivery::Unknown => "delivered_unverified",
            };
            let mut error = json!({
                "code": failure.code,
                "message": failure.message,
                "disposition": { "delivery": delivery },
            });
            if let Some(details) = failure.details {
                error["details"] = details;
            }
            json!({ "ok": false, "error": error })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_LISTED_OPTION_CHARS, MAX_LISTED_OPTIONS, missing_option_message};

    #[test]
    fn formats_missing_option_without_available_list_when_empty_or_blank() {
        assert_eq!(missing_option_message("the list", "Arial", &[]), "the list has no option \"Arial\"");
        assert_eq!(missing_option_message("the list", "Arial", &["".into(), "   ".into()]), "the list has no option \"Arial\"");
    }

    #[test]
    fn deduplicates_and_preserves_order_of_available_options() {
        let options: Vec<String> = ["Helvetica", "", "Times", "Helvetica", "   ", "Menlo"].into_iter().map(str::to_owned).collect();
        assert_eq!(missing_option_message("the list", "Arial", &options), "the list has no option \"Arial\" (available: \"Helvetica\", \"Times\", \"Menlo\")");
    }

    #[test]
    fn bounds_available_options_at_max_listed_options() {
        let exact: Vec<String> = (1..=MAX_LISTED_OPTIONS).map(|index| format!("Opt {index}")).collect();
        let exact_message = missing_option_message("the list", "Missing", &exact);
        assert!(exact_message.contains("\"Opt 1\""));
        assert!(exact_message.contains(&format!("\"Opt {MAX_LISTED_OPTIONS}\"")));
        assert!(!exact_message.contains("more)"), "{exact_message}");

        let overflow: Vec<String> = (1..=MAX_LISTED_OPTIONS + 5).map(|index| format!("Opt {index}")).collect();
        let overflow_message = missing_option_message("the list", "Missing", &overflow);
        assert!(overflow_message.contains(&format!("\"Opt {MAX_LISTED_OPTIONS}\", and 5 more)")), "{overflow_message}");
        assert!(!overflow_message.contains(&format!("\"Opt {}\"", MAX_LISTED_OPTIONS + 1)), "{overflow_message}");
    }

    #[test]
    fn truncates_overlong_option_labels_at_char_boundary() {
        let long = "é".repeat(MAX_LISTED_OPTION_CHARS + 10);
        let message = missing_option_message("the list", "Missing", &[long]);
        let expected_prefix = "é".repeat(MAX_LISTED_OPTION_CHARS);
        assert_eq!(message, format!("the list has no option \"Missing\" (available: \"{expected_prefix}…\")"));
    }
}
