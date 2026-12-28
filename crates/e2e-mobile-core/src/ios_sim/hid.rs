//! Touches, keys, and buttons, written byte for byte and sent to the Mach port the simulator reads its input from.
//!
//! SimulatorKit has functions that build these messages, but it loads AppKit, answers nothing for two moves less than
//! 16 ms apart, and keeps the last point in globals, so two simulators in one process would corrupt each other's gestures.

use super::device::Device;
use super::objc::*;
use super::screen::Screen;
use crate::call::Call;
use crate::types::*;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{msg_send, sel};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

const HEADER: usize = 0x20;
const PAYLOAD: usize = 0xa0;
const TARGET_SCREEN: u32 = 0x32;
const TARGET_BUTTONS: u32 = 0x33;
const TARGET_KEYBOARD: u32 = 0x64;

/// Between two moves of a finger: 120 Hz, as a real screen reports them.
const MOVE: Duration = Duration::from_micros(8333);

/// Between two keys. UIKit's keyboard queue can deadlock an app for good when many keys arrive at once in a web view, and a
/// field takes about this long per character anyway.
pub const KEY_PACE: Duration = Duration::from_millis(8);

/// How close to an edge a finger must land to be at the edge, in points.
const EDGE_REACH: f64 = 6.0;

unsafe extern "C" {
    fn xpc_mach_send_get_right(object: *const AnyObject) -> u32;
    pub static mach_task_self_: u32;
    fn mach_port_deallocate(task: u32, name: u32) -> i32;
    pub fn mach_msg(message: *mut u8, option: i32, send: u32, receive: u32, receive_name: u32, timeout: u32, notify: u32) -> i32;
}

const GONE: &str = "the simulator's input port is gone; did it shut down?";

/// What `mach_msg` answers when nobody took the message in time.
pub const SEND_TIMED_OUT: i32 = 0x1000_0004;

/// Sends a Mach message whose header is filled in, and answers with the kernel's code. A message that nobody took in `limit`
/// comes back with rights of its own to the ports it names, which are given up here.
pub fn offer_mach<T>(message: &mut T, size: u32, limit: Duration) -> i32 {
    const SEND: i32 = 1;
    const SEND_TIMEOUT: i32 = 0x10;
    const HEADER_WORDS: usize = 6;
    debug_assert!(size as usize <= size_of::<T>() && size_of::<T>() >= HEADER_WORDS * 4);
    let message = std::ptr::from_mut(message);
    let code = unsafe { mach_msg(message.cast(), SEND | SEND_TIMEOUT, size, 0, 0, limit.as_millis() as u32, 0) };
    if code == SEND_TIMED_OUT {
        // SAFETY: the message holds a whole header, whose third and fourth word name the destination and the port to answer on.
        let [_, _, remote, local, ..] = unsafe { message.cast::<[u32; HEADER_WORDS]>().read_unaligned() };
        for name in [remote, local].into_iter().filter(|name| *name != 0) {
            unsafe { mach_port_deallocate(mach_task_self_, name) };
        }
    }
    code
}

