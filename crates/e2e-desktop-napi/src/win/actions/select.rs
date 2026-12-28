//! Choosing an option: a list's or a tab view's item through `SelectionItem`, and a Win32 combo box through its own
//! messages, which select without opening it.

use super::*;

/// Chooses the option named `option` of a list or a combo box: its item's `SelectionItem`, with the combo box opened
/// first when its items are listed only while it is open, and closed again after.
pub(super) fn select(element: &Element, option: &str, guard: &Guard) -> Outcome<()> {
    require_enabled(element, "select")?;
    if let Some(combo) = element.native_window().filter(|hwnd| win32_combo(*hwnd)) {
        return select_in_combo(element, combo, option, guard);
    }
    let expand = pattern::<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId);
    let mut opened = false;
    let (mut item, mut available) = find_option(element, option)?;
    if item.is_none()
        && let Some(expand) = &expand
        && unsafe { expand.CurrentExpandCollapseState() }.is_ok_and(|state| state == ExpandCollapseState_Collapsed)
    {
        guard.go("select")?;
        unsafe { expand.Expand() }.map_err(|error| uia::refused(&error, "select"))?;
        opened = true;
    }
    // Once the control was opened, the app has had its input, which closing it does not take back.
    let close = |failure: Failure| {
        if !opened {
            return failure;
        }
        if let Some(expand) = &expand {
            let _ = unsafe { expand.Collapse() };
        }
        failure.delivered()
    };
    if opened {
        until(guard.deadline, || find_option(element, option).is_ok_and(|(found, _)| found.is_some()));
        let (found, listed) = find_option(element, option).map_err(close)?;
        item = found;
        available = listed;
    }
    let Some(item) = item else {
        return Err(close(Failure::refused(codes::ELEMENT_NOT_FOUND, crate::failure::missing_option_message("the control", option, &available))));
    };
    let Some(pick) = pattern::<IUIAutomationSelectionItemPattern>(&item, UIA_SelectionItemPatternId) else {
        return Err(close(Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("the option \"{option}\" cannot be selected"))));
    };
    guard.go("select").map_err(close)?;
    let outcome = choose(&item, &pick).map_err(|error| uia::failed(&error, "select"));
    if outcome.is_ok() {
        notify_selection(Some(element));
    }
    if opened && let Some(expand) = &expand {
        let _ = unsafe { expand.Collapse() };
    }
    outcome.map_err(|failure| if opened { failure.delivered() } else { failure })
}

/// Whether a window is a Win32 combo box that keeps its options' text, which its own messages find and choose: one
/// drawn by its app with no text of its own (`CBS_OWNERDRAW*` without `CBS_HASSTRINGS`) is chosen through UI Automation.
fn win32_combo(hwnd: HWND) -> bool {
    const CBS_OWNERDRAW: u32 = 0x0030;
    const CBS_HASSTRINGS: u32 = 0x0200;
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 };
    window_list::class_name(hwnd).to_ascii_lowercase().contains("combobox") && (style & CBS_OWNERDRAW == 0 || style & CBS_HASSTRINGS != 0)
}

/// The text a Win32 combo box shows for its selection, read with `WM_GETTEXT`, whose buffer size Windows holds the copy
/// to: an option's own text (`CB_GETLBTEXT`) is copied whole into a buffer of a size it is never told. `None` when the
/// combo box did not answer, or claims more text than any option holds.
fn shown_text(combo: HWND) -> Option<String> {
    const MAX_TEXT_UNITS: usize = 1 << 20;
    let length = usize::try_from(ask(combo, WM_GETTEXTLENGTH, 0, 0)?).ok().filter(|length| *length <= MAX_TEXT_UNITS)?;
    let mut buffer = vec![0u16; length + 1];
    let read = usize::try_from(ask(combo, WM_GETTEXT, buffer.len(), buffer.as_mut_ptr() as isize)?).ok()?;
    Some(String::from_utf16_lossy(&buffer[..read.min(length)]))
}

