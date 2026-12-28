//! Turns what the engine says of its windows and views into the tree a device sends, so all that follows is the same.

use crate::android::protocol::{Bounds, Display, Node, Tree, Window, bits};
use crate::android::tree::{fold_roles, is_field};
use crate::call::Call;
use crate::types::{DriverFailure, Outcome};
use serde::Deserialize;
use std::collections::HashMap;

/// `serde_json` reads no deeper by itself, and a view takes two levels.
const SHALLOW: usize = 120;

const DEEP: usize = SHALLOW + 1;

/// Deeper than any app is, and little enough for `STACK`.
const DEEPEST: usize = 4_000;
const STACK: usize = 64 << 20;

/// A window of a system's own from this layout type on, and part of an app below it.
const FIRST_SYSTEM_WINDOW: i32 = 2000;

/// `AccessibilityWindowInfo.TYPE_*`.
const APPLICATION: u8 = 1;
const SYSTEM: u8 = 3;

#[derive(Deserialize)]
struct Dump {
    display: Screen,
    windows: Vec<DumpedWindow>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Screen {
    width: i32,
    height: i32,
    #[serde(default)]
    density_dpi: i32,
    /// Degrees.
    rotation: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DumpedWindow {
    #[serde(default)]
    name: String,
    title: Option<String>,
    #[serde(rename = "type")]
    kind: i32,
    /// Absent until the window has its place, as for the first frame of a popup.
    frame: Option<[i32; 4]>,
    #[serde(default)]
    focused: bool,
    /// The display as the app was last told.
    app_display: Option<Screen>,
    root: Option<View>,
}

/// A view, or an element that Compose draws inside one.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct View {
    class: Option<String>,
    id: Option<String>,
    resource_id: Option<String>,
    virtual_id: Option<i64>,
    /// The elements inside could not be read.
    virtual_error: Option<serde_json::Value>,
    bounds: Option<[i32; 4]>,
    shown: bool,
    text: Option<String>,
    /// Only on a view whose text can be edited.
    selection: Option<serde_json::Value>,
    desc: Option<String>,
    checked: Option<serde_json::Value>,
    selected: bool,
    enabled: bool,
    clickable: bool,
    focused: bool,
    focusable: bool,
    children: Vec<View>,
}

/// What tells a field from every other one of its window for as long as the app runs, whatever moves.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum FieldId {
    /// Compose numbers its elements, and never gives a number twice.
    Virtual(i64),
    /// A resource name, or the number React Native gives a view, that only one field of the window has.
    Named(String),
}

/// A text field, whose text is still in the tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Field {
    pub window: usize,
    pub node: usize,
    /// The window as the engine names it, and the field in it. A field with nothing of its own has none.
    pub key: Option<(String, FieldId)>,
}

impl Field {
    pub fn is_same(&self, other: &Self) -> bool {
        self == other || (self.key.is_some() && self.key == other.key)
    }
}

/// What one look at the engine found.
pub struct Views {
    pub tree: Tree,
    pub fields: Vec<Field>,
    pub warnings: Vec<String>,
    /// The app was not told yet how the display turned, so its views are where they were.
    pub turning: bool,
}

#[derive(Clone, Copy, Default)]
pub struct Limits {
    pub depth: Option<u32>,
    pub children: Option<u32>,
}

fn rect([left, top, right, bottom]: [i32; 4]) -> Bounds {
    Bounds { left, top, right, bottom }
}

fn unreadable(what: &str, call: &Call) -> DriverFailure {
    DriverFailure::engine(format!("{}: the apksim engine described its {what} in a way this driver does not know", call.label()))
        .with_hint("another version of the Android CLI may have changed it: update @e2e-dev/mobile-experimental")
}

