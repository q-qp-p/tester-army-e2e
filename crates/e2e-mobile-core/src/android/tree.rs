//! What the server's tree means to the engine: units, roles, what is in front, and which app it belongs to.

use super::protocol::{Bounds, Display, Node, Tree, Window, bits};
use crate::types::*;
use std::collections::HashMap;

/// `AccessibilityWindowInfo.TYPE_*`.
const APPLICATION: u8 = 1;
const INPUT_METHOD: u8 = 2;

/// Pixels per dp on a screen of the baseline density.
const BASELINE_DPI: f64 = 160.0;

/// The packages whose windows ask something on top of an app, and are not the app.
pub const PROMPTS: [&str; 6] = [
    "android",
    "com.android.permissioncontroller",
    "com.google.android.permissioncontroller",
    "com.android.packageinstaller",
    "com.google.android.packageinstaller",
    "com.android.systemui",
];

/// The class of a view that is nothing in particular.
const PLAIN_VIEW: &str = "android.view.View";

/// The classes Jetpack Compose names a role with.
const COMPOSE_ROLES: [&str; 5] =
    ["android.widget.Button", "android.widget.CheckBox", "android.widget.RadioButton", "android.widget.Spinner", "android.widget.NumberPicker"];

/// Turns the pixels of a screen into the session's unit and back.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Geometry {
    display: Display,
    unit: AndroidCoordinates,
}

impl Geometry {
    pub fn new(display: Display, unit: AndroidCoordinates) -> Self {
        Self { display, unit }
    }

    /// Pixels per unit.
    pub fn scale(&self) -> f64 {
        match self.unit {
            AndroidCoordinates::Dp => f64::from(self.display.density_dpi) / BASELINE_DPI,
            AndroidCoordinates::Px => 1.0,
        }
    }

    pub fn unit(&self) -> CoordinateUnit {
        match self.unit {
            AndroidCoordinates::Dp => CoordinateUnit::Dp,
            AndroidCoordinates::Px => CoordinateUnit::Px,
        }
    }

    pub fn viewport(&self) -> ViewportSize {
        ViewportSize { width: f64::from(self.display.width) / self.scale(), height: f64::from(self.display.height) / self.scale() }
    }

    /// Android clips the box of a view to its parents, and one that is scrolled out of them ends before it starts.
    fn rect(&self, bounds: Bounds) -> Rect {
        let units = |pixels: i32| f64::from(pixels) / self.scale();
        let size = |start: i32, end: i32| units((end - start).max(0));
        Rect { x: units(bounds.left), y: units(bounds.top), width: size(bounds.left, bounds.right), height: size(bounds.top, bounds.bottom) }
    }

    pub fn pixels(&self, point: Point) -> Point {
        Point { x: point.x * self.scale(), y: point.y * self.scale() }
    }

    /// The order `Surface.ROTATION_*` turns a phone through. A tablet starts at landscape.
    const TURNS: [Orientation; 4] = [Orientation::Portrait, Orientation::LandscapeLeft, Orientation::PortraitUpsideDown, Orientation::LandscapeRight];

    fn natural(&self) -> usize {
        let turned = self.display.rotation % 2 != 0;
        usize::from((self.display.width > self.display.height) != turned)
    }

    pub fn orientation(&self) -> Orientation {
        Self::TURNS[(self.natural() + self.display.rotation.rem_euclid(4) as usize) % 4]
    }

    pub fn rotation_for(&self, orientation: Orientation) -> usize {
        let wanted = Self::TURNS.iter().position(|turn| *turn == orientation).unwrap_or_default();
        (wanted + 4 - self.natural()) % 4
    }
}

/// The app the snapshot is about: the one in the active window, or the one under a prompt that took it over.
pub fn app_of(windows: &[Window]) -> Option<&str> {
    let is_app = |window: &Window| window.kind == APPLICATION && !window.nodes.is_empty();
    let is_prompt = |window: &Window| package(window).is_some_and(|package| PROMPTS.contains(&package));
    let active = windows.iter().find(|window| window.active && !window.nodes.is_empty());
    let app = active
        .filter(|window| is_app(window) && !is_prompt(window))
        .or_else(|| windows.iter().filter(|window| is_app(window) && !is_prompt(window)).max_by_key(|window| window.layer))
        .or(active)
        .or_else(|| windows.iter().filter(|window| is_app(window)).max_by_key(|window| window.layer));
    app.and_then(package)
}

