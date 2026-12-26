//! The Objective-C runtime, with every failure turned into a `DriverFailure`.
//!
//! CoreSimulator, its proxies, and the accessibility classes are private: a selector that a new Xcode dropped raises an
//! exception, which would end the Node process. So nothing calls them outside `guard`.

use crate::types::{DriverFailure, Outcome};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
use objc2::{class, msg_send};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString, NSURL};
use std::ffi::{CStr, CString};
use std::panic::AssertUnwindSafe;
use std::path::Path;

pub type Id = Retained<AnyObject>;
pub type Dict = NSDictionary<AnyObject, AnyObject>;

pub const NIL: *mut AnyObject = std::ptr::null_mut();

/// An object that threads may share.
#[derive(Clone)]
pub struct Shared<T>(pub T);

// SAFETY: only objects that are safe to message from any thread are wrapped: CoreSimulator's own, which it uses from its
// queues and ours, its proxies, which marshal each call over XPC, and immutable Foundation values.
unsafe impl<T> Send for Shared<T> {}
unsafe impl<T> Sync for Shared<T> {}

unsafe extern "C" {
    fn dispatch_get_global_queue(identifier: isize, flags: usize) -> *mut AnyObject;
    fn clock_gettime_nsec_np(clock: libc::clockid_t) -> u64;
}

/// The user-interactive queue, so that an answer from the simulator never waits behind background work.
pub fn queue() -> *mut AnyObject {
    const USER_INTERACTIVE: isize = 0x21;
    unsafe { dispatch_get_global_queue(USER_INTERACTIVE, 0) }
}

/// The clock input events are stamped with.
pub fn uptime_ns() -> u64 {
    unsafe { clock_gettime_nsec_np(libc::CLOCK_UPTIME_RAW) }
}

pub fn load(path: &str) -> Outcome<()> {
    let name = CString::new(path).map_err(|_| DriverFailure::engine(format!("{path} is not a path")))?;
    if unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW) }.is_null() {
        let reason = unsafe { libc::dlerror() };
        let reason = if reason.is_null() { "no reason given".into() } else { unsafe { CStr::from_ptr(reason) }.to_string_lossy() };
        return Err(DriverFailure::engine(format!("could not load {path}: {reason}")));
    }
    Ok(())
}

pub fn class(name: &CStr) -> Outcome<&'static AnyClass> {
    AnyClass::get(name).ok_or_else(|| DriverFailure::engine(format!("the class {} is missing", name.to_string_lossy())))
}

/// Runs `work`, and answers a failure when it raises an Objective-C exception. A Rust panic goes on through it.
///
/// Nothing inside may use `catch_unwind`: an exception that reaches one ends the process.
pub fn guard<T>(what: &str, work: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    objc2::exception::catch(AssertUnwindSafe(work)).unwrap_or_else(|exception| {
        let reason = exception.map_or_else(|| "nil".into(), |exception| exception.to_string());
        Err(DriverFailure::engine(format!("{what} raised an exception: {reason}")))
    })
}

/// `guard` for a value that is only worth having, such as a name in a message.
pub fn guarded<T: Default>(work: impl FnOnce() -> T) -> T {
    guard("a read", || Ok(work())).unwrap_or_default()
}

pub fn ns(text: &str) -> Retained<NSString> {
    NSString::from_str(text)
}

pub fn number(value: bool) -> Retained<NSNumber> {
    NSNumber::new_bool(value)
}

pub fn responds(object: &AnyObject, selector: Sel) -> bool {
    guarded(|| unsafe { msg_send![object, respondsToSelector: selector] })
}

/// A string property, `None` when it is nil.
pub fn string_of(object: &AnyObject, selector: Sel) -> Option<String> {
    guarded(|| {
        let text: Option<Id> = unsafe { msg_send![object, performSelector: selector] };
        text.and_then(|text| text.downcast_ref::<NSString>().map(ToString::to_string))
    })
}

pub fn dict(pairs: &[(&str, &AnyObject)]) -> Retained<NSDictionary<NSString, AnyObject>> {
    let keys: Vec<_> = pairs.iter().map(|(key, _)| ns(key)).collect();
    let keys: Vec<&NSString> = keys.iter().map(|key| &**key).collect();
    let values: Vec<&AnyObject> = pairs.iter().map(|(_, value)| *value).collect();
    NSDictionary::from_slices(&keys, &values)
}

pub fn strings<'a>(items: impl IntoIterator<Item = &'a str>) -> Retained<NSArray<NSString>> {
    NSArray::from_retained_slice(&items.into_iter().map(ns).collect::<Vec<_>>())
}

pub fn as_dict(object: &AnyObject) -> Option<&Dict> {
    // SAFETY: a dictionary of unknown contents is one of any objects.
    object.downcast_ref::<NSDictionary>().map(|dictionary| unsafe { &*std::ptr::from_ref(dictionary).cast::<Dict>() })
}

pub fn entry(dictionary: &Dict, key: &str) -> Option<Id> {
    dictionary.objectForKey(&ns(key))
}

pub fn entry_text(dictionary: &Dict, key: &str) -> Option<String> {
    entry(dictionary, key)?.downcast_ref::<NSString>().map(ToString::to_string)
}

/// The dictionary a property list holds.
pub fn read_plist(path: &Path) -> Option<Id> {
    unsafe { msg_send![class!(NSDictionary), dictionaryWithContentsOfURL: &*file_url(&path.to_string_lossy())] }
}

