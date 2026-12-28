//! What a snapshot says, from the elements the accessibility reader delivers.

use super::device::{LinkPrompt, is_running};
use crate::ios_tree::{self, ElementType, Nested, Spoken, spoken, subtree_ends, toggled};
use crate::types::*;
use std::collections::HashMap;
use std::ops::Range;

/// Raw values of `XCUIElementType`.
pub mod kind {
    use crate::ios_tree::ElementType;

    pub const ANY: u16 = ElementType::Any as u16;
    pub const OTHER: u16 = ElementType::Other as u16;
    pub const APPLICATION: u16 = ElementType::Application as u16;
    pub const GROUP: u16 = ElementType::Group as u16;
    pub const WINDOW: u16 = ElementType::Window as u16;
    pub const SHEET: u16 = ElementType::Sheet as u16;
    pub const DRAWER: u16 = ElementType::Drawer as u16;
    pub const ALERT: u16 = ElementType::Alert as u16;
    pub const DIALOG: u16 = ElementType::Dialog as u16;
    pub const BUTTON: u16 = ElementType::Button as u16;
    pub const RADIO_BUTTON: u16 = ElementType::RadioButton as u16;
    pub const CHECK_BOX: u16 = ElementType::CheckBox as u16;
    pub const POPOVER: u16 = ElementType::Popover as u16;
    pub const KEYBOARD: u16 = ElementType::Keyboard as u16;
    pub const KEY: u16 = ElementType::Key as u16;
    pub const NAVIGATION_BAR: u16 = ElementType::NavigationBar as u16;
    pub const TAB_BAR: u16 = ElementType::TabBar as u16;
    pub const TOOLBAR: u16 = ElementType::Toolbar as u16;
    pub const STATUS_BAR: u16 = ElementType::StatusBar as u16;
    pub const TABLE: u16 = ElementType::Table as u16;
    pub const COLLECTION_VIEW: u16 = ElementType::CollectionView as u16;
    pub const SLIDER: u16 = ElementType::Slider as u16;
    pub const PAGE_INDICATOR: u16 = ElementType::PageIndicator as u16;
    pub const PROGRESS_INDICATOR: u16 = ElementType::ProgressIndicator as u16;
    pub const ACTIVITY_INDICATOR: u16 = ElementType::ActivityIndicator as u16;
    pub const PICKER_WHEEL: u16 = ElementType::PickerWheel as u16;
    pub const SWITCH: u16 = ElementType::Switch as u16;
    pub const TOGGLE: u16 = ElementType::Toggle as u16;
    pub const LINK: u16 = ElementType::Link as u16;
    pub const IMAGE: u16 = ElementType::Image as u16;
    pub const ICON: u16 = ElementType::Icon as u16;
    pub const SEARCH_FIELD: u16 = ElementType::SearchField as u16;
    pub const SCROLL_VIEW: u16 = ElementType::ScrollView as u16;
    pub const STATIC_TEXT: u16 = ElementType::StaticText as u16;
    pub const TEXT_FIELD: u16 = ElementType::TextField as u16;
    pub const SECURE_TEXT_FIELD: u16 = ElementType::SecureTextField as u16;
    pub const TEXT_VIEW: u16 = ElementType::TextView as u16;
    pub const DISCLOSURE_TRIANGLE: u16 = ElementType::DisclosureTriangle as u16;
    pub const CELL: u16 = ElementType::Cell as u16;
    pub const MAP: u16 = ElementType::Map as u16;
    pub const WEB_VIEW: u16 = ElementType::WebView as u16;
    /// Content of another process, such as a web page. Not in XCTest's public table.
    pub const REMOTE: u16 = 83;
}
use kind::*;

/// Bits of `UIAccessibilityTraits`, by number.
mod trait_bit {
    pub const BUTTON: u32 = 0;
    pub const LINK: u32 = 1;
    pub const IMAGE: u32 = 2;
    pub const SELECTED: u32 = 3;
    pub const KEYBOARD_KEY: u32 = 5;
    pub const STATIC_TEXT: u32 = 6;
    pub const NOT_ENABLED: u32 = 8;
    pub const HEADING: u32 = 16;
    pub const TEXT_ENTRY: u32 = 18;
    pub const PICKER: u32 = 19;
    pub const IS_EDITING: u32 = 21;
    pub const LAUNCH_ICON: u32 = 22;
    pub const SECURE: u32 = 24;
    pub const TAB_BUTTON: u32 = 28;
    pub const WEB_CONTENT_MAP: u32 = 36;
    pub const TEXT_AREA: u32 = 47;
    pub const TOGGLE_BUTTON: u32 = 53;
    pub const ALERT: u32 = 56;
}

const SCROLL_INDICATOR: &str = "_UIScrollViewScrollIndicator";
pub(super) const KEYBOARD_WINDOW: &str = "UIRemoteKeyboardWindow";
/// Holds one view controller that is presented over others, such as a sheet, and stands right under the window.
const PRESENTATION: &str = "UITransitionView";
/// Holds the view of each view controller that a container, such as a navigation controller, shows. During a push it holds
/// two, and it stays the same one afterwards.
const CONTROLLER_HOLDER: &str = "UIViewControllerWrapperView";
/// What a presentation draws and takes touches on, without the dimmed rest of the screen.
const PRESENTED: &str = "UIDropShadowView";
const DIMMING: &str = "UIDimmingView";
/// The identifier of the element, as large as the screen, that dismisses a popover. It stands for what is around the popover,
/// though UIKit may list it after.
const AROUND_POPOVER: &str = "PopoverDismissRegion";
/// Holds the menu of a button or of a long press for as long as it is open, and is as large as the window.
const MENU: &str = "_UIContextMenuContainerView";
/// Draws how a button turns into its menu since iOS 26. While the menu is open it holds a copy of each item, beside the menu.
const MORPH: &str = "_UIMagicMorphView";
/// The strip above the keys that holds the suggestions. It takes every touch, also while an iPad has nothing to put in it.
/// iOS gives it either name: its own, or the one of the property that holds it.
const ASSISTANT: [&str; 2] = ["SystemInputAssistantView", "inputAssistantView"];
/// Holds the bar of a tab bar controller.
const TABS: &str = "_UITabContainerView";
/// Dims the view controller that another one is pushed over, or taken from.
const PUSHED: &str = "_UIParallaxDimmingView";

/// A bar taller than this share of the screen is a container of floating ones, and hides nothing by itself.
const TALLEST_BAR: f64 = 0.4;

/// How far beyond its frame a floating search bar of iOS 26 and later takes the touches of a simulator: up to 29 points
/// above it. Beside it was not measured, and counts alike.
const SEARCH_BAR_REACH: f64 = 30.0;

/// The tabs at the top of an iPad. They float over the navigation bar of a pushed screen, which the system lists after them.
const FLOATING_TAB_BAR: &str = "_UIFloatingTabBar";

/// A column of a split view on iOS 26 and later. The last one fills the screen, and the columns before it float over it.
const SPLIT_COLUMN: &str = "_UISplitViewControllerAdaptiveColumnView";

/// The least width and height of a clear part of an element that a tap aims for.
const CLEAR_PART: f64 = 8.0;

/// One element, with its frame on the screen.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Element {
    pub depth: u32,
    pub kind: u16,
    pub traits: u64,
    pub frame: Rect,
    /// Where in the frame the app says that a tap is for the element. That is on the control of a form's row, which may take
    /// no tap beside it.
    pub activation: Option<Point>,
    /// The nearest public UIKit class.
    pub class: String,
    pub label: String,
    pub identifier: String,
    pub value: String,
    pub placeholder: String,
    /// The same for as long as the element lives. Empty when the system does not say.
    pub address: String,
    /// The app is on the way from one view controller to another.
    pub in_transition: bool,
    /// Whether the content it opens is open. Absent on one that opens none.
    pub expanded: Option<bool>,
    /// A descendant outside this scroller's frame passed UIKit's hit test with a visible point on screen.
    pub overflows: bool,
}

impl Element {
    fn has(&self, bit: u32) -> bool {
        self.traits >> bit & 1 == 1
    }

    /// Whether the other is the same control, which the system lists twice. One that only fills the same frame is not.
    fn is_listed_again_as(&self, other: &Self) -> bool {
        if self.frame != other.frame || self.kind != other.kind {
            return false;
        }
        if !self.address.is_empty() && !other.address.is_empty() {
            return self.address == other.address;
        }
        let named = !(self.label.is_empty() && self.identifier.is_empty());
        named && (&self.label, &self.identifier) == (&other.label, &other.identifier)
    }

    pub fn is_field(&self) -> bool {
        matches!(self.kind, TEXT_FIELD | SECURE_TEXT_FIELD | TEXT_VIEW | SEARCH_FIELD)
    }

    /// A field that breaks no lines.
    pub fn has_one_line(&self) -> bool {
        matches!(self.kind, TEXT_FIELD | SECURE_TEXT_FIELD | SEARCH_FIELD)
    }

    pub fn is_secure(&self) -> bool {
        self.kind == SECURE_TEXT_FIELD || self.has(trait_bit::SECURE)
    }

    pub fn is_focused(&self) -> bool {
        self.has(trait_bit::IS_EDITING)
    }

    fn is_scroller(&self) -> bool {
        matches!(self.kind, SCROLL_VIEW | TABLE | COLLECTION_VIEW | WEB_VIEW)
    }

    fn clips_children(&self) -> bool {
        self.is_scroller() && !self.overflows
    }

    fn shows_hint(&self) -> bool {
        self.is_field() && !self.placeholder.is_empty() && (self.value.is_empty() || self.value == self.placeholder)
    }

    /// Whether a field holds text. A password's value is dots, one per character.
    pub fn is_filled(&self) -> bool {
        !self.value.is_empty() && !self.shows_hint()
    }

    /// Whether what looks like the placeholder may as well be text, since a field that holds the same words has the same value.
    /// A password can be taken only for a placeholder of dots.
    pub fn may_be_filled(&self) -> bool {
        self.shows_hint() && !self.value.is_empty() && (!self.is_secure() || self.value.chars().all(|char| char == '\u{2022}'))
    }

    /// What React Native spells into the value of its views, which UIKit knows as buttons at most. The value of anything else
    /// is content, such as the row of a wheel that says `Timer`.
    fn spoken(&self) -> Spoken {
        if matches!(self.kind, OTHER | BUTTON) { spoken(&self.value) } else { Spoken::default() }
    }

    /// Whether it takes a tap itself, unlike a view that only holds others.
    fn takes_tap(&self) -> bool {
        self.identifier != AROUND_POPOVER && (matches!(self.kind, BUTTON | LINK) || self.is_field() || self.toggles())
    }

    /// Whether UIKit itself says that it is on or off.
    fn toggles(&self) -> bool {
        matches!(self.kind, SWITCH | TOGGLE | CHECK_BOX | RADIO_BUTTON) || (self.kind == BUTTON && self.has(trait_bit::TOGGLE_BUTTON))
    }
}

impl Nested for Element {
    fn depth(&self) -> u32 {
        self.depth
    }
}

/// Maps UIKit's automation type to an `XCUIElementType`, as XCTest does: the tables are the ones of XCTAutomationSupport
/// (`XCTElementTypeFromAXAutomationType` and `XCTElementTypeFromClassAndTraits`) on iOS 27. The second covers what UIKit
/// leaves without a type, such as the fields of a web page.
pub fn element_kind(automation: u16, traits: u64, class: &str) -> u16 {
    use trait_bit::*;
    const BY_TRAIT: [(u32, u16); 12] = [
        (ALERT, kind::ALERT),
        (TEXT_AREA, TEXT_VIEW),
        (KEYBOARD_KEY, KEY),
        (PICKER, PICKER_WHEEL),
        (LAUNCH_ICON, ICON),
        (WEB_CONTENT_MAP, MAP),
        (TEXT_ENTRY, TEXT_FIELD),
        (BUTTON, kind::BUTTON),
        // A tab of the bar that floats at the top of an iPad.
        (TAB_BUTTON, kind::BUTTON),
        (LINK, kind::LINK),
        (IMAGE, kind::IMAGE),
        (STATIC_TEXT, kind::STATIC_TEXT),
    ];
    let has = |bit: u32| traits >> bit & 1 == 1;
    match automation {
        // An alert is typed as a sheet whatever its style.
        3..=8 if has(ALERT) => kind::ALERT,
        // A checkbox of a web page, which has no UIKit class. A toggle button of UIKit stays a button.
        kind::BUTTON if has(TOGGLE_BUTTON) && class == "NSObject" => SWITCH,
        // The title in the header of a SwiftUI group takes the type of the group.
        DISCLOSURE_TRIANGLE if has(STATIC_TEXT) && !has(BUTTON) => kind::STATIC_TEXT,
        0 if has(TEXT_ENTRY) && has(SECURE) => SECURE_TEXT_FIELD,
        // A range input of a web page.
        0 if class == "UISlider" => SLIDER,
        0 => BY_TRAIT.iter().find(|(bit, _)| has(*bit)).map_or(OTHER, |(_, kind)| *kind),
        1..=8 => [APPLICATION, WINDOW, SHEET, DRAWER, GROUP, kind::ALERT, DIALOG, REMOTE][usize::from(automation) - 1],
        kind => kind,
    }
}

/// Whether SpringBoard shows the sheet that Face ID or Touch ID runs in, with nothing on it to press. The app under it is
/// what there is to read then. Once a try fails, the sheet has buttons.
pub fn only_authenticates(springboard: &[Element]) -> bool {
    let Some(at) = springboard.iter().position(|element| element.identifier == "authentication_ui") else { return false };
    let depth = springboard[at].depth;
    !springboard[at + 1..].iter().take_while(|element| element.depth > depth).any(|element| matches!(element.kind, kind::BUTTON | kind::ALERT))
}

/// Whether UIKit drops touches: from when it presents or pushes a view controller, or takes it away, until that is done. That
/// takes about half a second, and the elements are where they end up all the while. What a tab bar switches to takes touches
/// at once, though it is as long on its way.
pub fn drops_touches(elements: &[Element]) -> bool {
    let has = |class: &str| elements.iter().any(|element| element.class == class);
    elements.first().is_some_and(|app| app.in_transition) && (!has(TABS) || has(PUSHED) || presents(elements))
}

/// Whether some window shows a view controller over its first one.
fn presents(elements: &[Element]) -> bool {
    let mut windows = elements.chunk_by(|_, next| next.kind != WINDOW);
    windows.any(|window| window.iter().filter(|element| element.class == PRESENTATION && element.depth == window[0].depth + 1).count() > 1)
}

/// Whether there is a text field of a web page at the point.
pub fn is_field_of_page(elements: &[Element], point: Point) -> bool {
    let ends = subtree_ends(elements);
    let mut pages = elements.iter().enumerate().filter(|(_, element)| element.kind == kind::WEB_VIEW);
    pages.any(|(page, _)| elements[page..ends[page]].iter().any(|element| element.is_field() && element.frame.contains(point)))
}