/// Whether a Win32 combo box is a non-editable drop-down list (`CBS_DROPDOWNLIST`, no edit control or undo buffer).
fn win32_dropdown_list(hwnd: HWND) -> bool {
    const CBS_DROPDOWNLIST: u32 = 0x0003;
    (unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 } & CBS_DROPDOWNLIST) == CBS_DROPDOWNLIST
}

/// Restores a Win32 combo box's selection index and displayed text after silent `CB_SETCURSEL` writes, returning
/// whether both the selection index and text were verified to match what they were before.
/// `CB_SETCURSEL` tells no one, so the selection it had goes back unheard; an editable combo box may show text no
/// option holds, which only `WM_SETTEXT` puts back.
fn restore_combo(combo: HWND, selected: isize, original: &str) -> bool {
    const CB_GETCURSEL: u32 = 0x0147;
    const CB_SETCURSEL: u32 = 0x014E;
    let _ = ask(combo, CB_SETCURSEL, selected as usize, 0);
    if shown_text(combo).as_deref() != Some(original) {
        let wide: Vec<u16> = original.encode_utf16().chain(std::iter::once(0)).collect();
        let _ = ask(combo, WM_SETTEXT, 0, wide.as_ptr() as isize);
    }
    ask(combo, CB_GETCURSEL, 0, 0) == Some(selected) && shown_text(combo).as_deref() == Some(original)
}

/// Available option labels of a Win32 combo box for missing-option errors: reads UI Automation descendants when
/// present; for a non-editable `CBS_DROPDOWNLIST` with no UIA descendants while closed, probes each item silently via
/// `CB_SETCURSEL` + `WM_GETTEXT` (never `CB_GETLBTEXT`, which takes no buffer size) and verifies restoration. Editable
/// combo boxes without UIA descendants omit the list rather than rewriting their edit control and clearing undo history.
/// Never sends restoration writes after cancellation; fails as delivered when prior probe writes cannot be restored.
fn combo_options(element: &Element, combo: HWND, option: &str, count: usize, guard: &Guard) -> Outcome<Vec<String>> {
    const CB_GETCURSEL: u32 = 0x0147;
    const CB_SETCURSEL: u32 = 0x014E;
    if let Ok((_, listed)) = find_option(element, option)
        && !listed.is_empty()
    {
        return Ok(listed);
    }
    if count == 0 || !win32_dropdown_list(combo) {
        return Ok(Vec::new());
    }
    guard.go("select")?;
    let Some(selected) = ask(combo, CB_GETCURSEL, 0, 0) else { return Ok(Vec::new()) };
    let Some(original) = shown_text(combo) else { return Ok(Vec::new()) };
    guard.live("select")?;
    let mut available = Vec::with_capacity(count.min(64));
    for index in 0..count {
        if index > 0
            && let Err(failure) = guard.go("select")
        {
            if guard.run.cancelled() {
                return Err(failure.delivered());
            }
            let restored = restore_combo(combo, selected, &original);
            return Err(if restored { failure } else { failure.delivered() });
        }
        if ask(combo, CB_SETCURSEL, index, 0) == Some(index as isize)
            && let Some(text) = shown_text(combo)
        {
            available.push(text);
        }
    }
    if guard.run.cancelled() {
        return Err(Failure::unconfirmed(codes::TIMEOUT, "select: the action was cancelled before the original selection could be restored"));
    }
    if !restore_combo(combo, selected, &original) {
        return Err(Failure::unconfirmed(
            codes::ACTION_FAILED,
            format!("{} (the original selection could not be restored)", crate::failure::missing_option_message("the control", option, &available)),
        ));
    }
    Ok(available)
}

