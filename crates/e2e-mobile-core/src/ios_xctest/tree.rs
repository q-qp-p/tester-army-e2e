//! Turns the runner's snapshot into the engine's.
//!
//! The runner reports what accessibility says and decides nothing. What a tap reaches, what the keyboard covers, and
//! what React Native means by a value are worked out here.

use crate::ios_tree::{ElementType, Spoken, spoken, subtree_ends, toggled};
use crate::types::{CoordinateUnit, KeyboardInfo, Orientation, Point, RawNode, RawSnapshot, Rect, ViewportSize};
use serde::Deserialize;
use serde::de::{Deserializer, Error, IgnoredAny, SeqAccess, Visitor};
use std::ops::Range;

pub const SPRINGBOARD: &str = "com.apple.springboard";

/// What the runner answers to `snapshot`.
#[derive(Debug, Deserialize)]
pub struct Capture {
    pub app: String,
    /// `UIInterfaceOrientation`'s raw value, or 0 when the runner cannot read it.
    orientation: u8,
    scale: f64,
    /// The display in points, whichever way the runner itself is turned.
    screen: (f64, f64),
    truncated: bool,
    #[serde(rename = "keyboardTruncated")]
    keyboard_truncated: Option<bool>,
    nodes: Vec<Row>,
}

#[derive(Debug, Default)]
struct Row {
    depth: u32,
    kind: u32,
    flags: u32,
    rect: Rect,
    /// The identifier, label, value, and placeholder. Trailing empty ones are left out.
    texts: [Option<String>; 4],
}

impl<'de> Deserialize<'de> for Row {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Cells;
        impl<'de> Visitor<'de> for Cells {
            type Value = Row;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a node's row")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut cells: A) -> Result<Row, A::Error> {
                fn next<'de, T: Deserialize<'de>, A: SeqAccess<'de>>(cells: &mut A) -> Result<T, A::Error> {
                    cells.next_element()?.ok_or_else(|| A::Error::custom("a node's row is short"))
                }
                let mut row = Row { depth: next(&mut cells)?, kind: next(&mut cells)?, flags: next(&mut cells)?, ..Row::default() };
                // The runner has no number for a frame that is not finite. An empty one keeps the node, and lets no tap at it.
                let frame: [Option<f64>; 4] = [next(&mut cells)?, next(&mut cells)?, next(&mut cells)?, next(&mut cells)?];
                if let [Some(x), Some(y), Some(width), Some(height)] = frame {
                    row.rect = Rect { x, y, width, height };
                }
                for text in &mut row.texts {
                    let Some(read) = cells.next_element::<String>()? else { return Ok(row) };
                    *text = (!read.is_empty()).then_some(read);
                }
                while cells.next_element::<IgnoredAny>()?.is_some() {}
                Ok(row)
            }
        }
        deserializer.deserialize_seq(Cells)
    }
}

pub fn takes_text(role: &str) -> bool {
    matches!(role, "TextField" | "SecureTextField" | "SearchField" | "TextView")
}

fn scrolls(role: &str) -> bool {
    matches!(role, "ScrollView" | "Table" | "CollectionView" | "WebView")
}

fn node(index: usize, row: Row) -> RawNode {
    let role = ElementType::from_raw(row.kind).name();
    let [identifier, label, value, placeholder] = row.texts;
    let mut node = RawNode::new(index as u32, row.depth, role);
    node.rect = row.rect;
    node.enabled = row.flags & 1 == 0;
    node.selected = row.flags & 2 != 0;
    node.focused = row.flags & 4 != 0;
    node.heading = row.flags & 8 != 0;
    node.scrollable = scrolls(role);
    node.overflows = node.scrollable && row.flags & 16 != 0;
    node.secure = role == "SecureTextField";
    match role {
        "Switch" | "Toggle" | "CheckBox" | "RadioButton" => node.checked = value.as_deref().and_then(toggled),
        role if takes_text(role) => node.hint_showing = placeholder.is_some() && (value == placeholder || value.is_none()),
        "Other" | "Button" => {
            let Spoken { role, checked } = value.as_deref().map(spoken).unwrap_or_default();
            node.role_description = role.map(Into::into);
            node.checked = checked;
        }
        _ => {}
    }
    node.identifier = identifier;
    node.label = label;
    node.placeholder = placeholder;
    node.value = value.filter(|_| !node.secure);
    node
}

/// Whether a web view shows a page, and not its scroll bars alone.
pub fn has_web_content(nodes: &[RawNode]) -> bool {
    let ends = subtree_ends(nodes);
    let page = |at: usize| nodes[at + 1..ends[at]].iter().any(|node| node.label.is_some() && scroll_bar(node).is_none());
    (0..nodes.len()).any(|at| nodes[at].role == "WebView" && page(at))
}