fn package(window: &Window) -> Option<&str> {
    window.nodes.first()?.package.as_deref()
}

/// Gives each control of Jetpack Compose its role. Compose leaves the control an `android.view.View`, and names the role on a
/// child it makes up, which has nothing else to it.
pub fn fold_roles(mut tree: Tree) -> Tree {
    for window in &mut tree.windows {
        let nodes = &mut window.nodes;
        let parents = parents(nodes);
        let named: Vec<(usize, usize)> =
            (0..nodes.len()).filter_map(|at| Some((at, parents[at]?))).filter(|(at, parent)| names_role(nodes, *at, *parent)).collect();
        let named: Vec<(usize, usize)> = named.iter().filter(|(_, parent)| named.iter().filter(|(_, other)| other == parent).count() == 1).copied().collect();
        for (at, parent) in &named {
            nodes[*parent].class = nodes[*at].class.take();
            nodes[*parent].role_description = nodes[*at].role_description.take();
        }
        let mut at = 0..;
        nodes.retain(|_| at.next().is_some_and(|at| named.binary_search_by_key(&at, |(named, _)| *named).is_err()));
    }
    tree
}

/// Hides the drawings of react-native-svg that are in a faded view. They call themselves visible for where they are, whatever
/// the opacity of the views around them, unlike every view that leaves this to Android.
pub fn hide_faded_drawings(mut tree: Tree) -> Tree {
    for window in &mut tree.windows {
        let mut faded: Vec<bool> = Vec::with_capacity(window.nodes.len());
        let parents = parents(&window.nodes);
        for (node, parent) in window.nodes.iter_mut().zip(parents) {
            let Bounds { left, top, right, bottom } = node.bounds;
            let in_faded = parent.is_some_and(|parent| faded[parent]);
            let is_drawing = node.class.as_deref().is_some_and(|class| class.starts_with("com.horcrux.svg."));
            // One without a size, as the group of a drawing has none, says nothing of what is in it.
            let says_nothing = is_drawing || !node.has(bits::VISIBLE) && (left >= right || top >= bottom);
            faded.push(if says_nothing { in_faded } else { !node.has(bits::VISIBLE) });
            if is_drawing && in_faded {
                node.bits &= !bits::VISIBLE;
            }
        }
    }
    tree
}

/// Which nodes the user sees something of, or would without the keyboard. The others are the pages beside the one that shows,
/// the screens behind it, and the second copy of a label that an app fades in. The root of a window always counts.
fn seen(nodes: &[RawNode], keyboard: &KeyboardInfo) -> Vec<bool> {
    let is_under_keyboard = |node: &RawNode| matches!(keyboard, KeyboardInfo::Visible { frame } if frame.overlaps(&node.rect));
    // How deep the seen node after this one is. It is in this one if it is deeper.
    let mut next = 0;
    let mut seen: Vec<bool> = nodes
        .iter()
        .rev()
        .map(|node| {
            let seen = !node.invisible || node.depth == 0 || next > node.depth || is_under_keyboard(node);
            next = if seen { node.depth } else { next };
            seen
        })
        .collect();
    seen.reverse();
    seen
}

/// Whether a node is there only to name the role of its parent, by a class or, as for a switch and a tab, in words. A scroll
/// container or a neighbour cuts the box of the control and not the one of the child.
/// A tab that is selected takes no click.
fn names_role(nodes: &[Node], at: usize, parent: usize) -> bool {
    let (node, control) = (&nodes[at], &nodes[parent]);
    let (inner, outer) = (node.bounds, control.bounds);
    let acts = bits::CLICKABLE | bits::CHECKABLE;
    let class = node.class.as_deref();
    control.class.as_deref() == Some(PLAIN_VIEW)
        && control.role_description.is_none()
        && control.has(acts | bits::SELECTED)
        && (class.is_some_and(|class| COMPOSE_ROLES.contains(&class)) || class == Some(PLAIN_VIEW) && node.role_description.is_some())
        && nodes.get(at + 1).is_none_or(|next| next.depth <= node.depth)
        && node.has(bits::VISIBLE)
        && !node.has(acts | bits::PARTIAL | bits::SELECTED | bits::CHECKED | bits::HEADING | bits::EDITABLE)
        && [&node.text, &node.description, &node.resource_id, &node.state, &node.hint].iter().all(|text| text.as_deref().unwrap_or_default().is_empty())
        && inner.left.max(outer.left) < inner.right.min(outer.right)
        && inner.top.max(outer.top) < inner.bottom.min(outer.bottom)
}

