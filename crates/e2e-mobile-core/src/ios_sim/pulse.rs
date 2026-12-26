//! Whether `backboardd`, the process of the simulator that passes on touches and draws the screen, goes on.
//!
//! On a busy Mac it can be held up while the app is not. The touches of that time then reach the app all at once, and a
//! screen that nothing is drawn on looks as if it were at rest.

use super::device::{Device, TICK};
use super::hid::{SEND_TIMED_OUT, SendRight, mach_msg, mach_task_self_, offer_mach};
use crate::call::Call;
use crate::types::*;
use std::cell::RefCell;
use std::time::Duration;

/// Served by `backboardd`, with a Mach interface that refuses a request it does not know right away.
const SERVICE: &str = "com.apple.iohideventsystem";

const RECEIVE: u32 = 1;

unsafe extern "C" {
    fn mach_port_allocate(task: u32, right: u32, name: *mut u32) -> i32;
    fn mach_port_mod_refs(task: u32, name: u32, right: u32, change: i32) -> i32;
}

/// A port of this process that takes one answer.
struct Inbox(u32);

impl Inbox {
    fn new() -> Outcome<Self> {
        let mut name = 0;
        match unsafe { mach_port_allocate(mach_task_self_, RECEIVE, &mut name) } {
            0 => Ok(Self(name)),
            code => Err(DriverFailure::engine(format!("no Mach port to be answered on: {code:#x}"))),
        }
    }
}

impl Drop for Inbox {
    fn drop(&mut self) {
        unsafe { mach_port_mod_refs(mach_task_self_, self.0, RECEIVE, -1) };
    }
}

pub struct Pulse {
    device: Device,
    /// `None` while the service was not found, and then it counts as going on.
    service: RefCell<Option<SendRight>>,
    /// Whether it is one that answers.
    answers: bool,
}

impl Pulse {
    pub fn connect(device: &Device, call: &Call) -> Outcome<Self> {
        let mut pulse = Self { device: device.clone(), service: RefCell::new(device.lookup(SERVICE).ok()), answers: true };
        // Another version of iOS may leave the request unanswered for good.
        if pulse.wait(&call.capped(Duration::from_secs(1))).is_err() {
            call.check()?;
            pulse.answers = false;
        }
        Ok(pulse)
    }

    /// Waits until the process answers, which takes far less than a millisecond unless it is held up.
    pub fn wait(&self, call: &Call) -> Outcome<()> {
        if self.answers { listen(&mut self.service.borrow_mut(), || self.device.lookup(SERVICE), call) } else { Ok(()) }
    }
}

/// Asks the service, and looks it up for the next time when it is not there: it starts again under another port, and may take
/// a while to.
fn listen(service: &mut Option<SendRight>, look_up: impl FnOnce() -> Outcome<SendRight>, call: &Call) -> Outcome<()> {
    let asked = match service {
        Some(service) => ask(service.name(), call)?,
        None => false,
    };
    if !asked {
        *service = look_up().ok();
    }
    Ok(())
}