/// Whether an element at a place belongs to an alert or a sheet.
pub fn is_presented(nodes: &[RawNode], rect: Rect) -> bool {
    let ends = subtree_ends(nodes);
    let presented = |at: usize| matches!(nodes[at].role.as_str(), "Alert" | "Sheet") && !nodes[at].rect.is_empty();
    (0..nodes.len()).filter(|at| presented(*at)).any(|at| nodes[at..ends[at]].iter().any(|node| node.rect == rect))
}

/// The first alert on the screen.
pub fn alert(nodes: &[RawNode]) -> Option<usize> {
    nodes.iter().position(|node| node.role == "Alert" && !node.rect.is_empty())
}

impl Capture {
    /// How many characters the password field that has the focus holds, or else the one at a point: it shows a dot for each.
    /// The count alone leaves here, and never the value.
    pub fn secret_length(&self, point: Point) -> Option<usize> {
        let secret = |row: &&Row| ElementType::from_raw(row.kind) == ElementType::SecureTextField;
        let fields = || self.nodes.iter().filter(secret);
        let field = fields().rfind(|row| row.flags & 4 != 0).or_else(|| fields().rfind(|row| row.rect.contains(point)))?;
        let [.., value, placeholder] = &field.texts;
        Some(value.as_ref().filter(|value| Some(*value) != placeholder.as_ref()).map_or(0, |value| value.chars().count()))
    }

    pub fn into_snapshot(mut self, capture_ms: f64) -> RawSnapshot {
        let root = self.nodes.first().map(|row| row.rect).unwrap_or_default();
        let orientation = match self.orientation {
            1 => Orientation::Portrait,
            2 => Orientation::PortraitUpsideDown,
            3 => Orientation::LandscapeLeft,
            4 => Orientation::LandscapeRight,
            _ if root.width > root.height => Orientation::LandscapeLeft,
            _ => Orientation::Portrait,
        };
        let (mut short, mut long) = (self.screen.0.min(self.screen.1), self.screen.0.max(self.screen.1));
        // An iPhone on its side can report a display smaller than the app that fills it. A window on an iPad is never larger.
        let sideways = matches!(orientation, Orientation::LandscapeLeft | Orientation::LandscapeRight);
        if sideways && (root.x, root.y) == (0.0, 0.0) && root.width >= long && root.height >= short {
            (short, long) = (root.height, root.width);
        }
        let viewport = match orientation {
            Orientation::Portrait | Orientation::PortraitUpsideDown => ViewportSize { width: short, height: long },
            Orientation::LandscapeLeft | Orientation::LandscapeRight => ViewportSize { width: long, height: short },
        };
        if self.app == SPRINGBOARD {
            let frames = self.nodes.iter_mut().map(|row| (row.depth, &mut row.rect));
            crate::facing::face_user(frames, orientation, ViewportSize { width: short, height: long });
        }
        let mut nodes: Vec<RawNode> = self.nodes.into_iter().enumerate().map(|(index, row)| node(index, row)).collect();
        let ends = subtree_ends(&nodes);
        let keyboard = mark_keyboard(&mut nodes, &ends, viewport, self.keyboard_truncated.unwrap_or(self.truncated));
        mark_hidden(&mut nodes, &ends);
        mark_hittable(&mut nodes, &ends, viewport, keyboard);
        mark_invisible(&mut nodes, viewport);
        RawSnapshot {
            app_name: nodes.first().and_then(|root| root.label.clone()),
            app_bundle_id: (!self.app.is_empty()).then_some(self.app),
            nodes,
            hidden_secure: None,
            viewport,
            scale: self.scale,
            unit: CoordinateUnit::Pt,
            orientation,
            keyboard,
            truncated: self.truncated,
            warnings: Vec::new(),
            capture_ms,
        }
    }
}

