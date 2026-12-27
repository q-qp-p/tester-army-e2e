//! The simulator's clipboard, through a pasteboard of its own on this Mac, so the user's clipboard is never touched.

use super::device::Device;
use super::objc::*;
use super::worker::change;
use crate::call::Call;
use crate::types::*;
use objc2::msg_send;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyObject, Bool};
use objc2_foundation::NSString;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

const APP_KIT: &str = "/System/Library/Frameworks/AppKit.framework/AppKit";
const PLUS: &str = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Frameworks/SimPasteboardPlus.framework/SimPasteboardPlus";
const TEXT: &str = "public.utf8-plain-text";

/// How long the simulator gets to answer, first and when it is asked again.
const ANSWERS: [Duration; 2] = [Duration::from_millis(250), Duration::from_millis(750)];

/// How long the text may take to follow the change that clears the clipboard for it. It took 15 ms on a busy Mac.
const FILLS: Duration = Duration::from_millis(100);

/// How many links a text is pushed over.
const LINKS: usize = 3;

pub struct Pasteboard {
    device: Device,
    link: Link,
}

impl Pasteboard {
    pub fn connect(device: &Device) -> Outcome<Self> {
        Ok(Self { device: device.clone(), link: Link::connect(device)? })
    }

    /// Writes the text, and returns once the simulator has it.
    pub fn write(&mut self, text: &str, touched: &AtomicBool, call: &Call) -> Outcome<()> {
        let device = &self.device;
        push_until_taken(&mut self.link, || Link::connect(device), touched, call, |link| link.put(text), |link| link.holds(text, call))
    }

    /// `None` when the clipboard holds no text.
    pub fn read(&mut self, call: &Call) -> Outcome<Option<String>> {
        if !self.link.pull(ANSWERS[1], call)? {
            // An empty clipboard may bring no change, and neither does a link that broke. What was put there last is no answer,
            // and a new link starts with nothing.
            self.link = Link::connect(&self.device)?;
            self.link.pull(ANSWERS[1], call)?;
        }
        call.until(FILLS, Duration::from_millis(2), || self.link.text())
    }
}

struct Link {
    local: Id,
    remote: Id,
}

impl Link {
    fn connect(device: &Device) -> Outcome<Self> {
        load(APP_KIT)?;
        load(PLUS)?;
        let listener = class(c"SimPasteboardPlus.SimPasteboardInterfaceListener")?;
        let service: Option<Retained<NSString>> = guard("the clipboard service", || Ok(unsafe { msg_send![listener, machServiceName] }))?;
        let port = device.lookup(&service.map(|name| name.to_string()).unwrap_or_default())?;
        guard("connecting to the clipboard", || unsafe {
            let local: Id = msg_send![class(c"NSPasteboard")?, pasteboardWithUniqueName];
            let remote: Allocated<AnyObject> = msg_send![class(c"SimPasteboardPlus.SimPasteboardInterface")?, alloc];
            let remote: Option<Id> =
                msg_send![remote, initWithConnectingToPort: port.into_name(), managingPasteboard: &*local, delegate: NIL, delegateQueue: queue()];
            Ok(Self { local, remote: remote.ok_or_else(|| DriverFailure::engine("the simulator's clipboard refused the connection"))? })
        })
    }

    fn changes(&self) -> isize {
        guarded(|| unsafe { msg_send![&*self.local, changeCount] })
    }

    fn put(&self, text: &str) -> Outcome<()> {
        guard("writing the clipboard", || unsafe {
            let _: isize = msg_send![&*self.local, clearContents];
            let done: Bool = msg_send![&*self.local, setString: &*ns(text), forType: &*ns(TEXT)];
            if !done.as_bool() {
                return Err(DriverFailure::engine("this Mac refused the text for the clipboard"));
            }
            let _: () = msg_send![&*self.remote, push];
            Ok(())
        })
    }

    /// Whether the simulator answers with the text. Without an answer, what is read is what was put there just now.
    fn holds(&self, text: &str, call: &Call) -> Outcome<bool> {
        for limit in ANSWERS {
            if self.pull(limit, call)? && self.text()?.unwrap_or_default() == text {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Asks the simulator for its clipboard, and answers whether it came.
    fn pull(&self, limit: Duration, call: &Call) -> Outcome<bool> {
        let before = self.changes();
        guard("reading the clipboard", || {
            let _: () = unsafe { msg_send![&*self.remote, pull] };
            Ok(())
        })?;
        // An empty clipboard may bring no change to wait for.
        let came = call.until(limit, Duration::from_millis(2), || Ok((self.changes() != before).then_some(())))?;
        Ok(came.is_some())
    }

    fn text(&self) -> Outcome<Option<String>> {
        guard("reading the clipboard", || {
            let text: Option<Retained<NSString>> = unsafe { msg_send![&*self.local, stringForType: &*ns(TEXT)] };
            Ok(text.map(|text| text.to_string()))
        })
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        let _ = guard("letting go of the clipboard", || {
            let _: () = unsafe { msg_send![&*self.local, releaseGlobally] };
            Ok(())
        });
    }
}

/// The simulator can have the text before a call learns that it has. A link can break after its first message, with no error,
/// and then nothing that is pushed over it arrives, so each further push goes over a new one.
fn push_until_taken<L>(
    link: &mut L,
    renew: impl Fn() -> Outcome<L>,
    touched: &AtomicBool,
    call: &Call,
    push: impl Fn(&L) -> Outcome<()>,
    taken: impl Fn(&L) -> Outcome<bool>,
) -> Outcome<()> {
    for tried in 0..LINKS {
        if tried > 0 {
            *link = renew()?;
        }
        change(touched, call, || push(link))?;
        if taken(link)? {
            return Ok(());
        }
    }
    Err(DriverFailure::engine("the simulator's clipboard did not take the text"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;
    use std::cell::{Cell, RefCell};
    use std::sync::atomic::Ordering::SeqCst;

    #[test]
    fn a_text_that_was_pushed_counts_although_reading_it_back_was_cancelled() {
        let (touched, token, pushed) = (AtomicBool::new(false), CancelToken::default(), Cell::new(0));
        let call = Call::new("writeClipboard", Duration::from_secs(60), token.clone());
        let push = |(): &()| {
            pushed.set(pushed.get() + 1);
            Ok(())
        };
        let taken = |(): &()| {
            token.cancel();
            Ok(false)
        };
        let cancelled = push_until_taken(&mut (), || Ok(()), &touched, &call, push, taken);
        assert_eq!(cancelled.expect_err("the call was cancelled").code, DriverErrorCode::Cancelled);
        assert_eq!((touched.load(SeqCst), pushed.get()), (true, 1), "and it is not pushed again");
    }

    #[test]
    fn a_text_that_a_broken_link_lost_goes_over_a_new_one() {
        let (touched, opened, pushed) = (AtomicBool::new(false), Cell::new(0), RefCell::new(Vec::new()));
        let call = Call::new("writeClipboard", Duration::from_secs(60), CancelToken::default());
        let renew = || {
            opened.set(opened.get() + 1);
            Ok(opened.get())
        };
        let push = |link: &i32| {
            pushed.borrow_mut().push(*link);
            Ok(())
        };
        let mut link = 0;
        push_until_taken(&mut link, renew, &touched, &call, push, |link| Ok(*link == 1)).expect("the second link works");
        assert_eq!((link, pushed.take()), (1, vec![0, 1]), "and it is kept for the next call");
        assert!(push_until_taken(&mut link, renew, &touched, &call, push, |_| Ok(false)).is_err());
        assert_eq!(pushed.take(), [1, 2, 3]);
    }
}