/// The nodes of a snapshot, which are the ones the user sees something of.
pub fn shown_nodes(tree: &Tree, geometry: &Geometry) -> Vec<RawNode> {
    shown(tree, geometry).map(|(node, _)| node).collect()
}

/// The nodes the user sees something of, each with what the server said of it.
fn shown<'a>(tree: &'a Tree, geometry: &Geometry) -> impl Iterator<Item = (RawNode, &'a Node)> {
    let nodes = nodes(tree, geometry);
    let seen = seen(&nodes, &keyboard(tree, geometry));
    let sources = back_to_front(tree).into_iter().flat_map(|window| &window.nodes);
    nodes.into_iter().zip(sources).zip(seen).filter_map(|(node, seen)| seen.then_some(node))
}

/// The nodes of every window, the app's first and the ones in front of it after it, and which of them a tap reaches.
fn nodes(tree: &Tree, geometry: &Geometry) -> Vec<RawNode> {
    let app = app_of(&tree.windows);
    let mut nodes = Vec::with_capacity(tree.windows.iter().map(|window| window.nodes.len()).sum());
    for window in back_to_front(tree) {
        for node in &window.nodes {
            nodes.push(raw(node, window, app, nodes.len() as u32, geometry));
        }
    }
    for (node, hittable) in nodes.iter_mut().zip(hittable(tree)) {
        node.hittable = hittable;
    }
    nodes
}

fn back_to_front(tree: &Tree) -> Vec<&Window> {
    let mut windows: Vec<&Window> = tree.windows.iter().collect();
    windows.sort_by_key(|window| window.layer);
    windows
}

/// Whether a class is one of a text field, which Android calls editable only while it takes text.
pub fn is_field(class: &str) -> bool {
    class.ends_with("EditText") || class.ends_with("AutoCompleteTextView")
}

fn raw(node: &Node, window: &Window, app: Option<&str>, index: u32, geometry: &Geometry) -> RawNode {
    let secure = node.has(bits::PASSWORD);
    let editable = node.has(bits::EDITABLE);
    let hint_showing = node.has(bits::HINT_SHOWING);
    let label = node.text.clone().or_else(|| node.description.clone());
    let value = match () {
        () if secure => None,
        () if editable || node.class.as_deref().is_some_and(is_field) => node.text.clone().filter(|_| !hint_showing),
        () => node.state.clone(),
    };
    let checked = if node.has(bits::MIXED) { Checked::Mixed(Mixed::Mixed) } else { Checked::State(node.has(bits::CHECKED)) };
    RawNode {
        role_description: node.role_description.clone(),
        content_description: node.description.clone().filter(|description| label.as_ref() != Some(description)),
        label,
        value,
        identifier: node.resource_id.clone(),
        placeholder: node.hint.clone(),
        rect: geometry.rect(node.bounds),
        enabled: node.has(bits::ENABLED),
        selected: node.has(bits::SELECTED),
        checked: node.has(bits::CHECKABLE).then_some(checked),
        focused: node.has(bits::FOCUSED),
        secure,
        editable: Some(editable),
        hint_showing,
        heading: node.has(bits::HEADING),
        scrollable: node.has(bits::SCROLLABLE),
        hidden_above: node.has(bits::MORE_ABOVE),
        hidden_below: node.has(bits::MORE_BELOW),
        touchable: Some(takes_touches(node)),
        invisible: !node.has(bits::VISIBLE),
        actions: node.actions.clone(),
        view_id: Some(node.view),
        window_id: Some(window.id.to_string()),
        window_title: window.title.clone(),
        bundle_id: node.package.clone().filter(|package| Some(package.as_str()) != app),
        on_keyboard: window.kind == INPUT_METHOD,
        ..RawNode::new(index, node.depth, node.class.clone().unwrap_or_else(|| "android.view.View".into()))
    }
}

