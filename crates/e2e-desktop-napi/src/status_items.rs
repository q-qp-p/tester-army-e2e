//! The app's status items: what it puts at the right of the menu bar (an `NSStatusItem`). Accessibility lists them
//! under the app's `AXExtrasMenuBar`, in no window: each item, the menu it has, and a popover it shows. System agents
//! such as Control Center and SystemUIServer have no `AXExtrasMenuBar` of their own: on earlier macOS versions they
//! expose `AXMenuExtra` items directly under `AXMenuBar`, and on macOS 27+ `com.apple.MenuBarAgent` hosts them in its
//! `AXExtrasMenuBar` inside `AXHostingView` wrappers whose ancestor `AXApplication` is the owning process. They are
//! read as a snapshot of their own, a `menubar` of one node per item, which `surface.ts` puts beside the window's.

use crate::ax::{self, AXError, Element, Value};
use crate::failure::{Failure, Outcome, codes};
use crate::launch;
use crate::refs::Home;
use crate::snapshot::{MAX_CHILDREN, RawNode, RawSnapshot, Request, Walk, still_trusted};
use crate::windows;
use std::time::Instant;

/// The level of a status item in its snapshot: under the app, and under the `menubar` that holds the items.
const ITEM_LEVEL: usize = 3;

/// The macOS 27+ system agent that hosts Control Center's status items in its `AXExtrasMenuBar`.
const MENU_BAR_AGENT: &str = "com.apple.MenuBarAgent";

/// The most `AXParent` hops walked from a hosted status item to reach its owning `AXApplication`.
const MAX_HOST_ANCESTORS: usize = 8;

/// Status items discovered for an app, together with host and completeness state from discovery.
#[derive(Debug, PartialEq, Eq)]
struct StatusBar<T = Element> {
    items: Vec<T>,
    host_pid: Option<i32>,
    /// Whether `items` may contain `AXHostingView` wrappers that must be unwrapped lazily during the snapshot walk.
    unwrap_hosts: bool,
    /// At least one candidate stalled during discovery and was left unread.
    lost: bool,
}

/// Result of inspecting one status bar child to unwrap `AXHostingView` wrappers.
#[derive(Debug, PartialEq, Eq)]
enum Unwrap<T> {
    Items(Vec<T>),
    Stalled,
    TimedOut,
}

/// Result of reading one of the target app's own menu bars (`AXExtrasMenuBar` or `AXMenuBar`).
enum OwnBar<T> {
    Items(T),
    Absent,
    Gone,
}

/// Result of scanning candidate status items from `AXMenuBar` or `com.apple.MenuBarAgent`.
#[derive(Debug, PartialEq, Eq)]
struct Scan<T> {
    items: Vec<T>,
    timed_out: bool,
    lost: bool,
}

/// Ownership decision for one child of `com.apple.MenuBarAgent`'s `AXExtrasMenuBar`.
#[derive(Debug, PartialEq, Eq)]
enum HostMatch {
    Owned,
    Other,
    Stalled,
    TimedOut,
}

/// Reads the app's status items; `None` for an app that shows none. A read the app did not answer in time fails, and
/// can be made again: it is no proof the app shows none.
pub fn snapshot(request: Request) -> Outcome<Option<RawSnapshot>> {
    if Instant::now() >= request.deadline {
        return timed_out_snapshot(&request);
    }
    let discovered = match discover(request.pid, request.deadline) {
        Err(failure) if failure.code == codes::TIMEOUT => return timed_out_snapshot(&request),
        Err(failure) if failure.code == codes::APP_UNRESPONSIVE && Instant::now() >= request.deadline => {
            return timed_out_snapshot(&request);
        }
        other => other?,
    };
    let Some(StatusBar { items, host_pid, unwrap_hosts, lost }) = discovered else {
        return Ok(None);
    };
    if Instant::now() >= request.deadline {
        return timed_out_snapshot(&request);
    }
    // A menu on screen is a window of the app (or its MenuBarAgent host) at the menu level: with none, every status
    // menu is closed, and no item's menu is asked where it is.
    let menus_open = windows::has_open_menu(request.pid, host_pid);
    // Recheck after the window-server scan so `Walk::begin` does not send `AXFocusedUIElement` past the deadline.
    if Instant::now() >= request.deadline {
        return timed_out_snapshot(&request);
    }
    let mut walk = Walk::begin(&request, Home::StatusItems);
    let mut nodes = Vec::new();
    // Whether an item was left unread: a hole inside one item's menu cuts that item's children, not the menubar's.
    let mut cut = lost;
    if lost {
        walk.lose();
    }
    'items: for raw in &items {
        // Each read of an item waits on the app, and adds to the node budget: past the deadline, or with the budget
        // spent by an earlier item's menu, the rest are left unread, and the read says so.
        if walk.spent() {
            cut = true;
            break;
        }
        if unwrap_hosts {
            match unwrap_item(raw, || walk.out_of_time(), role_and_subrole, children) {
                Unwrap::Items(unwrapped) => {
                    for item in &unwrapped {
                        if walk.spent() {
                            cut = true;
                            break 'items;
                        }
                        if !read_item(item, menus_open, &mut walk, &mut nodes) {
                            cut = true;
                        }
                    }
                }
                Unwrap::Stalled => {
                    walk.lose();
                    cut = true;
                }
                Unwrap::TimedOut => {
                    cut = true;
                    break 'items;
                }
            }
        } else if !read_item(raw, menus_open, &mut walk, &mut nodes) {
            cut = true;
        }
    }
    if nodes.is_empty() && !cut {
        return still_trusted("the status items").map(|()| None);
    }
    // A menubar that lists only some of the items: one that looks unique may have a twin left unread, so it takes no
    // item's id, as a window's node whose children a hole or the deadline cut does.
    let menubar = RawNode { role: "menubar", children: nodes, subtree_truncated: cut, ..RawNode::default() };
    let mut tree = RawNode { role: "application", children: vec![menubar], ..RawNode::default() };
    // The items of a long list out of view, when the request asks for them, as a window's read takes them last.
    walk.fill(&mut tree);
    // After every read, the late one too: a permission lost during it reads like elements that are not there.
    still_trusted("the status items")?;
    Ok(Some(walk.finish(tree, None)))
}