/// Sends a Mach message whose header is filled in, and gives a stuck simulator a second to take it.
pub fn send_mach<T>(message: &mut T, size: u32) -> Outcome<()> {
    match offer_mach(message, size, Duration::from_secs(1)) {
        0 => Ok(()),
        0x1000_0003 => Err(DriverFailure::engine(GONE)),
        SEND_TIMED_OUT => Err(DriverFailure::engine("the simulator does not read its input").with_hint("restart the simulator")),
        code => Err(DriverFailure::engine(format!("sending input failed with {code:#x}"))),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Phase {
    Down,
    Move,
    Up,
}

/// The edge a touch starts at. System gestures, such as the way home, begin only with a touch that says so: it carries
/// `kIOHIDDigitizerEventFromEdgeFlat` and the direction of the swipe.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Edge {
    None = 0,
    Top = 0x0204_0000,
    Left = 0x0804_0000,
    Bottom = 0x0104_0000,
    Right = 0x0404_0000,
}

/// How a finger that moved lifts.
#[derive(Clone, Copy)]
pub enum Ending {
    /// At full speed, so that a list coasts on.
    Flung,
    /// After it stood still for this long.
    Rested(Duration),
}

/// How far along a finger is that keeps one speed for the first half of the time and then slows down to a stop.
fn slowed(share: f64) -> f64 {
    const EVEN: f64 = 0.5;
    let speed = 2.0 / (1.0 + EVEN);
    let left = 1.0 - share;
    if share <= EVEN { speed * share } else { 1.0 - speed * left * left / (2.0 * (1.0 - EVEN)) }
}

/// How far a finger creeps on in `CREEP`, in points, which is too slow to be a flick.
const CREEP_LENGTH: f64 = 3.0;
const CREEP: Duration = Duration::from_millis(120);

/// Whether a finger that is `elapsed` into a `slowed` drag went faster than a creep in the last `quiet` of it. A list that
/// follows a slower one can draw nothing for a while, and moves that slow are no flick when they arrive at once.
fn outran_creep(length: f64, over: Duration, elapsed: Duration, quiet: Duration) -> bool {
    let along = |at: Duration| slowed((at.as_secs_f64() / over.as_secs_f64()).min(1.0));
    let went = length * (along(elapsed) - along(elapsed.saturating_sub(quiet)));
    went > CREEP_LENGTH * quiet.min(CREEP).as_secs_f64() / CREEP.as_secs_f64()
}

/// The edge a swipe comes in from. Both points are of the screen held upright.
fn edge_of(from: Point, to: Point, size: ViewportSize) -> Edge {
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    if dy.abs() >= dx.abs() {
        if from.y >= size.height - EDGE_REACH && dy < 0.0 {
            return Edge::Bottom;
        }
        if from.y <= EDGE_REACH && dy > 0.0 {
            return Edge::Top;
        }
    } else {
        if from.x <= EDGE_REACH && dx > 0.0 {
            return Edge::Left;
        }
        if from.x >= size.width - EDGE_REACH && dx < 0.0 {
            return Edge::Right;
        }
    }
    Edge::None
}

/// A point of the interface as the user sees it, on the screen held upright, which is how touches are reported however
/// the device is turned. `size` is the upright screen.
pub fn upright(point: Point, orientation: Orientation, size: ViewportSize) -> Point {
    let Point { x, y } = point;
    match orientation {
        Orientation::Portrait => point,
        Orientation::PortraitUpsideDown => Point { x: size.width - x, y: size.height - y },
        Orientation::LandscapeLeft => Point { x: size.width - y, y: x },
        Orientation::LandscapeRight => Point { x: y, y: size.height - x },
    }
}

/// A send right this process was handed, given back when it is dropped.
pub struct SendRight(u32);

impl SendRight {
    pub fn new(port: u32) -> Self {
        Self(port)
    }

    pub fn name(&self) -> u32 {
        self.0
    }

    /// For an object that keeps the right as long as it lives.
    pub fn into_name(self) -> u32 {
        std::mem::ManuallyDrop::new(self).0
    }
}

impl Drop for SendRight {
    fn drop(&mut self) {
        unsafe { mach_port_deallocate(mach_task_self_, self.0) };
    }
}

#[repr(C, align(8))]
struct Message([u8; HEADER + 2 * PAYLOAD]);

impl Message {
    fn new() -> Self {
        Self([0; HEADER + 2 * PAYLOAD])
    }

    fn u32(&mut self, at: usize, value: u32) {
        self.0[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn u64(&mut self, at: usize, value: u64) {
        self.0[at..at + 8].copy_from_slice(&value.to_le_bytes());
    }

    fn f64(&mut self, at: usize, value: f64) {
        self.u64(at, value.to_bits());
    }

    /// One finger. `at` is a share of the screen, from 0 to 1.
    fn touch(at: Point, phase: Phase, edge: Edge, time: u64) -> Self {
        const TOUCH: u32 = 0x0b;
        const HAND: u32 = 0x0040_0002;
        const RANGE_AND_TOUCH: u32 = 3;
        const POSITION: u32 = 4;
        let mut message = Self::new();
        let mask = edge as u32 | if phase == Phase::Move { POSITION } else { RANGE_AND_TOUCH };
        let touching = u32::from(phase != Phase::Up);
        // The hand comes first, and then its finger.
        for (part, (index, identity)) in [(HAND, 1), (1, 2)].into_iter().enumerate() {
            let base = HEADER + part * PAYLOAD;
            message.u32(base, TOUCH);
            message.u64(base + 0x04, time);
            message.u32(base + 0x10, index);
            message.u32(base + 0x14, identity);
            message.u32(base + 0x18, mask);
            message.f64(base + 0x1c, at.x);
            message.f64(base + 0x24, at.y);
            message.u32(base + 0x44, touching);
            message.u32(base + 0x48, touching);
            message.u32(base + 0x4c, TARGET_SCREEN);
            message.u32(base + 0x50, 1);
            message.u32(base + 0x54, 2);
            message.u32(base + 0x90, 0x1ff);
        }
        let finger = HEADER + PAYLOAD;
        message.f64(finger + 0x3c, 90.0);
        message.f64(finger + 0x58, 1.5);
        message.f64(finger + 0x60, 1.5);
        message.f64(finger + 0x70, 4.6);
        message.f64(finger + 0x78, 3.8);
        message
    }

    fn button(source: u32, down: bool, target: u32, usage: u32, extra: (usize, u32), time: u64) -> Self {
        const BUTTON: u32 = 2;
        let mut message = Self::new();
        message.u32(HEADER, BUTTON);
        message.u64(HEADER + 0x04, time);
        message.u32(HEADER + 0x10, source);
        message.u32(HEADER + 0x14, if down { 1 } else { 2 });
        message.u32(HEADER + 0x18, target);
        message.u32(HEADER + 0x1c, usage);
        message.u32(HEADER + extra.0, extra.1);
        message.u32(HEADER + 0x90, 0x100);
        message
    }

    /// A key of the USB keyboard page.
    fn key(usage: u32, down: bool, time: u64) -> Self {
        Self::button(0x2710, down, TARGET_KEYBOARD, usage, (0x20, 0xcd), time)
    }

    /// A button of any other usage page.
    fn usage(usage: Usage, down: bool, time: u64) -> Self {
        Self::button(0x2711, down, TARGET_BUTTONS, usage.id, (0x24, usage.page), time)
    }

    fn address(&mut self, port: u32, payloads: usize) -> u32 {
        const COPY_SEND: u32 = 0x13;
        let size = (HEADER + payloads * PAYLOAD) as u32;
        self.u32(0x00, COPY_SEND);
        self.u32(0x04, size);
        self.u32(0x08, port);
        self.u32(0x18, PAYLOAD as u32);
        self.0[0x1c] = payloads as u8;
        size
    }
}

/// A button by its USB usage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Usage {
    page: u32,
    id: u32,
}

const fn consumer(id: u32) -> Usage {
    Usage { page: 0x0c, id }
}

pub const HOME: Usage = consumer(0x40);
pub const LOCK: Usage = consumer(0x30);
pub const VOLUME_UP: Usage = consumer(0xe9);
pub const VOLUME_DOWN: Usage = consumer(0xea);
/// The key of an Apple keyboard that shows and hides the software one.
pub const TOGGLE_KEYBOARD: Usage = consumer(0x1ae);

/// The button of the Siri Remote, when it has one.
pub fn remote_usage(key: RemoteKey) -> Option<Usage> {
    const fn system(id: u32) -> Usage {
        Usage { page: 0x01, id }
    }
    Some(match key {
        RemoteKey::Up => system(0x8c),
        RemoteKey::Down => system(0x8d),
        RemoteKey::Left => system(0x8b),
        RemoteKey::Right => system(0x8a),
        RemoteKey::Select => system(0x89),
        RemoteKey::Back | RemoteKey::Menu => system(0x86),
        RemoteKey::Home => HOME,
        RemoteKey::PlayPause => consumer(0xcd),
        RemoteKey::Play | RemoteKey::Pause | RemoteKey::Stop | RemoteKey::Rewind | RemoteKey::FastForward | RemoteKey::Next | RemoteKey::Previous => {
            return None;
        }
    })
}

const SHIFT: u32 = 0xe1;
const COMMAND: u32 = 0xe3;
const ENTER: u32 = 0x28;
const BACKSPACE: u32 = 0x2a;
const TAB: u32 = 0x2b;
const ARROW_DOWN: u32 = 0x51;
const ARROW_UP: u32 = 0x52;
const KEY_A: u32 = 0x04;
const KEY_V: u32 = 0x19;

/// The keys that select all a field holds, whether or not a hardware keyboard is attached. Command+A works only with one, and
/// from the end up to the start without one too. A web page moves the caret in a process of its own, and has not yet when the
/// second of two commands comes, which then selects nothing.
fn selecting(attached: bool) -> &'static [(&'static [u32], u32)] {
    if attached { &[(&[COMMAND], KEY_A)] } else { &[(&[COMMAND], ARROW_DOWN), (&[COMMAND, SHIFT], ARROW_UP)] }
}

