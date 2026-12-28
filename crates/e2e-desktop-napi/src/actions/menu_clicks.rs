//! What a click does to the menus on screen, and the waits for it: a menu a press opened, a pick from a status
//! item's menu, and the status item's own toggle.

use super::{MENU_SHOW_WAIT, go, perform, select, unread, until};
use crate::ax::Element;
use crate::failure::{Failure, Outcome, codes};
use crate::status_items;
use crate::windows;
use std::time::{Duration, Instant};

/// How long a press on a menu button waits for a menu before trying `AXShowMenu` as a fallback.
pub(super) const MENU_FALLBACK_WAIT: Duration = Duration::from_millis(500);

/// Whether a menu opened by the action is visible now, either as a menu-layer window of `pid` or as an `AXMenu` child
/// of `element` (which covers XPC open/save panel menus owned by another process).
pub(super) fn is_shown(pid: i32, element: Option<&Element>, before: usize) -> bool {
    windows::open_menus(pid) > before || element.is_some_and(|button| select::current_menu(button).ok().flatten().is_some())
}

/// Waits a moment for a menu an action opened to show, so the next read finds it; returns whether one showed.
pub(super) fn shown_within(pid: i32, element: Option<&Element>, before: usize, wait: Duration, deadline: Instant) -> bool {
    until(deadline.min(Instant::now() + wait), || is_shown(pid, element, before))
}

/// Waits a moment for a menu an action opened to show, so the next read finds it; an action that opens none waits it out and is still done.
pub(super) fn shown(pid: i32, element: Option<&Element>, before: usize, deadline: Instant) -> bool {
    shown_within(pid, element, before, MENU_SHOW_WAIT, deadline)
}

/// Waits a moment for what a press on an item of a status menu does to the menus on screen, `before` of them: a pick
/// closes every one, a moment after it lands, and an item with a submenu shows it. What comes next (a read, a press
/// that opens the menu again) then does not find a menu still closing, or a submenu not shown yet. An item that
/// changes neither waits it out and is still done.
pub(super) fn settled(pid: i32, before: usize, deadline: Instant) {
    until(deadline.min(Instant::now() + MENU_SHOW_WAIT), || {
        let open = windows::open_menus(pid);
        open == 0 || open > before
    });
}

/// A click on a status item, as the pointer's: it opens the item's menu, and closes the menu when it is open. A press
/// sent to an item whose menu is open leaves the menu on screen, so that menu is closed in its place, as a pop-up's is. An item with
/// no menu (one that shows a popover, or acts by itself) takes the press and nothing is waited for.
pub(super) fn click_status_item(item: &Element, pid: i32, deadline: Instant) -> Outcome<()> {
    let Some(menu) = status_items::menu(item).map_err(|error| unread(error, "click"))? else {
        return perform(item, "AXPress", "click");
    };
    if !status_items::showing(&menu).map_err(|error| unread(error, "click"))? {
        perform(item, "AXPress", "click")?;
        until(deadline.min(Instant::now() + MENU_SHOW_WAIT), || matches!(status_items::showing(&menu), Ok(true)));
        return Ok(());
    }
    // The reads above wait on the app: an action that ran out of time or was cancelled meanwhile sends nothing.
    go("click")?;
    let menu_pid = menu.pid().unwrap_or(pid);
    if select::close_menu(menu_pid, &menu) {
        return Ok(());
    }
    Err(Failure::unconfirmed(codes::ACTION_FAILED, "the status item's menu stayed open"))
}