fn depth_of(json: &[u8]) -> usize {
    let (mut depth, mut deepest, mut quoted, mut escaped) = (0usize, 0, false, false);
    for byte in json {
        match byte {
            _ if escaped => escaped = false,
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            b'{' | b'[' if !quoted => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            b'}' | b']' if !quoted => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    deepest
}

/// `dump` is the answer to `dump-views`.
pub fn read(dump: &[u8], limits: Limits, call: &Call) -> Outcome<Views> {
    let parsed = match depth_of(dump) {
        ..=SHALLOW => serde_json::from_slice::<Dump>(dump).ok().map(|dump| convert(dump, limits)),
        // Reading and dropping a deep tree both take a deep stack.
        DEEP..=DEEPEST => std::thread::scope(|scope| {
            let deep = || {
                let mut reader = serde_json::Deserializer::from_slice(dump);
                reader.disable_recursion_limit();
                Dump::deserialize(&mut reader).ok().map(|dump| convert(dump, limits))
            };
            std::thread::Builder::new().stack_size(STACK).spawn_scoped(scope, deep).ok()?.join().ok()?
        }),
        _ => None,
    };
    parsed.ok_or_else(|| unreadable("views", call))
}

fn convert(dump: Dump, limits: Limits) -> Views {
    let Dump { display, windows } = dump;
    // An activity that is covered or was left keeps its window, which nobody sees. The others are listed from back to front.
    let windows: Vec<(Bounds, DumpedWindow)> = windows
        .into_iter()
        .filter(|window| window.root.as_ref().is_some_and(|root| root.shown))
        .filter_map(|window| Some((rect(window.frame?), window)))
        .collect();
    // A popup is named after its anchor, and only an activity's window after the app. One app runs in an engine.
    let package = windows.iter().find_map(|(_, window)| package_in(window.title.as_deref()?)).map(str::to_owned);
    let size = |screen: &Screen| (screen.width, screen.height, screen.rotation);
    let turning = windows.iter().any(|(_, window)| window.app_display.as_ref().map(size) != Some(size(&display)));
    let mut views = Views {
        tree: Tree {
            display: Display { width: display.width, height: display.height, density_dpi: display.density_dpi, rotation: display.rotation.div_euclid(90) },
            quiet_ms: None,
            unseen_ms: None,
            content_hidden: false,
            windows: Vec::with_capacity(windows.len()),
        },
        fields: Vec::new(),
        warnings: Vec::new(),
        turning,
    };
    for (at, (bounds, window)) in windows.iter().enumerate() {
        let mut nodes = Vec::new();
        let mut walk =
            Walk { package: package.as_deref(), limits, window: at, name: &window.name, nodes: &mut nodes, fields: &mut views.fields, empty_web: false };
        if let Some(root) = &window.root {
            walk.enter(root, None, 0, 0);
        }
        if walk.empty_web {
            views.warnings.push("apksim says nothing of what a WebView shows, so its elements are missing here".to_owned());
        }
        views.tree.windows.push(Window {
            id: window_id(&window.name).unwrap_or(at as i32 + 1),
            kind: if window.kind < FIRST_SYSTEM_WINDOW { APPLICATION } else { SYSTEM },
            active: window.focused,
            layer: at as i32,
            bounds: *bounds,
            touchable: *bounds,
            title: window.title.clone().filter(|title| !title.is_empty()),
            nodes,
        });
    }
    unname_twins(&mut views.fields);
    views.tree = fold_roles(views.tree);
    // The nodes that only name a role are gone, and the fields are still in the same order.
    let editable = views.tree.windows.iter().flat_map(|window| (0..window.nodes.len()).filter(|at| window.nodes[*at].has(bits::EDITABLE)));
    views.fields.iter_mut().zip(editable).for_each(|(field, node)| field.node = node);
    views
}

/// Two fields of one name, as the rows of a list have, cannot be told apart.
fn unname_twins(fields: &mut [Field]) {
    let mut counts = HashMap::new();
    for key in fields.iter().filter_map(|field| field.key.clone()) {
        *counts.entry(key).or_insert(0) += 1;
    }
    for field in fields {
        field.key.take_if(|key| counts.get(key) != Some(&1));
    }
}

/// The app in a title like `dev.app/dev.app.MainActivity`.
fn package_in(title: &str) -> Option<&str> {
    title.split_once('/').map(|(package, _)| package).filter(|package| super::instance::is_package(package))
}

/// The number the engine gives a window's root, which stays while the window does.
fn window_id(name: &str) -> Option<i32> {
    let (_, hash) = name.rsplit_once('@')?;
    u32::from_str_radix(hash, 16).ok().map(|hash| (hash & 0x7fff_ffff) as i32)
}

struct Walk<'a> {
    package: Option<&'a str>,
    limits: Limits,
    window: usize,
    name: &'a str,
    nodes: &'a mut Vec<Node>,
    fields: &'a mut Vec<Field>,
    empty_web: bool,
}

/// Compose lists the element that stands for the whole view again under itself, and that one the next, and so on.
const HOST: i64 = -1;

/// How far Compose numbers the child that names the role of an element from the element.
const ROLE_CHILD: i64 = 1_000_000_000;

/// The role an element names that has no class of its own. A device gives it in words, which the engine leaves out, and Compose
/// has two of them: a switch, which has a checked state, and a tab, which takes a click unless it is selected.
fn role_in_words(view: &View, parent: Option<&View>) -> Option<&'static str> {
    let parent = parent?;
    let named = view.virtual_id?.checked_sub(ROLE_CHILD)?;
    if parent.virtual_id != Some(named) || view.class.as_deref() != Some("android.view.View") {
        return None;
    }
    match parent.checked {
        Some(_) => Some("Switch"),
        None => (parent.clickable || parent.selected).then_some("Tab"),
    }
}