pub fn key_usage(key: Key) -> u32 {
    match key {
        Key::Enter => ENTER,
        Key::Backspace => BACKSPACE,
        Key::Delete => 0x4c,
        Key::Tab => TAB,
        Key::Escape => 0x29,
        Key::ArrowUp => ARROW_UP,
        Key::ArrowDown => ARROW_DOWN,
        Key::ArrowLeft => 0x50,
        Key::ArrowRight => 0x4f,
    }
}

/// The key that types `char` on a US keyboard, and whether it takes Shift.
pub fn us_key(char: char) -> Option<(u32, bool)> {
    const PLAIN: [&str; 2] = ["1234567890", "-=[]\\\u{0};'`,./"];
    const SHIFTED: [&str; 2] = ["!@#$%^&*()", "_+{}|\u{0}:\"~<>?"];
    const ROWS: [u32; 2] = [0x1e, 0x2d];
    let on = |rows: [&str; 2]| {
        let find = |(row, first): (&str, u32)| row.chars().position(|key| key == char && key != '\u{0}').map(|at| first + at as u32);
        rows.into_iter().zip(ROWS).find_map(find)
    };
    Some(match char {
        'a'..='z' => (char as u32 - 'a' as u32 + 4, false),
        'A'..='Z' => (char as u32 - 'A' as u32 + 4, true),
        '\n' => (ENTER, false),
        '\t' => (TAB, false),
        ' ' => (0x2c, false),
        _ => on(PLAIN).map(|usage| (usage, false)).or_else(|| on(SHIFTED).map(|usage| (usage, true)))?,
    })
}