/// Finds the keyboard, its suggestion bar included, and marks its nodes.
fn mark_keyboard(nodes: &mut [RawNode], ends: &[usize], viewport: ViewportSize, keyboard_truncated: bool) -> KeyboardInfo {
    let screen = viewport.rect();
    let mut frame: Option<Rect> = None;
    let mut keys = false;
    let mut at = 0;
    while at < nodes.len() {
        let keyboard = nodes[at].role == "Keyboard";
        if !keyboard && nodes[at].identifier.as_deref() != Some("SystemInputAssistantView") {
            at += 1;
            continue;
        }
        let end = ends[at];
        let shown = nodes[at].rect.clip(&screen);
        if !shown.is_empty() {
            keys |= keyboard;
            frame = Some(frame.map_or(shown, |frame| frame.union(&shown)));
        }
        nodes[at..end].iter_mut().for_each(|node| node.on_keyboard = true);
        if let Some(frame) = frame.as_mut().filter(|_| keyboard && !shown.is_empty()) {
            // The keys that switch the keyboard and dictate are under it, and beside it in its window.
            let window = (0..at).rfind(|&window| nodes[window].role == "Window" && ends[window] > at).map_or(at..at, |window| window + 1..ends[window]);
            for node in &mut nodes[window] {
                let within_keyboard_width = node.rect.x < shown.x + shown.width && node.rect.x + node.rect.width > shown.x;
                if matches!(node.role.as_str(), "Button" | "Key")
                    && node.rect.height < screen.height * 0.4
                    && node.rect.center().y >= shown.y + shown.height
                    && node.rect.overlaps(&screen)
                    && within_keyboard_width
                {
                    node.on_keyboard = true;
                    if shown.width >= screen.width * 0.95 {
                        *frame = frame.union(&node.rect.clip(&screen));
                    }
                }
            }
        }
        at = end;
    }
    match frame {
        // With a hardware keyboard attached, the suggestion bar alone is no keyboard.
        Some(frame) if keys => KeyboardInfo::Visible { frame },
        _ if keyboard_truncated => KeyboardInfo::Unknown,
        _ => KeyboardInfo::Absent,
    }
}

/// Says which vertical scrollers have content above or below, from where their children are and from the scroll bar.
fn mark_hidden(nodes: &mut [RawNode], ends: &[usize]) {
    for at in 0..nodes.len() {
        if !nodes[at].scrollable || nodes[at].rect.is_empty() {
            continue;
        }
        let frame = nodes[at].rect;
        let (top, bottom) = (frame.y, frame.y + frame.height);
        let (mut above, mut below) = (false, false);
        for child in &nodes[at + 1..ends[at]] {
            let rect = child.rect;
            if rect.is_empty() || child.on_keyboard {
                continue;
            }
            if let Some(bar) = scroll_bar(child) {
                if bar.vertical && bar.pages > 1 {
                    above |= bar.position > 0.0;
                    below |= bar.position < 100.0;
                }
            } else if rect.x < frame.x + frame.width && rect.x + rect.width > frame.x {
                above |= rect.y + rect.height <= top;
                below |= rect.y >= bottom;
            }
        }
        (nodes[at].hidden_above, nodes[at].hidden_below) = (above, below);
    }
}

struct ScrollBar {
    vertical: bool,
    /// How far along it is, in percent.
    position: f64,
    pages: u32,
}

/// Reads a scroll bar. It names itself in the user's language (`Vertical scroll bar, 2 pages`), so its shape, its number of
/// pages, and its value say what it is.
fn scroll_bar(node: &RawNode) -> Option<ScrollBar> {
    let Rect { width, height, .. } = node.rect;
    if !matches!(node.role.as_str(), "Other" | "ScrollBar") || width.min(height) > 40.0 {
        return None;
    }
    let position = node.value.as_deref()?.strip_suffix('%')?.trim_end().parse().ok()?;
    let pages: String = node.label.as_deref()?.chars().skip_while(|char| !char.is_ascii_digit()).take_while(char::is_ascii_digit).collect();
    Some(ScrollBar { vertical: height > width, position, pages: pages.parse().ok()? })
}

/// Marks what a tap at its own center reaches.
fn mark_hittable(nodes: &mut [RawNode], ends: &[usize], viewport: ViewportSize, keyboard: KeyboardInfo) {
    let alert = alert(nodes).map(|at| at..ends[at]);
    let bars: Vec<Bar> = (0..nodes.len()).filter_map(|at| Bar::at(nodes, ends, at, viewport)).collect();
    // The scrollers around the current node, with their depth, frame, and whether they clip to their bounds.
    let mut around: Vec<(u32, Rect, bool)> = Vec::new();
    for (at, node) in nodes.iter_mut().enumerate() {
        while around.last().is_some_and(|(outer, ..)| *outer >= node.depth) {
            around.pop();
        }
        let center = node.rect.center();
        let under_keyboard = matches!(keyboard, KeyboardInfo::Visible { frame } if !node.on_keyboard && frame.contains(center));
        let behind_alert = alert.as_ref().is_some_and(|alert| !alert.contains(&at));
        let under_bar = !around.is_empty() && bars.iter().any(|bar| bar.covers(at, center));
        let shown = !node.rect.is_empty() && viewport.contains(center) && around.iter().all(|(_, frame, clips)| !*clips || frame.contains(center));
        node.hittable = node.enabled && shown && !under_keyboard && !behind_alert && !under_bar;
        if node.scrollable && !node.rect.is_empty() {
            around.push((node.depth, node.rect, !node.overflows));
        }
    }
}

