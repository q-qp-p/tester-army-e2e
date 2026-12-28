//! Keyboard and pointer input. A key or text either goes to one window as
//! messages posted to its thread's queue, which the app handles as typed
//! while it stays in the background, or, with physical input, through
//! `SendInput` like a real keyboard. Pointer events are always physical: a
//! click carries only a point on screen.

use crate::failure::{Failure, Outcome, codes};
use crate::mouse::MouseButton;
use crate::runs::TypingRun;
use std::thread::sleep;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetDoubleClickTime, GetKeyState, GetKeyboardLayout, HKL, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_CHAR, MAPVK_VK_TO_VSC, MOUSE_EVENT_FLAGS, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEINPUT, MapVirtualKeyExW, MapVirtualKeyW, SendInput, VIRTUAL_KEY,
    VK_ADD, VK_BACK, VK_CAPITAL, VK_CONTROL, VK_DELETE, VK_DIVIDE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_HOME, VK_INSERT, VK_LEFT, VK_LWIN, VK_MENU,
    VK_MULTIPLY, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_SUBTRACT, VK_TAB, VK_UP, VkKeyScanExW,
};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetWindowThreadProcessId, PostMessageW, SetCursorPos, WM_CHAR, WM_KEYDOWN, WM_KEYUP};

/// A modifier of a combo.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Modifier {
    Control,
    Shift,
    Alt,
    Windows,
}

impl Modifier {
    fn key(self) -> VIRTUAL_KEY {
        match self {
            Modifier::Control => VK_CONTROL,
            Modifier::Shift => VK_SHIFT,
            Modifier::Alt => VK_MENU,
            Modifier::Windows => VK_LWIN,
        }
    }
}

/// A parsed combo: its modifiers and one key.
#[derive(Debug)]
pub struct Combo {
    pub modifiers: Vec<Modifier>,
    pub key: VIRTUAL_KEY,
    /// The character a key alone types. A posted key holds no Shift, so a capital letter is posted as its character
    /// (`WM_CHAR`); any other key is posted as the key, which the app's keyboard layout and Caps Lock turn into a
    /// character, as they do for a key typed on it.
    pub character: Option<char>,
}

impl Combo {
    /// Whether the combo holds a modifier the app reads from the keyboard's state, which a posted message cannot set: any
    /// but the Shift of a capital letter, which goes as the capital itself.
    pub fn held(&self) -> bool {
        let capital = self.character.is_some_and(|character| character.is_ascii_uppercase());
        self.modifiers.iter().any(|modifier| *modifier != Modifier::Shift || !capital)
    }
}

fn named_key(name: &str) -> Option<VIRTUAL_KEY> {
    Some(match name {
        "return" | "enter" => VK_RETURN,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "backspace" | "delete" => VK_BACK,
        "escape" | "esc" => VK_ESCAPE,
        "forwarddelete" => VK_DELETE,
        "insert" => VK_INSERT,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "down" => VK_DOWN,
        "up" => VK_UP,
        _ => {
            let number: u16 = name.strip_prefix('f')?.parse().ok()?;
            if !(1..=12).contains(&number) {
                return None;
            }
            VIRTUAL_KEY(VK_F1.0 + number - 1)
        }
    })
}

/// The keys Windows marks as extended: the navigation block, the arrows, and numpad divide, which share scan codes with
/// the keypad or main block.
fn extended(key: VIRTUAL_KEY) -> bool {
    matches!(key, VK_INSERT | VK_DELETE | VK_HOME | VK_END | VK_PRIOR | VK_NEXT | VK_LEFT | VK_RIGHT | VK_UP | VK_DOWN | VK_LWIN | VK_DIVIDE)
}

/// The key that types `character` on the keyboard layout of this thread, and whether it needs Shift.
fn layout_key(character: char) -> Option<(VIRTUAL_KEY, bool)> {
    let mut units = [0u16; 2];
    if character.encode_utf16(&mut units).len() != 1 {
        return None;
    }
    let scanned = unsafe { VkKeyScanExW(units[0], GetKeyboardLayout(0)) };
    if scanned == -1 {
        return None;
    }
    let shift_state = (scanned as u16 >> 8) & 0xFF;
    // A key that needs Control or AltGr is no key of its own.
    if shift_state & !1 != 0 {
        return None;
    }
    Some((VIRTUAL_KEY(scanned as u16 & 0xFF), shift_state & 1 != 0))
}