/// Whether a window holds an app or what took its place, and is no bar around one.
fn holds_content(window: &Window) -> bool {
    window.kind == APPLICATION || window.active && window.kind != INPUT_METHOD
}

/// What to say of a tree that tells nothing of what is on the screen: no window answered, or only the bars around one that
/// did not.
pub fn unanswered(tree: &Tree) -> Option<&'static str> {
    let answered = |window: &Window| !window.nodes.is_empty();
    let silent = !tree.windows.iter().any(|window| window.kind != INPUT_METHOD && answered(window));
    let missing_active = tree.windows.iter().any(|window| window.active && holds_content(window) && !answered(window));
    let (told, untold): (Vec<&Window>, Vec<&Window>) = tree.windows.iter().filter(|window| holds_content(window)).partition(|window| answered(window));
    (silent || missing_active || told.is_empty() && !untold.is_empty()).then_some("no window of the device answered, so the screen is off or its app is busy")
}

/// Where the content of the screen is missing: the windows that did not answer, and the views that gave fewer children than
/// they count. Keys and status icons that come and go say nothing about it.
pub fn gaps(tree: &Tree) -> Vec<Gap> {
    let content = tree.windows.iter().filter(|window| holds_content(window));
    let of_window = |window: &Window| {
        let views = window.nodes.iter().filter(|node| node.has(bits::PARTIAL)).map(|node| Gap::Children(window.id, node.view));
        window.nodes.is_empty().then_some(Gap::Window(window.id)).into_iter().chain(views).collect::<Vec<_>>()
    };
    content.flat_map(of_window).collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gap {
    Window(i32),
    Children(i32, u32),
}

pub fn snapshot(tree: &Tree, geometry: &Geometry, params: &SnapshotParams, app_names: &HashMap<String, Option<String>>, capture_ms: f64) -> RawSnapshot {
    let app = app_of(&tree.windows);
    let mut nodes = if params.interactive_only { interactive(shown(tree, geometry)) } else { shown_nodes(tree, geometry) };
    (0..).zip(&mut nodes).for_each(|(index, node)| node.index = index);
    let is_whole = tree.windows.iter().any(holds_content) && gaps(tree).is_empty();
    let mut warnings: Vec<String> = unanswered(tree).map(str::to_owned).into_iter().collect();
    if tree.content_hidden {
        warnings.push("a window on the screen forbids captures (FLAG_SECURE), so a screenshot shows it black".to_owned());
    }
    RawSnapshot {
        nodes,
        hidden_secure: None,
        viewport: geometry.viewport(),
        scale: geometry.scale(),
        unit: geometry.unit(),
        orientation: geometry.orientation(),
        app_name: app.and_then(|app| app_names.get(app)?.clone()),
        app_bundle_id: app.map(str::to_owned),
        keyboard: keyboard(tree, geometry),
        truncated: !is_whole,
        warnings,
        capture_ms,
    }
}

/// The software keyboard, by the part of its window that is on the screen. It is off it while the keyboard slides in or out.
fn keyboard(tree: &Tree, geometry: &Geometry) -> KeyboardInfo {
    if tree.windows.is_empty() {
        return KeyboardInfo::Unknown;
    }
    let Display { width, height, .. } = tree.display;
    let on_screen = |window: &Window| {
        let Bounds { left, top, right, bottom } = window.touchable;
        let shown = Bounds { left: left.max(0), top: top.max(0), right: right.min(width), bottom: bottom.min(height) };
        (shown.left < shown.right && shown.top < shown.bottom).then_some(shown)
    };
    match tree.windows.iter().filter(|window| window.kind == INPUT_METHOD).find_map(on_screen) {
        Some(shown) => KeyboardInfo::Visible { frame: geometry.rect(shown) },
        None => KeyboardInfo::Absent,
    }
}

/// Whether a tap at each node's center reaches it, in the order of `nodes`.
fn hittable(tree: &Tree) -> Vec<bool> {
    let screen = Bounds { left: 0, top: 0, right: tree.display.width, bottom: tree.display.height };
    let mut answers = Vec::new();
    for window in back_to_front(tree) {
        let front = Front::of(tree, window, |_| true);
        for (at, node) in window.nodes.iter().enumerate() {
            let center = center(&node.bounds);
            let is_shown = node.has(bits::VISIBLE) && node.has(bits::ENABLED) && contains(&node.bounds, center) && contains(&screen, center);
            answers.push(is_shown && !front.covers(at));
        }
    }
    answers
}

/// Whether the app has something over the center of a view, also where the keyboard is over both.
pub fn is_covered_by_app(tree: &Tree, view: u32) -> bool {
    let place = |window: &Window| window.nodes.iter().position(|node| node.view == view);
    tree.windows.iter().find_map(|window| Some((window, place(window)?))).is_some_and(|(window, at)| Front::of(tree, window, holds_content).covers(at))
}

fn contains(bounds: &Bounds, (x, y): (i32, i32)) -> bool {
    (bounds.left..bounds.right).contains(&x) && (bounds.top..bounds.bottom).contains(&y)
}

fn center(Bounds { left, top, right, bottom }: &Bounds) -> (i32, i32) {
    (left + (right - left) / 2, top + (bottom - top) / 2)
}

fn takes_touches(node: &Node) -> bool {
    node.has(bits::CLICKABLE | bits::LONG_CLICKABLE | bits::EDITABLE)
}

/// What takes the touches meant for the views of a window: other windows, and views of its own.
struct Front<'a> {
    nodes: &'a [Node],
    parents: Vec<Option<usize>>,
    touched: Vec<usize>,
    above: Vec<&'a Window>,
}