/// Returns an empty, timed-out status-item snapshot without sending any further accessibility requests (including
/// `AXFocusedUIElement`), so `observe()` preserves an already-read window while `locate()` fails with
/// `OPERATION_TIMEOUT`.
fn timed_out_snapshot(request: &Request) -> Outcome<Option<RawSnapshot>> {
    still_trusted("the status items")?;
    let walk = Walk::timed_out(request, Home::StatusItems);
    let menubar = RawNode { role: "menubar", children: Vec::new(), subtree_truncated: true, ..RawNode::default() };
    let tree = RawNode { role: "application", children: vec![menubar], ..RawNode::default() };
    Ok(Some(walk.finish(tree, None)))
}

/// Reads one status item and appends its node to `nodes`. Returns `false` when the item stalled and left a hole in
/// the menubar.
fn read_item(item: &Element, menus_open: bool, walk: &mut Walk, nodes: &mut Vec<RawNode>) -> bool {
    let holes = walk.holes();
    let open = match item_menu(item, menus_open) {
        Ok(Some((menu, false))) => {
            // A closed menu still lists every item it has, none of them on screen.
            walk.leave_out(menu);
            Some(false)
        }
        Ok(Some((_, true))) => Some(true),
        Ok(None) => None,
        Err(error) => {
            if leaves_hole(error, || gone(item)) {
                walk.lose();
                return false;
            }
            return true;
        }
    };
    if walk.out_of_time() {
        return false;
    }
    // Nothing clips a status item: it sits in the menu bar, outside every window.
    let Some(mut node) = walk.node(item, ITEM_LEVEL, false, None, false) else {
        // An item that stalled is still there, unread; one that is gone leaves no hole.
        return walk.holes() == holes;
    };
    // At the depth limit an item's children are counted, not read: its closed menu is none of what was left unread.
    if open == Some(false) {
        node.children_count = node.children_count.map(|count| count - 1).filter(|count| *count > 0);
    }
    node.states.extend(open.map(|open| if open { "expanded" } else { "collapsed" }));
    // An item that shows only an image, and gives it no description, has its tooltip for a name, as on the web a
    // `title` names a control with no other name.
    if node.name.is_none() {
        node.name = node.hint.take();
    }
    nodes.push(node);
    true
}

/// Finds the status items belonging to `pid`: first from its own `AXExtrasMenuBar`, then for non-Dock agents from
/// `AXMenuExtra` children of its `AXMenuBar` (macOS <= 26 Control Center / SystemUIServer), and finally from items
/// hosted for known system agents in `com.apple.MenuBarAgent`'s `AXExtrasMenuBar` (macOS 27+ Control Center).
fn discover(pid: i32, deadline: Instant) -> Outcome<Option<StatusBar>> {
    let app = Element::application(pid);
    discover_with(
        || Instant::now() >= deadline,
        || read_own_extras(&app, deadline),
        || launch::in_dock(pid),
        || read_menu_bar_extras(&app, deadline),
        || uses_menu_bar_agent(launch::bundle_id(pid).as_deref()),
        || hosted_in_menu_bar_agent(pid, deadline),
        || still_trusted("the status items"),
    )
}

/// Pure discovery orchestration across an app's own `AXExtrasMenuBar`, its `AXMenuBar` (`AXMenuExtra` fallback), and
/// `com.apple.MenuBarAgent`'s hosted `AXExtrasMenuBar`.
fn discover_with<T>(
    mut expired: impl FnMut() -> bool,
    own_extras: impl FnOnce() -> Outcome<OwnBar<Vec<T>>>,
    in_dock: impl FnOnce() -> Option<bool>,
    menu_bar: impl FnOnce() -> Outcome<OwnBar<Scan<T>>>,
    use_menu_bar_agent: impl FnOnce() -> bool,
    hosted: impl FnOnce() -> Outcome<(Option<i32>, Scan<T>)>,
    check_trusted: impl Fn() -> Outcome<()>,
) -> Outcome<Option<StatusBar<T>>> {
    let dock = in_dock();
    match own_extras()? {
        OwnBar::Items(items) if !items.is_empty() => {
            return Ok(Some(StatusBar { items, host_pid: None, unwrap_hosts: search_fallbacks(dock), lost: false }));
        }
        OwnBar::Gone => return check_trusted().map(|()| None),
        OwnBar::Items(_) | OwnBar::Absent => {}
    }
    // Regular Dock apps own the main AXMenuBar (Apple, File, Edit, ...) and expose status items via AXExtrasMenuBar;
    // only accessory/background agents put AXMenuExtra items in AXMenuBar or host them through MenuBarAgent.
    if !search_fallbacks(dock) {
        return check_trusted().map(|()| None);
    }
    if expired() {
        return Err(Failure::timeout("the status items"));
    }
    let menu_bar_lost = match menu_bar()? {
        OwnBar::Items(scan) if scan.timed_out => return Err(Failure::timeout("the status items")),
        OwnBar::Items(scan) if !scan.items.is_empty() => {
            return Ok(Some(StatusBar { items: scan.items, host_pid: None, unwrap_hosts: false, lost: scan.lost }));
        }
        OwnBar::Items(scan) => scan.lost,
        OwnBar::Gone => return check_trusted().map(|()| None),
        OwnBar::Absent => false,
    };
    if !use_menu_bar_agent() {
        if menu_bar_lost {
            return Err(unresponsive("the app did not answer in time"));
        }
        return check_trusted().map(|()| None);
    }
    if expired() {
        return Err(Failure::timeout("the status items"));
    }
    let (host_pid, scan) = hosted()?;
    if scan.timed_out {
        return Err(Failure::timeout("the status items"));
    }
    if !scan.items.is_empty() {
        return Ok(Some(StatusBar { items: scan.items, host_pid, unwrap_hosts: true, lost: scan.lost || menu_bar_lost }));
    }
    if scan.lost {
        return Err(unresponsive("MenuBarAgent did not answer in time"));
    }
    if menu_bar_lost {
        return Err(unresponsive("the app did not answer in time"));
    }
    check_trusted().map(|()| None)
}