/// Where the finger is, or was when it lifted.
#[derive(Clone, Copy, Debug)]
pub struct Mark {
    pub at: Point,
    pub lifted: Option<Instant>,
}

/// The state of Apple's own input daemon, which takes input over once `devicectl` or Xcode's device tools started it.
const DTUHIDD_ACTIVE: &str = "com.apple.coredevice.dtuhidd.active";

pub struct Hid {
    device: Device,
    /// The port, and the object that keeps it open.
    port: RefCell<(u32, Shared<Id>)>,
    size: ViewportSize,
    /// Set by input the device can react to.
    touched: Arc<AtomicBool>,
    /// Where a finger is on the upright screen, for a recording that shows it.
    finger: Arc<Mutex<Option<Mark>>>,
    suspect: bool,
}

impl Hid {
    pub fn connect(device: &Device, touched: Arc<AtomicBool>, call: &Call) -> Outcome<Self> {
        let size = device.screen()?.0;
        let (port, owner) = published_port(device, call)?;
        let port = RefCell::new((port, Shared(owner)));
        let mut hid = Self { device: device.clone(), port, size, touched, finger: Arc::default(), suspect: false };
        hid.prime()?;
        Ok(hid)
    }

    pub fn finger(&self) -> Arc<Mutex<Option<Mark>>> {
        self.finger.clone()
    }

    /// The simulator creates its touch, keyboard, and button services at their first event, and no longer can once
    /// `dtuhidd` is active; input is then dropped with no error. A release with no press before it creates each, and
    /// nothing on the screen reacts.
    fn prime(&mut self) -> Outcome<()> {
        self.suspect = may_be_taken_over(&self.device);
        self.send(Message::touch(Point { x: 0.0, y: 0.0 }, Phase::Up, Edge::None, uptime_ns()), 2)?;
        self.send(Message::key(SHIFT, false, uptime_ns()), 1)?;
        self.send(Message::usage(HOME, false, uptime_ns()), 1)?;
        if !self.suspect {
            self.confirm();
        }
        Ok(())
    }

    /// Whether another tool may have taken input over before this driver reached the simulator. Only a touch that moves
    /// something can tell, since a service that was there already goes on working.
    pub fn is_suspect(&self) -> bool {
        self.suspect
    }

    /// Notes for later sessions, in any process, that input works until the simulator reboots.
    pub fn confirm(&mut self) {
        self.suspect = false;
        if let Some(marker) = marker(&self.device) {
            // Without the file the next session tests its input again, no more.
            let _ = std::fs::write(marker, "");
        }
    }

    fn send(&self, mut message: Message, payloads: usize) -> Outcome<()> {
        let size = message.address(self.port.borrow().0, payloads);
        let sent = send_mach(&mut message, size);
        if sent.as_ref().is_err_and(|failure| failure.message == GONE)
            && let Some((port, owner)) = input_port(&self.device)?
        {
            // The simulator's input service started again, as it can late in a boot. The message went nowhere, so it is sent
            // once more.
            *self.port.borrow_mut() = (port, Shared(owner));
            let size = message.address(port, payloads);
            return send_mach(&mut message, size);
        }
        sent
    }

    fn touch(&self, at: Point, phase: Phase, edge: Edge) -> Outcome<()> {
        let share = Point { x: (at.x / self.size.width).clamp(0.0, 1.0), y: (at.y / self.size.height).clamp(0.0, 1.0) };
        self.touched.store(true, SeqCst);
        *self.finger.lock().unwrap_or_else(PoisonError::into_inner) = Some(Mark { at, lifted: (phase == Phase::Up).then(Instant::now) });
        self.send(Message::touch(share, phase, edge, uptime_ns()), 2)
    }

