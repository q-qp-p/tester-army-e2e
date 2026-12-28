//! Every shape that crosses to the engine's TypeScript. The types here are the
//! one definition: a test writes
//! `packages/mobile-experimental/src/wire.ts` from them, and fails when the
//! committed copy is stale.
//!
//! Boxes and points are in the session's unit (`CoordinateUnit`), measured
//! from the top left of the screen as the user sees it, so they turn with the
//! interface. Durations are milliseconds.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[cfg(test)]
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    Ios,
    Android,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum DeviceKind {
    Simulator,
    Emulator,
    /// A phone or tablet, connected by cable or network.
    Device,
    /// An Apple TV or Android TV, simulated or real.
    Tv,
}

/// The module that drives a device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum DeviceBackend {
    IosSim,
    IosXctest,
    Android,
    /// Google's droidsim, which runs an APK as a process of this machine.
    Apksim,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// A simulator or iPhone's UDID, an Android serial, or `apksim:<instance>`.
    pub id: String,
    pub name: String,
    pub platform: Platform,
    pub kind: DeviceKind,
    /// The backend that lists the device, and drives it unless a session names another.
    pub backend: DeviceBackend,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
    /// Ready for a session with no boot: a booted simulator or emulator, or a phone that can be reached.
    pub booted: bool,
}

/// The devices of a platform. A backend that could not list its own is named in `warnings`, while another one's devices
/// are still here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceList {
    pub devices: Vec<DeviceInfo>,
    pub warnings: Vec<String>,
}

impl From<Vec<DeviceInfo>> for DeviceList {
    fn from(devices: Vec<DeviceInfo>) -> Self {
        Self { devices, warnings: Vec::new() }
    }
}

