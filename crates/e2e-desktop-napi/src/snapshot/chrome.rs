//! The window's own chrome: the title-bar buttons it names, the band they sit in, and the controls macOS puts there.

use super::Rect;
use crate::ax::Element;

/// The title-bar buttons a window names as its own; `None` when it names none, so the walk falls back to their subrole.
pub(super) fn window_chrome(window: &Element) -> Option<Vec<Element>> {
    let buttons: Vec<Element> =
        ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"].iter().filter_map(|name| window.element(name)).collect();
    (!buttons.is_empty()).then_some(buttons)
}

/// The band of the screen the title-bar buttons sit in, from the top of the highest to the bottom of the lowest.
pub(super) fn title_bar_band(buttons: &[Element]) -> Option<(f64, f64)> {
    let frames: Vec<_> = buttons.iter().filter_map(Element::frame).collect();
    let top = frames.iter().map(|(_, y, _, _)| *y).reduce(f64::min)?;
    let bottom = frames.iter().map(|(_, y, _, height)| y + height).reduce(f64::max)?;
    Some((top, bottom))
}

/// Whether a direct child of the window is a control macOS put in its title bar, beside the close button: a menu button
/// whose middle lies in the band the title-bar buttons sit in, under one of the windows macOS draws there (`drawn`).
/// macOS 27 adds a "Window sharing" one while the window is recorded or shared, drawn as a small window of the app's
/// own; its title is localized and it carries no identifier. A menu button of the app's own has no window of its own,
/// so it stays wherever it sits.
/// `drawn` is asked only for a menu button in the band.
pub(super) fn system_title_bar_control(
    direct_child: bool,
    ax_role: &str,
    bounds: Option<Rect>,
    band: Option<(f64, f64)>,
    drawn: impl FnOnce() -> Vec<Rect>,
) -> bool {
    let (Some(bounds), Some((top, bottom))) = (bounds, band) else { return false };
    let (center_x, middle) = (bounds.x + bounds.width / 2.0, bounds.y + bounds.height / 2.0);
    if !direct_child || ax_role != "AXMenuButton" || middle < top || middle > bottom {
        return false;
    }
    drawn().iter().any(|window| center_x >= window.x && center_x <= window.x + window.width && middle >= window.y && middle <= window.y + window.height)
}

#[cfg(test)]
mod tests {
    use super::{Rect, system_title_bar_control};

    #[test]
    fn reads_a_menu_button_in_the_title_bar_band_as_chrome_only_under_a_window_drawn_over_it() {
        let at = Some(Rect { x: 0.0, y: 3.0, width: 10.0, height: 16.0 });
        let drawn = [Rect { x: 0.0, y: 0.0, width: 12.0, height: 20.0 }];
        assert!(system_title_bar_control(true, "AXMenuButton", at, Some((5.0, 17.0)), || drawn.to_vec()));
        // An app's own menu button has no window drawn over it, and one drawn elsewhere says nothing about it.
        assert!(!system_title_bar_control(true, "AXMenuButton", at, Some((5.0, 17.0)), Vec::new));
        assert!(!system_title_bar_control(true, "AXMenuButton", at, Some((5.0, 17.0)), || vec![Rect { x: 600.0, y: 1.0, width: 34.0, height: 20.0 }]));
        // A menu button deeper in the window, in a unified toolbar, is the app's own even with a window drawn over it.
        assert!(!system_title_bar_control(false, "AXMenuButton", at, Some((5.0, 17.0)), || unreachable!()));
        // Only a menu button in the band asks for the window list.
        assert!(!system_title_bar_control(true, "AXButton", at, Some((5.0, 17.0)), || unreachable!()));
        assert!(!system_title_bar_control(true, "AXMenuButton", at, None, || unreachable!()));
        assert!(!system_title_bar_control(true, "AXMenuButton", at, Some((40.0, 60.0)), || unreachable!()));
    }
}