/// Translates an AX error on a bar attribute or its child list without re-checking Accessibility trust on every
/// ordinary absence (`AX_NO_VALUE` / `AX_ATTRIBUTE_UNSUPPORTED`): `discover_with` checks `still_trusted` once on
/// every `None` exit, while `AX_API_DISABLED` fails immediately.
fn bar_error<T>(error: AXError) -> Outcome<OwnBar<T>> {
    match error {
        ax::AX_INVALID_ELEMENT => Ok(OwnBar::Gone),
        ax::AX_CANNOT_COMPLETE => Err(unresponsive("the app did not answer in time")),
        ax::AX_API_DISABLED => still_trusted("the status items").map(|()| OwnBar::Absent),
        _ => Ok(OwnBar::Absent),
    }
}

/// Reads the raw children of the app's own `AXExtrasMenuBar` without querying any individual child's attributes.
fn read_own_extras(app: &Element, deadline: Instant) -> Outcome<OwnBar<Vec<Element>>> {
    match app.attribute("AXExtrasMenuBar") {
        Ok(Value::Element(bar)) => {
            if Instant::now() >= deadline {
                return Err(Failure::timeout("the status items"));
            }
            match children(&bar) {
                Ok(items) => Ok(OwnBar::Items(items)),
                Err(error) => bar_error(error),
            }
        }
        Err(error) => bar_error(error),
        Ok(_) => Ok(OwnBar::Absent),
    }
}

/// Reads `AXMenuExtra` items from the app's `AXMenuBar` within `deadline`.
fn read_menu_bar_extras(app: &Element, deadline: Instant) -> Outcome<OwnBar<Scan<Element>>> {
    match app.attribute("AXMenuBar") {
        Ok(Value::Element(bar)) => {
            if Instant::now() >= deadline {
                return Err(Failure::timeout("the status items"));
            }
            match children(&bar) {
                Ok(raw) => Ok(OwnBar::Items(collect_menu_bar_extras(raw, || Instant::now() >= deadline, role_and_subrole, children))),
                Err(error) => bar_error(error),
            }
        }
        Err(error) => bar_error(error),
        Ok(_) => Ok(OwnBar::Absent),
    }
}

/// Whether fallback status-item discovery (`AXMenuBar` extras and `MenuBarAgent` hosted items) and `AXHostingView`
/// unwrapping should run for an app. Regular Dock apps (`Some(true)`) own the main application menu bar and expose
/// status items directly in `AXExtrasMenuBar`; skipping fallbacks and unwrapping avoids extra IPC and never touches
/// their regular Apple/File/Edit menus.
fn search_fallbacks(in_dock: Option<bool>) -> bool {
    in_dock != Some(true)
}

/// Whether `bundle_id` is a macOS system agent whose status items macOS 27+ hosts inside `com.apple.MenuBarAgent`'s
/// `AXExtrasMenuBar`. Limiting the shared-host lookup to these agents keeps ordinary accessory/LSUIElement apps
/// independent of `MenuBarAgent`'s latency or stalls.
fn uses_menu_bar_agent(bundle_id: Option<&str>) -> bool {
    matches!(bundle_id, Some("com.apple.controlcenter" | "com.apple.systemuiserver"))
}

/// Whether an element in `AXMenuBar` is a menu bar status item (`AXMenuExtra`) rather than a regular application menu
/// (Apple, File, Edit, ...). Regular app menus leave `AXSubrole` unset.
fn is_menu_extra(ax_role: Option<&str>, subrole: Option<&str>) -> bool {
    ax_role == Some("AXMenuBarItem") && subrole == Some("AXMenuExtra")
}

/// Whether an element in a status bar is a `MenuBarAgent` hosting wrapper (`AXGroup` with `AXHostingView`) whose
/// direct children are the hosted status items (`AXMenuBarItem`).
fn is_hosting_view(ax_role: Option<&str>, subrole: Option<&str>) -> bool {
    ax_role == Some("AXGroup") && subrole == Some("AXHostingView")
}

/// Reads an element's `AXRole` and `AXSubrole` in one request.
fn role_and_subrole(element: &Element) -> Result<(Option<String>, Option<String>), AXError> {
    let mut values = element.attributes(&["AXRole", "AXSubrole"])?;
    let role = values[0].take().and_then(|value| value.text().map(str::to_owned));
    let subrole = values[1].take().and_then(|value| value.text().map(str::to_owned));
    Ok((role, subrole))
}

/// Unwraps an `AXHostingView` wrapper to its direct children (`AXMenuBarItem`), or returns the element itself.
/// Stops before enumerating children when `expired()` is true, and reports `Unwrap::Stalled` on `AX_CANNOT_COMPLETE`
/// so the caller can record a hole without aborting readable siblings.
fn unwrap_item<T: Clone>(
    element: &T,
    mut expired: impl FnMut() -> bool,
    read_role: impl FnOnce(&T) -> Result<(Option<String>, Option<String>), AXError>,
    read_children: impl FnOnce(&T) -> Result<Vec<T>, AXError>,
) -> Unwrap<T> {
    let (role, subrole) = match read_role(element) {
        Ok(pair) => pair,
        Err(ax::AX_CANNOT_COMPLETE) => return Unwrap::Stalled,
        Err(ax::AX_INVALID_ELEMENT) => return Unwrap::Items(Vec::new()),
        Err(_) => return Unwrap::Items(vec![element.clone()]),
    };
    if is_hosting_view(role.as_deref(), subrole.as_deref()) {
        if expired() {
            return Unwrap::TimedOut;
        }
        return match read_children(element) {
            Ok(hosted) => Unwrap::Items(hosted),
            Err(ax::AX_CANNOT_COMPLETE) => Unwrap::Stalled,
            Err(_) => Unwrap::Items(Vec::new()),
        };
    }
    Unwrap::Items(vec![element.clone()])
}