/// Chooses an option of a Win32 combo box as the user does from its drop-down list, without opening it. The combo box
/// finds the options whose text is `option` (its own search ignores case), and each is selected in turn
/// (`CB_SETCURSEL`, which tells no one) until the combo box shows exactly `option`; with none, or once the run stops,
/// the selection and the text it had are put back. The parent is then told, as the combo box tells it after a pick (`CBN_SELENDOK`, then `CBN_SELCHANGE`),
/// which is what the app acts on. A list that shows its options only while open offers UI Automation no item to
/// select, and its Value pattern picks the first option that starts with the text, so neither is used.
fn select_in_combo(element: &Element, combo: HWND, option: &str, guard: &Guard) -> Outcome<()> {
    const CB_GETCOUNT: u32 = 0x0146;
    const CB_GETCURSEL: u32 = 0x0147;
    const CB_SETCURSEL: u32 = 0x014E;
    const CB_FINDSTRINGEXACT: u32 = 0x0158;
    const CBN_SELCHANGE: usize = 1;
    const CBN_SELENDOK: usize = 9;
    let unanswered =
        || Failure::refused(codes::APP_UNRESPONSIVE, "select: the combo box did not answer").with_details(serde_json::json!({ "retryable": true }));
    let wanted = option.trim();
    let text = super::super::text_arg(wanted, "select")?;
    let count = ask(combo, CB_GETCOUNT, 0, 0).ok_or_else(unanswered)?.max(0) as usize;
    let missing = || -> Failure {
        match combo_options(element, combo, option, count, guard) {
            Ok(available) => Failure::refused(codes::ELEMENT_NOT_FOUND, crate::failure::missing_option_message("the control", option, &available)),
            Err(failure) => failure,
        }
    };
    // Each search starts after the last match and wraps to the top, so it ends once it comes back to the first.
    let mut matches = Vec::new();
    let mut after = usize::MAX;
    for _ in 0..count {
        let found = ask(combo, CB_FINDSTRINGEXACT, after, text.as_ptr() as isize).ok_or_else(unanswered)?;
        if found < 0 || matches.first() == Some(&(found as usize)) {
            break;
        }
        matches.push(found as usize);
        after = found as usize;
    }
    if matches.is_empty() {
        return Err(missing());
    }
    let selected = ask(combo, CB_GETCURSEL, 0, 0).ok_or_else(unanswered)?;
    let original = shown_text(combo).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "select: the combo box's text could not be read"))?;
    if usize::try_from(selected).is_ok_and(|selected| matches.contains(&selected)) && original.trim() == wanted {
        return Ok(());
    }
    let mut chosen = None;
    // What is put back is read after the wait for the window, as the app may have moved the selection while this waited,
    // and nothing is put back before this action has written one.
    let mut saved: Option<(isize, String)> = None;
    for index in matches {
        if let Err(failure) = guard.go("select") {
            if saved.is_some() && guard.run.cancelled() {
                return Err(failure.delivered());
            }
            let restored = saved.as_ref().is_none_or(|(selected, original)| restore_combo(combo, *selected, original));
            return Err(if restored { failure } else { failure.delivered() });
        }
        if saved.is_none() {
            let selected = ask(combo, CB_GETCURSEL, 0, 0).ok_or_else(unanswered)?;
            let original = shown_text(combo).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "select: the combo box's text could not be read"))?;
            saved = Some((selected, original));
            guard.live("select")?;
        }
        if ask(combo, CB_SETCURSEL, index, 0) == Some(index as isize) && shown_text(combo).as_deref().map(str::trim) == Some(wanted) {
            chosen = Some(index);
            break;
        }
    }
    let Some(index) = chosen else {
        // Only a different case matched.
        if let Some((selected, original)) = &saved {
            if guard.run.cancelled() {
                return Err(Failure::unconfirmed(codes::TIMEOUT, "select: the action was cancelled before the original selection could be restored"));
            }
            if !restore_combo(combo, *selected, original) {
                return Err(Failure::unconfirmed(
                    codes::ACTION_FAILED,
                    format!("the control has no option \"{option}\" (the original selection could not be restored)"),
                ));
            }
        }
        return Err(missing());
    };
    if let Err(failure) = guard.go("select") {
        if saved.is_some() && guard.run.cancelled() {
            return Err(failure.delivered());
        }
        let restored = saved.as_ref().is_none_or(|(selected, original)| restore_combo(combo, *selected, original));
        return Err(if restored { failure } else { failure.delivered() });
    }
    // The app acts on the pick in its handlers, which may open a dialog or stop answering: a notification it did not
    // answer in time was taken, and the pick stands only if the app still answers messages.
    if let Ok(owner) = unsafe { GetParent(combo) } {
        let id = unsafe { GetDlgCtrlID(combo) } as usize & 0xFFFF;
        let unanswered = [CBN_SELENDOK, CBN_SELCHANGE].into_iter().filter(|code| ask(owner, WM_COMMAND, (code << 16) | id, combo.0 as isize).is_none()).count();
        if unanswered > 0 {
            settled(owner, guard.deadline, "select", "the change of selection")?;
        }
    }
    if ask(combo, CB_GETCURSEL, 0, 0) == Some(index as isize) {
        Ok(())
    } else {
        Err(Failure::unconfirmed(codes::ACTION_FAILED, format!("select: the combo box shows another option than \"{option}\"")))
    }
}