/// Checks that a key combo can be pressed on this keyboard layout, and sends nothing.
pub fn check_combo(combo: &str) -> Outcome<()> {
    parse_combo(combo).map(|_| ())
}

/// Parses `ctrl+shift+a`: modifiers, then one key. A capital letter adds Shift, so it types a capital, but not under
/// Control, Alt, or Windows, where it is its key alone, as on the web: `ctrl+A` is Control-A.
pub fn parse_combo(combo: &str) -> Outcome<Combo> {
    let parts: Vec<&str> = combo.split('+').collect();
    let Some((last, names)) = parts.split_last() else {
        return Err(Failure::refused(codes::INVALID_ARGS, "an empty key combo"));
    };
    let mut modifiers = Vec::new();
    for name in names {
        let modifier = match name.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => Modifier::Control,
            "shift" => Modifier::Shift,
            "alt" | "option" => Modifier::Alt,
            "win" | "cmd" | "command" | "meta" => Modifier::Windows,
            other => return Err(Failure::refused(codes::INVALID_ARGS, format!("\"{other}\" is not a modifier"))),
        };
        if !modifiers.contains(&modifier) {
            modifiers.push(modifier);
        }
    }
    let shortcut = modifiers.iter().any(|modifier| *modifier != Modifier::Shift);
    let mut characters = last.chars();
    let (key, character) = match (characters.next(), characters.next()) {
        (Some(character), None) => {
            if character.is_ascii_uppercase() && !shortcut && !modifiers.contains(&Modifier::Shift) {
                modifiers.push(Modifier::Shift);
            }
            let lower = character.to_ascii_lowercase();
            let key = if lower.is_ascii_alphanumeric() {
                VIRTUAL_KEY(lower.to_ascii_uppercase() as u16)
            } else {
                let (key, needs_shift) = layout_key(lower)
                    .ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("\"{character}\" has no key of its own on this keyboard layout")))?;
                if needs_shift && !modifiers.contains(&Modifier::Shift) {
                    modifiers.push(Modifier::Shift);
                }
                key
            };
            let typed = if shortcut {
                None
            } else if modifiers.contains(&Modifier::Shift) {
                shifted(lower)
            } else {
                Some(lower)
            };
            (key, typed)
        }
        _ => {
            let name = last.to_ascii_lowercase();
            let key = named_key(&name).ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("\"{last}\" is not a key")))?;
            (key, None)
        }
    };
    let combo = Combo { modifiers, key, character };
    refuse_session_shortcut(&combo)?;
    Ok(combo)
}

/// What a key types with Shift held, on the US layout; `None` for one the layout must work out.
fn shifted(character: char) -> Option<char> {
    if character.is_ascii_lowercase() {
        return Some(character.to_ascii_uppercase());
    }
    None
}

/// Refuses a shortcut that closes the app's window, locks the session, opens the security screen or the Task Manager,
/// or switches to another app or the desktop: none of them acts on the app under test. Every combo with the Windows
/// key is one of Windows' own (show the desktop, Run, minimize every window), so all are refused. The engine ends the
/// app itself, with `closeApp`.
fn refuse_session_shortcut(combo: &Combo) -> Outcome<()> {
    let has = |modifier| combo.modifiers.contains(&modifier);
    if has(Modifier::Windows) {
        return Err(Failure::refused(codes::POLICY_DENIED, "a shortcut with the Windows key is Windows' own, not the app's"));
    }
    if (combo.key == VK_TAB || combo.key == VK_ESCAPE) && has(Modifier::Alt) {
        return Err(Failure::refused(codes::POLICY_DENIED, "Alt-Tab and Alt-Escape switch to another app"));
    }
    if combo.key == VK_ESCAPE && has(Modifier::Control) && has(Modifier::Shift) {
        return Err(Failure::refused(codes::POLICY_DENIED, "Control-Shift-Escape opens the Task Manager"));
    }
    if combo.key == VIRTUAL_KEY(VK_F1.0 + 3) && has(Modifier::Alt) {
        return Err(Failure::refused(codes::POLICY_DENIED, "Alt-F4 closes the app's window; end the app with closeApp"));
    }
    if combo.key == VK_DELETE && has(Modifier::Control) && has(Modifier::Alt) {
        return Err(Failure::refused(codes::POLICY_DENIED, "Control-Alt-Delete opens the security screen"));
    }
    Ok(())
}