    /// Puts a finger down, which lifts when it is dropped, so that a cancelled gesture leaves none on the screen.
    fn finger_down(&self, at: Point, edge: Edge) -> Outcome<Finger<'_>> {
        let finger = Finger { hid: self, at, edge };
        self.touch(at, Phase::Down, edge)?;
        Ok(finger)
    }

    /// `at` is a point of the upright screen, as in every gesture here.
    pub fn press(&self, at: Point, hold: Duration, call: &Call) -> Outcome<()> {
        call.check()?;
        let finger = self.finger_down(at, Edge::None)?;
        if !hold.is_zero() {
            call.wait(hold)?;
        }
        finger.lift()
    }

    /// Moves a finger from one point to another. It rests for `hold` before it moves.
    pub fn drag(&self, from: Point, to: Point, hold: Duration, over: Duration, ending: Ending, call: &Call) -> Outcome<()> {
        call.check()?;
        let edge = edge_of(from, to, self.size);
        let mut finger = self.finger_down(from, edge)?;
        if !hold.is_zero() {
            call.wait(hold)?;
        }
        finger.travel(from, to, over, |share| share, call, || {})?;
        if let Ending::Rested(rest) = ending {
            call.wait(rest)?;
            finger.go(to)?;
        }
        finger.lift()
    }

    /// Drags to a slow stop, so that a list stays where it was dragged. Standing still is not enough: UIKit goes by the last
    /// move it saw, and adds speed to every flick that follows another. An app that was held up gets many moves at once,
    /// which look like a flick, so the finger creeps on before it lifts. A drag that nothing was drawn for tells of that,
    /// unless it was as slow as a creep, and so does `keeps_up`. Answers whether the list surely stays.
    pub fn step(&self, from: Point, to: Point, over: Duration, screen: &Screen, keeps_up: impl Fn() -> Outcome<bool>, call: &Call) -> Outcome<bool> {
        const CREEPS: usize = 3;
        const GAP: Duration = Duration::from_millis(50);
        call.check()?;
        let mut finger = self.finger_down(from, edge_of(from, to, self.size))?;
        let (x, y) = (to.x - from.x, to.y - from.y);
        let length = x.hypot(y);
        let mut held_up: Option<Instant> = None;
        let started = Instant::now();
        finger.travel(from, to, over, slowed, call, || {
            let elapsed = started.elapsed();
            let quiet = screen.quiet_for().min(elapsed);
            if quiet > GAP && outran_creep(length, over, elapsed, quiet) {
                held_up = Some(Instant::now());
            }
        })?;
        let share = CREEP_LENGTH / length.max(CREEP_LENGTH);
        let mut at = to;
        let mut stays = keeps_up()? && held_up.is_none_or(|held_up| held_up.elapsed() > CREEP);
        for _ in 0..CREEPS {
            if stays {
                break;
            }
            let next = Point { x: at.x + x * share, y: at.y + y * share };
            finger.travel(at, next, CREEP, |share| share, call, || {})?;
            (at, stays) = (next, keeps_up()?);
        }
        finger.lift()?;
        Ok(stays)
    }

    fn key(&self, usage: u32, down: bool) -> Outcome<()> {
        self.touched.store(true, SeqCst);
        self.send(Message::key(usage, down, uptime_ns()), 1)
    }

    /// Presses a key with others held, and pauses for `pace`.
    fn chord(&self, held: &[u32], usage: u32, pace: Duration, call: &Call) -> Outcome<()> {
        call.check()?;
        let press = || {
            for held in held {
                self.key(*held, true)?;
            }
            self.key(usage, true)
        };
        let pressed = press();
        // Whatever failed, no key stays down.
        let mut released = self.key(usage, false);
        for held in held.iter().rev() {
            // Without a hardware keyboard, an app takes a lone release of a modifier for a press.
            released = released.and(self.key(*held, false)).and(self.key(*held, false));
        }
        pressed.and(released)?;
        call.wait(pace)
    }

    pub fn press_key(&self, key: Key, call: &Call) -> Outcome<()> {
        self.chord(&[], key_usage(key), KEY_PACE, call)
    }

    /// Types text the US keyboard has keys for, and none of it when it lacks one.
    pub fn type_keys(&self, text: impl Iterator<Item = char>, pace: Duration, call: &Call) -> Outcome<()> {
        let keys: Option<Vec<_>> = text.map(us_key).collect();
        // The text may be a secret, so the failure does not hold it.
        let keys = keys.ok_or_else(|| DriverFailure::unsupported("the text has characters a US keyboard has no key for"))?;
        for (usage, shifted) in keys {
            self.chord(if shifted { &[SHIFT] } else { &[] }, usage, pace.max(KEY_PACE), call)?;
        }
        Ok(())
    }

    /// Selects all a field holds, with what `selecting` answers.
    pub fn select_all(&self, attached: bool, call: &Call) -> Outcome<()> {
        for (held, usage) in selecting(attached) {
            self.chord(held, *usage, KEY_PACE, call)?;
        }
        if attached {
            return Ok(());
        }
        // An app that was just launched misses the release of Shift while Command is held, and would type in capitals from then
        // on, until Shift is pressed by itself.
        self.chord(&[], SHIFT, Duration::ZERO, call)?;
        self.key(SHIFT, false)?;
        call.wait(KEY_PACE)
    }

    /// Deletes the line a field ends with, which is all that one with a single line holds. It takes neither Shift nor a
    /// hardware keyboard.
    pub fn delete_line(&self, call: &Call) -> Outcome<()> {
        self.chord(&[COMMAND], ARROW_DOWN, KEY_PACE, call)?;
        self.chord(&[COMMAND], key_usage(Key::Backspace), KEY_PACE, call)
    }

    pub fn paste(&self, call: &Call) -> Outcome<()> {
        self.chord(&[COMMAND], KEY_V, Duration::ZERO, call)
    }

    pub fn click(&self, usage: Usage, call: &Call) -> Outcome<()> {
        call.check()?;
        self.touched.store(true, SeqCst);
        self.send(Message::usage(usage, true, uptime_ns()), 1)?;
        let waited = call.wait(Duration::from_millis(50));
        self.send(Message::usage(usage, false, uptime_ns()), 1).and(waited)
    }
}