/// Sends a request that no service knows, and waits for any answer. False when the port is gone.
fn ask(port: u32, call: &Call) -> Outcome<bool> {
    const COPY_SEND: u32 = 19;
    const MAKE_SEND_ONCE: u32 = 21;
    const UNKNOWN: u32 = 1;
    const RECEIVE_MESSAGE: i32 = 2;
    const RECEIVE_TIMEOUT: i32 = 0x100;
    const TIMED_OUT: i32 = 0x1000_4003;
    call.check()?;
    let size = size_of::<[u32; 8]>() as u32;
    let inbox = loop {
        let inbox = Inbox::new()?;
        let mut request = [COPY_SEND | MAKE_SEND_ONCE << 8, size, port, inbox.0, 0, UNKNOWN, 0, 1];
        match offer_mach(&mut request, size, TICK.min(call.remaining())) {
            0 => break inbox,
            // So many requests wait already that the service takes no more. It is held up, and still there.
            SEND_TIMED_OUT => call.check()?,
            _ => return Ok(false),
        }
    };
    loop {
        let mut answer = [0u32; 128];
        let limit = TICK.min(call.remaining()).as_millis() as u32;
        let size = size_of_val(&answer) as u32;
        // A service that drops the request, or ends, has the system answer for it.
        if unsafe { mach_msg(answer.as_mut_ptr().cast(), RECEIVE_MESSAGE | RECEIVE_TIMEOUT, 0, size, inbox.0, limit, 0) } != TIMED_OUT {
            return Ok(true);
        }
        call.check()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;

    unsafe extern "C" {
        fn mach_port_insert_right(task: u32, name: u32, port: u32, kind: u32) -> i32;
        fn mach_port_get_refs(task: u32, name: u32, right: u32, refs: *mut u32) -> i32;
    }

    fn call(limit: u64) -> Call {
        Call::new("tap", Duration::from_millis(limit), CancelToken::default())
    }

    /// A service that reads nothing, and a right to send to it.
    fn mute() -> (Inbox, SendRight) {
        const MAKE_SEND: u32 = 20;
        let service = Inbox::new().expect("a port");
        assert_eq!(unsafe { mach_port_insert_right(mach_task_self_, service.0, service.0, MAKE_SEND) }, 0);
        let port = SendRight::new(service.0);
        (service, port)
    }

    #[test]
    fn a_service_whose_queue_is_full_is_waited_for_and_keeps_no_right_of_a_request() {
        const SEND: u32 = 0;
        let (service, port) = mute();
        let rights = || {
            let mut refs = 0;
            assert_eq!(unsafe { mach_port_get_refs(mach_task_self_, service.0, SEND, &mut refs) }, 0);
            refs
        };
        // A Mach port holds five messages unless it was told otherwise.
        for _ in 0..5 {
            let mut message = [19, 24, port.name(), 0, 0, 1];
            assert_eq!(offer_mach(&mut message, 24, Duration::ZERO), 0);
        }
        let before = rights();
        for _ in 0..3 {
            assert_eq!(ask(port.name(), &call(60)).expect_err("nobody reads the request").code, DriverErrorCode::Timeout);
        }
        assert_eq!(rights(), before);
        // The answer goes to a right the kernel makes, and gives back under a name of its own.
        let inbox = Inbox::new().expect("a port");
        let mut request = [19 | 21 << 8, 32, port.name(), inbox.0, 0, 1, 0, 1];
        assert_eq!(offer_mach(&mut request, 32, Duration::ZERO), SEND_TIMED_OUT);
        const SEND_ONCE: u32 = 2;
        let mut refs = 0;
        let left = unsafe { mach_port_get_refs(mach_task_self_, request[3], SEND_ONCE, &mut refs) };
        assert!(request[3] != inbox.0 && (left != 0 || refs == 0), "{left:#x}, {refs}");
        drop(port);
    }

    #[test]
    fn a_service_that_was_not_found_once_is_looked_up_again() {
        let (service, port) = mute();
        drop(service);
        let mut known = Some(port);
        let missing = || Err(DriverFailure::engine("it is not up yet"));
        listen(&mut known, missing, &call(60_000)).expect("it counts as going on");
        assert!(known.is_none());
        listen(&mut known, missing, &call(60_000)).expect("it counts as going on");
        let (_service, port) = mute();
        listen(&mut known, || Ok(port), &call(60_000)).expect("it counts as going on");
        assert_eq!(listen(&mut known, missing, &call(60)).expect_err("it is asked, and mute").code, DriverErrorCode::Timeout);
    }

    #[test]
    fn a_service_that_is_held_up_is_waited_for_and_one_that_is_gone_is_not() {
        let (service, port) = mute();
        assert_eq!(ask(port.name(), &call(60)).expect_err("nobody reads the request").code, DriverErrorCode::Timeout);
        let name = port.name();
        let waiting = std::thread::spawn(move || ask(name, &call(60_000)));
        drop(service);
        assert!(waiting.join().expect("it returned").is_ok());
        assert_eq!(ask(port.name(), &call(60_000)), Ok(false));
    }
}