/// Where on the screen the web page at the point draws its texts and controls. What is for screen readers alone takes a point.
pub fn drawn_by_page(elements: &[Element], point: Point, screen: Rect) -> Vec<Rect> {
    let ends = subtree_ends(elements);
    let page = elements.iter().rposition(|element| element.kind == kind::WEB_VIEW && element.frame.contains(point));
    let Some(page) = page else { return Vec::new() };
    let shown = screen.clip(&elements[page].frame);
    let within = (page + 1..ends[page]).filter(|at| ends[*at] == at + 1 && !elements[*at].label.is_empty());
    within.map(|at| shown.clip(&elements[at].frame)).filter(|area| area.width > 1.0 && area.height > 1.0).collect()
}

/// How many controls outside one scroll view are probed, and how many across one snapshot.
const MAX_OVERFLOW_PROBES_PER_SCROLLER: usize = 3;
pub(super) const MAX_OVERFLOW_PROBES: usize = 8;

/// Whether a descendant's UIKit-reported visible point proves that `scroller` accepts hit tests outside its frame.
pub fn proves_overflow(scroller: Rect, element: Rect, screen: Rect, visible_point: Point) -> bool {
    visible_point.x.is_finite()
        && visible_point.y.is_finite()
        && screen.contains(visible_point)
        && element.contains(visible_point)
        && !scroller.contains(visible_point)
}

/// The scrollers with controls on the screen that are wholly outside their frame, each with the first few of those to ask
/// for `XC_kAXXCAttributeVisiblePoint`. Text and rows that a scroller cuts at its edge are what any list has, and say nothing.
pub fn overflow_candidates(elements: &[Element], screen: Rect) -> Vec<(usize, Vec<usize>)> {
    if screen.is_empty() {
        return Vec::new();
    }
    let mut scrollers: Vec<(usize, Vec<usize>)> = Vec::new();
    // Per open ancestor: its position, its place in `scrollers` if it is one, and whether what is under it is left out.
    let mut open: Vec<(usize, Option<usize>, bool)> = Vec::new();
    for (at, element) in elements.iter().enumerate() {
        while open.pop_if(|(last, ..)| elements[*last].depth >= element.depth).is_some() {}
        let skip = open.last().is_some_and(|(.., skip)| *skip) || element.class == MORPH || element.kind == WEB_VIEW;
        let on_screen = element.frame.clip(&screen);
        if !skip && (element.takes_tap() || element.kind == SLIDER) && !on_screen.is_empty() {
            for &(ancestor, slot, _) in &open {
                let Some((_, candidates)) = slot.map(|slot| &mut scrollers[slot]) else { continue };
                if candidates.len() < MAX_OVERFLOW_PROBES_PER_SCROLLER && elements[ancestor].frame.clip(&on_screen).is_empty() {
                    candidates.push(at);
                }
            }
        }
        let scrolls = !skip && matches!(element.kind, SCROLL_VIEW | TABLE | COLLECTION_VIEW) && !on_screen.is_empty();
        let slot = scrolls.then(|| {
            scrollers.push((at, Vec::new()));
            scrollers.len() - 1
        });
        open.push((at, slot, skip));
    }
    scrollers.retain(|(_, candidates)| !candidates.is_empty());
    scrollers
}

/// Which elements the user can see some of, or hold one that they can. A list keeps rows far beyond its edges, and a
/// screen the ones behind it. One with no size says nothing itself, so it goes with what holds it.
///
/// Beside them the elements that take a tap themselves, each with the part of it that its scrollers show.
fn on_screen(elements: &[Element], screen: Rect) -> (Vec<bool>, Vec<(usize, Rect)>) {
    let (mut shown, mut controls) = (vec![false; elements.len()], Vec::new());
    // Per open ancestor: its position, and what it clips its content to.
    let mut open: Vec<(usize, Rect)> = Vec::new();
    for (at, element) in elements.iter().enumerate() {
        while open.pop_if(|(last, _)| elements[*last].depth >= element.depth).is_some() {}
        let clip = open.last().map_or(screen, |(_, clip)| *clip);
        let seen = clip.clip(&element.frame);
        if !seen.is_empty() {
            shown[at] = true;
            open.iter().for_each(|(ancestor, _)| shown[*ancestor] = true);
            if element.takes_tap() {
                controls.push((at, seen));
            }
        }
        // UIKit lists the rows of a table that it has not laid out. Such a cell says where it will be, and what it holds says
        // where the table starts.
        let clips = !element.frame.is_empty() && (element.clips_children() || (element.kind == CELL && seen.is_empty()));
        let inner = if clips { seen } else { clip };
        open.push((at, if element.class == MORPH { Rect::default() } else { inner }));
    }
    let mut parents: Vec<usize> = Vec::new();
    for (at, element) in elements.iter().enumerate() {
        while parents.pop_if(|last| elements[*last].depth >= element.depth).is_some() {}
        if element.frame.is_empty() {
            shown[at] |= parents.last().is_none_or(|parent| shown[*parent]);
        }
        parents.push(at);
    }
    (shown, controls)
}

/// Something in front of other elements.
struct Cover {
    kind: CoverKind,
    at: usize,
    end: usize,
    rect: Rect,
    /// What it can be in front of. For an alert or a sheet that is what comes before it, for a bar all that is presented with
    /// it as well, and for the keyboard everything.
    over: Range<usize>,
}

#[derive(PartialEq)]
enum CoverKind {
    /// Nothing beside it takes a touch either.
    Alert,
    Panel,
    /// A view controller that is presented over others.
    Presented,
    /// A navigation bar is in front of the other bars in what it stands above, which ends here.
    Bar {
        above: usize,
    },
    /// What a floating search bar takes touches on. The system still names the element behind it there.
    SearchBar,
    Keyboard,
}

pub struct Tree {
    pub nodes: Vec<RawNode>,
    /// Where a tap on each node goes: its activation point or its center, unless only another part of it is clear.
    pub taps: Vec<Point>,
    pub keyboard: KeyboardInfo,
}

/// Reads the elements of one app as the nodes of a snapshot, which has those that are on the screen.
pub fn read(elements: &[Element], viewport: ViewportSize, interactive_only: bool) -> Tree {
    let ends = subtree_ends(elements);
    let screen = viewport.rect();
    let on_keyboard = keyboard_parts(elements, &ends, &screen);
    let keyboard = keyboard(elements, &on_keyboard, &screen);
    let (on_screen, controls) = on_screen(elements, screen);
    let presentation_ends = presentation_ends(elements, &ends);
    let covers = covers(elements, &ends, &presentation_ends, viewport, &keyboard);
    let front = Front { elements, ends: &ends, covers, presentation_ends: &presentation_ends, controls };

    let mut taps: Vec<Point> = Vec::with_capacity(elements.len());
    let mut nodes: Vec<RawNode> = Vec::with_capacity(elements.len());
    // Per open ancestor: its position, whether it was kept, and what it clips its content to.
    let mut open: Vec<(usize, bool, Rect)> = Vec::new();
    for (at, element) in elements.iter().enumerate() {
        while open.pop_if(|(last, ..)| elements[*last].depth >= element.depth).is_some() {}
        // The view of a view controller, whose address says which screen this is, when nothing else may.
        let is_held = || open.last().is_some_and(|(parent, ..)| elements[*parent].class == CONTROLLER_HOLDER);
        let is_controller = element.class == PRESENTATION || is_held();
        let clip = open.last().map_or(screen, |(.., clip)| *clip);
        let depth = open.iter().filter(|(_, kept, _)| *kept).count() as u32;
        let kept = on_screen[at] && element.class != SCROLL_INDICATOR && (!interactive_only || is_interactive(element));
        let clips = element.clips_children() && !element.frame.is_empty();
        let scrolls = element.is_scroller() && !element.frame.is_empty();
        let end_of = |holds: fn(&Element) -> bool| open.iter().rev().find(|(last, ..)| holds(&elements[*last])).map(|(last, ..)| ends[*last]);
        // What comes after the list an element scrolls in, and is not of its cell, stays in front while the element moves.
        let in_front = end_of(Element::is_scroller)
            .map_or(0..0, |end| end.max(end_of(|holder| holder.kind == CELL).unwrap_or(0))..end_of(|holder| holder.kind == WINDOW).unwrap_or(elements.len()));
        open.push((at, kept, if clips { clip.clip(&element.frame) } else { clip }));
        if !kept {
            continue;
        }
        let (above, below) = if scrolls { hidden(elements, at, ends[at]) } else { (false, false) };
        let tap = front.tap_point(at, on_keyboard[at], &clip, &in_front);
        let Spoken { role, checked } = element.spoken();
        let secure = element.is_secure();
        let text = |text: &str| Some(text.to_owned()).filter(|text| !text.is_empty());
        let enabled = !element.has(trait_bit::NOT_ENABLED);
        // All that is in a link or a heading of a web page has its trait too.
        let is_part_of =
            |bit: u32| open.iter().rev().skip(1).map(|(holder, ..)| &elements[*holder]).any(|holder| holder.has(bit) && holder.label.contains(&element.label));
        let is_content = [trait_bit::STATIC_TEXT, trait_bit::IMAGE, trait_bit::HEADING].into_iter().any(|bit| element.has(bit));
        let kind = if element.kind == LINK && is_content && is_part_of(trait_bit::LINK) {
            element_kind(0, element.traits & !(1 << trait_bit::LINK), &element.class)
        } else {
            element.kind
        };
        nodes.push(RawNode {
            subrole: text(&element.class),
            role_description: role.map(str::to_owned),
            label: text(&element.label),
            value: if secure { None } else { text(&element.value) },
            identifier: text(&element.identifier),
            placeholder: text(&element.placeholder),
            rect: element.frame,
            enabled,
            selected: element.has(trait_bit::SELECTED),
            checked: if element.toggles() { toggled(&element.value) } else { checked },
            expanded: element.expanded.filter(|_| element.kind != STATIC_TEXT),
            focused: element.is_focused(),
            secure,
            hint_showing: element.shows_hint(),
            heading: element.has(trait_bit::HEADING) && !is_part_of(trait_bit::HEADING),
            scrollable: element.is_scroller(),
            overflows: element.overflows,
            hidden_above: above,
            hidden_below: below,
            hittable: enabled && tap.is_some(),
            on_keyboard: on_keyboard[at],
            window_id: text(&element.address).filter(|_| is_controller),
            ..RawNode::new(nodes.len() as u32, depth, name(kind))
        });
        taps.push(tap.unwrap_or(element.frame.center()));
    }
    Tree { nodes, taps, keyboard }
}

pub fn name(kind: u16) -> &'static str {
    ElementType::from_raw(kind.into()).name()
}

/// Whether a user can act on the element, or needs it to place one that they can.
fn is_interactive(element: &Element) -> bool {
    const TEXT_AND_LAYOUT: [u16; 11] =
        [ANY, OTHER, GROUP, WINDOW, STATUS_BAR, PAGE_INDICATOR, PROGRESS_INDICATOR, ACTIVITY_INDICATOR, IMAGE, STATIC_TEXT, REMOTE];
    // An accessible view with no role is how a button looks when its app never said that it is one.
    let named = element.kind == OTHER && !(element.label.is_empty() && element.value.is_empty());
    named || element.is_focused() || !TEXT_AND_LAYOUT.contains(&element.kind)
}

/// Which elements belong to the software keyboard: all that its window holds, but for the views as large as the screen
/// that hold the keyboard in their place.
fn keyboard_parts(elements: &[Element], ends: &[usize], screen: &Rect) -> Vec<bool> {
    let mut parts = vec![false; elements.len()];
    for (at, element) in elements.iter().enumerate() {
        let window = element.kind == WINDOW && element.class == KEYBOARD_WINDOW;
        if window && elements[at..ends[at]].iter().any(|element| matches!(element.kind, KEYBOARD | KEY)) {
            let holds = |part: &Element| part.frame.width >= screen.width && part.frame.height >= screen.height;
            (at + 1..ends[at]).for_each(|at| parts[at] = !holds(&elements[at]));
        } else if element.kind == KEYBOARD {
            parts[at..ends[at]].fill(true);
        }
    }
    parts
}

/// The keyboard that is on the screen. One that was dismissed stays in the tree, below the screen. For a number an iPad
/// may show a popover with keys instead, which has no keyboard in it.
fn board<'a>(elements: &'a [Element], screen: &Rect) -> Option<&'a Element> {
    boards(elements, *screen).min_by_key(|board| board.kind != KEYBOARD)
}

fn boards(elements: &[Element], screen: Rect) -> impl Iterator<Item = &Element> {
    let mut in_keyboard_window = false;
    elements.iter().enumerate().filter_map(move |(at, element)| {
        if element.kind == WINDOW {
            in_keyboard_window = element.class == KEYBOARD_WINDOW;
        }
        let has_keys = || elements[at + 1..].iter().take_while(|part| part.depth > element.depth).any(|part| part.kind == KEY);
        let is_board = element.kind == KEYBOARD || (in_keyboard_window && element.kind == POPOVER && has_keys());
        let shown = element.frame.clip(&screen);
        (is_board && shown.width >= 1.0 && shown.height >= 1.0).then_some(element)
    })
}

pub fn shows_keyboard(elements: &[Element], viewport: ViewportSize) -> bool {
    board(elements, &viewport.rect()).is_some()
}

/// Whether the popover for numbers is there, which an iPad shows for a field that gets the focus after keys were typed.
pub fn shows_number_popover(elements: &[Element], viewport: ViewportSize) -> bool {
    boards(elements, viewport.rect()).any(|board| board.kind == POPOVER)
}

/// Where a press dismisses the keyboard of an iPad: its last key of the last row, which has no identifier and a label in the
/// language of the system. A keyboard that floats has none, and ends with Return, which does have one. Neither has the
/// popover for numbers, which ends with the key that deletes.
pub fn hides_keyboard(elements: &[Element], viewport: ViewportSize) -> Option<Point> {
    let screen = viewport.rect();
    if board(elements, &screen).is_none() || shows_number_popover(elements, viewport) {
        return None;
    }
    let keys = || elements.iter().filter(|element| element.kind == KEY && screen.contains(element.frame.center()));
    let bottom = |key: &Element| key.frame.y + key.frame.height;
    let lowest = keys().map(bottom).max_by(f64::total_cmp)?;
    // Keys of one row can differ by a fraction of a point.
    let last = keys().filter(|key| lowest - bottom(key) < 2.0).max_by(|a, b| a.frame.x.total_cmp(&b.frame.x))?;
    (last.identifier.is_empty() && last.label.chars().count() > 1).then(|| last.frame.center())
}