struct Finger<'a> {
    hid: &'a Hid,
    at: Point,
    edge: Edge,
}

impl Finger<'_> {
    /// Moves along a line. `way` says how far along it is after each share of the time, and `moved` runs after each move.
    fn travel(&mut self, from: Point, to: Point, over: Duration, way: impl Fn(f64) -> f64, call: &Call, mut moved: impl FnMut()) -> Outcome<()> {
        let started = Instant::now();
        let mut next = started;
        loop {
            next += MOVE;
            call.wait(next.saturating_duration_since(Instant::now()))?;
            let share = if over.is_zero() { 1.0 } else { (started.elapsed().as_secs_f64() / over.as_secs_f64()).min(1.0) };
            let way = way(share);
            self.go(Point { x: from.x + (to.x - from.x) * way, y: from.y + (to.y - from.y) * way })?;
            moved();
            if share >= 1.0 {
                return Ok(());
            }
        }
    }

    fn go(&mut self, to: Point) -> Outcome<()> {
        self.at = to;
        self.hid.touch(to, Phase::Move, self.edge)
    }

    fn lift(self) -> Outcome<()> {
        let lifted = self.hid.touch(self.at, Phase::Up, self.edge);
        std::mem::forget(self);
        lifted
    }
}

impl Drop for Finger<'_> {
    fn drop(&mut self) {
        let _ = self.hid.touch(self.at, Phase::Up, self.edge);
    }
}

/// Whether input may go nowhere, on a device that has a port for it. This sends none, which would cut short a gesture of
/// the session that drives the device.
pub fn is_suspect(device: &Device, call: &Call) -> Outcome<bool> {
    published_port(device, call).map(|_| may_be_taken_over(device))
}

fn may_be_taken_over(device: &Device) -> bool {
    let primed = marker(device).is_some_and(|marker| marker.exists());
    !primed && device.notify_state(DTUHIDD_ACTIVE).is_ok_and(|state| state != 0)
}

/// What is wrong when input goes nowhere, and the way out.
pub fn taken_over(device: &Device) -> DriverFailure {
    DriverFailure::engine(format!("another tool took over the input of {} (dtuhidd is active), and touches, keys, or buttons no longer arrive", device.name()))
        .with_hint(format!("restart the simulator: `xcrun simctl shutdown {udid} && xcrun simctl boot {udid}`", udid = device.udid()))
}

fn marker(device: &Device) -> Option<std::path::PathBuf> {
    Some(std::env::temp_dir().join(format!("e2e-ios-sim-input-{}-{}", device.udid(), device.boot_id()?)))
}

/// A device that just booted publishes the port a moment later.
fn published_port(device: &Device, call: &Call) -> Outcome<(u32, Id)> {
    loop {
        if let Some(found) = input_port(device)? {
            return Ok(found);
        }
        call.wait(Duration::from_millis(50))?;
    }
}