impl Walk<'_> {
    fn enter(&mut self, view: &View, parent: Option<&View>, depth: u32, order: u16) {
        let class = view.class.as_deref().map(framework_class);
        let children: Vec<&View> = view.children.iter().filter(|child| child.virtual_id != Some(HOST)).collect();
        let editable = view.selection.is_some() || class.is_some_and(is_field);
        let empty_web = class == Some("android.webkit.WebView") && children.is_empty() && view.shown;
        self.empty_web |= empty_web;
        let kept = if self.limits.depth.is_some_and(|most| depth >= most) {
            0
        } else {
            self.limits.children.map_or(children.len(), |most| children.len().min(most as usize))
        };
        let set = [
            (view.shown, bits::VISIBLE),
            (view.enabled, bits::ENABLED),
            (view.clickable, bits::CLICKABLE),
            (view.focused, bits::FOCUSED),
            (view.focusable, bits::FOCUSABLE),
            (view.selected, bits::SELECTED),
            (view.checked.is_some(), bits::CHECKABLE),
            (view.checked == Some(true.into()), bits::CHECKED),
            (editable, bits::EDITABLE),
            (class.is_some_and(is_scroller), bits::SCROLLABLE),
            (kept < children.len() || empty_web || view.virtual_error.is_some(), bits::PARTIAL),
        ];
        let filled = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
        if editable {
            let id = view.virtual_id.map(FieldId::Virtual).or_else(|| view.resource_id.clone().or_else(|| view.id.clone()).map(FieldId::Named));
            self.fields.push(Field { window: self.window, node: self.nodes.len(), key: id.map(|id| (self.name.to_owned(), id)) });
        }
        self.nodes.push(Node {
            depth,
            bits: set.iter().filter(|(set, _)| *set).fold(0, |bits, (_, bit)| bits | bit),
            bounds: view.bounds.map(rect).unwrap_or_default(),
            drawing_order: order,
            class: class.map(str::to_owned),
            package: self.package.map(str::to_owned),
            // A view with no name in the app's resources has a number, which is another one after the next start.
            resource_id: [&view.resource_id, &view.id].into_iter().find_map(|id| filled(id).filter(|id| !id.starts_with("#0x"))),
            text: filled(&view.text),
            description: filled(&view.desc),
            role_description: role_in_words(view, parent).map(str::to_owned),
            ..Node::default()
        });
        for (order, child) in children.into_iter().take(kept).enumerate() {
            self.enter(child, Some(view), depth + 1, order.min(usize::from(u16::MAX)) as u16);
        }
    }
}

fn is_scroller(class: &str) -> bool {
    ["ScrollView", "RecyclerView", "ListView", "GridView", "ViewPager", "ViewPager2"].iter().any(|name| class.ends_with(name))
}

/// The class Android tells accessibility tools: a widget of a library names the framework's one that it extends. The engine
/// gives the class of the object instead. The first suffix that fits counts.
fn framework_class(class: &str) -> &str {
    const WIDGETS: [(&str, &str); 19] = [
        ("AutoCompleteTextView", "android.widget.AutoCompleteTextView"),
        ("EditText", "android.widget.EditText"),
        ("CheckedTextView", "android.widget.CheckedTextView"),
        ("TextView", "android.widget.TextView"),
        ("DialogTitle", "android.widget.TextView"),
        ("ImageButton", "android.widget.ImageButton"),
        ("FloatingActionButton", "android.widget.ImageButton"),
        ("RadioButton", "android.widget.RadioButton"),
        ("ToggleButton", "android.widget.ToggleButton"),
        ("Button", "android.widget.Button"),
        ("CheckBox", "android.widget.CheckBox"),
        ("ReactSwitch", "android.widget.Switch"),
        ("SwitchCompat", "android.widget.Switch"),
        ("SwitchMaterial", "android.widget.Switch"),
        ("MaterialSwitch", "android.widget.Switch"),
        ("ImageView", "android.widget.ImageView"),
        ("SeekBar", "android.widget.SeekBar"),
        ("WebView", "android.webkit.WebView"),
        ("ReactViewGroup", "android.view.ViewGroup"),
    ];
    if class.starts_with("android.") {
        return class;
    }
    WIDGETS.iter().find(|(suffix, _)| class.ends_with(suffix)).map_or(class, |(_, widget)| widget)
}