fn scan_code(key: VIRTUAL_KEY) -> u16 {
    unsafe { MapVirtualKeyW(u32::from(key.0), MAPVK_VK_TO_VSC) as u16 }
}

fn scan_code_in(key: VIRTUAL_KEY, layout: HKL) -> u16 {
    unsafe { MapVirtualKeyExW(u32::from(key.0), MAPVK_VK_TO_VSC, Some(layout)) as u16 }
}

/// The `lParam` of a posted key message: one repeat, the key's scan code, whether it is extended, and for a release
/// the bits that say the key was down and goes up.
fn key_lparam(key: VIRTUAL_KEY, down: bool) -> LPARAM {
    key_lparam_with_scan(key, scan_code(key), down)
}

fn key_lparam_in(key: VIRTUAL_KEY, down: bool, layout: HKL) -> LPARAM {
    key_lparam_with_scan(key, scan_code_in(key, layout), down)
}

fn key_lparam_with_scan(key: VIRTUAL_KEY, scan: u16, down: bool) -> LPARAM {
    let mut bits = 1u32 | (u32::from(scan) << 16);
    if extended(key) {
        bits |= 1 << 24;
    }
    if !down {
        bits |= (1 << 30) | (1 << 31);
    }
    LPARAM(bits as i32 as isize)
}

/// Resolves a character to an unshifted virtual key that can be posted as `WM_KEYDOWN`/`WM_KEYUP` without holding
/// modifiers, given the `VkKeyScanExW` result (`scanned`), whether that key is a dead key on the layout (`dead`), and
/// whether Caps Lock is toggled (`caps_lock`). Returns `None` when the character must go via `WM_CHAR`.
fn posted_key_for_scan(character: char, scanned: i16, dead: bool, caps_lock: bool) -> Option<VIRTUAL_KEY> {
    if character.is_control() {
        return None;
    }
    if scanned != -1 {
        let shift_state = (scanned as u16 >> 8) & 0xFF;
        if shift_state == 0 && !dead && !(caps_lock && character.is_alphabetic()) {
            return Some(VIRTUAL_KEY(scanned as u16 & 0xFF));
        }
    }
    // Arithmetic operators that need Shift on the main keyboard (such as '+' and '*' on US layouts) have dedicated
    // unshifted numpad virtual keys that `TranslateMessage` maps to the same character without Shift or NumLock.
    match character {
        '+' => Some(VK_ADD),
        '*' => Some(VK_MULTIPLY),
        '-' => Some(VK_SUBTRACT),
        '/' => Some(VK_DIVIDE),
        _ => None,
    }
}

/// The unshifted virtual key that produces `character` on `layout`, if one exists without needing modifiers or risking
/// dead-key composition or Caps Lock case inversion.
fn posted_char_key(character: char, layout: HKL) -> Option<VIRTUAL_KEY> {
    let mut units = [0u16; 2];
    let scanned = if character.encode_utf16(&mut units).len() == 1 { unsafe { VkKeyScanExW(units[0], layout) } } else { -1 };
    let dead = scanned != -1 && {
        let vk = scanned as u16 & 0xFF;
        (unsafe { MapVirtualKeyExW(u32::from(vk), MAPVK_VK_TO_CHAR, Some(layout)) } & 0x8000_0000) != 0
    };
    let caps_lock = (unsafe { GetKeyState(i32::from(VK_CAPITAL.0)) } & 1) != 0;
    posted_key_for_scan(character, scanned, dead, caps_lock)
}