fn input_port(device: &Device) -> Outcome<Option<(u32, Id)>> {
    for descriptor in device.io_descriptors()? {
        if !responds(&descriptor, sel!(legacyHIDEventPort)) {
            continue;
        }
        return guard("the simulator's input port", || {
            let port: Option<Id> = unsafe { msg_send![&*descriptor, legacyHIDEventPort] };
            let Some(port) = port else { return Ok(None) };
            // A proxy hands over an XPC send right, and an older CoreSimulator an object that wraps the port.
            let name: u32 = if responds(&port, sel!(machPort)) {
                unsafe { msg_send![&*port, machPort] }
            } else {
                unsafe { xpc_mach_send_get_right(Retained::as_ptr(&port)) }
            };
            Ok((name != 0).then_some((name, port)))
        });
    }
    Err(DriverFailure::engine("this version of CoreSimulator has no input port the driver knows").with_hint("install Xcode 26 or later"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_send_right_is_given_back_when_its_message_failed_too() {
        unsafe extern "C" {
            fn mach_port_allocate(task: u32, right: u32, name: *mut u32) -> i32;
            fn mach_port_insert_right(task: u32, name: u32, port: u32, kind: u32) -> i32;
            fn mach_port_get_refs(task: u32, name: u32, right: u32, refs: *mut u32) -> i32;
            fn mach_port_mod_refs(task: u32, name: u32, right: u32, change: i32) -> i32;
        }
        const SEND: u32 = 0;
        const RECEIVE: u32 = 1;
        const MAKE_SEND: u32 = 20;
        let mut name = 0;
        let refs = |name| {
            let mut refs = 0;
            assert_eq!(unsafe { mach_port_get_refs(mach_task_self_, name, SEND, &raw mut refs) }, 0);
            refs
        };
        unsafe {
            assert_eq!(mach_port_allocate(mach_task_self_, RECEIVE, &raw mut name), 0);
            for _ in 0..2 {
                assert_eq!(mach_port_insert_right(mach_task_self_, name, name, MAKE_SEND), 0);
            }
        }
        assert_eq!(refs(name), 2);
        let failing = |port: SendRight| -> Outcome<()> { Err(DriverFailure::engine(format!("{} took no message", port.name()))) };
        assert!(failing(SendRight::new(name)).is_err());
        assert_eq!(refs(name), 1);
        assert_eq!(SendRight::new(name).into_name(), name);
        assert_eq!(refs(name), 1, "its new owner has it");
        unsafe { mach_port_mod_refs(mach_task_self_, name, RECEIVE, -1) };
    }

    const SCREEN: ViewportSize = ViewportSize { width: 390.0, height: 844.0 };

    fn at(x: f64, y: f64) -> Point {
        Point { x, y }
    }

    fn word(message: &Message, offset: usize) -> u32 {
        u32::from_le_bytes(message.0[offset..offset + 4].try_into().expect("four bytes"))
    }

    fn float(message: &Message, offset: usize) -> f64 {
        f64::from_le_bytes(message.0[offset..offset + 8].try_into().expect("eight bytes"))
    }

    #[test]
    fn a_touch_is_a_hand_and_a_finger_at_a_share_of_the_screen() {
        let mut message = Message::touch(at(0.25, 0.75), Phase::Down, Edge::None, 0x1_0000_0002);
        assert_eq!(message.address(0xabc, 2), 0x160);
        assert_eq!((word(&message, 0x04), word(&message, 0x08), word(&message, 0x18), message.0[0x1c]), (0x160, 0xabc, 0xa0, 2));
        let (hand, finger) = (HEADER, HEADER + PAYLOAD);
        for part in [hand, finger] {
            assert_eq!((word(&message, part), word(&message, part + 4), word(&message, part + 8)), (0x0b, 2, 1), "an event and its time");
            assert_eq!((float(&message, part + 0x1c), float(&message, part + 0x24)), (0.25, 0.75));
            assert_eq!((word(&message, part + 0x18), word(&message, part + 0x44), word(&message, part + 0x48)), (3, 1, 1), "it touches");
        }
        assert_eq!((word(&message, hand + 0x10), word(&message, finger + 0x10)), (0x0040_0002, 1));
        assert_eq!((float(&message, hand + 0x58), float(&message, finger + 0x58)), (0.0, 1.5), "a finger alone has a size");
    }

    #[test]
    fn a_move_and_a_lift_differ_from_a_touch_in_their_mask_and_state() {
        let state = |phase, edge| {
            let message = Message::touch(at(0.5, 0.5), phase, edge, 1);
            (word(&message, HEADER + 0x18), word(&message, HEADER + 0x44))
        };
        assert_eq!(state(Phase::Move, Edge::None), (4, 1));
        assert_eq!(state(Phase::Up, Edge::None), (3, 0));
        assert_eq!(state(Phase::Move, Edge::Bottom), (0x0104_0004, 1));
    }

    #[test]
    fn keys_and_buttons_name_their_page_usage_and_direction() {
        let mut key = Message::key(0x04, true, 1);
        assert_eq!(key.address(1, 1), 0xc0);
        let fields = |message: &Message| [0x10, 0x14, 0x18, 0x1c, 0x20, 0x24].map(|offset| word(message, HEADER + offset));
        assert_eq!(fields(&key), [0x2710, 1, 0x64, 0x04, 0xcd, 0]);
        assert_eq!(fields(&Message::usage(HOME, false, 1)), [0x2711, 2, 0x33, 0x40, 0, 0x0c]);
        assert_eq!(fields(&Message::usage(remote_usage(RemoteKey::Select).expect("a button"), true, 1)), [0x2711, 1, 0x33, 0x89, 0, 0x01]);
    }

    #[test]
    fn a_hardware_keyboard_selects_all_with_one_command() {
        assert_eq!(selecting(true).len(), 1, "a web page loses the second of two");
        assert!(selecting(false).iter().all(|(_, usage)| *usage != KEY_A), "nothing takes Command+A without one");
    }

    #[test]
    fn every_printable_ascii_character_has_a_key_of_its_own() {
        let keys: Vec<_> = (' '..='~').map(|char| us_key(char).unwrap_or_else(|| panic!("{char:?} has no key"))).collect();
        let mut distinct = keys.clone();
        distinct.sort_unstable();
        distinct.dedup();
        assert_eq!(distinct.len(), keys.len());
        assert_eq!(
            [us_key('A'), us_key('0'), us_key(')'), us_key(';'), us_key('?')],
            [Some((0x04, true)), Some((0x27, false)), Some((0x27, true)), Some((0x33, false)), Some((0x38, true))]
        );
        assert_eq!([us_key('é'), us_key('\u{0}'), us_key('😀')], [None; 3]);
    }

    #[test]
    fn a_point_turns_back_to_the_upright_screen() {
        let turned = |orientation| upright(at(100.0, 30.0), orientation, SCREEN);
        assert_eq!(turned(Orientation::Portrait), at(100.0, 30.0));
        assert_eq!(turned(Orientation::PortraitUpsideDown), at(290.0, 814.0));
        assert_eq!(turned(Orientation::LandscapeLeft), at(360.0, 100.0));
        assert_eq!(turned(Orientation::LandscapeRight), at(30.0, 744.0));
    }

    #[test]
    fn a_slowed_finger_goes_all_the_way_and_stops() {
        assert_eq!((slowed(0.0), slowed(1.0)), (0.0, 1.0));
        let steps: Vec<f64> = (0..50).map(|at| slowed(f64::from(at + 1) / 50.0) - slowed(f64::from(at) / 50.0)).collect();
        assert!(steps.iter().all(|step| *step > 0.0));
        assert!(steps[49] < steps[0] / 20.0, "{steps:?}");
    }

    #[test]
    fn a_pause_in_drawing_tells_of_a_stall_unless_the_finger_hardly_moved() {
        let ms = Duration::from_millis;
        // Half a screen in the time of a step. The list still has 12 points to go in the last 60 ms.
        assert!(outran_creep(400.0, ms(400), ms(200), ms(60)));
        assert!(outran_creep(400.0, ms(400), ms(400), ms(60)));
        // The end of a slow swipe is less than a pixel in that time, and its middle is not.
        assert!(!outran_creep(300.0, ms(2000), ms(2000), ms(60)));
        assert!(outran_creep(300.0, ms(2000), ms(1000), ms(60)));
        // One that was held up since it was fast has all of that to catch up on.
        assert!(outran_creep(300.0, ms(2000), ms(2000), ms(600)));
    }

    #[test]
    fn only_a_swipe_that_comes_in_from_an_edge_is_an_edge_swipe() {
        let edge = |from, to| edge_of(from, to, SCREEN);
        assert_eq!(edge(at(195.0, 843.0), at(195.0, 300.0)), Edge::Bottom);
        assert_eq!(edge(at(195.0, 2.0), at(195.0, 300.0)), Edge::Top);
        assert_eq!(edge(at(1.0, 400.0), at(300.0, 410.0)), Edge::Left);
        assert_eq!(edge(at(389.0, 400.0), at(100.0, 400.0)), Edge::Right);
        // Along an edge, out of the screen, or from inside it.
        assert_eq!(edge(at(1.0, 700.0), at(1.0, 200.0)), Edge::None);
        assert_eq!(edge(at(195.0, 843.0), at(195.0, 844.0)), Edge::None);
        assert_eq!(edge(at(195.0, 700.0), at(195.0, 300.0)), Edge::None);
    }
}