/// Marks what is wholly scrolled away or off the screen, since iOS does not say so. What still shows a child is not.
fn mark_invisible(nodes: &mut [RawNode], viewport: ViewportSize) {
    let screen = viewport.rect();
    // The scrollers around the current node, with their depth and the part of them that shows.
    let mut around: Vec<(u32, Rect)> = Vec::new();
    let mut parents: Vec<usize> = Vec::new();
    for at in 0..nodes.len() {
        let depth = nodes[at].depth;
        while around.last().is_some_and(|(outer, _)| *outer >= depth) {
            around.pop();
        }
        while parents.last().is_some_and(|parent| nodes[*parent].depth >= depth) {
            parents.pop();
        }
        let part = nodes[at].rect.clip(around.last().map_or(&screen, |(_, part)| part));
        let empty = nodes[at].rect.is_empty();
        nodes[at].invisible = !empty && part.is_empty();
        if !empty && !part.is_empty() {
            for parent in parents.iter().rev() {
                nodes[*parent].invisible = false;
            }
        }
        if nodes[at].scrollable && !nodes[at].overflows && !empty {
            around.push((depth, part));
        }
        parents.push(at);
    }
}

/// A bar along an edge of the screen, which the content of a scroller slides under.
struct Bar {
    /// The bar and what is in it.
    nodes: Range<usize>,
    /// The content the bar belongs to: the largest container around it inside its window. A sheet over that content has a
    /// branch of its own, which the bar does not cover.
    over: Range<usize>,
    rect: Rect,
}

impl Bar {
    fn at(nodes: &[RawNode], ends: &[usize], at: usize, viewport: ViewportSize) -> Option<Self> {
        let bar = &nodes[at];
        // A toolbar can span the screen and hold nothing but its buttons.
        if !matches!(bar.role.as_str(), "NavigationBar" | "TabBar" | "Toolbar") || bar.rect.height >= viewport.height / 4.0 {
            return None;
        }
        let mut depth = bar.depth;
        let mut owner = None;
        for (position, node) in nodes[..at].iter().enumerate().rev() {
            if node.depth >= depth {
                continue;
            }
            if matches!(node.role.as_str(), "Window" | "Application") {
                break;
            }
            depth = node.depth;
            owner = Some(position);
        }
        let owner = owner?;
        Some(Self { nodes: at..ends[at], over: owner..ends[owner], rect: bar.rect })
    }

    fn covers(&self, at: usize, center: Point) -> bool {
        self.over.contains(&at) && !self.nodes.contains(&at) && self.rect.contains(center)
    }
}

/// Puts a system alert, which SpringBoard draws, over the app it covers. Without an app, the alert is the whole tree.
pub fn over(app: Option<RawSnapshot>, mut system: RawSnapshot, alert: usize) -> RawSnapshot {
    let end = subtree_ends(&system.nodes)[alert];
    let truncated = system.truncated;
    let shift = system.nodes[alert].depth.saturating_sub(1);
    let mut shown: Vec<RawNode> = system.nodes.drain(alert..end).collect();
    for node in &mut shown {
        node.depth -= shift.min(node.depth);
        node.bundle_id = Some(SPRINGBOARD.into());
    }
    let mut under = app.unwrap_or_else(|| {
        system.nodes.truncate(1);
        system
    });
    under.truncated |= truncated;
    under.nodes.iter_mut().for_each(|node| node.hittable = false);
    under.nodes.append(&mut shown);
    number(&mut under.nodes);
    under
}

/// Leaves out what only holds text or layout. The nodes that stay close up, so each is under the nearest one that also stayed.
pub fn keep_interactive(nodes: &mut Vec<RawNode>) {
    let mut kept: Vec<RawNode> = Vec::new();
    // The depths, before and after, of the kept nodes around the current one.
    let mut around: Vec<(u32, u32)> = Vec::new();
    for at in 0..nodes.len() {
        let leaf = nodes.get(at + 1).is_none_or(|next| next.depth <= nodes[at].depth);
        if at > 0 && !is_interactive(&nodes[at], leaf) {
            continue;
        }
        let mut node = nodes[at].clone();
        while around.last().is_some_and(|(before, _)| *before >= node.depth) {
            around.pop();
        }
        let depth = around.last().map_or(0, |(_, after)| after + 1);
        around.push((node.depth, depth));
        node.depth = depth;
        kept.push(node);
    }
    number(&mut kept);
    *nodes = kept;
}