/// Posts one character to a background window, returning `true` when it was sent via `WM_KEYDOWN`/`WM_KEYUP` and
/// `false` when it was sent directly via `WM_CHAR`. Characters representable as an unshifted key on the target
/// thread's layout go as `WM_KEYDOWN`/`WM_KEYUP`, so `WM_KEYDOWN`-only windows (such as Calculator) handle them while
/// standard Win32 message loops (`TranslateMessage`) synthesize one `WM_CHAR` for text fields without double-inserting.
/// Shifted, dead, Caps-Lock-affected, and non-layout characters go directly as `WM_CHAR`.
///
/// When `prev_was_keydown` is `true` and this character must go via `WM_CHAR`, waits briefly before posting so the
/// target thread's `TranslateMessage` can flush the previous key's synthesized `WM_CHAR` first and preserve character
/// order (for example `"aA"`).
fn post_char(hwnd: HWND, character: char, prev_was_keydown: bool, run: &TypingRun, deadline: Instant) -> Outcome<bool> {
    let layout = unsafe { GetKeyboardLayout(GetWindowThreadProcessId(hwnd, None)) };
    if let Some(key) = posted_char_key(character, layout) {
        post(hwnd, WM_KEYDOWN, usize::from(key.0), key_lparam_in(key, true, layout))?;
        // The press is already in the app's queue.
        post(hwnd, WM_KEYUP, usize::from(key.0), key_lparam_in(key, false, layout)).map_err(Failure::delivered)?;
        return Ok(true);
    }
    if prev_was_keydown {
        let wait = Duration::from_millis(15).min(deadline.saturating_duration_since(Instant::now()));
        if !wait.is_zero() {
            sleep(wait);
        }
        if run.cancelled() {
            return Err(Failure::refused(codes::TIMEOUT, "the typing was cancelled"));
        }
        if Instant::now() >= deadline {
            return Err(Failure::refused(codes::TIMEOUT, "the typing ran out of time"));
        }
    }
    let mut units = [0u16; 2];
    let units = character.encode_utf16(&mut units);
    // Once the first unit went, the character is under way: a failure of the second reached the app.
    units.iter().enumerate().try_for_each(|(index, unit)| {
        post(hwnd, WM_CHAR, usize::from(*unit), LPARAM(1)).map_err(|failure| if index > 0 { failure.delivered() } else { failure })
    })?;
    Ok(false)
}

fn post(hwnd: HWND, message: u32, wparam: usize, lparam: LPARAM) -> Outcome<()> {
    unsafe { PostMessageW(Some(hwnd), message, WPARAM(wparam), lparam) }
        .map_err(|error| Failure::refused(codes::ACTION_FAILED, format!("the key could not be sent: {}", error.message())))
}

/// Posts one key to a window: its press and release, which the app's message loop turns into the character it types.
/// A combo with a modifier cannot be posted; `press_physical` sends one.
pub fn post_key(hwnd: HWND, combo: &Combo) -> Outcome<()> {
    if let Some(character) = combo.character.filter(|character| character.is_ascii_uppercase()) {
        // The app reads Shift from the keyboard, which a posted key does not hold: the capital goes as the character.
        return post(hwnd, WM_CHAR, character as usize, key_lparam(combo.key, true));
    }
    post(hwnd, WM_KEYDOWN, usize::from(combo.key.0), key_lparam(combo.key, true))?;
    // The press is already in the app's queue.
    post(hwnd, WM_KEYUP, usize::from(combo.key.0), key_lparam(combo.key, false)).map_err(Failure::delivered)
}

fn keyboard(key: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: key, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

fn key_flags(key: VIRTUAL_KEY, up: bool) -> KEYBD_EVENT_FLAGS {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if extended(key) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    flags
}

fn send(inputs: &[INPUT]) -> Outcome<()> {
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent as usize == inputs.len() {
        return Ok(());
    }
    if sent == 0 {
        return Err(Failure::refused(
            codes::ACTION_FAILED,
            "Windows refused the input: another app with higher integrity, or the secure desktop, has the keyboard",
        ));
    }
    Err(Failure::unconfirmed(codes::ACTION_FAILED, "Windows took only part of the input"))
}

/// Presses and releases one combo through the real keyboard: its modifiers down, the key, its modifiers up, in one
/// call, so no key of the user's falls between them.
pub fn press_physical(combo: &Combo) -> Outcome<()> {
    let mut inputs = Vec::new();
    for modifier in &combo.modifiers {
        inputs.push(keyboard(modifier.key(), scan_code(modifier.key()), key_flags(modifier.key(), false)));
    }
    inputs.push(keyboard(combo.key, scan_code(combo.key), key_flags(combo.key, false)));
    inputs.push(keyboard(combo.key, scan_code(combo.key), key_flags(combo.key, true)));
    for modifier in combo.modifiers.iter().rev() {
        inputs.push(keyboard(modifier.key(), scan_code(modifier.key()), key_flags(modifier.key(), true)));
    }
    send(&inputs)
}

/// One key event's worth of text to type: one character, or Return or Tab.
#[derive(Debug, PartialEq)]
enum Piece {
    Char(char),
    Return,
    Tab,
}

/// Cuts text into key events, one per character as a keyboard sends them; a line break is Return (`\r\n` is one) and a
/// tab is Tab. A character outside the basic plane goes as its two UTF-16 units, as Windows sends it, in one piece, so
/// a cancel never falls between them.
fn pieces(text: &str) -> Vec<Piece> {
    let mut out = Vec::new();
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        match character {
            '\r' => {
                characters.next_if_eq(&'\n');
                out.push(Piece::Return);
            }
            '\n' => out.push(Piece::Return),
            '\t' => out.push(Piece::Tab),
            _ => out.push(Piece::Char(character)),
        }
    }
    out
}