impl<'a> Front<'a> {
    fn of(tree: &'a Tree, window: &'a Window, counts: fn(&Window) -> bool) -> Self {
        let nodes = &window.nodes;
        Self {
            nodes,
            parents: parents(nodes),
            touched: (0..nodes.len()).filter(|at| takes_touches(&nodes[*at]) && nodes[*at].has(bits::VISIBLE)).collect(),
            above: tree.windows.iter().filter(|other| other.layer > window.layer && counts(other)).collect(),
        }
    }

    fn covers(&self, at: usize) -> bool {
        let Self { nodes, parents, touched, above } = self;
        let center = center(&nodes[at].bounds);
        above.iter().any(|other| contains(&other.touchable, center))
            || touched.iter().any(|other| contains(&nodes[*other].bounds, center) && is_drawn_over(*other, at, nodes, parents))
    }
}

fn parents(nodes: &[Node]) -> Vec<Option<usize>> {
    let mut path: Vec<usize> = Vec::new();
    nodes
        .iter()
        .enumerate()
        .map(|(at, node)| {
            path.truncate(node.depth as usize);
            let parent = path.last().copied();
            path.push(at);
            parent
        })
        .collect()
}

/// Whether node `a` is drawn over node `b`: of the two branches they are on, `a`'s comes later. A node and its own child
/// are one thing to a finger.
fn is_drawn_over(a: usize, b: usize, nodes: &[Node], parents: &[Option<usize>]) -> bool {
    let (mut a, mut b) = (a, b);
    while nodes[a].depth > nodes[b].depth {
        let Some(parent) = parents[a] else { return false };
        a = parent;
    }
    while nodes[b].depth > nodes[a].depth {
        let Some(parent) = parents[b] else { return false };
        b = parent;
    }
    if a == b {
        return false;
    }
    while parents[a] != parents[b] {
        let (Some(up_a), Some(up_b)) = (parents[a], parents[b]) else { return false };
        (a, b) = (up_a, up_b);
    }
    nodes[a].drawing_order > nodes[b].drawing_order
}

/// Whether the engine names a node by what is in it, which are the roles in its `NAMED_BY_CONTENT`.
fn is_named_by_content(node: &RawNode) -> bool {
    const CONTROLS: [&str; 8] = ["Button", "CheckBox", "Switch", "SwitchCompat", "SwitchMaterial", "Spinner", "TabView", "BottomNavigationItemView"];
    const IN_WORDS: [&str; 7] = ["checkbox", "combo box", "link", "menu item", "radio button", "switch", "tab"];
    let is_empty = |text: &Option<String>| text.as_deref().unwrap_or_default().is_empty();
    let words = node.role_description.as_deref().unwrap_or_default();
    is_empty(&node.label)
        && is_empty(&node.content_description)
        && (IN_WORDS.iter().any(|role| words.eq_ignore_ascii_case(role)) || CONTROLS.iter().any(|control| node.role.ends_with(control)))
}