/// The band of the screen the keyboard takes.
fn keyboard(elements: &[Element], on_keyboard: &[bool], screen: &Rect) -> KeyboardInfo {
    let Some(board) = board(elements, screen) else { return KeyboardInfo::Absent };
    if board.kind == POPOVER {
        return KeyboardInfo::Visible { frame: board.frame.clip(screen) };
    }
    let (mut top, mut bottom) = (board.frame.y, board.frame.y + board.frame.height);
    // The suggestions above the keys and the buttons below them are elements beside the keyboard's own.
    for (element, _) in elements.iter().zip(on_keyboard).filter(|(element, on)| **on && !element.frame.is_empty()) {
        let bar = element.kind != OTHER || ASSISTANT.contains(&element.identifier.as_str());
        if bar && element.frame.height < screen.height * TALLEST_BAR {
            top = top.min(element.frame.y);
            bottom = bottom.max(element.frame.y + element.frame.height);
        }
    }
    let band = Rect { x: board.frame.x, y: top, width: board.frame.width, height: bottom - top };
    KeyboardInfo::Visible { frame: band.clip(screen) }
}

/// For each element, where the presentation it is in ends, or its window. The ones after that are in front of it.
fn presentation_ends(elements: &[Element], ends: &[usize]) -> Vec<usize> {
    let mut within = vec![elements.len(); elements.len()];
    let mut window: Option<usize> = None;
    for (at, element) in elements.iter().enumerate() {
        if element.kind == WINDOW {
            window = Some(at);
            within[at..ends[at]].fill(ends[at]);
        } else if let Some(window) = window.filter(|window| element.class == PRESENTATION && elements[*window].depth + 1 == element.depth) {
            within[window..at].iter_mut().for_each(|end| *end = (*end).min(at));
            within[at..ends[at]].fill(ends[at]);
        }
    }
    within
}

/// Each window, with the presentations right under it, the one in front last.
fn presentations<'a>(elements: &'a [Element], ends: &'a [usize]) -> impl Iterator<Item = (usize, Vec<usize>)> + 'a {
    let windows = elements.iter().enumerate().filter(|(_, element)| element.kind == WINDOW).map(|(window, _)| window);
    windows.map(|window| {
        let children = std::iter::successors(Some(window + 1), |child| ends.get(*child).copied()).take_while(|child| *child < ends[window]);
        (window, children.filter(|child| elements[*child].class == PRESENTATION).collect())
    })
}

/// Whether the user sees nothing of what a presentation holds. The rows that a list has scrolled away do not count, though
/// they can be where the screen is.
fn has_left(parts: &[Element], screen: Rect) -> bool {
    let (shown, _) = on_screen(parts, screen);
    parts.iter().zip(shown).all(|(part, shown)| part.class == DIMMING || part.frame.is_empty() || !shown)
}

/// Whether all that a modal screen shows has left the screen, and nothing else is listed. A sheet that closes is below it at
/// once and drawn on its way there, while UIKit holds on to its presentation for half a second more and lists nothing of the
/// screen that comes back.
pub fn shows_what_is_behind(elements: &[Element]) -> bool {
    let Some(screen) = elements.first().map(|app| app.frame).filter(|screen| !screen.is_empty()) else { return false };
    let ends = subtree_ends(elements);
    let leaves = |at: &usize| {
        let parts = &elements[at + 1..ends[*at]];
        parts.iter().any(|part| part.class != DIMMING) && has_left(parts, screen)
    };
    presentations(elements, &ends).any(|(_, held)| !held.is_empty() && held.iter().all(leaves))
}

/// The presentations that hide what is behind them from VoiceOver. While a sheet closes UIKit tells it of that one alone, and
/// no element says it of itself: a sheet that leaves the screen behind it usable has a dimming view as well.
///
/// By process, then by window: their addresses, the one in front last. A view that is gone can leave its address to another.
#[derive(Default)]
pub struct Modals(HashMap<i32, HashMap<String, Vec<String>>>);

impl Modals {
    /// Learns it from a read that left out what is behind a modal screen, and that was not cut: the first one listed is what
    /// the others are behind. One that it knew to be in front of that and is not listed was dismissed.
    pub fn note(&mut self, pid: i32, elements: &[Element]) {
        let mut known = self.0.remove(&pid).unwrap_or_default();
        self.0.retain(|pid, _| is_running(*pid));
        let mut windows = HashMap::new();
        for (window, held) in presentations(elements, &subtree_ends(elements)) {
            let Some(first) = held.first().filter(|at| **at == window + 1 && !elements[**at].address.is_empty()) else { continue };
            let (window, modal) = (&elements[window].address, &elements[*first].address);
            // The first presentation of a window dims nothing. A new one means that the app replaced its screens.
            let is_first = elements.get(first + 1).is_some_and(|part| part.class == PRESENTED && part.depth > elements[*first].depth);
            // An app can come up with a modal screen. What that one hides has no address yet, so its window gives it one.
            let unseen = || if is_first { Vec::new() } else { vec![window.clone()] };
            let mut modals = known.remove(window).filter(|_| !is_first).unwrap_or_else(unseen);
            modals.truncate(modals.iter().position(|address| address == modal).unwrap_or(modals.len()));
            modals.retain(|address| held.iter().all(|at| elements[*at].address != *address));
            modals.push(modal.clone());
            windows.insert(window.clone(), modals);
        }
        if !windows.is_empty() {
            self.0.insert(pid, windows);
        }
    }

    /// Lists the first presentation of a window again, with nothing in it, where a modal screen hides it. That there is one
    /// more tells a screen that is presented from the first one.
    pub fn stand_in_for_first(&self, pid: i32, elements: &mut Vec<Element>) {
        let Some(windows) = self.0.get(&pid) else { return };
        let ends = subtree_ends(elements);
        let hidden = presentations(elements, &ends).filter_map(|(window, held)| {
            let (first, modal) = (windows.get(&elements[window].address)?.first()?, *held.first()?);
            let is_hidden = held.iter().all(|at| elements[*at].address != *first);
            is_hidden.then(|| (modal, Element { address: first.clone(), ..elements[modal].clone() }))
        });
        for (at, first) in hidden.collect::<Vec<_>>().into_iter().rev() {
            elements.insert(at, first);
        }
    }

    /// Takes what is behind the modal screens that stay out of a read of everything, but for the first presentation itself.
    pub fn leave_out_what_is_behind(&self, pid: i32, elements: &mut Vec<Element>) {
        let (Some(windows), Some(screen)) = (self.0.get(&pid), elements.first().map(|app| app.frame)) else { return };
        let ends = subtree_ends(elements);
        let mut behind = vec![false; elements.len()];
        for (window, held) in presentations(elements, &ends) {
            let Some(modals) = windows.get(&elements[window].address) else { continue };
            let stays = |at: &&usize| modals.contains(&elements[**at].address) && !has_left(&elements[**at + 1..ends[**at]], screen);
            if let Some(modal) = held.iter().rev().find(stays) {
                behind[window + 1..*modal].fill(true);
                behind[held[0]] = false;
            }
        }
        let mut behind = behind.into_iter();
        elements.retain(|_| behind.next() == Some(false));
    }
}

fn covers(elements: &[Element], ends: &[usize], presentation_ends: &[usize], viewport: ViewportSize, keyboard: &KeyboardInfo) -> Vec<Cover> {
    let screen = viewport.rect();
    let mut covers: Vec<Cover> = Vec::new();
    // The position of each open ancestor.
    let mut open: Vec<usize> = Vec::new();
    for (at, element) in elements.iter().enumerate() {
        while open.pop_if(|last| elements[*last].depth >= element.depth).is_some() {}
        let (rect, end, parent) = (element.frame, ends[at], open.last().copied());
        let (kind, over) = match element.kind {
            ALERT => (Some(CoverKind::Alert), 0..at),
            SHEET | POPOVER => (Some(CoverKind::Panel), 0..at),
            // One without a title and buttons draws nothing and takes no touch. React Native keeps such a bar beside a header of its own.
            NAVIGATION_BAR if elements[at + 1..end].iter().all(|part| part.frame.is_empty()) => (None, 0..0),
            NAVIGATION_BAR | TAB_BAR | TOOLBAR if rect.height <= viewport.height * TALLEST_BAR => {
                let above = parent.filter(|_| element.kind == NAVIGATION_BAR).map_or(end, |parent| ends[parent]);
                let column = open.iter().rev().copied().find(|holder| elements[*holder].class == SPLIT_COLUMN);
                (Some(CoverKind::Bar { above }), column.unwrap_or(0)..presentation_ends[at])
            }
            _ if element.class == PRESENTED && parent.is_some_and(|parent| elements[parent].class == PRESENTATION) => {
                // A page may embed another app's screen, as a contact does its poster. That one covers nothing outside it.
                let holder = open.iter().rev().nth(1);
                (holder.map(|_| CoverKind::Presented), holder.copied().unwrap_or(at)..at)
            }
            // A tap around a popover or a menu only dismisses it.
            _ if element.identifier == AROUND_POPOVER || element.class == MENU => {
                let holder = |holds: fn(&Element) -> bool| open.iter().rev().copied().find(|holder| holds(&elements[*holder]));
                let front = if element.class == MENU { Some(at) } else { holder(|holder| holder.class == PRESENTATION) };
                let behind = holder(|holder| holder.kind == WINDOW).zip(front);
                (behind.map(|_| CoverKind::Presented), behind.map_or(0..0, |(window, front)| window..front))
            }
            // UIKit has what it presented at the end of its way out at once, and gives the screen behind no touch until this view
            // is gone as well, about half a second later. By then little moves on the screen.
            _ if element.class == PRESENTATION && has_left(&elements[at + 1..end], screen) => {
                let window = parent.filter(|parent| elements[*parent].kind == WINDOW);
                (window.map(|_| CoverKind::Presented), window.unwrap_or(at)..at)
            }
            _ => (None, 0..0),
        };
        if let Some(kind) = kind.filter(|_| !rect.is_empty()) {
            covers.push(Cover { kind, at, end, rect, over });
        }
        open.push(at);
    }
    for (at, _) in elements.iter().enumerate().filter(|(_, element)| element.kind == TOOLBAR) {
        if let Some(bar) = floating_search_bar(elements, ends, at, viewport) {
            let reach = SEARCH_BAR_REACH;
            let rect = Rect { x: bar.x - reach, y: bar.y - reach, width: bar.width + 2.0 * reach, height: bar.height + reach };
            covers.push(Cover { kind: CoverKind::SearchBar, at, end: ends[at], rect, over: 0..presentation_ends[at] });
        }
    }
    if let KeyboardInfo::Visible { frame } = keyboard {
        let end = elements.len();
        covers.push(Cover { kind: CoverKind::Keyboard, at: end, end, rect: *frame, over: 0..end });
    }
    covers
}

/// The bar around the search field of a toolbar, when it floats: it stands clear of both sides of the screen.
fn floating_search_bar(elements: &[Element], ends: &[usize], toolbar: usize, viewport: ViewportSize) -> Option<Rect> {
    let field = (toolbar..ends[toolbar]).find(|at| elements[*at].kind == SEARCH_FIELD && !elements[*at].frame.is_empty())?;
    let mut holders = (toolbar..=field).filter(|at| ends[*at] > field).map(|at| elements[at].frame);
    let bar = holders.find(|frame| !frame.is_empty() && frame.height <= viewport.height * TALLEST_BAR)?;
    (bar.x > 0.0 && bar.x + bar.width < viewport.width).then_some(bar)
}

/// What decides where a tap on an element goes.
struct Front<'a> {
    elements: &'a [Element],
    ends: &'a [usize],
    covers: Vec<Cover>,
    presentation_ends: &'a [usize],
    controls: Vec<(usize, Rect)>,
}

impl Front<'_> {
    /// Where a tap reaches an element: its activation point or its center, or the middle of a part that is clear when something
    /// takes the touch there. `clip` is what its scrollers show, and `in_front` which elements stay in front of it while it scrolls.
    fn tap_point(&self, at: usize, on_keyboard: bool, clip: &Rect, in_front: &Range<usize>) -> Option<Point> {
        let frame = self.elements[at].frame;
        let center = frame.center();
        let is_clear = |point: &Point| clip.contains(*point) && !self.is_covered(at, on_keyboard, *point);
        // A slider says where its thumb is, and a tap there does not move it.
        let activation =
            self.elements[at].activation.filter(|_| self.elements[at].kind != SLIDER).map(|Point { x, y }| Point { x: frame.x + x, y: frame.y + y });
        let points: Vec<Point> = activation.into_iter().chain([center]).filter(is_clear).collect();
        if frame.is_empty() || points.is_empty() {
            return None;
        }
        let controls =
            self.controls.iter().filter(|(control, _)| in_front.contains(control) && !self.elements[at].is_listed_again_as(&self.elements[*control]));
        let mut taken: Vec<Rect> = controls.map(|(_, rect)| *rect).collect();
        let bars = self.covers.iter().filter(|cover| cover.kind == CoverKind::SearchBar && self.is_in_front(cover, at, on_keyboard));
        taken.extend(bars.map(|bar| bar.rect));
        if let Some(point) = points.into_iter().find(|point| !taken.iter().any(|rect| rect.contains(*point))) {
            return Some(point);
        }
        // A tap beside the center must not land on a control of the element's own either.
        let own = self.controls.iter().filter(|(control, rect)| (at + 1..self.ends[at]).contains(control) && !rect.contains(center));
        taken.extend(own.map(|(_, rect)| *rect));
        clear_part(clip.clip(&frame), &taken).map(|part| part.center()).filter(|point| !self.is_covered(at, on_keyboard, *point))
    }

    fn is_covered(&self, at: usize, on_keyboard: bool, point: Point) -> bool {
        let takes = |cover: &&Cover| cover.kind == CoverKind::Alert || (cover.kind != CoverKind::SearchBar && cover.rect.contains(point));
        self.covers.iter().filter(takes).any(|cover| self.is_in_front(cover, at, on_keyboard))
    }

    fn is_floating_tab(&self, at: usize) -> bool {
        let bar = self.elements[..=at].iter().rposition(|element| element.class == FLOATING_TAB_BAR);
        bar.is_some_and(|bar| at < self.ends[bar])
    }

    fn is_in_front(&self, cover: &Cover, at: usize, on_keyboard: bool) -> bool {
        let Self { elements, ends, covers, .. } = self;
        let bar_of = covers.iter().find(|cover| matches!(cover.kind, CoverKind::Bar { .. }) && (cover.at..cover.end).contains(&at));
        let inside = (cover.at..cover.end).contains(&at);
        let is_ancestor = at < cover.at && ends[at] > cover.at;
        let is_behind = match (&cover.kind, bar_of.map(|bar| (bar.end, &bar.kind))) {
            (CoverKind::Keyboard, _) => on_keyboard,
            (CoverKind::Bar { .. }, Some((end, CoverKind::Bar { above }))) => (end..*above).contains(&cover.at),
            (CoverKind::Bar { .. }, None) => cover.at < self.presentation_ends[at] && self.is_floating_tab(at),
            _ => false,
        };
        if inside || is_ancestor || is_behind || !cover.over.contains(&at) {
            return false;
        }
        // The system lists some elements twice, once in the bar they are on and once beside it.
        let twin = || {
            cover.kind != CoverKind::Presented
                && elements.get(cover.at..cover.end).is_some_and(|parts| parts.iter().any(|part| elements[at].is_listed_again_as(part)))
        };
        !twin()
    }
}