/// Where typed text goes.
#[derive(Clone, Copy, Debug)]
pub enum Route {
    /// Posted to one window: the control that holds its thread's focus.
    Window(HWND),
    /// Through `SendInput`, as physical input.
    Physical,
}

/// A key that may move focus or open another window during `type_text`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FocusKey {
    Tab,
    Return,
}

/// Types text one key at a time. `still` is called before each key to confirm the target still takes input and return
/// the route for that key (for example, the window's current focused child HWND); a cancel stops it too, checked again
/// after `still`, which can wait on the app. After a `Tab` or `Return` with more keys to follow, `after_focus_key`
/// waits briefly for the app to process any focus or window change before the next key resolves its target. The
/// failure says whether any key went.
pub fn type_text(text: &str, run: &TypingRun, deadline: Instant, still: &dyn Fn() -> Outcome<Route>, after_focus_key: &dyn Fn(FocusKey)) -> Outcome<()> {
    let mut sent = false;
    let mut prev_was_keydown = false;
    let stop = |failure: Failure, sent: bool| if sent { failure.delivered() } else { failure };
    let going = || -> Outcome<()> {
        if run.cancelled() {
            return Err(Failure::refused(codes::TIMEOUT, "the typing was cancelled"));
        }
        if Instant::now() >= deadline {
            return Err(Failure::refused(codes::TIMEOUT, "the typing ran out of time"));
        }
        Ok(())
    };
    let mut iter = pieces(text).into_iter().peekable();
    while let Some(piece) = iter.next() {
        going().map_err(|failure| stop(failure, sent))?;
        let route = still().map_err(|failure| stop(failure, sent))?;
        going().map_err(|failure| stop(failure, sent))?;
        let focus_key = match piece {
            Piece::Return => Some(FocusKey::Return),
            Piece::Tab => Some(FocusKey::Tab),
            Piece::Char(_) => None,
        };
        let key = match piece {
            Piece::Return => Some(VK_RETURN),
            Piece::Tab => Some(VK_TAB),
            Piece::Char(_) => None,
        };
        let outcome = match (route, piece, key) {
            (Route::Window(hwnd), Piece::Char(character), _) => post_char(hwnd, character, prev_was_keydown, run, deadline),
            (Route::Window(hwnd), _, Some(key)) => post(hwnd, WM_KEYDOWN, usize::from(key.0), key_lparam(key, true))
                .and_then(|()| post(hwnd, WM_KEYUP, usize::from(key.0), key_lparam(key, false)).map_err(Failure::delivered))
                .map(|()| true),
            (Route::Physical, Piece::Char(character), _) => {
                let mut units = [0u16; 2];
                let events: Vec<INPUT> = character
                    .encode_utf16(&mut units)
                    .iter()
                    .flat_map(|unit| [keyboard(VIRTUAL_KEY(0), *unit, KEYEVENTF_UNICODE), keyboard(VIRTUAL_KEY(0), *unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)])
                    .collect();
                send(&events).map(|()| false)
            }
            (Route::Physical, _, Some(key)) => {
                send(&[keyboard(key, scan_code(key), key_flags(key, false)), keyboard(key, scan_code(key), key_flags(key, true))]).map(|()| false)
            }
            (_, _, None) => Ok(false),
        };
        prev_was_keydown = outcome.map_err(|failure| stop(failure, sent))?;
        sent = true;
        if let Some(focus_key) = focus_key
            && iter.peek().is_some()
        {
            after_focus_key(focus_key);
        } else {
            sleep(Duration::from_millis(2));
        }
    }
    Ok(())
}

fn mouse(flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

/// What a pointer action does at its point.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Pointer {
    Tap,
    DoubleTap,
    SecondaryTap,
    Hover,
}