/// Keeps what a user can act on, each under the nearest ancestor that was kept, and what is shown in a control named by it.
fn interactive<'a>(nodes: impl Iterator<Item = (RawNode, &'a Node)>) -> Vec<RawNode> {
    let acts = bits::CLICKABLE | bits::LONG_CLICKABLE | bits::EDITABLE | bits::CHECKABLE | bits::SCROLLABLE | bits::FOCUSABLE | bits::SELECTED;
    let mut kept: Vec<RawNode> = Vec::new();
    // The depths, before and after, of the kept ancestors.
    let mut path: Vec<(u32, u32)> = Vec::new();
    // The depth of the control whose content is kept.
    let mut named: Option<u32> = None;
    // The depth of a hidden part of that control, which gives nothing to the name.
    let mut hidden: Option<u32> = None;
    for (mut node, source) in nodes {
        named = named.filter(|depth| *depth < node.depth);
        hidden = hidden.filter(|depth| *depth < node.depth).or_else(|| (named.is_some() && node.invisible).then_some(node.depth));
        while path.last().is_some_and(|(depth, _)| *depth >= node.depth) {
            path.pop();
        }
        if (named.is_none() || hidden.is_some()) && !source.has(acts) && source.actions.is_empty() {
            continue;
        }
        if named.is_none() && is_named_by_content(&node) {
            named = Some(node.depth);
        }
        let depth = path.last().map_or(0, |(_, depth)| depth + 1);
        path.push((node.depth, depth));
        node.depth = depth;
        kept.push(node);
    }
    kept
}

/// The button of the alert that is up, best first: a permission prompt, a crash dialog, or an app's own `AlertDialog`.
/// A dialog with one button has it for both answers.
pub fn alert_button(nodes: &[RawNode], action: AlertAction) -> Option<&RawNode> {
    let shown = || nodes.iter().filter(|node| !node.invisible && node.enabled && !node.rect.is_empty());
    let with_id = |id: &str| shown().find(|node| node.identifier.as_deref() == Some(id));
    // The part of an id in a prompt's own window, after the package that asks.
    let prompt_id =
        |node: &RawNode| node.identifier.as_deref()?.split_once(":id/").filter(|(package, _)| PROMPTS.contains(package)).map(|(_, name)| name.to_owned());
    const ANSWERS: [&str; 4] = ["permission_allow", "permission_deny", "permission_dont_allow", "permission_no_upgrade"];
    if shown().any(|node| prompt_id(node).is_some_and(|name| ANSWERS.iter().any(|answer| name.starts_with(answer)))) {
        let names: &[&str] = match action {
            AlertAction::Accept => &[
                "permission_allow_all",
                "permission_allow_foreground_only",
                "permission_allow",
                "permission_allow_always",
                "permission_allow_selected",
                "permission_allow_one_time",
            ],
            AlertAction::Dismiss => &[
                "permission_deny",
                "permission_deny_and_dont_ask_again",
                "permission_deny_dont_ask_again",
                "permission_dont_allow_more_selected",
                "permission_no_upgrade",
                "permission_no_upgrade_and_dont_ask_again",
                "permission_no_upgrade_one_time",
                "permission_no_upgrade_one_time_and_dont_ask_again",
            ],
        };
        return names.iter().find_map(|name| shown().find(|node| prompt_id(node).is_some_and(|id| id == *name || id.strip_suffix("_button") == Some(name))));
    }
    let ids: &[&str] = match action {
        AlertAction::Accept => &["android:id/aerr_wait", "android:id/aerr_restart", "android:id/aerr_close", "android:id/button1"],
        AlertAction::Dismiss => &["android:id/aerr_close", "android:id/button2", "android:id/button3"],
    };
    ids.iter().find_map(|id| with_id(id)).or_else(|| {
        let mut buttons = ["android:id/button1", "android:id/button2", "android:id/button3"].iter().filter_map(|id| with_id(id));
        buttons.next().filter(|_| buttons.next().is_none())
    })
}

#[cfg(test)]
mod tests;