/// The unit an Android session measures in; iOS always uses points.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum AndroidCoordinates {
    Dp,
    Px,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceSessionConfig {
    pub platform: Platform,
    pub device_id: String,
    /// Omitted, the platform decides: an Android id that starts with `apksim:` is one of apksim's, and an iOS
    /// one that is a UUID is a simulator's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<DeviceBackend>,
    /// Android only; `dp` when omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinates: Option<AndroidCoordinates>,
    /// The ADB server that reaches an Android device. Omitted, it is the one `adb` itself would use, which is started when
    /// it does not run yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adb_host: Option<String>,
    /// 5037 when omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adb_port: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub device: DeviceInfo,
    pub backend: DeviceBackend,
    pub unit: CoordinateUnit,
    /// Screen pixels per unit when the session opened. A snapshot carries its own, since a density can change.
    pub scale: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn is_empty(&self) -> bool {
        self.width <= 0.0 || self.height <= 0.0
    }

    pub fn center(&self) -> Point {
        Point { x: self.x + self.width / 2.0, y: self.y + self.height / 2.0 }
    }

    pub fn area(&self) -> f64 {
        if self.is_empty() { 0.0 } else { self.width * self.height }
    }

    pub fn contains(&self, point: Point) -> bool {
        (self.x..self.x + self.width).contains(&point.x) && (self.y..self.y + self.height).contains(&point.y)
    }

    /// The part of it that is inside `other`, which is empty when they do not meet.
    pub fn clip(&self, other: &Self) -> Self {
        let (x, y) = (self.x.max(other.x), self.y.max(other.y));
        let (right, bottom) = ((self.x + self.width).min(other.x + other.width), (self.y + self.height).min(other.y + other.height));
        Self { x, y, width: (right - x).max(0.0), height: (bottom - y).max(0.0) }
    }

    pub fn overlaps(&self, other: &Self) -> bool {
        !self.clip(other).is_empty()
    }

    /// The smallest one that holds both.
    pub fn union(&self, other: &Self) -> Self {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let (right, bottom) = ((self.x + self.width).max(other.x + other.width), (self.y + self.height).max(other.y + other.height));
        Self { x, y, width: right - x, height: bottom - y }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ViewportSize {
    pub width: f64,
    pub height: f64,
}

impl ViewportSize {
    pub fn rect(&self) -> Rect {
        Rect { x: 0.0, y: 0.0, width: self.width, height: self.height }
    }

    pub fn contains(&self, point: Point) -> bool {
        (0.0..self.width).contains(&point.x) && (0.0..self.height).contains(&point.y)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum Orientation {
    #[default]
    Portrait,
    PortraitUpsideDown,
    LandscapeLeft,
    LandscapeRight,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum CoordinateUnit {
    /// Points, on iOS.
    Pt,
    /// Density-independent pixels, on Android.
    Dp,
    /// The screen's own pixels, on Android.
    Px,
}

/// The software keyboard. `unknown` is an answer of its own: a keyboard that could not be read is never reported absent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum KeyboardInfo {
    Visible {
        frame: Rect,
    },
    Absent,
    #[default]
    Unknown,
}

/// Whether a control is checked: `true`, `false`, or `"mixed"`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(untagged)]
pub enum Checked {
    State(bool),
    Mixed(Mixed),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum Mixed {
    Mixed,
}

/// One element of the tree. The nodes of a snapshot are in depth-first order, so a node's parent is the nearest one
/// before it with a smaller `depth`. A text that the platform did not report is absent, never empty.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct RawNode {
    /// The node's position in the snapshot.
    pub index: u32,
    pub depth: u32,
    /// What the platform calls the element: an XCTest type with no prefix (`Button`), or an Android class
    /// (`android.widget.Button`).
    pub role: String,
    /// The UIKit class behind the element, when it was read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subrole: Option<String>,
    /// The role an app described in words (`radio button`), as Android reports it. On iOS, React Native puts it at the
    /// start of `value`, and the backend copies it here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_description: Option<String>,
    /// The text the element shows, or its accessibility label when it shows none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// An Android content description that differs from `label`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// An accessibility identifier, or an Android resource id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    /// All zero when the platform gave the element no frame.
    pub rect: Rect,
    pub enabled: bool,
    pub selected: bool,
    /// Absent on a control that cannot be checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<Checked>,
    pub focused: bool,
    /// A password field: its `value` is never read.
    pub secure: bool,
    /// Absent when the platform did not say; the role decides then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editable: Option<bool>,
    /// The field shows its placeholder, so `label` and `value` are not its content.
    pub hint_showing: bool,
    pub heading: bool,
    pub scrollable: bool,
    /// A descendant outside this scroller's frame passed UIKit's hit test with a visible point on screen.
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    #[cfg_attr(test, ts(optional, as = "Option<bool>"))]
    pub overflows: bool,
    /// Content a vertical scroller holds above what it shows.
    pub hidden_above: bool,
    /// Content a vertical scroller holds below what it shows.
    pub hidden_below: bool,
    /// A tap at the node's center reaches it: on screen, enabled, and with nothing in front.
    pub hittable: bool,
    /// Keeps a touch from what is behind it. Absent when the platform did not say; the role decides then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub touchable: Option<bool>,
    /// The system says the user cannot see the node.
    pub invisible: bool,
    /// The names of the accessibility actions the app defined on the node.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    #[cfg_attr(test, ts(optional, as = "Option<Vec<String>>"))]
    pub actions: Vec<String>,
    /// The Android view behind the node, by a number it keeps for as long as it lives.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    /// The app that owns the node, when it is not the snapshot's: a system bar, an alert, the keyboard.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    /// Part of the software keyboard, its suggestion bar included.
    pub on_keyboard: bool,
}

impl RawNode {
    /// An enabled node with nothing else known about it.
    pub fn new(index: u32, depth: u32, role: impl Into<String>) -> Self {
        Self { index, depth, role: role.into(), enabled: true, ..Self::default() }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct RawSnapshot {
    pub nodes: Vec<RawNode>,
    /// Where the secure fields are that `nodes` leaves out as hidden. A screenshot can still show one, so it is masked there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_secure: Option<Vec<Rect>>,
    pub viewport: ViewportSize,
    /// Screenshot pixels per unit of `rect`.
    pub scale: f64,
    pub unit: CoordinateUnit,
    pub orientation: Orientation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_bundle_id: Option<String>,
    pub keyboard: KeyboardInfo,
    /// Nodes were left out, so one that is missing here may still be on screen.
    pub truncated: bool,
    pub warnings: Vec<String>,
    pub capture_ms: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppOpenParams {
    /// May be left out only with a `url`, which Android then opens in the app that handles it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    /// A link to open in the app. It is what starts one that does not run, unless iOS would open the link elsewhere or the app
    /// needs arguments, which a link cannot carry there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Ends a running copy first. Without it, a running app comes to the front as it is.
    pub relaunch: bool,
    /// The process arguments on iOS; on Android, `am start` options such as `--es name value`.
    pub arguments: Vec<String>,
    /// iOS only.
    pub environment: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppInstallParams {
    /// An absolute path to an `.app`, `.ipa`, or `.apk`.
    pub path: String,
    /// The app a reinstall removes. The build names itself when this is left out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    /// Removes the installed app and its data first.
    pub reinstall: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct InstalledAppInfo {
    pub bundle_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Shipped with the system.
    pub system: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ForegroundAppInfo {
    pub bundle_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotParams {
    /// Leaves out nodes that only hold text or layout.
    pub interactive_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    /// Children read per node. A node with more marks the snapshot `truncated`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_children: Option<u32>,
    /// Whether a screenshot goes with it, which needs `hidden_secure`. An iOS simulator is read a second time for that.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub for_screenshot: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum ImageFormat {
    Png,
    Jpeg,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScreenshotParams {
    pub format: ImageFormat,
    /// JPEG quality from 1 to 100.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<u8>,
    /// Shows a fixed time and full signal while the screen is captured, so two captures compare.
    pub normalize_status_bar: bool,
}

/// A captured screen. It crosses to Node as a `Buffer`, never as JSON, so it has no wire form here.
#[derive(Clone, Debug, PartialEq)]
pub struct ScreenshotResult {
    pub data: Vec<u8>,
    /// Pixels, as `height` is.
    pub width: u32,
    pub height: u32,
    /// Pixels per unit of the session.
    pub scale: f64,
    pub format: ImageFormat,
}

/// The element an action was aimed at, as the snapshot that resolved it read it. With it, a backend finds the element
/// again and acts once it holds still, at the center it has by then; without it, the action goes to its point as given.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeTarget {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub rect: Rect,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<NodeTargetParent>,
    /// A password field that a text is for. One that shows what is in it is another field.
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    #[cfg_attr(test, ts(optional, as = "Option<bool>"))]
    pub secure: bool,
    /// The texts shown inside an element that nothing of its own tells from others. One that shows others is another element.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeTargetParent {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

impl NodeTarget {
    pub fn is_like(&self, node: &RawNode) -> bool {
        node.role == self.role && node.identifier == self.identifier && node.label == self.label && (node.secure || !self.secure)
    }

    /// The node that is this element in a newer snapshot: the same role, identifier, label, and content, a password field if it
    /// was one, and the nearest one when several match, as the rows of a list do.
    pub fn find<'a>(&self, nodes: &'a [RawNode]) -> Option<&'a RawNode> {
        let from = self.rect.center();
        let distance = |node: &RawNode| (node.rect.center().x - from.x).hypot(node.rect.center().y - from.y);
        let nearest = |a: &&RawNode, b: &&RawNode| distance(a).total_cmp(&distance(b));
        let shows_content = |at: usize| self.content.as_ref().is_none_or(|content| content.iter().map(String::as_str).eq(content_of(&nodes[at..])));
        let matches = |node: &&RawNode| self.is_like(node);
        let Some(parent) = &self.parent else {
            return nodes.iter().enumerate().filter(|(at, node)| self.is_like(node) && shows_content(*at)).map(|(_, node)| node).min_by(nearest);
        };
        let mut scopes = Vec::new();
        nodes
            .iter()
            .filter(|node| {
                while scopes.pop_if(|(depth, _)| *depth >= node.depth).is_some() {}
                let scoped = scopes.last().is_some_and(|(_, matched)| *matched);
                if node.role == parent.role {
                    scopes.push((node.depth, node.identifier == parent.identifier && node.label == parent.label));
                }
                scoped && !node.invisible && !node.rect.is_empty()
            })
            .filter(matches)
            .min_by(nearest)
    }
}

/// The texts that the user can see inside the first of these nodes, without the ones of fields.
fn content_of(nodes: &[RawNode]) -> impl Iterator<Item = &str> {
    let depth = nodes.first().map_or(0, |node| node.depth);
    let mut hidden: Option<u32> = None;
    nodes.iter().skip(1).take_while(move |node| node.depth > depth).filter_map(move |node| {
        hidden = hidden.filter(|depth| *depth < node.depth).or_else(|| node.invisible.then_some(node.depth));
        if hidden.is_some() || node.secure || node.editable == Some(true) {
            return None;
        }
        [&node.content_description, &node.label].into_iter().flatten().map(String::as_str).find(|text| !text.is_empty())
    })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TapParams {
    pub point: Point,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTarget>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MultiTapParams {
    pub point: Point,
    pub count: u32,
    /// Between one tap and the next. Omitted, the taps are close enough to count as a double tap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTarget>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LongPressParams {
    pub point: Point,
    pub duration_ms: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTarget>,
}

/// A finger that moves from one point to another and lifts there.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwipeParams {
    pub from: Point,
    pub to: Point,
    pub duration_ms: u32,
}

/// A press that picks an element up, carries it, and drops it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DragParams {
    pub from: Point,
    pub to: Point,
    /// The press before the finger moves.
    pub hold_ms: u32,
    pub duration_ms: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTarget>,
}

/// Replaces what a field holds; an empty `text` clears it.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FillParams {
    pub point: Point,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTarget>,
    pub text: String,
    /// The text is a secret: it never goes through the clipboard, a log, or a failure's message. An app that crashes in
    /// apksim still leaves it in the engine's own report.
    pub sensitive: bool,
    /// Types one key at a time with this pause, for a field that formats as it goes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_delay_ms: Option<u32>,
}

/// Types into whatever has the focus.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TypeParams {
    pub text: String,
    /// The text is a secret: it never goes through the clipboard, a log, or a failure's message. Android refuses one here, since
    /// only a fill names the field it is for.
    pub sensitive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_delay_ms: Option<u32>,
}

impl std::fmt::Debug for FillParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FillParams")
            .field("point", &self.point)
            .field("target", &self.target)
            .field("text", &shown(&self.text, self.sensitive))
            .field("key_delay_ms", &self.key_delay_ms)
            .finish()
    }
}

impl std::fmt::Debug for TypeParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TypeParams").field("text", &shown(&self.text, self.sensitive)).field("key_delay_ms", &self.key_delay_ms).finish()
    }
}

fn shown(text: &str, sensitive: bool) -> &str {
    if sensitive { "[secret]" } else { text }
}

/// A key with a name of its own. A character goes through `TypeParams`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
pub enum Key {
    Enter,
    Backspace,
    Delete,
    Tab,
    Escape,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressKeyParams {
    pub key: Key,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettleParams {
    /// How long the screen must hold still.
    pub quiet_ms: u32,
    /// When to stop waiting for that; the call's own deadline still applies.
    pub timeout_ms: u32,
}

/// `settled` is false when the screen was still moving at the timeout, which is an answer and not a failure: some screens
/// never stop.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SettleResult {
    pub settled: bool,
    pub waited_ms: f64,
    /// The frames compared.
    pub frames: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum Permission {
    /// Every permission the platform can set for the app.
    All,
    Camera,
    Microphone,
    Photos,
    Contacts,
    Notifications,
    Calendar,
    Location,
    Reminders,
    Motion,
    Siri,
    MediaLibrary,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum PermissionState {
    Grant,
    Deny,
    Reset,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionParams {
    pub bundle_id: String,
    pub permission: Permission,
    pub state: PermissionState,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocationParams {
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "lowercase")]
pub enum BiometricSensor {
    FaceId,
    TouchId,
    Fingerprint,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "lowercase")]
pub enum BiometricMatch {
    Match,
    Nonmatch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BiometricParams {
    pub sensor: BiometricSensor,
    pub result: BiometricMatch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnrollBiometricParams {
    pub sensor: BiometricSensor,
    pub enrolled: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum Appearance {
    Light,
    Dark,
}

/// What `setLocale` replaced, to put back when a test ends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LocaleChange {
    /// `null` when the device had no locale set, which `setLocale(null)` restores. An Android device with several languages
    /// has them all here, in order and between commas, which `setLocale` takes too.
    pub previous: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum FoldPose {
    Closed,
    HalfOpen,
    Open,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum HardwareButton {
    VolumeUp,
    VolumeDown,
    Power,
}

/// A button of a TV remote.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum RemoteKey {
    Up,
    Down,
    Left,
    Right,
    Select,
    Back,
    Menu,
    Home,
    Play,
    Pause,
    PlayPause,
    Stop,
    Rewind,
    FastForward,
    Next,
    Previous,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum AlertAction {
    Accept,
    Dismiss,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoStartParams {
    /// An absolute path for the MP4, whose directory exists.
    pub path: String,
    /// Draws a mark where a finger is.
    pub show_touches: bool,
}

/// A recording that plays: the file is complete when the stop resolves.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct VideoStopResult {
    pub path: String,
    pub duration_ms: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "kebab-case")]
pub enum DoctorStatus {
    Pass,
    Warn,
    Fail,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub name: String,
    pub status: DoctorStatus,
    pub detail: String,
    /// What to do about it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    /// No check failed.
    pub ok: bool,
    pub checks: Vec<DoctorCheck>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DriverErrorCode {
    /// The session's configuration cannot work, whatever the device does.
    InvalidConfig,
    /// One call's arguments cannot work, or name a session that is not open.
    InvalidArgument,
    AppNotOpen,
    /// The app sits at the dialog of its crash, and only a relaunch opens it.
    AppCrashed,
    AppNotInstalled,
    ElementNotFound,
    ElementNotActionable,
    /// The device, or its backend, has no way to do this.
    UnsupportedCapability,
    /// Another session or run has the device.
    DeviceBusy,
    EngineFailure,
    Timeout,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct DriverFailure {
    pub code: DriverErrorCode,
    pub message: String,
    /// What to do about it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    /// The call may have changed the device or the app before it failed, so the engine must never send it again.
    pub delivered: bool,
    /// The same call may work in a moment. Never set together with `delivered`.
    pub retryable: bool,
}

pub type Outcome<T> = Result<T, DriverFailure>;

impl DriverFailure {
    /// A failure that changed nothing.
    pub fn new(code: DriverErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), hint: None, delivered: false, retryable: false }
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(DriverErrorCode::UnsupportedCapability, message)
    }

    pub fn engine(message: impl Into<String>) -> Self {
        Self::new(DriverErrorCode::EngineFailure, message)
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self::new(DriverErrorCode::InvalidArgument, message)
    }

    pub fn invalid_config(message: impl Into<String>) -> Self {
        Self::new(DriverErrorCode::InvalidConfig, message)
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    /// The same failure after input may have reached the device.
    pub fn delivered(mut self) -> Self {
        self.delivered = true;
        self.retryable = false;
        self
    }

    /// The same failure, worth another try unless something was delivered.
    pub fn retryable(mut self) -> Self {
        self.retryable = !self.delivered;
        self
    }
}

impl std::fmt::Display for DriverFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DriverFailure {}

/// What every call answers: `{ ok: true, value }` or `{ ok: false, error }`.
pub fn envelope<T: Serialize>(outcome: Outcome<T>) -> serde_json::Value {
    match outcome {
        Ok(value) => serde_json::json!({ "ok": true, "value": value }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    }
}

#[cfg(test)]
mod tests;