impl Pointer {
    pub fn parse(kind: &str) -> Outcome<Self> {
        Ok(match kind {
            "tap" => Pointer::Tap,
            "doubleTap" => Pointer::DoubleTap,
            "secondaryTap" => Pointer::SecondaryTap,
            "hover" => Pointer::Hover,
            other => return Err(Failure::refused(codes::INVALID_ARGS, format!("no pointer action \"{other}\""))),
        })
    }
}

/// Moves the real pointer to a point on screen, in physical pixels.
pub fn move_to(x: f64, y: f64) -> Outcome<()> {
    unsafe { SetCursorPos(x.round() as i32, y.round() as i32) }
        .map_err(|error| Failure::refused(codes::ACTION_FAILED, format!("the pointer could not be moved: {}", error.message())))?;
    // A move event, so the app under the pointer hears it moved there. `SetCursorPos` already moved the host cursor,
    // so a SendInput failure after it counts as delivered rather than refused.
    send(&[mouse(MOUSEEVENTF_MOVE)]).map_err(Failure::delivered)
}

/// Fails, sending nothing, unless the real pointer is still at a point on screen, in physical pixels: a click goes
/// wherever the pointer is, and the user may have moved it.
pub fn cursor_at(x: f64, y: f64) -> Outcome<()> {
    let mut at = POINT::default();
    unsafe { GetCursorPos(&mut at) }.map_err(|error| Failure::refused(codes::ACTION_FAILED, format!("the pointer could not be read: {}", error.message())))?;
    if (at.x, at.y) == (x.round() as i32, y.round() as i32) {
        Ok(())
    } else {
        Err(Failure::refused(codes::ACTION_FAILED, "the pointer moved away from the point"))
    }
}

/// Clicks at the pointer's place: once, twice within the double-click time, or with the secondary button. A hover
/// clicks nothing. Each click goes only once `ready` passes: the window under the pointer, the pointer, or the run may
/// have changed since the last check. The second click of a double tap fails as delivered, since the first went.
pub fn click(kind: Pointer, ready: &dyn Fn() -> Outcome<()>) -> Outcome<()> {
    let (down, up) = if kind == Pointer::SecondaryTap { (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP) } else { (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP) };
    if kind == Pointer::Hover {
        return Ok(());
    }
    ready()?;
    send(&[mouse(down), mouse(up)])?;
    if kind == Pointer::DoubleTap {
        sleep(Duration::from_millis(u64::from(unsafe { GetDoubleClickTime() }).min(500) / 5));
        ready().map_err(Failure::delivered)?;
        send(&[mouse(down), mouse(up)]).map_err(Failure::delivered)?;
    }
    Ok(())
}

/// Win32 `MOUSEINPUT` down and up flags for `button`.
fn button_flags(button: MouseButton) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match button {
        MouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        MouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        MouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    }
}

/// Presses `button` down without releasing it.
pub fn button_down(button: MouseButton) -> Outcome<()> {
    let (down, _) = button_flags(button);
    send(&[mouse(down)])
}

/// Releases `button`.
pub fn button_up(button: MouseButton) -> Outcome<()> {
    let (_, up) = button_flags(button);
    send(&[mouse(up)])
}