/// Filters `AXMenuBar` children to only `AXMenuExtra` status items (unwrapping `AXHostingView` wrappers), stopping
/// immediately once `expired()` becomes true and recording `lost` on per-child stalls instead of aborting.
fn collect_menu_bar_extras<T>(
    raw: Vec<T>,
    mut expired: impl FnMut() -> bool,
    mut read_role: impl FnMut(&T) -> Result<(Option<String>, Option<String>), AXError>,
    mut read_children: impl FnMut(&T) -> Result<Vec<T>, AXError>,
) -> Scan<T> {
    let mut items = Vec::new();
    let mut timed_out = false;
    let mut lost = false;
    'outer: for child in raw {
        if expired() {
            timed_out = true;
            break;
        }
        let (role, subrole) = match read_role(&child) {
            Ok(pair) => pair,
            Err(ax::AX_CANNOT_COMPLETE) => {
                lost = true;
                continue;
            }
            Err(_) => continue,
        };
        if is_menu_extra(role.as_deref(), subrole.as_deref()) {
            items.push(child);
        } else if is_hosting_view(role.as_deref(), subrole.as_deref()) {
            if expired() {
                timed_out = true;
                break;
            }
            let hosted = match read_children(&child) {
                Ok(hosted) => hosted,
                Err(ax::AX_CANNOT_COMPLETE) => {
                    lost = true;
                    continue;
                }
                Err(_) => continue,
            };
            for item in hosted {
                if expired() {
                    timed_out = true;
                    break 'outer;
                }
                let (item_role, item_subrole) = match read_role(&item) {
                    Ok(pair) => pair,
                    Err(ax::AX_CANNOT_COMPLETE) => {
                        lost = true;
                        continue;
                    }
                    Err(_) => continue,
                };
                if is_menu_extra(item_role.as_deref(), item_subrole.as_deref()) {
                    items.push(item);
                }
            }
        }
    }
    Scan { items, timed_out, lost }
}

/// Filters `MenuBarAgent` bar children to those owned by the target process, stopping immediately once `expired()`
/// becomes true and recording `lost` on per-child stalls instead of aborting.
fn collect_hosted_items<T>(raw: Vec<T>, mut expired: impl FnMut() -> bool, mut matches: impl FnMut(&T) -> HostMatch) -> Scan<T> {
    let mut items = Vec::new();
    let mut timed_out = false;
    let mut lost = false;
    for child in raw {
        if expired() {
            timed_out = true;
            break;
        }
        match matches(&child) {
            HostMatch::Owned => items.push(child),
            HostMatch::Other => {}
            HostMatch::Stalled => lost = true,
            HostMatch::TimedOut => {
                timed_out = true;
                break;
            }
        }
    }
    Scan { items, timed_out, lost }
}