fn is_interactive(node: &RawNode, leaf: bool) -> bool {
    match node.role.as_str() {
        "StaticText" | "Image" | "Window" | "Group" | "NavigationBar" | "TabBar" | "Toolbar" | "StatusBar" | "ScrollBar" | "ActivityIndicator"
        | "ProgressIndicator" | "PageIndicator" | "LayoutArea" | "LayoutItem" | "Any" | "Table" | "CollectionView" | "ScrollView" => {
            node.scrollable && (node.hidden_above || node.hidden_below)
        }
        // An app's own control: accessibility hides what is inside it, and keeps its label.
        "Other" => node.role_description.is_some() || node.checked.is_some() || leaf && node.label.is_some() && scroll_bar(node).is_none(),
        _ => true,
    }
}

fn number(nodes: &mut [RawNode]) {
    for (index, node) in nodes.iter_mut().enumerate() {
        node.index = index as u32;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Checked, Mixed};
    use serde_json::{Value, json};

    fn snapshot(orientation: u8, rows: Value) -> RawSnapshot {
        let capture =
            json!({ "app": "com.example.shop", "orientation": orientation, "scale": 3.0, "screen": [400.0, 800.0], "truncated": false, "nodes": rows });
        serde_json::from_value::<Capture>(capture).unwrap().into_snapshot(1.0)
    }

    /// The labels of what a tap reaches.
    fn hittable(snapshot: &RawSnapshot) -> Vec<&str> {
        snapshot.nodes.iter().filter(|node| node.hittable).filter_map(|node| node.label.as_deref()).collect()
    }

    #[test]
    fn a_row_becomes_a_node_and_its_missing_texts_stay_missing() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800, "", "Shop"],
                [1, 9, 3, 10, 20, 100, 40, "buy"],
                [1, 48, 8, 0, 0, 1, 1, "", "Title", "", "", "later"],
                [1, 999, 0, 0, 0, 0, 0]
            ]),
        );
        assert_eq!((read.app_name.as_deref(), read.app_bundle_id.as_deref()), (Some("Shop"), Some("com.example.shop")));
        let button = &read.nodes[1];
        assert_eq!((button.role.as_str(), button.identifier.as_deref(), button.label.as_deref(), button.index), ("Button", Some("buy"), None, 1));
        assert!(!button.enabled && button.selected && !button.hittable);
        assert!(read.nodes[2].heading);
        assert_eq!(read.nodes[3].role, "Other");
        assert!(serde_json::from_value::<Row>(json!([1, 9, 0, 10])).is_err());
    }

    /// SpringBoard turns with the device, and the window of its alert does not.
    #[test]
    fn a_system_alert_is_where_the_user_sees_it_in_landscape() {
        let rows = json!([
            [0, 2, 0, 0, 0, 800, 400],
            [1, 4, 0, 0, 0, 1200, 2400],
            [1, 4, 0, 0, 0, 400, 800],
            [2, 7, 0, 30, 240, 360, 320, "", "Allow location?"],
            [3, 9, 0, 40, 260, 50, 280, "", "Don\u{2019}t Allow"]
        ]);
        let read = |app: &str, orientation: u8| {
            let capture = json!({ "app": app, "orientation": orientation, "scale": 3.0, "screen": [400.0, 800.0], "truncated": false, "nodes": rows });
            serde_json::from_value::<Capture>(capture).unwrap().into_snapshot(1.0)
        };
        let left = read(SPRINGBOARD, 3);
        assert_eq!(left.nodes[3].rect, Rect { x: 240.0, y: 10.0, width: 320.0, height: 360.0 });
        assert_eq!(left.nodes[4].rect, Rect { x: 260.0, y: 310.0, width: 280.0, height: 50.0 });
        assert!(left.nodes[4].hittable);
        assert_eq!(read(SPRINGBOARD, 4).nodes[4].rect, Rect { x: 260.0, y: 40.0, width: 280.0, height: 50.0 });
        // An app's frames are the user's already.
        assert_eq!(read("com.example.shop", 3).nodes[4].rect, Rect { x: 40.0, y: 260.0, width: 50.0, height: 280.0 });
    }

    #[test]
    fn a_frame_that_is_no_number_costs_its_own_node_and_no_other() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 9, 0, null, 100, 400, 40, "", "Broken"],
                [2, 9, 0, 0, null, null, null, "", "Inside"],
                [1, 9, 0, 0, 200, 400, 40, "", "Fine"]
            ]),
        );
        assert_eq!(read.nodes.iter().map(|node| node.depth).collect::<Vec<_>>(), [0, 1, 2, 1]);
        assert_eq!((read.nodes[1].rect, read.nodes[2].rect), (Rect::default(), Rect::default()));
        assert_eq!(hittable(&read), ["Fine"]);
    }

    #[test]
    fn a_password_field_tells_how_long_its_content_is() {
        let length = |value: &str, placeholder: &str| {
            let rows = json!([[0, 2, 0, 0, 0, 400, 800], [1, 50, 4, 0, 100, 400, 40, "", "", value, placeholder]]);
            let capture = json!({ "app": "a", "orientation": 1, "scale": 3.0, "screen": [400.0, 800.0], "truncated": false, "nodes": rows });
            serde_json::from_value::<Capture>(capture).unwrap().secret_length(Point { x: 1.0, y: 1.0 })
        };
        assert_eq!([length("\u{2022}\u{2022}\u{2022}", "PIN"), length("PIN", "PIN"), length("", "")], [Some(3), Some(0), Some(0)]);
    }

    #[test]
    fn what_react_native_spells_into_a_value_becomes_a_role_and_a_state() {
        let state = |kind: u32, value: &str| {
            let node = snapshot(1, json!([[0, kind, 0, 0, 0, 10, 10, "", "Label", value]])).nodes.remove(0);
            (node.role_description, node.checked, node.value)
        };
        let (on, off, mixed) = (Some(Checked::State(true)), Some(Checked::State(false)), Some(Checked::Mixed(Mixed::Mixed)));
        assert_eq!(state(1, "checkbox, checked"), (Some("checkbox".into()), on, Some("checkbox, checked".into())));
        assert_eq!(state(1, "checkbox, mixed").1, mixed);
        assert_eq!(state(1, "radio button, unchecked, busy").1, off);
        // The engine reads `expanded` and what follows from the value, which stays whole.
        assert_eq!(state(1, "combo box, collapsed, Red"), (Some("combo box".into()), None, Some("combo box, collapsed, Red".into())));
        assert_eq!(state(9, "checked"), (None, on, Some("checked".into())));
        assert_eq!((state(40, "1").1, state(40, "0").1), (on, off));
        // Text that only reads like a state.
        assert_eq!(state(48, "checked").1, None);
        assert_eq!(state(49, "checkbox, checked").0, None);
        assert_eq!((state(39, "Timer").0, state(75, "Checked").1), (None, None));
    }

    #[test]
    fn a_password_is_never_read_and_a_placeholder_is_no_content() {
        let fields = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 50, 0, 0, 0, 9, 9, "", "", "\u{2022}\u{2022}", "PIN"],
                [1, 49, 0, 0, 0, 9, 9, "", "", "Name", "Name"],
                [1, 49, 0, 0, 0, 9, 9, "", "", "Ada", "Name"],
                [1, 49, 0, 0, 0, 9, 9]
            ]),
        )
        .nodes;
        assert!(fields[1].secure && fields[1].value.is_none() && !fields[1].hint_showing);
        assert_eq!(fields[2..].iter().map(|field| field.hint_showing).collect::<Vec<_>>(), [true, false, false]);
    }

    #[test]
    fn the_viewport_turns_with_the_interface() {
        let turned = |orientation, width, height| {
            let read = snapshot(orientation, json!([[0, 2, 0, 0, 0, width, height]]));
            (read.orientation, read.viewport.width)
        };
        assert_eq!(turned(1, 400, 800), (Orientation::Portrait, 400.0));
        assert_eq!(turned(3, 800, 400), (Orientation::LandscapeLeft, 800.0));
        assert_eq!(turned(4, 800, 400), (Orientation::LandscapeRight, 800.0));
        // Public XCTest does not say, and the app's own frame does.
        assert_eq!(turned(0, 800, 400), (Orientation::LandscapeLeft, 800.0));
    }

    #[test]
    fn a_display_smaller_than_the_app_that_fills_it_hides_nothing_of_it() {
        let read = |orientation: u8, screen: [f64; 2], root: [f64; 4]| {
            let rows = json!([[0, 2, 0, root[0], root[1], root[2], root[3]], [1, 9, 0, 600, 310, 104, 40, "", "Pay"]]);
            let capture = json!({ "app": "a", "orientation": orientation, "scale": 3.0, "screen": screen, "truncated": false, "nodes": rows });
            let read = serde_json::from_value::<Capture>(capture).unwrap().into_snapshot(1.0);
            (read.viewport.width, read.viewport.height, read.nodes[1].hittable, read.nodes[1].invisible)
        };
        for orientation in [3, 4] {
            assert_eq!(read(orientation, [320.0, 844.0], [0.0, 0.0, 844.0, 390.0]), (844.0, 390.0, true, false));
        }
        // On an iPad the display stays what it is, however large the app's window.
        for window in [[0.0, 0.0, 694.0, 834.0], [0.0, 0.0, 1194.0, 500.0], [100.0, 60.0, 900.0, 700.0]] {
            assert_eq!(read(4, [834.0, 1194.0], window), (1194.0, 834.0, true, false));
        }
    }

    #[test]
    fn the_keyboard_takes_its_suggestions_along_and_covers_what_is_under_it() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 9, 0, 0, 100, 400, 40, "", "Above"],
                [1, 9, 0, 0, 600, 400, 40, "", "Under"],
                [1, 1, 0, 0, 500, 400, 50, "SystemInputAssistantView"],
                [2, 9, 0, 0, 500, 100, 50, "", "Suggestion"],
                [1, 19, 0, 0, 550, 400, 260],
                [2, 20, 0, 0, 600, 40, 50, "", "q"]
            ]),
        );
        assert_eq!(read.keyboard, KeyboardInfo::Visible { frame: Rect { x: 0.0, y: 500.0, width: 400.0, height: 300.0 } });
        assert_eq!(hittable(&read), ["Above", "Suggestion", "q"]);
        assert_eq!(read.nodes.iter().filter(|node| node.on_keyboard).count(), 4);
        // One that slid off the screen is still in the tree.
        assert_eq!(snapshot(1, json!([[0, 2, 0, 0, 0, 400, 800], [1, 19, 0, 0, 800, 400, 260]])).keyboard, KeyboardInfo::Absent);
    }

    #[test]
    fn the_keys_beside_the_keyboard_belong_to_it() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 4, 0, 0, 0, 400, 800],
                [2, 9, 0, 0, 750, 400, 40, "", "Continue"],
                [1, 4, 0, 0, 0, 400, 800],
                [2, 1, 0, 0, 500, 400, 300],
                [3, 9, 0, 0, 450, 400, 40, "", "Done"],
                [3, 19, 0, 0, 500, 400, 230],
                [4, 20, 0, 0, 600, 40, 50, "", "q"],
                [3, 9, 0, 0, 720, 60, 80, "", "Next keyboard"]
            ]),
        );
        assert_eq!(read.keyboard, KeyboardInfo::Visible { frame: Rect { x: 0.0, y: 500.0, width: 400.0, height: 300.0 } });
        assert_eq!(hittable(&read), ["Done", "q", "Next keyboard"]);
        assert!(!read.nodes[5].on_keyboard && read.nodes[8].on_keyboard);
    }

    #[test]
    fn a_floating_keyboard_does_not_fill_its_window() {
        let capture = json!({
            "app": "a", "orientation": 1, "scale": 2.0, "screen": [1024.0, 1366.0], "truncated": false,
            "nodes": [
                [0, 2, 0, 0, 0, 1024, 1366],
                [1, 4, 0, 0, 0, 1024, 1366],
                [2, 9, 0, 50, 500, 140, 44, "", "Keep editing"],
                [1, 4, 0, 0, 0, 1024, 1366],
                [2, 1, 0, 0, 0, 1024, 1366],
                [3, 19, 0, 500, 320, 300, 240],
                [4, 20, 0, 520, 400, 40, 40, "", "q"],
            ],
        });
        let read = serde_json::from_value::<Capture>(capture).unwrap().into_snapshot(1.0);
        assert_eq!(read.keyboard, KeyboardInfo::Visible { frame: Rect { x: 500.0, y: 320.0, width: 300.0, height: 240.0 } });
        assert!(read.nodes[2].hittable);
        assert!(!read.nodes[3].on_keyboard && !read.nodes[4].on_keyboard);
    }

    #[test]
    fn what_is_wholly_scrolled_away_is_invisible() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 46, 0, 0, 100, 400, 600],
                [2, 9, 0, 0, -900, 400, 40, "", "Far above"],
                [2, 9, 0, 0, 50, 400, 40, "", "Above the list"],
                [2, 9, 0, 0, 80, 400, 40, "", "Cut"],
                [2, 1, 0, 0, 760, 400, 40, "", "Holds one that shows"],
                [3, 9, 0, 0, 690, 400, 40, "", "Shows"],
                [1, 9, 0, 0, 750, 400, 40, "", "Footer"],
                [1, 9, 0, 400, 300, 400, 40, "", "Next page"]
            ]),
        );
        let gone: Vec<_> = read.nodes.iter().filter(|node| node.invisible).filter_map(|node| node.label.as_deref()).collect();
        assert_eq!(gone, ["Far above", "Above the list", "Next page"]);
    }

    #[test]
    fn a_cut_tree_does_not_say_that_the_keyboard_is_gone() {
        let mut cut = json!({ "app": "a", "orientation": 1, "scale": 3.0, "screen": [400.0, 800.0], "truncated": true, "nodes": [[0, 2, 0, 0, 0, 400, 800]] });
        assert_eq!(serde_json::from_value::<Capture>(cut.clone()).unwrap().into_snapshot(1.0).keyboard, KeyboardInfo::Unknown);
        cut["keyboardTruncated"] = json!(false);
        let read = serde_json::from_value::<Capture>(cut).unwrap().into_snapshot(1.0);
        assert!(read.truncated);
        assert_eq!(read.keyboard, KeyboardInfo::Absent);
    }

    #[test]
    fn a_cut_tree_stays_one_when_an_alert_is_put_over_the_app() {
        let read = |truncated: bool, role: u32| {
            let rows = json!([[0, 2, 0, 0, 0, 400, 800], [1, role, 0, 60, 300, 280, 180, "", "Allow?"]]);
            let capture = json!({ "app": "a", "orientation": 1, "scale": 3.0, "screen": [400.0, 800.0], "truncated": truncated, "nodes": rows });
            serde_json::from_value::<Capture>(capture).unwrap().into_snapshot(1.0)
        };
        for (app, system) in [(false, false), (false, true), (true, false), (true, true)] {
            assert_eq!(over(Some(read(app, 9)), read(system, 7), 1).truncated, app || system, "app {app}, system {system}");
            assert_eq!(over(None, read(system, 7), 1).truncated, system, "system {system} alone");
        }
    }

    #[test]
    fn content_scrolled_out_or_under_a_bar_is_not_hittable() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 4, 0, 0, 0, 400, 800],
                [2, 1, 0, 0, 0, 400, 800],
                [3, 46, 0, 0, 0, 400, 700],
                [4, 9, 0, 0, 40, 400, 20, "", "Under the bar"],
                [4, 9, 0, 0, 300, 400, 40, "", "Row"],
                [4, 9, 0, 0, 740, 400, 40, "", "Below"],
                [4, 1, 0, 390, 0, 10, 700, "", "Vertical scroll bar, 3 pages", "0%"],
                [3, 21, 0, 0, 0, 400, 100],
                [4, 9, 0, 0, 40, 60, 40, "", "Back"],
                [2, 1, 0, 0, 0, 400, 800],
                [3, 46, 0, 0, 0, 400, 800],
                [4, 9, 0, 0, 40, 400, 40, "", "In a sheet"]
            ]),
        );
        assert_eq!(hittable(&read), ["Row", "Vertical scroll bar, 3 pages", "Back", "In a sheet"]);
        assert_eq!((read.nodes[3].hidden_above, read.nodes[3].hidden_below), (false, true));
    }

    #[test]
    fn an_overflowing_scroller_keeps_its_outside_on_screen_controls_visible_and_hittable() {
        let read = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 4, 0, 0, 0, 400, 800],
                [2, 1, 0, 0, 0, 400, 800],
                [3, 46, 16, 20, 100, 300, 60, "scroll-bar"],
                [4, 9, 0, 30, 40, 200, 20, "scroll-under-bar", "UnderBar"],
                [4, 9, 0, 30, 110, 200, 40, "scroll-inside", "Inside"],
                [4, 9, 0, 30, 180, 200, 40, "scroll-below", "Below"],
                [4, 9, 0, 30, 850, 200, 40, "scroll-off", "Off"],
                [3, 21, 0, 0, 0, 400, 90],
                [4, 9, 0, 0, 40, 60, 40, "", "Back"],
                [3, 46, 0, 20, 300, 300, 60, "clipped-bar"],
                [4, 9, 0, 30, 380, 200, 40, "clipped-below", "Clipped"]
            ]),
        );
        assert_eq!(hittable(&read), ["Inside", "Below", "Back"]);
        assert!(read.nodes[3].overflows);
        assert!(!read.nodes[6].invisible);
        assert!(read.nodes[7].invisible);
        assert!(read.nodes[11].invisible);
        assert_eq!((read.nodes[3].hidden_above, read.nodes[3].hidden_below), (true, true));
        assert_eq!((read.nodes[10].hidden_above, read.nodes[10].hidden_below), (false, true));
    }

    #[test]
    fn only_what_can_be_used_is_kept_and_it_closes_up() {
        let mut nodes = snapshot(
            1,
            json!([
                [0, 2, 0, 0, 0, 400, 800],
                [1, 4, 0, 0, 0, 400, 800],
                [2, 48, 0, 0, 0, 400, 20, "", "Text"],
                [2, 75, 0, 0, 100, 400, 60, "row"],
                [3, 1, 0, 0, 100, 400, 60],
                [4, 9, 0, 0, 100, 60, 60, "", "Buy"],
                [2, 1, 0, 0, 200, 400, 60, "", "Pressable"],
                [2, 1, 0, 390, 0, 10, 800, "", "Vertical scroll bar, 1 page", "0%"]
            ]),
        )
        .nodes;
        keep_interactive(&mut nodes);
        let kept: Vec<_> = nodes.iter().map(|node| (node.index, node.depth, node.role.as_str())).collect();
        assert_eq!(kept, [(0, 0, "Application"), (1, 1, "Cell"), (2, 2, "Button"), (3, 1, "Other")]);
    }
}