pub fn file_url(path: &str) -> Retained<NSURL> {
    NSURL::fileURLWithPath(&ns(path))
}

/// A path out of a value that is a file URL, or the text of one.
pub fn path_of(value: &AnyObject) -> Option<String> {
    if let Some(url) = value.downcast_ref::<NSURL>() {
        return url.path().map(|path| path.to_string());
    }
    let text = value.downcast_ref::<NSString>()?.to_string();
    if !text.starts_with("file:") {
        return Some(text);
    }
    NSURL::URLWithString(&ns(&text))?.path().map(|path| path.to_string())
}

/// What an `NSError` says, its causes included.
pub fn error_text(error: &AnyObject) -> String {
    guarded(|| {
        let mut said: Vec<String> = Vec::new();
        let mut next = unsafe { Retained::retain(std::ptr::from_ref(error).cast_mut()) };
        while let Some(error) = next.take() {
            if said.len() > 6 {
                break;
            }
            let info: Option<Id> = unsafe { msg_send![&*error, userInfo] };
            let description: Option<Retained<NSString>> = unsafe { msg_send![&*error, localizedDescription] };
            let mut add = |text: Option<String>| {
                let text = text.map(|text| text.trim().trim_end_matches('.').to_owned()).filter(|text| !text.is_empty());
                if let Some(text) = text.filter(|text| !said.iter().any(|known| known.contains(text.as_str()))) {
                    said.push(text);
                }
            };
            add(description.map(|text| text.to_string()));
            if let Some(info) = info.as_deref().and_then(as_dict) {
                add(entry_text(info, "NSLocalizedFailureReason"));
                next = entry(info, "NSUnderlyingError");
            }
        }
        said.join(": ")
    })
}

/// The failure behind an `error:` argument.
pub fn failure(what: &str, error: *mut AnyObject) -> DriverFailure {
    // SAFETY: the argument is nil, or an error the current autorelease pool keeps alive.
    match unsafe { error.as_ref() } {
        Some(error) => DriverFailure::engine(format!("{what}: {}", error_text(error))),
        None => DriverFailure::engine(format!("{what} failed, and gave no reason")),
    }
}

/// `value` from a method that answers nil and an error.
pub fn some_or<T>(value: Option<T>, what: &str, error: *mut AnyObject) -> Outcome<T> {
    value.ok_or_else(|| failure(what, error))
}

pub fn ok_or(done: Bool, what: &str, error: *mut AnyObject) -> Outcome<()> {
    if done.as_bool() { Ok(()) } else { Err(failure(what, error)) }
}

/// Calls a method that answers `BOOL` and takes an `error:` last, inside `guard`.
macro_rules! attempt {
    ($what:expr, $object:expr, $($name:ident : $argument:expr),+ $(,)?) => {
        $crate::ios_sim::objc::guard($what, || {
            let mut error = $crate::ios_sim::objc::NIL;
            let done: objc2::runtime::Bool = unsafe { objc2::msg_send![$object, $($name: $argument,)+ error: &mut error] };
            $crate::ios_sim::objc::ok_or(done, $what, error)
        })
    };
}
pub(super) use attempt;

/// Calls a method that answers `BOOL` and takes an error alone, inside `guard`.
macro_rules! attempt_plain {
    ($what:expr, $object:expr, $name:ident) => {
        $crate::ios_sim::objc::guard($what, || {
            let mut error = $crate::ios_sim::objc::NIL;
            let done: objc2::runtime::Bool = unsafe { objc2::msg_send![$object, $name: &mut error] };
            $crate::ios_sim::objc::ok_or(done, $what, error)
        })
    };
}
pub(super) use attempt_plain;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::panic_text;

    #[test]
    fn an_exception_becomes_a_failure_that_names_the_call() {
        let raised = guard("reading an empty array", || {
            let array = NSArray::<AnyObject>::new();
            let first: Option<Id> = unsafe { msg_send![&*array, objectAtIndex: 3usize] };
            Ok(first.is_some())
        });
        let failure = raised.expect_err("index 3 is out of bounds");
        assert!(failure.message.starts_with("reading an empty array raised an exception"), "{}", failure.message);
        assert!(!failure.delivered);
    }

    #[test]
    fn a_panic_goes_through_a_guard_as_a_panic() {
        let caught = std::panic::catch_unwind(|| guard("a read", || -> Outcome<()> { panic!("a bug") }));
        assert_eq!(panic_text(&*caught.expect_err("it panicked")), "a bug");
    }

    #[test]
    fn an_error_is_told_with_its_causes_and_no_repeats() {
        let make = |text: &str, reason: &str, cause: Option<&AnyObject>| -> Id {
            let (text, reason) = (ns(text), ns(reason));
            let mut pairs: Vec<(&str, &AnyObject)> = vec![("NSLocalizedDescription", &text), ("NSLocalizedFailureReason", &reason)];
            if let Some(cause) = cause {
                pairs.push(("NSUnderlyingError", cause));
            }
            unsafe { msg_send![class!(NSError), errorWithDomain: &*ns("test"), code: 3isize, userInfo: &*dict(&pairs)] }
        };
        let cause = make("The request was denied.", "found nothing to terminate", None);
        let error = make("The request was denied.", "", Some(&cause));
        assert_eq!(error_text(&error), "The request was denied: found nothing to terminate");
    }
}