/// The largest part of `rect` that is beside everything `taken`, found by cutting off what is in its middle.
fn clear_part(mut rect: Rect, taken: &[Rect]) -> Option<Rect> {
    while let Some(other) = taken.iter().find(|other| other.contains(rect.center())) {
        let Rect { x, y, width, height } = rect;
        let (right, bottom) = (other.x + other.width, other.y + other.height);
        let parts = [
            Rect { height: other.y - y, ..rect },
            Rect { y: bottom, height: y + height - bottom, ..rect },
            Rect { width: other.x - x, ..rect },
            Rect { x: right, width: x + width - right, ..rect },
        ];
        rect = parts.into_iter().filter(|part| part.width >= CLEAR_PART && part.height >= CLEAR_PART).max_by(|a, b| a.area().total_cmp(&b.area()))?;
    }
    Some(rect)
}

/// Whether a vertical scroller has content above and below what it shows. Its indicator says how far it is scrolled and
/// over how many pages; without one, the elements outside its frame tell. They also tell of a list that is turned over, as
/// React Native turns a chat, so that it starts at its bottom: its indicator does not say so.
fn hidden(elements: &[Element], at: usize, end: usize) -> (bool, bool) {
    let frame = elements[at].frame;
    let parts = &elements[at + 1..end];
    let indicator = parts.iter().find(|part| part.class == SCROLL_INDICATOR && part.depth == elements[at].depth + 1 && part.frame.height > part.frame.width);
    let mut outside = (false, false);
    // What a scroller in this one has scrolled away says nothing against the indicator of this one.
    let mut inner: Option<u32> = None;
    let own = parts.iter().filter(|part| {
        let is_own = indicator.is_none() || inner.is_none_or(|depth| part.depth <= depth);
        if is_own {
            inner = part.is_scroller().then_some(part.depth);
        }
        is_own
    });
    for part in own.filter(|part| part.class != SCROLL_INDICATOR && !part.frame.is_empty()) {
        // One that is beside the scroller belongs to a row that scrolls sideways.
        if part.frame.x < frame.x + frame.width && part.frame.x + part.frame.width > frame.x {
            outside.0 |= part.frame.y + part.frame.height <= frame.y + 1.0;
            outside.1 |= part.frame.y >= frame.y + frame.height - 1.0;
        }
    }
    if let Some(indicator) = indicator {
        let digits =
            |text: &str| text.chars().skip_while(|char| !char.is_ascii_digit()).take_while(char::is_ascii_digit).collect::<String>().parse::<u32>().ok();
        if let (Some(pages), Some(percent)) = (digits(&indicator.label), digits(&indicator.value))
            && pages > 1
        {
            let (above, below) = (percent > 0, percent < 100);
            return if outside == (below, above) { outside } else { (above, below) };
        }
    }
    outside
}

/// Where the secure fields are that a read of everything has and `shown` lacks.
pub fn secure_left_out(shown: &[Element], everything: &[Element]) -> Vec<Rect> {
    let is_shown = |field: &Element| shown.iter().any(|other| other.is_secure() && other.address == field.address && other.frame == field.frame);
    everything.iter().filter(|field| field.is_secure() && !is_shown(field)).map(|field| field.frame).collect()
}

/// Turns the frames of the home screen's process into the interface's, as an app's are.
pub fn face_user(elements: &mut [Element], orientation: Orientation, upright: ViewportSize) {
    if orientation != Orientation::Portrait {
        elements.iter_mut().for_each(|element| element.activation = None);
    }
    crate::facing::face_user(elements.iter_mut().map(|element| (element.depth, &mut element.frame)), orientation, upright);
}

/// The parts of the alert in front.
fn alert(elements: &[Element]) -> Option<&[Element]> {
    let at = elements.iter().rposition(|element| element.kind == ALERT)?;
    Some(&elements[at..subtree_ends(elements)[at]])
}

/// Where the button that an earlier read found is now. `None` once another alert, or none, is in front.
pub fn same_button<'a>(elements: &'a [Element], before: &[Element], button: &Element) -> Option<&'a Element> {
    if !same_alert(elements, before) {
        return None;
    }
    let from = button.frame.center();
    let distance = |part: &Element| (part.frame.center().x - from.x).hypot(part.frame.center().y - from.y);
    let same = |part: &&Element| part.kind == BUTTON && part.label == button.label && !part.frame.is_empty();
    alert(elements)?.iter().filter(same).min_by(|a, b| distance(a).total_cmp(&distance(b)))
}

/// Whether the alert in front is the one of an earlier read. Another that asks something else may offer the same buttons.
pub fn same_alert(now: &[Element], before: &[Element]) -> bool {
    let says = |elements| alert(elements).map(|parts| parts.iter().map(|part| &part.label).collect::<Vec<_>>());
    says(now).is_some_and(|now| says(before) == Some(now))
}

/// The button that opens a link in the app that handles it, when that is what the alert in front asks. The texts are the
/// system's own, so no other question passes for it in any language.
pub fn link_button(elements: &[Element], prompts: &[LinkPrompt]) -> Option<Element> {
    let parts = alert(elements)?;
    let button = |prompt: &LinkPrompt| parts.iter().find(|part| part.kind == BUTTON && part.label == prompt.open && !part.frame.is_empty());
    let asks = |prompt: &&LinkPrompt| parts.iter().any(|part| fits(&prompt.title, &part.label) || fits(&prompt.title_with_source, &part.label));
    prompts.iter().filter(asks).find_map(button).cloned()
}

/// Whether a text is what a format gives for some names.
fn fits(format: &str, text: &str) -> bool {
    // Text that runs both ways has marks around each name.
    let plain = |text: &str| text.replace(['\u{200e}', '\u{200f}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}'], "");
    let (format, text) = (plain(format).replace("%1$@", "%@").replace("%2$@", "%@"), plain(text));
    let mut parts = format.split("%@");
    let Some(mut rest) = parts.next().and_then(|start| text.strip_prefix(start)) else { return false };
    let mut parts = parts.peekable();
    while let Some(part) = parts.next() {
        let name = if parts.peek().is_none() { rest.strip_suffix(part).map(str::len) } else { rest.find(part) };
        let Some(name) = name.filter(|name| *name > 0) else { return false };
        rest = &rest[name + part.len()..];
    }
    rest.is_empty()
}