#[cfg(test)]
mod tests {
    use super::{Modifier, Piece, Route, parse_combo, pieces, posted_key_for_scan, type_text};
    use crate::runs::TypingRun;
    use std::sync::{Arc, Mutex, Once, mpsc};
    use std::thread;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{VIRTUAL_KEY, VK_ADD, VK_DELETE, VK_DIVIDE, VK_F1, VK_MULTIPLY, VK_RETURN, VK_SUBTRACT};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GWLP_USERDATA, GetMessageW, GetWindowLongPtrW, HWND_MESSAGE, MSG, PostMessageW,
        PostQuitMessage, RegisterClassW, SetWindowLongPtrW, TranslateMessage, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_CHAR, WM_KEYDOWN, WNDCLASSW,
    };
    use windows::core::PCWSTR;

    #[derive(Default)]
    struct RecordedMessages {
        keydowns: Vec<u16>,
        chars: Vec<char>,
    }

    unsafe extern "system" fn test_wndproc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Arc<Mutex<RecordedMessages>>;
        if !ptr.is_null() {
            let recorded = unsafe { &*ptr };
            match message {
                WM_KEYDOWN => {
                    recorded.lock().expect("lock").keydowns.push(wparam.0 as u16);
                    return LRESULT(0);
                }
                WM_CHAR => {
                    if let Some(character) = char::from_u32(wparam.0 as u32) {
                        recorded.lock().expect("lock").chars.push(character);
                    }
                    return LRESULT(0);
                }
                WM_APP => {
                    // Two-stage quit sentinel so any WM_CHAR appended by TranslateMessage for earlier WM_KEYDOWN
                    // messages is dispatched before PostQuitMessage runs.
                    let _ = unsafe { PostMessageW(Some(hwnd), WM_APP + 1, WPARAM(0), LPARAM(0)) };
                    return LRESULT(0);
                }
                msg if msg == WM_APP + 1 => {
                    unsafe { PostQuitMessage(0) };
                    return LRESULT(0);
                }
                _ => {}
            }
        }
        unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
    }

    fn run_test_window(text: &str, translate: bool) -> RecordedMessages {
        static REGISTER: Once = Once::new();
        static CLASS_NAME: &[u16] = &[
            b'e' as u16,
            b'2' as u16,
            b'e' as u16,
            b'_' as u16,
            b't' as u16,
            b'e' as u16,
            b's' as u16,
            b't' as u16,
            b'_' as u16,
            b'k' as u16,
            b'e' as u16,
            b'y' as u16,
            0,
        ];
        REGISTER.call_once(|| {
            let class = WNDCLASSW {
                lpfnWndProc: Some(test_wndproc),
                hInstance: HINSTANCE::default(),
                lpszClassName: PCWSTR(CLASS_NAME.as_ptr()),
                ..Default::default()
            };
            let atom = unsafe { RegisterClassW(&class) };
            assert_ne!(atom, 0, "RegisterClassW failed");
        });

        let recorded = Arc::new(Mutex::new(RecordedMessages::default()));
        let recorded_thread = Arc::clone(&recorded);
        let (tx, rx) = mpsc::channel::<isize>();

        let handle = thread::spawn(move || {
            let hwnd = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(CLASS_NAME.as_ptr()),
                    PCWSTR::null(),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    Some(HWND_MESSAGE),
                    None,
                    None,
                    None,
                )
            }
            .expect("CreateWindowExW failed");
            let raw = Box::into_raw(Box::new(recorded_thread));
            unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, raw as isize) };
            tx.send(hwnd.0 as isize).expect("send hwnd");

            let mut msg = MSG::default();
            while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
                if translate {
                    unsafe {
                        let _ = TranslateMessage(&msg);
                    }
                }
                unsafe {
                    DispatchMessageW(&msg);
                }
            }
            unsafe {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                let _ = DestroyWindow(hwnd);
                drop(Box::from_raw(raw));
            }
        });

        let hwnd = HWND(rx.recv().expect("recv hwnd") as *mut _);
        type_text(text, &TypingRun::start(None), Instant::now() + Duration::from_secs(5), &|| Ok(Route::Window(hwnd)), &|_| {}).expect("type_text");
        unsafe { PostMessageW(Some(hwnd), WM_APP, WPARAM(0), LPARAM(0)) }.expect("post quit sentinel");
        handle.join().expect("window thread joined");

        let guard = recorded.lock().expect("lock");
        RecordedMessages { keydowns: guard.keydowns.clone(), chars: guard.chars.clone() }
    }

    #[test]
    fn reads_modifiers_and_a_key() {
        let combo = parse_combo("ctrl+shift+a").expect("parses");
        assert_eq!(combo.modifiers, [Modifier::Control, Modifier::Shift]);
        assert_eq!(combo.key.0, u16::from(b'A'));
        assert_eq!(combo.character, None);
        assert_eq!(parse_combo("forwarddelete").expect("parses").key, VK_DELETE);
        assert_eq!(parse_combo("return").expect("parses").key, VK_RETURN);
        assert_eq!(parse_combo("f12").expect("parses").key.0, VK_F1.0 + 11);
        assert!(parse_combo("f13").is_err());
        assert!(parse_combo("hyper+a").is_err());
    }

    #[test]
    fn adds_shift_to_a_lone_capital_only() {
        let capital = parse_combo("A").expect("parses");
        assert_eq!(capital.modifiers, [Modifier::Shift]);
        assert_eq!(capital.character, Some('A'));
        assert!(!capital.held(), "a capital goes as the character");
        assert!(parse_combo("shift+tab").expect("parses").held());
        // Under Control a capital is its key alone, as on the web.
        assert_eq!(parse_combo("ctrl+A").expect("parses").modifiers, [Modifier::Control]);
        assert_eq!(parse_combo("a").expect("parses").character, Some('a'));
    }

    #[test]
    fn refuses_the_shortcuts_that_close_or_lock_the_session() {
        assert_eq!(parse_combo("alt+f4").expect_err("refused").code, crate::failure::codes::POLICY_DENIED);
        assert_eq!(parse_combo("win+l").expect_err("refused").code, crate::failure::codes::POLICY_DENIED);
        assert_eq!(parse_combo("ctrl+alt+forwarddelete").expect_err("refused").code, crate::failure::codes::POLICY_DENIED);
        for combo in ["win+d", "win+r", "win+m", "win+shift+s", "alt+tab", "alt+shift+tab", "alt+escape", "ctrl+shift+escape"] {
            assert_eq!(parse_combo(combo).expect_err(combo).code, crate::failure::codes::POLICY_DENIED, "{combo}");
        }
        assert!(parse_combo("alt+f").is_ok());
        assert!(parse_combo("ctrl+tab").is_ok());
        assert!(parse_combo("ctrl+escape").is_ok());
    }

    #[test]
    fn types_a_windows_line_break_as_one_return() {
        assert_eq!(pieces("a\r\nb\tc"), [Piece::Char('a'), Piece::Return, Piece::Char('b'), Piece::Tab, Piece::Char('c')]);
        // A character outside the basic plane is one piece, though it goes as two UTF-16 units.
        assert_eq!(pieces("x😀"), [Piece::Char('x'), Piece::Char('😀')]);
    }

    #[test]
    fn resolves_posted_char_keys_with_dead_key_and_caps_lock_guards() {
        // Unshifted layout key goes as WM_KEYDOWN; Caps Lock suppresses alphabetic keys (not digits).
        assert_eq!(posted_key_for_scan('1', i16::from(b'1'), false, false), Some(VIRTUAL_KEY(u16::from(b'1'))));
        assert_eq!(posted_key_for_scan('1', i16::from(b'1'), false, true), Some(VIRTUAL_KEY(u16::from(b'1'))));
        assert_eq!(posted_key_for_scan('a', i16::from(b'A'), false, false), Some(VIRTUAL_KEY(u16::from(b'A'))));
        assert_eq!(posted_key_for_scan('a', i16::from(b'A'), false, true), None);
        // Dead keys fall back to WM_CHAR so they never compose with the following key.
        assert_eq!(posted_key_for_scan('\'', 0xDE, true, false), None);
        // Shifted keys and non-layout characters fall back to WM_CHAR, except unshifted numpad operators.
        assert_eq!(posted_key_for_scan('A', (1 << 8) | i16::from(b'A'), false, false), None);
        assert_eq!(posted_key_for_scan('!', (1 << 8) | i16::from(b'1'), false, false), None);
        assert_eq!(posted_key_for_scan('+', (1 << 8) | 0xBB, false, false), Some(VK_ADD));
        assert_eq!(posted_key_for_scan('*', (1 << 8) | i16::from(b'8'), false, false), Some(VK_MULTIPLY));
        assert_eq!(posted_key_for_scan('-', -1, false, false), Some(VK_SUBTRACT));
        assert_eq!(posted_key_for_scan('/', -1, false, false), Some(VK_DIVIDE));
        // Control characters never turn into virtual keys.
        assert_eq!(posted_key_for_scan('\x1b', 0x1B, false, false), None);
    }

    #[test]
    fn delivers_wm_keydown_to_keydown_only_window() {
        // A Calculator-style window that handles WM_KEYDOWN and ignores WM_CHAR receives key events for representable characters.
        let recorded = run_test_window("12+34", false);
        assert_eq!(recorded.keydowns, vec![u16::from(b'1'), u16::from(b'2'), VK_ADD.0, u16::from(b'3'), u16::from(b'4')]);
        assert!(recorded.chars.is_empty(), "must not post redundant WM_CHAR alongside WM_KEYDOWN");
    }

    #[test]
    fn types_into_translate_message_text_window_without_double_inserting() {
        // Standard Win32 message loops call TranslateMessage on WM_KEYDOWN: text fields receive every character once.
        let recorded = run_test_window("1a+A!", true);
        assert_eq!(recorded.chars.into_iter().collect::<String>(), "1a+A!");
    }
}
