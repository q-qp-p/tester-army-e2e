//! Which fields are passwords. The engine never says: its views show a password as it is, and only the keyboard's side tells
//! what a field takes, once the field has the focus. So a text is held back until its field is known to be no password.

use super::tree::{Field, FieldId, Views};
use crate::android::protocol::bits;
use crate::call::Call;
use crate::types::{DriverFailure, Outcome};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// Compose tells the keyboard of a new focus some frames late, and until then the keyboard still has the last field's type.
/// An app that answers twice this far apart, with nothing changed, is done with that.
pub const LASTS: Duration = Duration::from_millis(100);

type Key = (String, FieldId);

/// The keyboard's side of the field with the focus.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ime {
    /// Counts the fields that asked for the keyboard.
    pub starts: u64,
    /// `EditorInfo.inputType`, zero when nothing takes text.
    pub kind: u32,
    /// An app wants the keyboard up.
    pub requested: bool,
    /// The number of the view that asked, all ones when it has none.
    view: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImeState {
    start_inputs: u64,
    editor_input_type: String,
    #[serde(default)]
    ime_requested_visible: bool,
    last_start_input: Option<String>,
}

fn hex(text: &str) -> Option<u32> {
    let digits = text.strip_prefix("0x")?;
    u32::from_str_radix(&digits[..digits.find(|char: char| !char.is_ascii_hexdigit()).unwrap_or(digits.len())], 16).ok()
}

impl Ime {
    /// `answer` is the engine's to `input ime`.
    pub fn read(answer: &[u8], call: &Call) -> Outcome<Self> {
        let unknown = || DriverFailure::engine(format!("{}: the apksim engine described its keyboard in a way this driver does not know", call.label()));
        let state: ImeState = serde_json::from_slice(answer).map_err(|_| unknown())?;
        let kind = hex(&state.editor_input_type).ok_or_else(unknown)?;
        let view = state.last_start_input.as_deref().and_then(|start| hex(start.rsplit_once("fieldId=")?.1)).unwrap_or_default();
        Ok(Self { starts: state.start_inputs, kind, requested: state.ime_requested_visible, view })
    }

    fn is_of(&self, field: &FieldId) -> bool {
        const NONE: u32 = u32::MAX;
        match field {
            FieldId::Virtual(_) => self.view == NONE,
            FieldId::Named(name) => name.strip_prefix('#').and_then(hex).map_or(self.view != 0 && self.view != NONE, |number| number == self.view),
        }
    }
}

/// The type of the field that a text went to, from the answer to it. The answer repeats the text, which can look like one.
pub fn kind_in(answer: &str) -> Option<u32> {
    hex(answer.rsplit_once("inputType=")?.1)
}

/// Whether `InputType` says that others should not read along. A password that its app shows counts too.
pub fn is_secret(kind: u32) -> bool {
    const TEXT: u32 = 1;
    const NUMBER: u32 = 2;
    matches!((kind & 0xf, kind & 0xff0), (TEXT, 0x80 | 0x90 | 0xe0) | (NUMBER, 0x10))
}

/// Whether a text is what a field shows in place of a password, as one of Compose does whose type says nothing.
fn is_masked(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|char| matches!(char, '•' | '●' | '∙' | '·' | '⬤' | '*' | '＊'))
}

struct Watched {
    key: Key,
    ime: Ime,
    since: Instant,
}

#[derive(Default)]
pub struct Secrets {
    /// Whether a field is a password. One that was stays one, though its app may show it and change its type. A plain one is
    /// unknown again as soon as the keyboard's side says password while it has the focus, be it this field's or still the last one's.
    known: HashMap<Key, bool>,
    /// How often the keyboard was asked for when a field was last seen without the focus.
    elsewhere: HashMap<Key, u64>,
    /// The field with the focus, and since when nothing changed about it.
    watched: Option<Watched>,
}

impl Secrets {
    /// Takes one look at the fields and, after it, at the keyboard.
    pub fn look(&mut self, views: &Views, ime: Ime, at: Instant) {
        // The next field of a name that is gone can be another one.
        let there: HashSet<&Key> = views.fields.iter().filter_map(|field| field.key.as_ref()).collect();
        self.known.retain(|key, _| there.contains(key));
        self.elsewhere.retain(|key, _| there.contains(key));
        let mut focused = None;
        for field in &views.fields {
            let Some(key) = &field.key else { continue };
            let node = &views.tree.windows[field.window].nodes[field.node];
            if node.has(bits::FOCUSED) {
                focused = Some(key);
            } else {
                self.elsewhere.insert(key.clone(), ime.starts);
            }
            if node.text.as_deref().is_some_and(is_masked) {
                self.known.insert(key.clone(), true);
            }
        }
        if let Some(key) = focused.filter(|_| is_secret(ime.kind)) {
            self.known.retain(|known, secret| *secret || known != key);
        }
        let Some(key) = focused.filter(|key| ime.kind != 0 && ime.is_of(&key.1)) else {
            self.watched = None;
            return;
        };
        match &self.watched {
            Some(watched) if watched.key == *key && watched.ime.starts == ime.starts && watched.ime.kind == ime.kind => {
                let is_new = self.elsewhere.get(key).is_none_or(|starts| ime.starts > *starts);
                if is_new && at.saturating_duration_since(watched.since) >= LASTS {
                    self.learn(&key.clone(), ime.kind);
                }
            }
            _ => self.watched = Some(Watched { key: key.clone(), ime, since: at }),
        }
    }

    /// Takes the type a field is known to have, as after a text went to it and shows there.
    pub fn learn(&mut self, key: &Key, kind: u32) {
        if kind != 0 {
            *self.known.entry(key.clone()).or_insert(false) |= is_secret(kind);
        }
    }

    pub fn is_password(&self, field: &Field) -> bool {
        self.may_show(field) == Some(false)
    }

    /// Nothing while the field is unknown.
    pub fn may_show(&self, field: &Field) -> Option<bool> {
        self.known.get(field.key.as_ref()?).map(|secret| !secret)
    }

    /// Marks the passwords, and takes the text out of them and of every field that may be one.
    pub fn hide(&self, views: &mut Views) {
        let mut unknown = 0;
        for field in &views.fields {
            let node = &mut views.tree.windows[field.window].nodes[field.node];
            let shows = self.may_show(field);
            if shows == Some(true) || (shows.is_none() && node.text.is_none()) {
                continue;
            }
            unknown += u32::from(shows.is_none());
            node.bits |= bits::PASSWORD;
            node.text = None;
        }
        if unknown > 0 {
            views.warnings.push(format!(
                "the text of {unknown} field(s) is held back as if it were a password: apksim does not tell which fields are until they had the focus"
            ));
        }
    }
}