/// Finds status items hosted for `pid` inside `com.apple.MenuBarAgent`'s `AXExtrasMenuBar` (macOS 27+).
fn hosted_in_menu_bar_agent(pid: i32, deadline: Instant) -> Outcome<(Option<i32>, Scan<Element>)> {
    let mut timed_out = false;
    let mut lost = false;
    for agent_pid in launch::running_copies(MENU_BAR_AGENT) {
        if agent_pid == pid {
            continue;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        let bar = match Element::application(agent_pid).attribute("AXExtrasMenuBar") {
            Ok(Value::Element(bar)) => bar,
            Err(ax::AX_CANNOT_COMPLETE) => {
                lost = true;
                continue;
            }
            Err(ax::AX_API_DISABLED) => {
                still_trusted("the status items")?;
                continue;
            }
            Err(_) | Ok(_) => continue,
        };
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        let raw = match children(&bar) {
            Ok(items) => items,
            Err(ax::AX_CANNOT_COMPLETE) => {
                lost = true;
                continue;
            }
            Err(ax::AX_API_DISABLED) => {
                still_trusted("the status items")?;
                continue;
            }
            Err(_) => continue,
        };
        let scan = collect_hosted_items(raw, || Instant::now() >= deadline, |child| hosted_for(child, pid, agent_pid, deadline));
        timed_out |= scan.timed_out;
        lost |= scan.lost;
        if !scan.items.is_empty() {
            return Ok((Some(agent_pid), Scan { items: scan.items, timed_out, lost }));
        }
        if timed_out {
            break;
        }
    }
    Ok((None, Scan { items: Vec::new(), timed_out, lost }))
}

/// Whether `element` in `MenuBarAgent`'s `AXExtrasMenuBar` belongs to `owner_pid`, determined by checking the element's
/// own pid or walking `AXParent` up to its owning `AXApplication`.
fn hosted_for(element: &Element, owner_pid: i32, agent_pid: i32, deadline: Instant) -> HostMatch {
    host_owner_matches(
        owner_pid,
        agent_pid,
        element.clone(),
        || Instant::now() >= deadline,
        Element::pid,
        |current| match current.attribute("AXParent") {
            Ok(Value::Element(parent)) => Ok(Some(parent)),
            Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
            _ => Ok(None),
        },
        |parent| match parent.attribute("AXRole") {
            Ok(value) => Ok(value.text().map(str::to_owned)),
            Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
            Err(_) => Ok(None),
        },
    )
}

/// Pure walk that decides whether a hosted status item in `agent_pid` belongs to `owner_pid`.
/// Stops immediately without querying `AXRole` once the element or any `AXParent` belongs to a third process
/// (`pid != agent_pid && pid != owner_pid`), so an unrelated hung app cannot stall or fail this read.
fn host_owner_matches<T>(
    owner_pid: i32,
    agent_pid: i32,
    mut current: T,
    mut expired: impl FnMut() -> bool,
    mut pid_of: impl FnMut(&T) -> Option<i32>,
    mut next_parent: impl FnMut(&T) -> Result<Option<T>, AXError>,
    mut role_of: impl FnMut(&T) -> Result<Option<String>, AXError>,
) -> HostMatch {
    let element_pid = pid_of(&current);
    if element_pid == Some(owner_pid) {
        return HostMatch::Owned;
    }
    if element_pid.is_some_and(|pid| pid != agent_pid) {
        return HostMatch::Other;
    }
    for _ in 0..MAX_HOST_ANCESTORS {
        if expired() {
            return HostMatch::TimedOut;
        }
        let parent = match next_parent(&current) {
            Ok(Some(parent)) => parent,
            Ok(None) => return HostMatch::Other,
            Err(ax::AX_CANNOT_COMPLETE) => return HostMatch::Stalled,
            Err(_) => return HostMatch::Other,
        };
        let pid = pid_of(&parent);
        if pid.is_some_and(|pid| pid != agent_pid && pid != owner_pid) {
            return HostMatch::Other;
        }
        if expired() {
            return HostMatch::TimedOut;
        }
        let role = match role_of(&parent) {
            Ok(role) => role,
            Err(ax::AX_CANNOT_COMPLETE) => return HostMatch::Stalled,
            Err(_) => None,
        };
        if role.as_deref() == Some("AXApplication") {
            return if pid == Some(owner_pid) { HostMatch::Owned } else { HostMatch::Other };
        }
        current = parent;
    }
    HostMatch::Other
}

/// Retryable failure when the app or its menu bar host did not answer in time.
fn unresponsive(message: &str) -> Failure {
    Failure::refused(codes::APP_UNRESPONSIVE, message).with_details(serde_json::json!({ "retryable": true }))
}

/// Whether a failed read of a status item's menu leaves a hole in the read. A menu the app did not answer about is not
/// a closed one, and a menu gone while its item stays was swapped for another during the read: the item is still there,
/// unread. Only an item that is gone itself leaves none, as `Walk::node` skips a gone element.
fn leaves_hole(error: AXError, item_gone: impl FnOnce() -> bool) -> bool {
    error == ax::AX_CANNOT_COMPLETE || !item_gone()
}

/// Whether a status item no longer answers, because it is gone.
fn gone(item: &Element) -> bool {
    matches!(item.attribute("AXRole"), Err(ax::AX_INVALID_ELEMENT))
}

/// The menu a status item has, and whether it is open; `None` for an item with no menu, such as one that shows a
/// popover. `menus_open` is whether the app has any menu on screen: with none, the menu is closed, unasked.
fn item_menu(item: &Element, menus_open: bool) -> Result<Option<(Element, bool)>, AXError> {
    let Some(menu) = menu(item)? else { return Ok(None) };
    let open = menus_open && showing(&menu)?;
    Ok(Some((menu, open)))
}

/// The menu a status item has, open or closed. A stall fails as the AX error.
pub fn menu(item: &Element) -> Result<Option<Element>, AXError> {
    for child in children(item)? {
        match child.attribute("AXRole") {
            Ok(role) if role.text() == Some("AXMenu") => return Ok(Some(child)),
            // A child that did not say what it is may be the menu.
            Err(error @ ax::AX_CANNOT_COMPLETE) => return Err(error),
            _ => {}
        }
    }
    Ok(None)
}

/// Whether a status item's menu is on screen. The item always lists its menu, with every item in it: only one on
/// screen has a place there. A stall, or an element gone meanwhile, fails as the AX error.
pub fn showing(menu: &Element) -> Result<bool, AXError> {
    let mut frames = vec![menu.read_frame()?];
    if !placed(&frames) {
        for entry in children(menu)? {
            frames.push(entry.read_frame()?);
        }
    }
    Ok(placed(&frames))
}

fn children(element: &Element) -> Result<Vec<Element>, AXError> {
    match element.elements("AXChildren", MAX_CHILDREN) {
        Ok(children) => Ok(children),
        Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => Err(error),
        Err(_) => Ok(Vec::new()),
    }
}

/// Whether a menu has a place on screen, from its frame and its items': a closed one reports no size for any of them,
/// and an open one can report none for itself while its items have theirs.
fn placed(frames: &[Option<(f64, f64, f64, f64)>]) -> bool {
    frames.iter().flatten().any(|(_, _, width, height)| *width > 0.0 && *height > 0.0)
}

#[cfg(test)]
mod tests {
    use super::{
        HostMatch, OwnBar, Scan, StatusBar, Unwrap, collect_hosted_items, collect_menu_bar_extras, discover_with, host_owner_matches, is_hosting_view,
        is_menu_extra, leaves_hole, placed, search_fallbacks, unwrap_item, uses_menu_bar_agent,
    };
    use crate::ax;
    use crate::failure::codes;
    use crate::launch;
    use crate::snapshot::Request;
    use std::cell::Cell;
    use std::time::{Duration, Instant};

    #[test]
    fn leaves_a_hole_for_a_stalled_or_swapped_menu_and_none_for_a_gone_item() {
        assert!(leaves_hole(ax::AX_CANNOT_COMPLETE, || true));
        assert!(leaves_hole(ax::AX_CANNOT_COMPLETE, || false));
        // The menu was replaced during the read, and its item still answers: it is there, unread.
        assert!(leaves_hole(ax::AX_INVALID_ELEMENT, || false));
        assert!(!leaves_hole(ax::AX_INVALID_ELEMENT, || true));
    }

    #[test]
    fn reads_a_menu_as_open_only_while_it_or_an_item_has_a_place_on_screen() {
        // Closed: macOS parks the menu and its items at the bottom of the screen with no size.
        assert!(!placed(&[Some((0.0, 1080.0, 0.0, 0.0)), Some((0.0, 1080.0, 0.0, 0.0))]));
        assert!(placed(&[Some((1406.0, 31.0, 136.0, 117.0))]));
        // An open menu that reports no frame of its own, as macOS 27 does for some, still has items with theirs.
        assert!(placed(&[Some((0.0, 1080.0, 0.0, 0.0)), Some((1406.0, 36.0, 136.0, 24.0))]));
        assert!(!placed(&[None, None]));
        assert!(!placed(&[]));
    }

    #[test]
    fn distinguishes_menu_extras_from_regular_application_menu_bar_items() {
        assert!(is_menu_extra(Some("AXMenuBarItem"), Some("AXMenuExtra")));
        // Regular app menu bar items (Apple, File, Edit, View, ...) have no AXSubrole.
        assert!(!is_menu_extra(Some("AXMenuBarItem"), None));
        assert!(!is_menu_extra(Some("AXMenuBarItem"), Some("AXMenuItem")));
        assert!(!is_menu_extra(Some("AXMenuItem"), Some("AXMenuExtra")));
        assert!(!is_menu_extra(Some("AXGroup"), Some("AXHostingView")));
        assert!(!is_menu_extra(None, None));
    }

    #[test]
    fn identifies_menu_bar_agent_hosting_views() {
        assert!(is_hosting_view(Some("AXGroup"), Some("AXHostingView")));
        assert!(!is_hosting_view(Some("AXGroup"), None));
        assert!(!is_hosting_view(Some("AXMenuBarItem"), Some("AXMenuExtra")));
        assert!(!is_hosting_view(Some("AXWindow"), Some("AXHostedViewSceneWindow")));
    }

    #[test]
    fn runs_fallback_discovery_only_for_non_dock_processes() {
        assert!(!search_fallbacks(Some(true)));
        assert!(search_fallbacks(Some(false)));
        assert!(search_fallbacks(None));
    }

    #[test]
    fn limits_menu_bar_agent_fallback_to_known_system_agents() {
        assert!(uses_menu_bar_agent(Some("com.apple.controlcenter")));
        assert!(uses_menu_bar_agent(Some("com.apple.systemuiserver")));
        assert!(!uses_menu_bar_agent(Some("com.example.AccessoryApp")));
        assert!(!uses_menu_bar_agent(Some("com.apple.finder")));
        assert!(!uses_menu_bar_agent(None));
    }

    #[test]
    fn matches_hosted_menu_bar_agent_items_to_their_owning_application() {
        // Direct match on element pid does not walk parents.
        assert_eq!(
            host_owner_matches(
                46618,
                46644,
                (Some(46618), None::<&str>),
                || false,
                |(pid, _)| *pid,
                |_| panic!("should not walk parents"),
                |_| panic!("should not read role"),
            ),
            HostMatch::Owned
        );

        // An element already belonging to a third process stops immediately without walking parents or reading AXRole.
        assert_eq!(
            host_owner_matches(
                46618,
                46644,
                (Some(99999), None::<&str>),
                || false,
                |(pid, _)| *pid,
                |_| panic!("should not walk parents"),
                |_| panic!("should not read role"),
            ),
            HostMatch::Other
        );

        // macOS 27 Control Center: AXHostingView (MenuBarAgent) -> AXHostedViewSceneWindow (MenuBarAgent) -> AXApplication (ControlCenter).
        let mut chain = vec![(Some(46644), Some("AXWindow")), (Some(46618), Some("AXApplication"))].into_iter();
        assert_eq!(
            host_owner_matches(
                46618,
                46644,
                (Some(46644), Some("AXGroup")),
                || false,
                |(pid, _)| *pid,
                |_| Ok(chain.next()),
                |(_, role)| Ok(role.map(str::to_owned)),
            ),
            HostMatch::Owned
        );

        // Another process does not claim Control Center's hosted items, and stops as soon as AXParent crosses into
        // Control Center without sending an AXRole IPC to Control Center.
        let mut other = vec![(Some(46644), Some("AXWindow")), (Some(46618), None)].into_iter();
        assert_eq!(
            host_owner_matches(
                94846,
                46644,
                (Some(46644), Some("AXGroup")),
                || false,
                |(pid, _)| *pid,
                |_| Ok(other.next()),
                |(_, role)| match role {
                    Some(role) => Ok(Some((*role).to_owned())),
                    None => panic!("must not query AXRole on an unrelated third process"),
                },
            ),
            HostMatch::Other
        );

        // Missing parent stops cleanly.
        assert_eq!(
            host_owner_matches(46618, 46644, (Some(46644), Some("AXGroup")), || false, |(pid, _)| *pid, |_| Ok(None), |_| panic!("should not read role"),),
            HostMatch::Other
        );

        // A stall walking the parent chain reports Stalled.
        assert_eq!(
            host_owner_matches(
                46618,
                46644,
                (Some(46644), Some("AXGroup")),
                || false,
                |(pid, _)| *pid,
                |_| Err(ax::AX_CANNOT_COMPLETE),
                |_| panic!("should not read role"),
            ),
            HostMatch::Stalled
        );

        // An expired deadline stops before walking the next parent.
        assert_eq!(
            host_owner_matches(
                46618,
                46644,
                (Some(46644), Some("AXGroup")),
                || true,
                |(pid, _)| *pid,
                |_| panic!("must not walk past deadline"),
                |_| panic!("should not read role"),
            ),
            HostMatch::TimedOut
        );

        // Deep chain without AXApplication stops at the ancestor bound.
        let mut steps = 0;
        let result = host_owner_matches(
            46618,
            46644,
            (Some(46644), Some("AXGroup")),
            || false,
            |(pid, _)| *pid,
            |_| {
                steps += 1;
                Ok(Some((Some(46644), Some("AXGroup"))))
            },
            |(_, role)| Ok(role.map(str::to_owned)),
        );
        assert_eq!(result, HostMatch::Other);
        assert_eq!(steps, super::MAX_HOST_ANCESTORS);
    }

    #[test]
    fn unwraps_hosting_views_and_isolates_stalls_and_gone_items() {
        assert_eq!(
            unwrap_item(&"battery", || false, |_| Ok((Some("AXMenuBarItem".into()), Some("AXMenuExtra".into()))), |_| panic!("non-host has no unwrap")),
            Unwrap::Items(vec!["battery"])
        );
        assert_eq!(
            unwrap_item(&"host", || false, |_| Ok((Some("AXGroup".into()), Some("AXHostingView".into()))), |_| Ok(vec!["wifi", "clock"])),
            Unwrap::Items(vec!["wifi", "clock"])
        );
        assert_eq!(unwrap_item(&"stalled", || false, |_| Err(ax::AX_CANNOT_COMPLETE), |_| panic!("should not read children")), Unwrap::Stalled);
        assert_eq!(
            unwrap_item(&"stalled-host", || false, |_| Ok((Some("AXGroup".into()), Some("AXHostingView".into()))), |_| Err(ax::AX_CANNOT_COMPLETE)),
            Unwrap::Stalled
        );
        // Deadline expiry between wrapper classification and child enumeration stops without reading children.
        assert_eq!(
            unwrap_item(
                &"slow-host",
                || true,
                |_| Ok((Some("AXGroup".into()), Some("AXHostingView".into()))),
                |_| panic!("must not read children past deadline"),
            ),
            Unwrap::TimedOut
        );
        assert_eq!(unwrap_item(&"gone", || false, |_| Err(ax::AX_INVALID_ELEMENT), |_| panic!("should not read children")), Unwrap::Items(vec![]));
        assert_eq!(unwrap_item(&"unknown", || false, |_| Err(ax::AX_NO_VALUE), |_| panic!("should not read children")), Unwrap::Items(vec!["unknown"]));
    }

    #[test]
    fn filters_legacy_menu_bar_extras_and_preserves_siblings_on_stall_or_timeout() {
        let items = vec!["apple", "file", "battery", "stalled", "host", "clock"];
        let scan = collect_menu_bar_extras(
            items,
            || false,
            |item| match *item {
                "apple" | "file" => Ok((Some("AXMenuBarItem".into()), None)),
                "battery" | "clock" | "wifi" => Ok((Some("AXMenuBarItem".into()), Some("AXMenuExtra".into()))),
                "host" => Ok((Some("AXGroup".into()), Some("AXHostingView".into()))),
                "other" => Ok((Some("AXMenuBarItem".into()), Some("AXMenuItem".into()))),
                "stalled" => Err(ax::AX_CANNOT_COMPLETE),
                _ => unreachable!(),
            },
            |host| {
                assert_eq!(*host, "host");
                Ok(vec!["wifi", "other"])
            },
        );
        assert_eq!(scan, Scan { items: vec!["battery", "wifi", "clock"], timed_out: false, lost: true });

        // Deadline expiry stops immediately without reading later items.
        let seen = Cell::new(0usize);
        let partial = collect_menu_bar_extras(
            vec!["battery", "wifi", "clock"],
            || seen.get() >= 1,
            |item| {
                seen.set(seen.get() + 1);
                assert_eq!(*item, "battery");
                Ok((Some("AXMenuBarItem".into()), Some("AXMenuExtra".into())))
            },
            |_| panic!("should not unwrap"),
        );
        assert_eq!(partial, Scan { items: vec!["battery"], timed_out: true, lost: false });
        assert_eq!(seen.get(), 1);
    }

    #[test]
    fn collects_hosted_items_preserving_siblings_on_stall_and_stopping_at_deadline() {
        let scan = collect_hosted_items(
            vec!["battery", "other-app", "stalled", "wifi"],
            || false,
            |item| match *item {
                "battery" | "wifi" => HostMatch::Owned,
                "other-app" => HostMatch::Other,
                "stalled" => HostMatch::Stalled,
                _ => unreachable!(),
            },
        );
        assert_eq!(scan, Scan { items: vec!["battery", "wifi"], timed_out: false, lost: true });

        let mut seen = 0;
        let partial = collect_hosted_items(
            vec!["battery", "wifi", "clock"],
            || false,
            |item| {
                seen += 1;
                match *item {
                    "battery" => HostMatch::Owned,
                    "wifi" => HostMatch::TimedOut,
                    _ => panic!("must stop after TimedOut"),
                }
            },
        );
        assert_eq!(partial, Scan { items: vec!["battery"], timed_out: true, lost: false });
        assert_eq!(seen, 2);
    }

    #[test]
    fn discovers_own_extras_first_and_gates_fallbacks_behind_non_dock_check() {
        // Dock app with own AXExtrasMenuBar skips unwrapping and all fallbacks.
        let dock_own = discover_with(
            || false,
            || Ok(OwnBar::Items(vec!["status-1"])),
            || Some(true),
            || panic!("must not read AXMenuBar"),
            || panic!("must not check MenuBarAgent eligibility"),
            || panic!("must not read MenuBarAgent"),
            || Ok(()),
        );
        assert_eq!(dock_own.unwrap(), Some(StatusBar { items: vec!["status-1"], host_pid: None, unwrap_hosts: false, lost: false }));

        // Non-Dock app with own AXExtrasMenuBar enables lazy AXHostingView unwrapping and skips fallbacks.
        let agent_own = discover_with(
            || false,
            || Ok(OwnBar::Items(vec!["host-1"])),
            || Some(false),
            || panic!("must not read AXMenuBar"),
            || panic!("must not check MenuBarAgent eligibility"),
            || panic!("must not read MenuBarAgent"),
            || Ok(()),
        );
        assert_eq!(agent_own.unwrap(), Some(StatusBar { items: vec!["host-1"], host_pid: None, unwrap_hosts: true, lost: false }));

        // Regular Dock app with no AXExtrasMenuBar skips both AXMenuBar and MenuBarAgent.
        let dock_none = discover_with::<&str>(
            || false,
            || Ok(OwnBar::Absent),
            || Some(true),
            || panic!("Dock app must skip AXMenuBar"),
            || panic!("Dock app must skip MenuBarAgent"),
            || panic!("Dock app must skip MenuBarAgent"),
            || Ok(()),
        );
        assert_eq!(dock_none.unwrap(), None);

        // Ordinary non-Dock accessory app with no status items skips MenuBarAgent so a MenuBarAgent stall never fails it.
        let accessory_none = discover_with::<&str>(
            || false,
            || Ok(OwnBar::Absent),
            || Some(false),
            || Ok(OwnBar::Absent),
            || false,
            || panic!("ordinary accessory app must not query MenuBarAgent"),
            || Ok(()),
        );
        assert_eq!(accessory_none.unwrap(), None);

        // Non-Dock app falls back to AXMenuBar before MenuBarAgent (macOS <= 26 Control Center).
        let legacy = discover_with(
            || false,
            || Ok(OwnBar::Absent),
            || Some(false),
            || Ok(OwnBar::Items(Scan { items: vec!["battery", "wifi"], timed_out: false, lost: false })),
            || panic!("must not query MenuBarAgent when AXMenuBar has extras"),
            || panic!("must not query MenuBarAgent when AXMenuBar has extras"),
            || Ok(()),
        );
        assert_eq!(legacy.unwrap(), Some(StatusBar { items: vec!["battery", "wifi"], host_pid: None, unwrap_hosts: false, lost: false }));

        // Known system agent with empty own bar and empty AXMenuBar falls back to MenuBarAgent (macOS 27+ Control Center).
        let hosted = discover_with(
            || false,
            || Ok(OwnBar::Items(vec![])),
            || Some(false),
            || Ok(OwnBar::Items(Scan { items: vec![], timed_out: false, lost: false })),
            || true,
            || Ok((Some(46644), Scan { items: vec!["host-battery"], timed_out: false, lost: false })),
            || Ok(()),
        );
        assert_eq!(hosted.unwrap(), Some(StatusBar { items: vec!["host-battery"], host_pid: Some(46644), unwrap_hosts: true, lost: false }));

        // Gone process stops cleanly without falling back to MenuBarAgent.
        let gone = discover_with::<&str>(
            || false,
            || Ok(OwnBar::Gone),
            || Some(false),
            || panic!("must not query AXMenuBar for gone app"),
            || panic!("must not query MenuBarAgent for gone app"),
            || panic!("must not query MenuBarAgent for gone app"),
            || Ok(()),
        );
        assert_eq!(gone.unwrap(), None);

        // Stall in MenuBarAgent with zero items found reports retryable APP_UNRESPONSIVE naming MenuBarAgent.
        let stalled = discover_with::<&str>(
            || false,
            || Ok(OwnBar::Absent),
            || Some(false),
            || Ok(OwnBar::Absent),
            || true,
            || Ok((None, Scan { items: vec![], timed_out: false, lost: true })),
            || Ok(()),
        )
        .expect_err("stall with no items must fail retryably");
        assert_eq!(stalled.code, codes::APP_UNRESPONSIVE);
        assert!(stalled.message.contains("MenuBarAgent"));

        // Expired deadline before fallback discovery reports TIMEOUT (not retryable APP_UNRESPONSIVE).
        let timed_out = discover_with::<&str>(
            || true,
            || Ok(OwnBar::Absent),
            || Some(false),
            || panic!("must not query AXMenuBar past deadline"),
            || panic!("must not query MenuBarAgent past deadline"),
            || panic!("must not query MenuBarAgent past deadline"),
            || Ok(()),
        )
        .expect_err("expired deadline must stop before fallbacks");
        assert_eq!(timed_out.code, codes::TIMEOUT);

        // Partial fallback scan that hits its deadline reports TIMEOUT immediately so snapshot does not start Walk::begin.
        let partial_timeout = discover_with(
            || false,
            || Ok(OwnBar::Absent),
            || Some(false),
            || Ok(OwnBar::Items(Scan { items: vec!["battery"], timed_out: true, lost: false })),
            || panic!("must not query MenuBarAgent after AXMenuBar timeout"),
            || panic!("must not query MenuBarAgent after AXMenuBar timeout"),
            || Ok(()),
        )
        .expect_err("timed-out AXMenuBar scan must report TIMEOUT");
        assert_eq!(partial_timeout.code, codes::TIMEOUT);

        let hosted_timeout = discover_with(
            || false,
            || Ok(OwnBar::Absent),
            || Some(false),
            || Ok(OwnBar::Absent),
            || true,
            || Ok((Some(46644), Scan { items: vec!["host-battery"], timed_out: true, lost: false })),
            || Ok(()),
        )
        .expect_err("timed-out MenuBarAgent scan must report TIMEOUT");
        assert_eq!(hosted_timeout.code, codes::TIMEOUT);
    }

    #[test]
    fn reads_live_control_center_status_items_and_ignores_finder_menus() {
        if !ax::trusted() || crate::system::screen_locked() != Some(false) {
            return;
        }
        if let Some(&pid) = launch::running_copies("com.apple.controlcenter").first() {
            let shot =
                super::snapshot(Request { pid, max_depth: 10, interactive: false, offscreen_items: false, deadline: Instant::now() + Duration::from_secs(5) })
                    .expect("Control Center status items read should succeed")
                    .expect("Control Center should expose status items");
            let value = serde_json::to_value(&shot).expect("snapshot serializes");
            assert_eq!(value["tree"]["role"], "application");
            let menubar = &value["tree"]["children"][0];
            assert_eq!(menubar["role"], "menubar");
            let items = menubar["children"].as_array().expect("menubar children");
            assert!(items.iter().any(|child| child["role"] == "menuitem"), "Control Center menubar should contain menuitem nodes");

            // An already-expired deadline returns an incomplete timed-out snapshot instead of failing with TIMEOUT.
            let expired = super::snapshot(Request { pid, max_depth: 10, interactive: false, offscreen_items: false, deadline: Instant::now() })
                .expect("expired deadline should return a partial timed-out snapshot")
                .expect("timed-out Control Center read should return a snapshot");
            let expired_value = serde_json::to_value(&expired).expect("timed-out snapshot serializes");
            assert_eq!(expired_value["complete"], false);
            assert_eq!(expired_value["timed_out"], true);
        }
        if let Some(&pid) = launch::running_copies("com.apple.finder").first() {
            let shot =
                super::snapshot(Request { pid, max_depth: 10, interactive: false, offscreen_items: false, deadline: Instant::now() + Duration::from_secs(5) })
                    .expect("Finder status items read should succeed");
            assert!(shot.is_none(), "Finder's regular application menu bar must not be misclassified as status items");
        }
    }
}