/// The element that holds another in the control view.
pub(super) fn parent(element: &Element) -> Option<Element> {
    let automation = uia::automation().ok()?;
    let walker = unsafe { automation.ControlViewWalker() }.ok()?;
    unsafe { walker.GetParentElement(element.raw()) }.ok().map(Element::new)
}

/// Tells the app a Win32 list box's selection changed, as the list box does when the user picks an item: UI Automation
/// selects an item with `LB_SETCURSEL`, which notifies no one, so an app that acts on the change (Windows Forms'
/// `SelectedIndexChanged`) would never hear of it. Sent only for a list box that notifies its parent (`LBS_NOTIFY`).
pub(super) fn notify_selection(list: Option<&Element>) {
    const LBS_NOTIFY: u32 = 0x0001;
    const LBN_SELCHANGE: usize = 1;
    let Some(hwnd) = list.and_then(Element::native_window) else { return };
    let class = window_list::class_name(hwnd).to_ascii_lowercase();
    if !class.contains("listbox") || unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 } & LBS_NOTIFY == 0 {
        return;
    }
    let Ok(owner) = (unsafe { GetParent(hwnd) }) else { return };
    let id = unsafe { GetDlgCtrlID(hwnd) } as usize & 0xFFFF;
    ask(owner, WM_COMMAND, (LBN_SELCHANGE << 16) | id, hwnd.0 as isize);
}

/// The item of a list or a combo box whose name is `option`, among the element's descendants, along with every
/// selectable descendant's name for missing-option diagnostics.
fn find_option(element: &Element, option: &str) -> Outcome<(Option<Element>, Vec<String>)> {
    let automation = uia::automation()?;
    let condition = unsafe { automation.ControlViewCondition() }.map_err(|error| uia::refused(&error, "select"))?;
    let items = unsafe { element.raw().FindAll(TreeScope_Descendants, &condition) }.map_err(|error| uia::refused(&error, "select"))?;
    let length = unsafe { items.Length() }.unwrap_or(0);
    let mut available = Vec::new();
    for index in 0..length {
        let Ok(item) = (unsafe { items.GetElement(index) }) else { continue };
        let named = uia::current(&item, UIA_NamePropertyId).ok().and_then(|name| name.text().map(str::to_owned));
        let selectable = uia::current(&item, UIA_IsSelectionItemPatternAvailablePropertyId).ok().and_then(|value| value.boolean()).unwrap_or(false);
        if selectable {
            if let Some(name) = &named {
                available.push(name.clone());
            }
            if named.as_deref().map(str::trim) == Some(option.trim()) {
                return Ok((Some(Element::new(item)), available));
            }
        }
    }
    Ok((None, available))
}