/// The button of an alert that accepts or dismisses it. `None` when no alert shows.
pub fn alert_button(elements: &[Element], action: AlertAction) -> Option<Element> {
    let mut buttons: Vec<&Element> = Vec::new();
    for element in alert(elements)? {
        if element.kind == BUTTON && !element.frame.is_empty() && !buttons.iter().any(|known| known.frame == element.frame) {
            buttons.push(element);
        }
    }
    let labels: Vec<&str> = buttons.iter().map(|button| button.label.as_str()).collect();
    if let Some(named) = ios_tree::alert_button(&labels, action) {
        return Some(buttons[named].clone());
    }
    let row = buttons.iter().all(|button| (button.frame.y - buttons[0].frame.y).abs() < 1.0);
    // UIKit puts the button that goes on last, on the right, and a stack of them with the one that cancels at the end.
    let by_place = match (action, row) {
        (AlertAction::Accept, true) => buttons.iter().max_by(|a, b| a.frame.x.total_cmp(&b.frame.x)),
        (AlertAction::Dismiss, true) => buttons.iter().min_by(|a, b| a.frame.x.total_cmp(&b.frame.x)),
        (AlertAction::Accept, false) => buttons.iter().min_by(|a, b| a.frame.y.total_cmp(&b.frame.y)),
        (AlertAction::Dismiss, false) => buttons.iter().max_by(|a, b| a.frame.y.total_cmp(&b.frame.y)),
    };
    by_place.copied().cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: ViewportSize = ViewportSize { width: 390.0, height: 844.0 };

    fn el(depth: u32, kind: u16, label: &str, frame: [f64; 4]) -> Element {
        let [x, y, width, height] = frame;
        Element { depth, kind, label: label.into(), frame: Rect { x, y, width, height }, ..Default::default() }
    }

    fn node<'a>(tree: &'a Tree, label: &str) -> &'a RawNode {
        tree.nodes.iter().find(|node| node.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("no {label}"))
    }

    fn app() -> Vec<Element> {
        vec![el(0, APPLICATION, "App", [0.0, 0.0, 390.0, 844.0]), el(1, WINDOW, "", [0.0, 0.0, 390.0, 844.0])]
    }

    #[test]
    fn a_field_is_one_of_a_page_only_inside_its_web_view() {
        let mut elements = app();
        elements.push(el(2, WEB_VIEW, "", [0.0, 100.0, 390.0, 300.0]));
        elements.push(el(3, OTHER, "", [0.0, 100.0, 390.0, 300.0]));
        elements.push(el(4, TEXT_FIELD, "Coupon", [20.0, 120.0, 200.0, 40.0]));
        elements.push(el(2, TEXT_FIELD, "Email", [20.0, 500.0, 200.0, 40.0]));
        assert!(is_field_of_page(&elements, Point { x: 100.0, y: 140.0 }));
        assert!(!is_field_of_page(&elements, Point { x: 100.0, y: 300.0 }), "beside the field");
        assert!(!is_field_of_page(&elements, Point { x: 100.0, y: 520.0 }), "a field of the app");
    }

    #[test]
    fn a_page_draws_its_texts_and_controls_where_it_is_not_scrolled_away() {
        let mut elements = vec![el(0, APPLICATION, "App", [0.0, 0.0, 390.0, 844.0])];
        elements.push(el(2, WEB_VIEW, "", [0.0, 100.0, 390.0, 300.0]));
        elements.push(el(3, OTHER, "Main", [0.0, 100.0, 390.0, 900.0]));
        elements.push(el(4, STATIC_TEXT, "Half", [20.0, 380.0, 200.0, 40.0]));
        elements.push(el(4, STATIC_TEXT, "Below", [20.0, 700.0, 200.0, 40.0]));
        elements.push(el(4, STATIC_TEXT, "Skip to content", [20.0, 120.0, 1.0, 1.0]));
        elements.push(el(4, OTHER, "", [20.0, 200.0, 200.0, 40.0]));
        elements.push(el(2, STATIC_TEXT, "Title", [20.0, 50.0, 200.0, 40.0]));
        let drawn = |y| drawn_by_page(&elements, Point { x: 100.0, y }, Rect { x: 0.0, y: 0.0, width: 390.0, height: 844.0 });
        assert_eq!(drawn(390.0), [Rect { x: 20.0, y: 380.0, width: 200.0, height: 20.0 }]);
        assert_eq!(drawn(60.0), [], "a text of the app");
        let short = Rect { x: 0.0, y: 0.0, width: 390.0, height: 380.0 };
        assert_eq!(drawn_by_page(&elements, Point { x: 100.0, y: 200.0 }, short), [], "the page goes on below the screen");
    }

    #[test]
    fn a_type_comes_from_uikit_or_from_the_traits() {
        assert_eq!(name(element_kind(1, 0, "")), "Application");
        assert_eq!(name(element_kind(9, 0, "")), "Button");
        assert_eq!(name(element_kind(3, 1 << 56, "")), "Alert");
        assert_eq!(name(element_kind(0, 1 << 18, "")), "TextField");
        assert_eq!(name(element_kind(0, 1 << 18 | 1 << 24, "")), "SecureTextField");
        assert_eq!(name(element_kind(0, 1 << 6, "")), "StaticText");
        assert_eq!(name(element_kind(9, 1 | 1 << 53, "NSObject")), "Switch");
        assert_eq!(name(element_kind(9, 1 | 1 << 53, "UIButton")), "Button");
        assert_eq!(name(element_kind(0, 1 << 28, "_UIFloatingTabBarItemView")), "Button");
        assert_eq!(name(element_kind(0, 0, "UISlider")), "Slider");
        assert_eq!(name(element_kind(0, 0, "")), "Other");
        assert_eq!(name(element_kind(8, 0, "")), "Other", "content of another process has no name of its own");
        // `kAXLaunchIconTrait`, for which XCTest answers Icon as well.
        assert_eq!(name(element_kind(0, 1 << 22, "")), "Icon");
        assert_eq!(name(element_kind(22, 0, "")), "TabBar");
        let group = |traits| name(element_kind(DISCLOSURE_TRIANGLE, traits, "UIResponder"));
        assert_eq!([group(1), group(1 << 6)], ["DisclosureTriangle", "StaticText"], "a group, and the title in its header");
    }

    #[test]
    fn the_key_that_hides_the_keyboard_is_the_last_one_of_a_docked_ipad_keyboard() {
        let pad = ViewportSize { width: 1032.0, height: 1376.0 };
        let key = |identifier: &str, label: &str, frame| Element { identifier: identifier.into(), ..el(6, KEY, label, frame) };
        let keyboard = el(5, KEYBOARD, "", [0.0, 1028.0, 1032.0, 345.0]);
        let docked = [
            keyboard.clone(),
            key("Return", "zeilenschalter", [907.0, 1154.0, 126.0, 68.0]),
            key("", "Umschalt", [872.0, 1222.0, 161.0, 69.0]),
            key("", "Tastatur ausblenden", [932.0, 1290.0, 100.5, 68.0]),
            key("more", "Zahlen", [832.0, 1290.5, 100.5, 68.0]),
        ];
        assert_eq!(hides_keyboard(&docked, pad), Some(docked[3].frame.center()));
        let floating = [keyboard, key("", "p", [600.0, 900.0, 30.0, 40.0]), key("Return", "return", [560.0, 1000.0, 70.0, 40.0])];
        assert_eq!(hides_keyboard(&floating, pad), None);
        let dismissed = docked.map(|key| Element { frame: Rect { y: key.frame.y + 400.0, ..key.frame }, ..key });
        assert_eq!(hides_keyboard(&dismissed, pad), None);
    }

    #[test]
    fn the_strip_above_the_keys_of_an_ipad_covers_what_is_under_it_also_while_it_is_empty() {
        let pad = ViewportSize { width: 1032.0, height: 1376.0 };
        for name in ASSISTANT {
            let shown = [
                el(1, WINDOW, "", [0.0, 0.0, 1032.0, 1376.0]),
                el(2, BUTTON, "Send", [68.0, 974.0, 896.0, 41.0]),
                Element { class: KEYBOARD_WINDOW.into(), ..el(1, WINDOW, "", [0.0, 0.0, 1032.0, 1376.0]) },
                el(2, OTHER, "", [0.0, 973.0, 1032.0, 403.0]),
                Element { identifier: name.into(), ..el(3, OTHER, "", [0.0, 973.0, 1032.0, 55.0]) },
                el(3, KEYBOARD, "", [0.0, 1028.0, 1032.0, 345.0]),
            ];
            let tree = read(&shown, pad, false);
            assert_eq!(tree.keyboard, KeyboardInfo::Visible { frame: Rect { x: 0.0, y: 973.0, width: 1032.0, height: 400.0 } });
            assert!(!node(&tree, "Send").hittable, "{name}");
        }
    }

    #[test]
    fn the_popover_with_the_digits_of_an_ipad_is_a_keyboard() {
        let pad = ViewportSize { width: 1032.0, height: 1376.0 };
        let popover = [10.0, 217.0, 267.0, 261.0];
        let shown = [
            el(1, WINDOW, "", [0.0, 0.0, 1032.0, 1376.0]),
            el(2, BUTTON, "Continue", [24.0, 1309.0, 984.0, 44.0]),
            Element { class: KEYBOARD_WINDOW.into(), ..el(1, WINDOW, "", [0.0, 0.0, 1032.0, 1376.0]) },
            el(2, OTHER, "", [0.0, 0.0, 1032.0, 1376.0]),
            el(3, POPOVER, "", popover),
            el(4, KEY, "1", [25.0, 245.0, 81.0, 56.0]),
            el(4, KEY, "Delete", [187.0, 413.0, 81.0, 56.0]),
        ];
        let tree = read(&shown, pad, false);
        let [x, y, width, height] = popover;
        assert_eq!(tree.keyboard, KeyboardInfo::Visible { frame: Rect { x, y, width, height } });
        assert_eq!(["Continue", "1"].map(|label| (node(&tree, label).on_keyboard, node(&tree, label).hittable)), [(false, true), (true, true)]);
        assert!(shows_number_popover(&shown, pad));
        assert_eq!(hides_keyboard(&shown, pad), None, "the last key deletes");
    }

    #[test]
    fn the_home_screen_of_an_ipad_held_upside_down_is_where_the_user_sees_it() {
        let pad = ViewportSize { width: 1032.0, height: 1376.0 };
        let mut elements = [el(0, APPLICATION, "", [0.0, 0.0, 1032.0, 1376.0]), el(3, BUTTON, "Allow", [372.0, 573.0, 140.0, 48.0])];
        face_user(&mut elements, Orientation::PortraitUpsideDown, pad);
        assert_eq!(
            elements.map(|element| element.frame),
            [[0.0, 0.0, 1032.0, 1376.0], [520.0, 755.0, 140.0, 48.0]].map(|[x, y, width, height]| Rect { x, y, width, height })
        );
    }

    #[test]
    fn a_react_native_value_names_the_role_and_the_state() {
        let read = |value: &str, kind: u16| {
            let element = Element { value: value.into(), ..el(2, kind, "x", [0.0, 0.0, 10.0, 10.0]) };
            let tree = super::read(&[app(), vec![element]].concat(), SCREEN, false);
            let node = node(&tree, "x").clone();
            (node.role_description, node.checked, node.value)
        };
        assert_eq!(read("checkbox, checked", OTHER), (Some("checkbox".into()), Some(Checked::State(true)), Some("checkbox, checked".into())));
        assert_eq!(read("checkbox, mixed", OTHER).1, Some(Checked::Mixed(Mixed::Mixed)));
        assert_eq!(read("tab, expanded", OTHER), (Some("tab".into()), None, Some("tab, expanded".into())));
        // A button has its role from UIKit, and says its state alone.
        assert_eq!((read("checked", BUTTON), read("Red", BUTTON).1), ((None, Some(Checked::State(true)), Some("checked".into())), None));
        // What a user typed is no role.
        assert_eq!(read("menu, checked", TEXT_FIELD).0, None);
        // Nor is what a native control shows.
        for (value, kind) in [("Timer", PICKER_WHEEL), ("Alert", CELL), ("Checked", CELL), ("Mixed", IMAGE)] {
            assert_eq!(read(value, kind), (None, None, Some(value.into())), "{value}");
        }
        assert_eq!((read("1", SWITCH).1, read("0", SWITCH).1, read("1", SLIDER).1), (Some(Checked::State(true)), Some(Checked::State(false)), None));
    }

    #[test]
    fn a_password_is_never_in_the_tree() {
        let mut elements = app();
        elements.push(Element { value: "••••".into(), traits: 1 << 24, ..el(2, SECURE_TEXT_FIELD, "PIN", [0.0, 100.0, 200.0, 40.0]) });
        elements.push(Element { value: "Name".into(), placeholder: "Name".into(), ..el(2, TEXT_FIELD, "Name", [0.0, 200.0, 200.0, 40.0]) });
        assert!(elements[2].is_filled() && !elements[3].is_filled());
        let tree = read(&elements, SCREEN, false);
        let pin = node(&tree, "PIN");
        assert!(pin.secure && pin.value.is_none());
        assert!(node(&tree, "Name").hint_showing);
    }

    #[test]
    fn only_a_node_a_tap_reaches_is_hittable() {
        let mut elements = app();
        elements.push(el(2, NAVIGATION_BAR, "bar", [0.0, 47.0, 390.0, 54.0]));
        elements.push(Element { address: "0xback".into(), ..el(3, BUTTON, "back", [16.0, 47.0, 44.0, 44.0]) });
        elements.push(el(2, SCROLL_VIEW, "list", [0.0, 0.0, 390.0, 700.0]));
        elements.push(el(3, BUTTON, "under the bar", [0.0, 50.0, 390.0, 40.0]));
        elements.push(el(3, BUTTON, "shown", [0.0, 300.0, 390.0, 40.0]));
        elements.push(el(3, BUTTON, "scrolled out", [0.0, 720.0, 390.0, 40.0]));
        elements.push(Element { traits: 1 << 8, ..el(3, BUTTON, "disabled", [0.0, 400.0, 390.0, 40.0]) });
        elements.push(Element { address: "0xback".into(), ..el(2, BUTTON, "back twin", [16.0, 47.0, 44.0, 44.0]) });
        elements.push(el(2, BUTTON, "off screen", [400.0, 300.0, 44.0, 44.0]));
        elements.push(el(2, BUTTON, "no size", [10.0, 300.0, 0.0, 0.0]));
        // UIKit's floating bars sit in a container as large as the screen.
        elements.push(el(2, TOOLBAR, "container", [0.0, 0.0, 390.0, 844.0]));
        let tree = read(&elements, SCREEN, false);
        let hittable: Vec<_> = tree.nodes.iter().filter(|node| node.hittable && node.role == "Button").filter_map(|node| node.label.as_deref()).collect();
        assert_eq!(hittable, ["back", "shown", "back twin"]);
    }

    fn tap(tree: &Tree, label: &str) -> Option<Point> {
        let at = tree.nodes.iter().position(|node| node.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("no {label}"));
        tree.nodes[at].hittable.then_some(tree.taps[at])
    }

    /// Frames of a menu picker in a SwiftUI form on iOS 26.5, which opens only by its value on the right.
    #[test]
    fn a_tap_goes_where_the_app_says_the_element_takes_it_unless_that_is_covered() {
        let picker = |kind| Element { activation: Some(Point { x: 310.0, y: 17.0 }), ..el(2, kind, "Fruit", [20.0, 185.0, 350.0, 34.0]) };
        let at = |over: &[Element], kind| tap(&read(&[app().as_slice(), &[picker(kind)], over].concat(), SCREEN, false), "Fruit");
        let (value, center) = (Some(Point { x: 330.0, y: 202.0 }), Some(Point { x: 195.0, y: 202.0 }));
        assert_eq!(at(&[], BUTTON), value);
        assert_eq!(at(&[el(2, POPOVER, "", [300.0, 150.0, 90.0, 100.0])], BUTTON), center);
        assert_eq!(at(&[], SLIDER), center, "the thumb of a slider");
    }

    #[test]
    fn the_content_of_a_link_or_a_heading_of_a_page_is_not_another_one() {
        const TITLE: u64 = 1 << trait_bit::HEADING;
        const WORDS: u64 = 1 << trait_bit::STATIC_TEXT;
        const ANCHOR: u64 = 1 << trait_bit::LINK;
        const PICTURE: u64 = 1 << trait_bit::IMAGE;
        let mut elements = app();
        elements.push(el(2, WEB_VIEW, "", [0.0, 100.0, 390.0, 600.0]));
        for (depth, traits, label, y) in [
            (3, TITLE, "Title", 120.0),
            (4, TITLE | WORDS, "Title", 120.0),
            (3, ANCHOR, "Read more", 200.0),
            (4, ANCHOR | WORDS, "Read", 200.0),
            (3, TITLE, "News", 300.0),
            (4, TITLE | ANCHOR, "News", 300.0),
            (5, TITLE | ANCHOR | WORDS, "News", 300.0),
            (3, ANCHOR, "Logo Terms", 400.0),
            (4, ANCHOR | PICTURE, "Logo", 400.0),
            (4, ANCHOR | TITLE, "Terms", 400.0),
            (5, ANCHOR | TITLE | WORDS, "Terms", 400.0),
        ] {
            elements.push(Element { traits, ..el(depth, element_kind(0, traits, "NSObject"), label, [20.0, y, 200.0, 30.0]) });
        }
        let tree = read(&elements, SCREEN, false);
        let page: Vec<_> = tree.nodes.iter().skip_while(|node| node.role != "WebView").skip(1).map(|node| (node.role.as_str(), node.heading)).collect();
        const TEXT: (&str, bool) = ("StaticText", false);
        const LINK: (&str, bool) = ("Link", false);
        const HEADING: (&str, bool) = ("Other", true);
        assert_eq!(page, [HEADING, TEXT, LINK, TEXT, HEADING, LINK, TEXT, LINK, ("Image", false), HEADING, TEXT]);
    }

    #[test]
    fn a_row_that_is_not_laid_out_yet_is_not_where_its_table_starts() {
        let mut elements = app();
        elements.push(el(2, TABLE, "table", [0.0, 150.0, 390.0, 694.0]));
        for (cell, label, text) in
            [([20.0, 200.0, 350.0, 70.0], "shown", [36.0, 216.0, 58.0, 20.0]), ([20.0, 1012.0, 350.0, 70.0], "below", [0.0, 150.0, 65.0, 20.0])]
        {
            elements.push(el(3, CELL, "", cell));
            elements.push(el(4, STATIC_TEXT, label, text));
            elements.push(el(4, BUTTON, &format!("{label} button"), text));
        }
        let labels: Vec<_> = read(&elements, SCREEN, false).nodes.into_iter().filter_map(|node| node.label).collect();
        assert_eq!(labels, ["App", "table", "shown", "shown button"]);
    }

    #[test]
    fn a_control_in_front_of_a_list_takes_the_tap_of_the_row_behind_it() {
        let list = el(2, SCROLL_VIEW, "list", [0.0, 0.0, 390.0, 761.0]);
        let row = |frame| el(3, BUTTON, "row", frame);
        let footer = |kind| [el(2, OTHER, "", [0.0, 677.0, 390.0, 84.0]), el(3, kind, "Checkout", [0.0, 685.0, 390.0, 76.0])];
        let seen = |parts: &[&[Element]]| tap(&read(&[&app(), parts.concat().as_slice()].concat(), SCREEN, false), "row");
        let half_covered = [list.clone(), row([0.0, 672.0, 390.0, 36.0])];
        assert_eq!(seen(&[&half_covered, &footer(BUTTON)]), Some(Point { x: 195.0, y: 678.5 }), "the part above the footer");
        assert_eq!(seen(&[&[list.clone(), row([0.0, 690.0, 390.0, 36.0])], &footer(BUTTON)]), None, "all of it is behind the footer");
        let same_frame = |label| [list.clone(), row([0.0, 685.0, 390.0, 76.0]), el(2, BUTTON, label, [0.0, 685.0, 390.0, 76.0])];
        assert_eq!(seen(&[&same_frame("Checkout")]), None, "another control that fills the same frame");
        assert_eq!(seen(&[&same_frame("row")]), Some(Point { x: 195.0, y: 723.0 }), "the same control, listed twice");
        let holder = el(3, OTHER, "row", [0.0, 672.0, 390.0, 36.0]);
        let with_own = [list.clone(), holder, el(4, BUTTON, "More", [150.0, 672.0, 90.0, 13.0])];
        assert_eq!(seen(&[&with_own, &footer(BUTTON)]), Some(Point { x: 315.0, y: 678.5 }), "beside its own button");

        let center = Some(Point { x: 195.0, y: 690.0 });
        assert_eq!(seen(&[&half_covered, &footer(OTHER)]), center, "a view that only holds others");
        let cell = [
            list.clone(),
            el(3, CELL, "", [0.0, 672.0, 390.0, 36.0]),
            el(4, SCROLL_VIEW, "", [0.0, 672.0, 390.0, 36.0]),
            el(5, STATIC_TEXT, "row", [0.0, 672.0, 390.0, 36.0]),
            el(4, SWITCH, "Notify", [150.0, 675.0, 90.0, 30.0]),
        ];
        assert_eq!(seen(&[&cell]), center, "a control of the same cell");
        let inside = [list.clone(), row([0.0, 672.0, 390.0, 36.0]), el(4, BUTTON, "Edit", [150.0, 675.0, 90.0, 30.0])];
        assert_eq!(seen(&[&inside]), center, "a control inside it");
        let around = Element { identifier: "PopoverDismissRegion".into(), ..el(2, BUTTON, "dismiss popup", [0.0, 0.0, 390.0, 844.0]) };
        assert_eq!(seen(&[&half_covered, &[around]]), center, "what dismisses the popover that the list is in");
        let above = el(2, SCROLL_VIEW, "", [0.0, 0.0, 390.0, 600.0]);
        assert_eq!(seen(&[&half_covered, &[above, el(3, BUTTON, "scrolled out", [0.0, 680.0, 390.0, 40.0])]]), center, "a row that another list hides");
    }

    /// Frames of the first screen of Settings on an iPhone 17 Pro with iOS 27.
    #[test]
    fn a_tap_stays_clear_of_what_a_floating_search_bar_takes_beyond_its_frame() {
        let phone = ViewportSize { width: 402.0, height: 874.0 };
        let full = [0.0, 0.0, 402.0, 874.0];
        let seen = |y: f64, bar: [f64; 4], kind| {
            let elements = [
                el(0, APPLICATION, "Settings", full),
                el(1, WINDOW, "", full),
                el(2, COLLECTION_VIEW, "", full),
                el(3, CELL, "General", [16.0, y, 370.0, 52.0]),
                el(2, TOOLBAR, "", full),
                el(3, OTHER, "", [0.0, 62.0, 0.0, 0.0]),
                el(4, OTHER, "", bar),
                el(5, kind, "Search", [bar[0], bar[1] + 10.0, bar[2], 28.0]),
            ];
            tap(&read(&elements, phone, false), "General")
        };
        let floating = [28.0, 798.0, 346.0, 48.0];
        assert_eq!(seen(755.0, floating, SEARCH_FIELD), Some(Point { x: 201.0, y: 761.5 }));
        assert_eq!(seen(700.0, floating, SEARCH_FIELD), Some(Point { x: 201.0, y: 726.0 }), "clear of the bar");
        assert_eq!(seen(766.0, floating, SEARCH_FIELD), None, "no part of it is clear");
        assert_eq!(seen(755.0, floating, BUTTON), Some(Point { x: 201.0, y: 781.0 }), "a toolbar without a search field");
        assert_eq!(seen(755.0, [0.0, 798.0, 402.0, 76.0], SEARCH_FIELD), Some(Point { x: 201.0, y: 781.0 }), "a bar that does not float");
    }

    /// Frames and classes of New Contact in Contacts on iOS 27: a sheet over a list, whose own bar is where the sheet's is.
    #[test]
    fn a_sheet_is_in_front_of_the_bars_of_the_screen_behind_it() {
        let full = [0.0, 0.0, 390.0, 844.0];
        let sheet = [0.0, 47.0, 390.0, 797.0];
        let of = |class: &str, element: Element| Element { class: class.into(), ..element };
        let mut elements = app();
        elements.extend([
            of(PRESENTATION, el(2, OTHER, "", full)),
            of(PRESENTED, el(3, OTHER, "", full)),
            el(4, NAVIGATION_BAR, "Contacts", [0.0, 47.0, 390.0, 54.0]),
            el(5, BUTTON, "Back", [16.0, 47.0, 44.0, 44.0]),
            el(4, COLLECTION_VIEW, "", full),
            el(5, BUTTON, "Kate Bell", [2.0, 242.0, 372.0, 65.0]),
            of(PRESENTATION, el(2, OTHER, "", full)),
            el(3, OTHER, "dimming", [-390.0, -844.0, 1170.0, 2532.0]),
            of(PRESENTED, el(3, OTHER, "", sheet)),
            el(4, BUTTON, "Sheet Grabber", [145.0, 43.0, 100.0, 24.0]),
            el(4, OTHER, "", sheet),
            el(5, NAVIGATION_BAR, "New Contact", [0.0, 63.0, 390.0, 54.0]),
            el(6, BUTTON, "close", [20.0, 67.0, 36.0, 36.0]),
            el(6, BUTTON, "Done", [334.0, 67.0, 36.0, 36.0]),
            el(5, OTHER, "", sheet),
            el(6, TABLE, "", sheet),
            el(7, BUTTON, "add address", [16.0, 63.0, 358.0, 51.0]),
            el(7, BUTTON, "add date", [2.0, 242.0, 372.0, 65.0]),
            // Empty, and behind the navigation bar.
            el(6, TOOLBAR, "Toolbar", [0.0, 68.0, 390.0, 48.0]),
        ]);
        let hittable = |elements: &[Element]| -> Vec<String> {
            let tree = read(elements, SCREEN, false);
            tree.nodes.into_iter().filter(|node| node.hittable && node.role == "Button").filter_map(|node| node.label).collect()
        };
        assert_eq!(hittable(&elements), ["Sheet Grabber", "close", "Done", "add date"]);
        // Without the sheet the list is in front again.
        assert_eq!(hittable(&elements[..8]), ["Back", "Kate Bell"]);
        // A window over the app may let touches through, so its views hide nothing in the window before.
        let overlay = [el(1, WINDOW, "", full), of(PRESENTATION, el(2, OTHER, "", full)), of(PRESENTED, el(3, OTHER, "", full))];
        assert_eq!(hittable(&[&elements[..8], &overlay].concat()), ["Back", "Kate Bell"]);
        // The poster on a contact's card is a scene of its own, with the same views as a sheet.
        let poster = [of("_UIScenePresentationView", el(5, OTHER, "", full)), of(PRESENTATION, el(6, OTHER, "", full)), of(PRESENTED, el(7, OTHER, "", full))];
        assert_eq!(hittable(&[&elements[..8], &poster].concat()), ["Back", "Kate Bell"]);
        // A sheet of half the height leaves what it does not reach, and has its content further down.
        elements[10..].iter_mut().for_each(|element| element.frame.y += 375.0);
        assert!(hittable(&elements).contains(&"Kate Bell".to_owned()));
    }

    /// Frames and classes of Bluesky on iOS 26.2, whose composer is a sheet that was just closed.
    #[test]
    fn a_sheet_that_goes_away_keeps_the_touches_until_its_presentation_is_gone() {
        let full = [0.0, 0.0, 402.0, 874.0];
        let of = |class: &str, element: Element| Element { class: class.into(), ..element };
        let mut elements = app();
        elements.extend([
            of(PRESENTATION, el(2, OTHER, "", full)),
            of(PRESENTED, el(3, OTHER, "", full)),
            el(4, BUTTON, "Sign out", [380.0, 120.0, 6.0, 6.0]),
            of(PRESENTATION, el(2, OTHER, "", full)),
            of(DIMMING, el(3, OTHER, "", [-402.0, -874.0, 1206.0, 2622.0])),
            of(PRESENTED, el(3, OTHER, "", [0.0, 874.0, 402.0, 812.0])),
            el(4, BUTTON, "Publish", [310.0, 882.0, 76.0, 34.0]),
        ]);
        let hittable = |elements: &[Element]| node(&read(elements, SCREEN, false), "Sign out").hittable;
        assert!(!hittable(&elements), "the sheet left, and what held it did not");
        assert!(!hittable(&elements[..6]), "a full screen that dims nothing");
        assert!(hittable(&elements[..5]));
        // A tab bar controller holds the screen of its tab in a view of the same class, after the bar.
        let tabs = [el(2, OTHER, "", full), el(3, BUTTON, "Sign out", [0.0, 791.0, 402.0, 83.0]), of(PRESENTATION, el(3, OTHER, "", full))];
        assert!(hittable(&[app().as_slice(), &tabs].concat()));
    }

    #[test]
    fn touches_are_dropped_while_a_view_controller_comes_or_goes_but_not_while_a_tab_does() {
        let part = |depth, class: &str| Element { class: class.into(), in_transition: true, ..el(depth, OTHER, "", [0.0, 0.0, 1032.0, 1376.0]) };
        let window = || Element { class: "UIWindow".into(), ..part(1, "") };
        let app = |parts: Vec<Element>| [vec![part(0, "UIApplication"), Element { kind: WINDOW, ..window() }, part(2, PRESENTATION)], parts].concat();
        let switches = || vec![part(6, TABS), part(6, PRESENTATION), part(7, "UINavigationTransitionView")];
        assert!(!drops_touches(&app(switches())));
        assert!(drops_touches(&app([switches(), vec![part(8, PUSHED)]].concat())), "pushed in a tab");
        assert!(drops_touches(&app([switches(), vec![part(2, PRESENTATION)]].concat())), "presented over the tabs");
        assert!(drops_touches(&app(vec![])), "no tabs");
        let settled: Vec<_> = app(vec![part(2, PRESENTATION)]).into_iter().map(|part| Element { in_transition: false, ..part }).collect();
        assert!(!drops_touches(&settled));
    }

    /// Frames and classes of a popover on an iPad, on iOS 26.5.
    #[test]
    fn a_popover_takes_the_taps_around_it() {
        let pad = ViewportSize { width: 1032.0, height: 1376.0 };
        let full = [0.0, 0.0, 1032.0, 1376.0];
        let of = |class: &str, element: Element| Element { class: class.into(), ..element };
        let elements = [
            el(1, WINDOW, "", full),
            of(PRESENTATION, el(2, OTHER, "", full)),
            el(3, BUTTON, "Behind", [490.0, 268.0, 53.0, 21.0]),
            of(PRESENTATION, el(2, OTHER, "", full)),
            Element { identifier: AROUND_POPOVER.into(), ..el(3, OTHER, "dismiss popup", full) },
            el(3, POPOVER, "", [423.0, 88.0, 186.0, 136.0]),
            el(4, BUTTON, "Pop action", [476.0, 151.0, 81.0, 21.0]),
        ];
        let hittable = |elements: &[Element], label: &str| node(&read(elements, pad, false), label).hittable;
        assert!(hittable(&elements, "Pop action") && hittable(&elements, "dismiss popup"));
        assert!(!hittable(&elements, "Behind"));
        assert!(hittable(&elements[..3], "Behind"));
    }

    /// Frames and classes of a menu that a button opened, on iOS 26.5.
    #[test]
    fn a_menu_has_each_item_once_and_takes_the_taps_around_it() {
        let of = |class: &str, element: Element| Element { class: class.into(), ..element };
        let elements = [
            el(2, BUTTON, "Behind", [139.0, 363.0, 125.0, 80.0]),
            of("UIKit._UIMorphAnimationContainerView", el(2, OTHER, "", [0.0, 0.0, 390.0, 844.0])),
            of(MORPH, el(3, OTHER, "", [76.0, 110.0, 250.0, 272.0])),
            of("UIAccessibilityElement", el(4, OTHER, "Copy", [76.0, 120.0, 250.0, 42.0])),
            of(MENU, el(2, OTHER, "", [0.0, 0.0, 390.0, 844.0])),
            el(3, BUTTON, "Copy", [76.0, 120.0, 250.0, 42.0]),
        ];
        let tree = read(&[app(), elements.to_vec()].concat(), SCREEN, false);
        assert!(node(&tree, "Copy").hittable && !node(&tree, "Behind").hittable, "a tap around the menu dismisses it");
        let items: Vec<_> = tree.nodes.iter().filter(|node| node.label.as_deref() == Some("Copy")).map(|node| node.role.as_str()).collect();
        assert_eq!(items, ["Button"]);
    }

    /// Classes and frames of UIKit on iOS 26.5: a page sheet or one that dims nothing, and a sheet over it that closes.
    #[test]
    fn a_sheet_that_closes_brings_back_only_what_no_other_modal_screen_is_in_front_of() {
        let full = [0.0, 0.0, 390.0, 844.0];
        let of = |class: &str, address: &str, element: Element| Element { class: class.into(), address: address.into(), ..element };
        let held = |name: &str, top: f64| {
            let row = |y: f64| el(5, BUTTON, "row", [0.0, y, 390.0, 40.0]);
            vec![
                of(PRESENTATION, name, el(2, OTHER, "", full)),
                of(DIMMING, "", el(3, OTHER, "", [-390.0, -844.0, 1170.0, 2532.0])),
                of(PRESENTED, "", el(3, OTHER, "", [0.0, top, 390.0, 782.0])),
                el(4, BUTTON, name, [20.0, top + 20.0, 300.0, 40.0]),
                // Scrolled so far that a row it hides is where the screen is.
                el(4, TABLE, "", [0.0, top + 100.0, 390.0, 600.0]),
                row(top - 400.0),
            ]
        };
        let screen = |parts: &[&[Element]]| [app(), parts.concat()].concat();
        let (root, page, closing) = (held("root", 0.0), held("page", 62.0), held("closing", 844.0));
        let (front, springboard) = (std::process::id() as i32, std::os::unix::process::parent_id() as i32);
        let left = |modals: &Modals, pid: i32| {
            let mut elements = screen(&[&root, &page, &closing]);
            modals.leave_out_what_is_behind(pid, &mut elements);
            elements.into_iter().filter(|element| element.kind == BUTTON && element.depth == 4).map(|element| element.label).collect::<Vec<_>>()
        };

        assert!(shows_what_is_behind(&screen(&[&closing])));
        assert!(!shows_what_is_behind(&screen(&[&held("closing", 62.0)])), "it is up");
        assert!(!shows_what_is_behind(&screen(&[&root, &closing])), "what is behind it is listed");
        let mut unplaced = screen(&[&closing]);
        unplaced[0].frame = Rect::default();
        assert!(!shows_what_is_behind(&unplaced));

        let mut modals = Modals::default();
        modals.note(front, &screen(&[&root]));
        modals.note(front, &screen(&[&page]));
        modals.note(front, &screen(&[&held("closing", 62.0)]));
        assert_eq!(left(&modals, front), ["page", "closing"]);
        let mut elements = screen(&[&root, &page, &closing]);
        modals.leave_out_what_is_behind(front, &mut elements);
        let listed: Vec<_> = elements.iter().filter(|element| element.class == PRESENTATION).map(|element| element.address.as_str()).collect();
        assert_eq!((listed, elements.len()), (vec!["root", "page", "closing"], app().len() + 1 + page.len() + closing.len()));
        // An alert of SpringBoard, which runs beside the app.
        modals.note(springboard, &screen(&[&held("alert", 0.0)]));
        assert_eq!(left(&modals, front), ["page", "closing"]);
        assert_eq!(left(&modals, springboard), ["root", "page", "closing"], "the same addresses in another process");
        // The user dragged it to a height at which the screen behind it can be used.
        modals.note(front, &screen(&[&root, &page]));
        assert_eq!(left(&modals, front), ["root", "page", "closing"]);
    }

    /// An alert over a login screen, which shows the password field dimmed.
    #[test]
    fn a_password_field_behind_a_modal_screen_is_still_found() {
        let secure = |address: &str, y: f64, height: f64| Element { address: address.into(), ..el(2, SECURE_TEXT_FIELD, "", [20.0, y, 300.0, height]) };
        let (behind, front) = (secure("behind", 80.0, 44.0), secure("front", 400.0, 44.0));
        let plain = el(2, TEXT_FIELD, "", [20.0, 200.0, 300.0, 44.0]);
        let unplaced = secure("unplaced", 80.0, 0.0);
        let everything = [app(), vec![behind.clone(), front.clone(), plain, unplaced.clone()]].concat();
        assert_eq!(secure_left_out(&[app(), vec![front.clone()]].concat(), &everything), [behind.frame, unplaced.frame]);
        assert_eq!(
            secure_left_out(&[app(), vec![behind, secure("front", 410.0, 44.0)]].concat(), &everything),
            [front.frame, unplaced.frame],
            "it moved in between"
        );
    }

    #[test]
    fn the_first_presentation_is_listed_again_without_what_it_holds_while_a_modal_screen_hides_it() {
        let full = [0.0, 0.0, 390.0, 844.0];
        let held = |address: &str, class: &str| {
            let part = |class: &str, address: &str, depth: u32| Element { class: class.into(), address: address.into(), ..el(depth, OTHER, "", full) };
            vec![part(PRESENTATION, address, 2), part(class, "", 3)]
        };
        let pid = std::process::id() as i32;
        let mut modals = Modals::default();
        for (listed, read) in [
            (vec![held("root", PRESENTED)], vec!["root"]),
            (vec![held("page", DIMMING)], vec!["root", "page"]),
            (vec![held("over", "UIView")], vec!["root", "over"]),
            (vec![held("root", PRESENTED), held("undimmed", DIMMING)], vec!["root", "undimmed"]),
            // The app shows its home screen in place of the login screen.
            (vec![held("page", DIMMING)], vec!["root", "page"]),
            (vec![held("home", PRESENTED)], vec!["home"]),
        ] {
            let mut elements = [app(), listed.concat()].concat();
            let count = elements.len();
            modals.note(pid, &elements);
            modals.stand_in_for_first(pid, &mut elements);
            let shown: Vec<_> = elements.iter().filter(|element| element.class == PRESENTATION).map(|element| element.address.as_str()).collect();
            assert_eq!((shown, elements.len()), (read.clone(), count + read.len() - listed.len()));
        }

        let mut elements = [app(), held("login", DIMMING)].concat();
        elements[1].address = "window".into();
        let mut modals = Modals::default();
        modals.note(pid, &elements);
        modals.stand_in_for_first(pid, &mut elements);
        let shown: Vec<_> = elements[2..].iter().map(|element| (element.class.as_str(), element.address.as_str())).collect();
        assert_eq!(shown, [(PRESENTATION, "window"), (PRESENTATION, "login"), (DIMMING, "")], "the app came up with a modal screen");
    }

    /// UIKit gives the address of a view that is gone to the next one, and that one need not be modal.
    #[test]
    fn a_dismissed_modal_screen_and_an_app_that_ended_are_forgotten() {
        let held = |address: &&str| {
            let part = |class: &str, address: &str, depth: u32| Element {
                class: class.into(),
                address: address.into(),
                ..el(depth, OTHER, "", [0.0, 0.0, 390.0, 844.0])
            };
            vec![part(PRESENTATION, address, 2), part(if *address == "root" { PRESENTED } else { DIMMING }, "", 3)]
        };
        let (ended, running) = (i32::MAX, std::process::id() as i32);
        let mut modals = Modals::default();
        modals.note(ended, &[app(), held(&"root")].concat());
        assert!(modals.0.contains_key(&ended));
        for (listed, left) in [
            (vec!["root"], vec!["root"]),
            (vec!["page"], vec!["root", "page"]),
            (vec!["over", "undimmed"], vec!["root", "page", "over"]),
            (vec!["page"], vec!["root", "page"]),
            (vec!["root", "page"], vec!["root"]),
            (vec!["page"], vec!["root", "page"]),
            (vec![], vec![]),
        ] {
            modals.note(running, &[app(), listed.iter().flat_map(held).collect()].concat());
            let known: Vec<_> = modals.0.iter().flat_map(|(pid, windows)| windows.values().flatten().map(|address| (*pid, address.as_str()))).collect();
            assert_eq!(known, left.into_iter().map(|address| (running, address)).collect::<Vec<_>>(), "{listed:?}");
        }
        assert!(modals.0.is_empty());
    }

    /// Frames of the home screen of Bluesky on iOS 26.2, and of General in Settings.
    #[test]
    fn a_navigation_bar_covers_the_rows_under_it_only_when_it_shows_something() {
        let header = [0.0, 62.0, 390.0, 54.0];
        let mut elements = app();
        elements.push(el(2, NAVIGATION_BAR, "", header));
        elements.push(el(3, OTHER, "", [0.0; 4]));
        elements.push(el(2, BUTTON, "Open drawer menu", [13.0, 67.7, 33.0, 33.0]));
        assert!(node(&read(&elements, SCREEN, false), "Open drawer menu").hittable);
        for shown in [el(3, BUTTON, "Settings", [16.0, 62.0, 44.0, 44.0]), el(3, STATIC_TEXT, "General", [170.0, 73.7, 62.0, 20.7])] {
            elements[3] = shown;
            assert!(!node(&read(&elements, SCREEN, false), "Open drawer menu").hittable, "{} is on the bar", elements[3].label);
        }
    }

    /// Frames and classes of an iPad Air on iOS 26.5, with a screen pushed in a tab of Router Tester.
    #[test]
    fn a_floating_tab_bar_is_in_front_of_the_navigation_bar_it_shares_the_top_with() {
        let tablet = ViewportSize { width: 1024.0, height: 1366.0 };
        let full = [0.0, 0.0, 1024.0, 1366.0];
        let of = |class: &str, element: Element| Element { class: class.into(), ..element };
        let elements = [
            el(0, APPLICATION, "Router Tester", full),
            el(1, WINDOW, "", full),
            of(FLOATING_TAB_BAR, el(2, OTHER, "", [0.0, 32.0, 1024.0, 44.0])),
            of("_UIFloatingTabBarItemCell", el(3, CELL, "Home", [429.25, 36.0, 78.5, 36.0])),
            el(2, NAVIGATION_BAR, "Library details", [0.0, 32.0, 1024.0, 100.0]),
            el(3, BUTTON, "Library root", [10.0, 32.0, 143.0, 44.0]),
            el(2, SCROLL_VIEW, "", full),
            el(3, CELL, "Row", [0.0, 80.0, 1024.0, 44.0]),
        ];
        let tree = read(&elements, tablet, false);
        assert_eq!(["Home", "Library root", "Row"].map(|label| node(&tree, label).hittable), [true, true, false]);

        let window = || el(1, WINDOW, "", full);
        let presentation = || of(PRESENTATION, el(2, OTHER, "", full));
        for over in [vec![presentation()], vec![window(), presentation()], vec![window()]] {
            let bar = [el(3, NAVIGATION_BAR, "Over it", [0.0, 32.0, 1024.0, 100.0]), el(4, BUTTON, "Done", [900.0, 36.0, 80.0, 36.0])];
            let tree = read(&[&elements[..], &over, &bar].concat(), tablet, false);
            assert_eq!(["Home", "Done"].map(|label| node(&tree, label).hittable), [false, true]);
        }
    }

    /// Frames and classes of an iPad Air on iOS 26.5, with the split view of Expo Router.
    #[test]
    fn a_navigation_bar_in_a_split_view_covers_nothing_in_the_columns_that_float_over_its_own() {
        let tablet = ViewportSize { width: 1024.0, height: 1366.0 };
        let full = [0.0, 0.0, 1024.0, 1366.0];
        let column = |frame| Element { class: SPLIT_COLUMN.into(), ..el(2, OTHER, "", frame) };
        let elements = [
            el(0, APPLICATION, "Router Tester", full),
            el(1, WINDOW, "", full),
            column([10.0, 32.0, 320.0, 1324.0]),
            el(3, NAVIGATION_BAR, "Sidebar", [10.0, 32.0, 320.0, 54.0]),
            el(4, BUTTON, "Hide Sidebar", [272.0, 36.0, 54.0, 36.0]),
            el(3, CELL, "Sidebar row", [30.0, 40.0, 280.0, 38.0]),
            column(full),
            el(3, NAVIGATION_BAR, "Detail", [0.0, 32.0, 1024.0, 54.0]),
            el(4, STATIC_TEXT, "Detail", [659.0, 44.0, 46.0, 21.0]),
            el(3, CELL, "Detail row", [350.0, 54.0, 654.0, 17.0]),
        ];
        let tree = read(&elements, tablet, false);
        assert_eq!(["Hide Sidebar", "Sidebar row", "Detail row"].map(|label| node(&tree, label).hittable), [true, false, false]);
    }

    #[test]
    fn a_push_shows_by_the_view_that_a_navigation_controller_holds() {
        let full = [0.0, 0.0, 390.0, 844.0];
        let at = |address: &str, class: &str, element: Element| Element { address: address.into(), class: class.into(), ..element };
        let holder = || at("holder", CONTROLLER_HOLDER, el(2, OTHER, "", full));
        // The first screen has a navigation controller of its own.
        let first = || {
            vec![
                at("first", "UIView", el(3, OTHER, "", full)),
                at("inner", CONTROLLER_HOLDER, el(4, OTHER, "", full)),
                at("tab", "UIView", el(5, OTHER, "", full)),
            ]
        };
        let second = || vec![at("second", "UIView", el(3, OTHER, "", full)), at("button", "UIButton", el(4, BUTTON, "Continue", full))];
        let screens = |views: Vec<Element>| -> Vec<String> {
            read(&[app(), vec![holder()], views].concat(), SCREEN, false).nodes.into_iter().filter_map(|node| node.window_id).collect()
        };
        assert_eq!(screens(first()), ["first", "tab"]);
        assert_eq!(screens([first(), second()].concat()), ["first", "tab", "second"]);
        assert_eq!(screens(second()), ["second"]);
    }

    #[test]
    fn a_sheet_that_only_authenticates_has_nothing_to_press() {
        let all = [0.0, 0.0, 390.0, 844.0];
        let mut elements =
            vec![el(0, APPLICATION, "", all), Element { identifier: "authentication_ui".into(), ..el(1, OTHER, "", all) }, el(2, STATIC_TEXT, "Face ID", all)];
        assert!(only_authenticates(&elements));
        elements.push(el(2, BUTTON, "Try Face ID Again", all));
        assert!(!only_authenticates(&elements));
        assert!(!only_authenticates(&elements[..1]));
    }

    #[test]
    fn what_is_off_the_screen_is_left_out() {
        let mut elements = app();
        elements.push(el(2, SCROLL_VIEW, "list", [0.0, 100.0, 390.0, 500.0]));
        elements.push(el(3, OTHER, "content", [0.0, -900.0, 390.0, 9000.0]));
        elements.push(el(4, BUTTON, "scrolled past", [0.0, 40.0, 390.0, 56.0]));
        elements.push(el(4, BUTTON, "cut by the edge", [0.0, 580.0, 390.0, 56.0]));
        elements.push(el(4, BUTTON, "rendered ahead", [0.0, 640.0, 390.0, 56.0]));
        elements.push(el(5, OTHER, "of no size, ahead", [0.0; 4]));
        elements.push(el(2, OTHER, "of no size, here", [0.0; 4]));
        elements.push(el(2, OTHER, "moved out", [0.0, 900.0, 390.0, 50.0]));
        elements.push(el(3, BUTTON, "hangs over", [0.0, 800.0, 390.0, 150.0]));
        let tree = read(&elements, SCREEN, false);
        let labels: Vec<_> = tree.nodes.iter().filter_map(|node| node.label.as_deref()).collect();
        assert_eq!(labels, ["App", "list", "content", "cut by the edge", "of no size, here", "moved out", "hangs over"]);
        assert!(node(&tree, "list").hidden_above && node(&tree, "list").hidden_below);
    }

    #[test]
    fn an_alert_takes_every_touch_until_it_is_answered() {
        let mut elements = app();
        elements.push(el(2, BUTTON, "behind", [0.0, 700.0, 390.0, 40.0]));
        elements.push(el(2, ALERT, "Open?", [50.0, 300.0, 290.0, 200.0]));
        elements.push(el(3, BUTTON, "Cancel", [60.0, 440.0, 130.0, 44.0]));
        elements.push(el(3, BUTTON, "Open", [200.0, 440.0, 130.0, 44.0]));
        elements.push(el(2, BUTTON, "Open", [200.0, 440.0, 130.0, 44.0]));
        let tree = read(&elements, SCREEN, false);
        assert!(!node(&tree, "behind").hittable);
        assert_eq!(tree.nodes.iter().filter(|node| node.hittable && node.label.as_deref() == Some("Open")).count(), 2);
    }

    #[test]
    fn a_keyboard_covers_what_is_behind_it_only_while_it_is_on_screen() {
        let with = |y: f64| {
            let mut elements = app();
            elements.push(el(2, BUTTON, "submit", [0.0, 700.0, 390.0, 40.0]));
            elements.push(Element { class: KEYBOARD_WINDOW.into(), ..el(1, WINDOW, "", [0.0, 0.0, 390.0, 844.0]) });
            elements.push(el(2, OTHER, "holder", [0.0, 0.0, 390.0, 844.0]));
            elements.push(el(3, KEYBOARD, "", [0.0, y, 390.0, 227.0]));
            elements.push(el(4, KEY, "a", [5.0, y + 5.0, 30.0, 50.0]));
            elements.push(el(3, BUTTON, "Dictate", [313.0, y + 216.0, 68.0, 69.0]));
            read(&elements, SCREEN, false)
        };
        let shown = with(559.0);
        assert_eq!(shown.keyboard, KeyboardInfo::Visible { frame: Rect { x: 0.0, y: 559.0, width: 390.0, height: 285.0 } });
        assert!(!node(&shown, "submit").hittable && node(&shown, "a").hittable);
        assert!(node(&shown, "Dictate").on_keyboard && !node(&shown, "submit").on_keyboard);
        assert!(!node(&shown, "holder").on_keyboard, "a list above the keys can still be swiped");
        let gone = with(888.0);
        assert_eq!(gone.keyboard, KeyboardInfo::Absent);
        assert!(node(&gone, "submit").hittable);
    }

    #[test]
    fn a_keyboard_that_was_dismissed_is_hidden_whichever_way_the_device_is_turned() {
        let sideways = ViewportSize { width: 844.0, height: 390.0 };
        let shown = |y: f64, viewport| {
            let board = el(2, KEYBOARD, "", [75.0, y, 694.0, 180.0]);
            let elements = [vec![el(0, APPLICATION, "App", [0.0, 0.0, 844.0, 390.0])], vec![board]].concat();
            let snapshot = matches!(read(&elements, viewport, false).keyboard, KeyboardInfo::Visible { .. });
            assert_eq!(shows_keyboard(&elements, viewport), snapshot, "both answer alike");
            snapshot
        };
        assert!(shown(210.0, sideways));
        // It waits just below the screen, whose longer side would still hold it.
        assert!(!shown(390.0, sideways) && !shown(844.0, SCREEN));
    }

    /// Frames of a permission prompt on an iPhone held in landscape. Turning the device once more leaves the windows of
    /// SpringBoard upright and turns only the application.
    #[test]
    fn a_system_alert_is_where_the_user_sees_it_in_landscape() {
        const WINDOW: u16 = 0;
        let alert = |application: [f64; 4]| {
            vec![
                el(0, APPLICATION, "SpringBoard", application),
                el(1, WINDOW, "", [0.0, 0.0, 1170.0, 2532.0]),
                el(1, WINDOW, "", [0.0, 0.0, 390.0, 844.0]),
                el(2, ALERT, "Allow “Maps” to use your location?", [29.0, 262.0, 353.0, 320.0]),
                el(3, BUTTON, "Allow Once", [100.0, 278.0, 48.0, 288.0]),
                el(3, BUTTON, "Don’t Allow", [45.0, 278.0, 48.0, 288.0]),
            ]
        };
        let (upright, sideways) = ([0.0, 0.0, 390.0, 844.0], [0.0, 0.0, 844.0, 390.0]);
        for application in [upright, sideways] {
            for (orientation, frame) in [
                (Orientation::LandscapeLeft, Rect { x: 262.0, y: 8.0, width: 320.0, height: 353.0 }),
                (Orientation::LandscapeRight, Rect { x: 262.0, y: 29.0, width: 320.0, height: 353.0 }),
            ] {
                let mut elements = alert(application);
                face_user(&mut elements, orientation, SCREEN);
                assert_eq!(elements[0].frame, Rect { x: 0.0, y: 0.0, width: 844.0, height: 390.0 });
                assert_eq!(elements[3].frame, frame, "{orientation:?}");
                let button = alert_button(&elements, AlertAction::Dismiss).expect("the alert has it");
                let drawn = alert(application)[5].frame.center();
                assert_eq!(super::super::hid::upright(button.frame.center(), orientation, SCREEN), drawn, "the finger lands where it is drawn");
                let viewport = ViewportSize { width: SCREEN.height, height: SCREEN.width };
                assert!(node(&read(&elements, viewport, false), "Don’t Allow").hittable);
            }
        }
        let mut held_upright = alert(upright);
        face_user(&mut held_upright, Orientation::Portrait, SCREEN);
        assert_eq!(held_upright[3].frame, alert(upright)[3].frame);
    }

    #[test]
    fn a_window_of_the_home_screen_that_turned_already_stays_beside_one_that_did_not() {
        let mut elements = vec![
            el(0, APPLICATION, "SpringBoard", [0.0, 0.0, 844.0, 390.0]),
            el(1, 0, "", [0.0, 0.0, 844.0, 390.0]),
            el(2, BUTTON, "Icon", [400.0, 300.0, 100.0, 44.0]),
            el(1, 0, "", [0.0, 0.0, 390.0, 844.0]),
            // A window that does not fill the screen is listed as the one before it.
            el(1, 0, "", [0.0, 0.0, 390.0, 50.0]),
        ];
        face_user(&mut elements, Orientation::LandscapeLeft, SCREEN);
        assert_eq!(elements[2].frame, Rect { x: 400.0, y: 300.0, width: 100.0, height: 44.0 });
        assert_eq!(elements[4].frame, Rect { x: 0.0, y: 0.0, width: 50.0, height: 390.0 });
    }

    #[test]
    fn an_alert_with_the_same_buttons_that_asks_something_else_is_another_one() {
        let asks = |title: &str| {
            let button = el(3, BUTTON, "Don’t Allow", [60.0, 440.0, 130.0, 44.0]);
            [app(), vec![el(2, ALERT, title, [50.0, 300.0, 290.0, 200.0]), button]].concat()
        };
        let camera = asks("“App” Would Like to Access the Camera");
        assert!(same_alert(&camera, &asks("“App” Would Like to Access the Camera")));
        assert!(!same_alert(&asks("“App” Would Like to Access the Microphone"), &camera));
        assert!(!same_alert(&app(), &camera) && !same_alert(&app(), &app()));
        let button = alert_button(&camera, AlertAction::Dismiss).expect("the alert has it");
        let mut moved = camera.clone();
        moved[3].frame.y += 40.0;
        assert_eq!(same_button(&moved, &camera, &button), Some(&moved[3]));
        assert_eq!(same_button(&asks("“App” Would Like to Access the Microphone"), &camera, &button), None, "it came up while the first one settled");
    }

    #[test]
    fn only_the_question_whether_to_open_a_link_is_answered_in_any_language() {
        let german =
            LinkPrompt { title: "In „%@“ öffnen?".into(), title_with_source: "Die App „%@“ möchte „%@“ öffnen".into(), open: "Öffnen".into() };
        let prompts = [german, LinkPrompt::english()];
        let answered = |title: &str, buttons: [&str; 2]| {
            let mut elements = app();
            elements.push(el(2, ALERT, title, [50.0, 300.0, 290.0, 200.0]));
            elements.push(el(3, BUTTON, buttons[0], [60.0, 440.0, 130.0, 44.0]));
            elements.push(el(3, BUTTON, buttons[1], [200.0, 440.0, 130.0, 44.0]));
            link_button(&elements, &prompts).map(|button| button.label)
        };
        assert_eq!(answered("Open in “Bench”?", ["Cancel", "Open"]).as_deref(), Some("Open"));
        assert_eq!(answered("In „Bench“ öffnen?", ["Abbrechen", "Öffnen"]).as_deref(), Some("Öffnen"));
        assert_eq!(answered("“Safari” wants to open “Bench”", ["Cancel", "Open"]).as_deref(), Some("Open"));
        assert_eq!(answered("“Bench” Would Like to Send You Notifications", ["Don’t Allow", "Allow"]), None);
        assert_eq!(answered("„Bench“ möchte dir Mitteilungen senden", ["Nicht erlauben", "Erlauben"]), None);
        assert_eq!(answered("Allow “Bench” to paste?", ["Don’t Allow Paste", "Allow Paste"]), None);
        assert_eq!(answered("Open in “”?", ["Cancel", "Open"]), None);
        assert_eq!(answered("Open in “Bench”?", ["Cancel", "Allow"]), None);
    }

    #[test]
    fn a_scroller_tells_what_it_hides() {
        let read = |parts: Vec<Element>| {
            let list = el(2, SCROLL_VIEW, "list", [0.0, 100.0, 390.0, 500.0]);
            let tree = super::read(&[app(), vec![list], parts].concat(), SCREEN, false);
            assert!(tree.nodes.iter().all(|node| node.subrole.as_deref() != Some(SCROLL_INDICATOR)));
            let list = node(&tree, "list");
            (list.hidden_above, list.hidden_below)
        };
        let indicator = |label: &str, value: &str| {
            vec![Element { class: SCROLL_INDICATOR.into(), value: value.into(), ..el(3, OTHER, label, [357.0, 100.0, 30.0, 500.0]) }]
        };
        assert_eq!(read(indicator("Vertical scroll bar, 3 pages", "0%")), (false, true));
        assert_eq!(read(indicator("Vertical scroll bar, 3 pages", "40%")), (true, true));
        assert_eq!(read(indicator("Vertical scroll bar, 3 pages", "100%")), (true, false));
        assert_eq!(read(indicator("Vertical scroll bar, 1 page", "0%")), (false, false));
        assert_eq!(read(vec![el(3, BUTTON, "above", [0.0, 40.0, 390.0, 50.0]), el(3, BUTTON, "shown", [0.0, 200.0, 390.0, 50.0])]), (true, false));
        // A list that is turned over says 0% at its bottom.
        let row = |y: f64| vec![el(3, BUTTON, "row", [0.0, y, 390.0, 50.0])];
        let turned = |value: &str, y: f64| read([row(300.0), row(y), indicator("Vertical scroll bar, 3 pages", value)].concat());
        assert_eq!([turned("0%", 20.0), turned("40%", 20.0), turned("100%", 700.0)], [(true, false), (true, true), (false, true)]);
        assert_eq!([turned("0%", 700.0), turned("100%", 20.0)], [(false, true), (true, false)]);
        // A list in the scroller keeps its own rows above both.
        let inner = [el(3, SCROLL_VIEW, "inner", [0.0, 100.0, 390.0, 200.0]), el(4, BUTTON, "row", [0.0, 20.0, 390.0, 50.0])];
        assert_eq!(read([inner.to_vec(), indicator("Vertical scroll bar, 3 pages", "0%")].concat()), (false, true));
        // The next card of a carousel is beside the screen, not below it.
        assert_eq!(read(vec![el(3, BUTTON, "card", [400.0, 700.0, 300.0, 50.0])]), (false, false));
    }

    #[test]
    fn leaving_out_layout_keeps_each_control_under_its_nearest_kept_ancestor() {
        let mut elements = app();
        elements.push(el(2, SCROLL_VIEW, "list", [0.0, 0.0, 390.0, 844.0]));
        elements.push(el(3, OTHER, "", [0.0, 0.0, 390.0, 100.0]));
        elements.push(el(4, BUTTON, "deep", [0.0, 0.0, 390.0, 50.0]));
        elements.push(el(2, OTHER, "", [0.0, 0.0, 390.0, 100.0]));
        elements.push(el(3, BUTTON, "beside", [0.0, 0.0, 390.0, 50.0]));
        let tree = read(&elements, SCREEN, true);
        let shape: Vec<_> = tree.nodes.iter().map(|node| (node.index, node.depth, node.label.as_deref().unwrap_or_default())).collect();
        assert_eq!(shape, [(0, 0, "App"), (1, 1, "list"), (2, 2, "deep"), (3, 1, "beside")]);
        let kept = |kind| is_interactive(&el(2, kind, "", [0.0, 0.0, 10.0, 10.0]));
        assert!(![ANY, GROUP, STATUS_BAR, PAGE_INDICATOR, PROGRESS_INDICATOR, ACTIVITY_INDICATOR, IMAGE, STATIC_TEXT, REMOTE].into_iter().any(kept));
        assert!([ICON, TAB_BAR, LINK, PICKER_WHEEL, ElementType::TableColumn as u16, ElementType::Splitter as u16].into_iter().all(kept));
    }

    #[test]
    fn an_alert_is_answered_by_name_and_else_by_place() {
        let answer = |buttons: &[(&str, [f64; 4])], action| {
            let mut elements = app();
            elements.push(el(2, ALERT, "Allow?", [50.0, 300.0, 290.0, 200.0]));
            elements.extend(buttons.iter().map(|(label, frame)| el(3, BUTTON, label, *frame)));
            alert_button(&elements, action).map(|button| button.label)
        };
        let (left, right) = ([60.0, 440.0, 130.0, 44.0], [200.0, 440.0, 130.0, 44.0]);
        let row = [("Abbrechen", left), ("Öffnen", right)];
        assert_eq!(answer(&row, AlertAction::Accept).as_deref(), Some("Öffnen"));
        assert_eq!(answer(&row, AlertAction::Dismiss).as_deref(), Some("Abbrechen"));
        let stack =
            [("Allow Once", [60.0, 340.0, 270.0, 44.0]), ("Allow While Using App", [60.0, 390.0, 270.0, 44.0]), ("Don’t Allow", [60.0, 440.0, 270.0, 44.0])];
        assert_eq!(answer(&stack, AlertAction::Accept).as_deref(), Some("Allow While Using App"));
        assert_eq!(answer(&stack, AlertAction::Dismiss).as_deref(), Some("Don’t Allow"));
        // A label that says no leaves the other one, wherever it is.
        let paste = [("Allow Paste", left), ("Don’t Allow Paste", right)];
        assert_eq!(answer(&paste, AlertAction::Accept).as_deref(), Some("Allow Paste"));
        // The only button does both.
        assert_eq!(answer(&[("OK", left)], AlertAction::Dismiss).as_deref(), Some("OK"));
        assert!(alert_button(&app(), AlertAction::Accept).is_none());
    }

    #[test]
    fn a_bar_button_of_another_name_covers_the_one_behind_it() {
        let mut elements = app();
        elements.push(el(2, BUTTON, "Save", [16.0, 47.0, 44.0, 44.0]));
        elements.push(el(2, NAVIGATION_BAR, "", [0.0, 47.0, 390.0, 44.0]));
        elements.push(el(3, BUTTON, "Cancel", [16.0, 47.0, 44.0, 44.0]));
        let tree = read(&elements, SCREEN, false);
        let save = tree.nodes.iter().find(|node| node.label.as_deref() == Some("Save")).unwrap();
        assert!(!save.hittable, "a bar button with a different label and the same frame covers the button behind it");
    }

    #[test]
    fn a_scroller_that_does_not_clip_keeps_its_overflow_controls_hittable() {
        let mut elements = app();
        elements.push(Element { overflows: true, ..el(2, SCROLL_VIEW, "bar", [20.0, 100.0, 300.0, 60.0]) });
        elements.push(el(3, BUTTON, "inside", [30.0, 110.0, 200.0, 40.0]));
        elements.push(el(3, BUTTON, "below", [30.0, 180.0, 200.0, 40.0]));
        elements.push(el(3, BUTTON, "off-screen", [30.0, 900.0, 200.0, 40.0]));
        elements.push(el(2, SCROLL_VIEW, "clipped", [20.0, 300.0, 300.0, 60.0]));
        elements.push(el(3, BUTTON, "clipped-below", [30.0, 380.0, 200.0, 40.0]));
        let tree = read(&elements, SCREEN, false);
        assert!(node(&tree, "inside").hittable);
        assert!(node(&tree, "below").hittable);
        assert!(node(&tree, "bar").hidden_below);
        assert!(!tree.nodes.iter().any(|n| n.label.as_deref() == Some("off-screen")));
        assert!(!tree.nodes.iter().any(|n| n.label.as_deref() == Some("clipped-below")));
        assert!(node(&tree, "clipped").hidden_below);
    }

    #[test]
    fn overflow_candidates_and_proof_separate_overflow_from_clipped_content() {
        let screen = SCREEN.rect();
        let scroller = Rect { x: 20.0, y: 100.0, width: 300.0, height: 60.0 };
        let below = Rect { x: 30.0, y: 180.0, width: 200.0, height: 40.0 };
        let partial = Rect { x: 30.0, y: 150.0, width: 200.0, height: 40.0 };
        assert!(proves_overflow(scroller, below, screen, Point { x: 130.0, y: 200.0 }));
        assert!(proves_overflow(scroller, partial, screen, Point { x: 130.0, y: 170.0 }));
        assert!(!proves_overflow(scroller, partial, screen, Point { x: 50.0, y: 154.0 }), "visible point stays inside the clipping scroller");
        assert!(!proves_overflow(scroller, below, screen, Point { x: -1.0, y: -1.0 }));
        assert!(!proves_overflow(scroller, below, screen, Point { x: f64::NAN, y: 200.0 }));

        let mut elements = app();
        elements.push(el(2, COLLECTION_VIEW, "bar", [20.0, 100.0, 300.0, 60.0]));
        // What takes no tap is not asked about, wherever it is: any list has text and rows beyond its edge.
        elements.push(el(3, OTHER, "below", [30.0, 180.0, 200.0, 40.0]));
        elements.push(el(3, STATIC_TEXT, "below", [30.0, 180.0, 200.0, 40.0]));
        elements.push(el(3, CELL, "below", [30.0, 180.0, 200.0, 40.0]));
        elements.push(el(3, BUTTON, "inside", [30.0, 110.0, 200.0, 40.0]));
        elements.push(el(3, BUTTON, "straddles", [30.0, 150.0, 200.0, 40.0]));
        elements.push(el(3, BUTTON, "below", [30.0, 180.0, 200.0, 40.0]));
        elements.push(el(4, STATIC_TEXT, "below", [30.0, 180.0, 200.0, 40.0]));
        elements.push(el(3, BUTTON, "off-screen", [30.0, 900.0, 200.0, 40.0]));
        // A row of a list as large as the screen straddles both edges.
        elements.push(el(2, TABLE, "full", [0.0, 0.0, 390.0, 844.0]));
        elements.push(el(3, BUTTON, "edge-row", [0.0, 830.0, 390.0, 50.0]));
        // A named cell that reaches past its scroller does not stand in for the button that hangs out of it.
        elements.push(el(2, COLLECTION_VIEW, "cell-bar", [20.0, 240.0, 300.0, 60.0]));
        elements.push(Element { identifier: "cell-wrapper".into(), ..el(3, CELL, "", [20.0, 240.0, 300.0, 140.0]) });
        elements.push(el(4, BUTTON, "cell-below", [30.0, 320.0, 200.0, 40.0]));
        assert_eq!(overflow_candidates(&elements, screen), [(2, vec![8]), (13, vec![15])]);
    }

    #[test]
    fn overflow_candidates_caps_each_scroller_without_preallocating_the_global_budget() {
        let mut elements = app();
        for bar in 0..4 {
            let y = 100.0 + 150.0 * f64::from(bar);
            elements.push(el(2, SCROLL_VIEW, "bar", [20.0, y, 300.0, 60.0]));
            elements.extend((0..4).map(|button| el(3, BUTTON, "below", [30.0 + 50.0 * f64::from(button), y + 80.0, 40.0, 40.0])));
        }
        let expected: Vec<_> = (0..4).map(|bar| (2 + 5 * bar, (3 + 5 * bar..6 + 5 * bar).collect::<Vec<_>>())).collect();
        assert_eq!(overflow_candidates(&elements, SCREEN.rect()), expected);
    }
}