#[derive(Deserialize)]
struct WindowList {
    windows: Vec<ListedWindow>,
}

/// A window as the engine's window manager has it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedWindow {
    title: Option<String>,
    #[serde(rename = "type")]
    kind: i32,
    pub activity: Option<String>,
    frame: Option<String>,
    #[serde(default)]
    pub draws_finished: u64,
    input: Option<Touchable>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Touchable {
    touchable: bool,
    touchable_region: Option<String>,
}

pub fn listed(answer: &[u8], call: &Call) -> Outcome<Vec<ListedWindow>> {
    serde_json::from_slice::<WindowList>(answer).map(|list| list.windows).map_err(|_| unreadable("windows", call))
}

fn region(text: &str) -> Option<Bounds> {
    let numbers = text.split_whitespace().map(|number| number.parse().ok()).collect::<Option<Vec<i32>>>()?;
    Some(rect(numbers.try_into().ok()?))
}

/// Gives each window the box in which it takes touches, which for a dialog is the whole screen, so nothing under it can be
/// tapped.
pub fn cover(tree: &mut Tree, listed: &[ListedWindow]) {
    for window in &mut tree.windows {
        let is_same = |other: &&ListedWindow| other.title == window.title && other.frame.as_deref().and_then(region) == Some(window.bounds);
        let Some(Touchable { touchable, touchable_region }) = listed.iter().rev().find(is_same).and_then(|other| other.input.as_ref()) else { continue };
        window.touchable = if *touchable { touchable_region.as_deref().and_then(region).unwrap_or(window.bounds) } else { Bounds::default() };
    }
}

impl ListedWindow {
    /// Whether this is a window of the app's own that was drawn.
    pub fn is_up(&self, package: &str) -> bool {
        self.kind < FIRST_SYSTEM_WINDOW && self.draws_finished > 0 && self.activity.as_deref().and_then(package_in) == Some(package)
    }
}

#[derive(Deserialize)]
struct Layers {
    #[serde(default)]
    pending: u64,
    root: Layer,
}

#[derive(Deserialize)]
struct Layer {
    id: u64,
    #[serde(default)]
    hidden: bool,
    buffer: Option<Buffer>,
    #[serde(default)]
    children: Vec<Layer>,
}

#[derive(Deserialize)]
struct Buffer {
    frame: u64,
}

/// How many frames each layer on the screen has drawn.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Frames {
    layers: Vec<(u64, u64)>,
    /// A frame is drawn and not shown yet.
    pub pending: bool,
}

impl Frames {
    /// `answer` is the engine's to `layers`.
    pub fn read(answer: &[u8], call: &Call) -> Outcome<Self> {
        fn collect(layer: &Layer, found: &mut Vec<(u64, u64)>) {
            if layer.hidden {
                return;
            }
            found.extend(layer.buffer.as_ref().map(|buffer| (layer.id, buffer.frame)));
            layer.children.iter().for_each(|child| collect(child, found));
        }
        let layers: Layers = serde_json::from_slice(answer).map_err(|_| unreadable("layers", call))?;
        let mut found = Vec::new();
        collect(&layers.root, &mut found);
        Ok(Self { layers: found, pending: layers.pending > 0 })
    }

    /// How many frames were drawn since `earlier`, when the same layers are up.
    pub fn since(&self, earlier: &Self) -> Option<u64> {
        let same = self.layers.len() == earlier.layers.len() && self.layers.iter().zip(&earlier.layers).all(|(now, then)| now.0 == then.0 && now.1 >= then.1);
        same.then(|| self.layers.iter().zip(&earlier.layers).map(|(now, then)| now.1 - then.1).sum())
    }
}
