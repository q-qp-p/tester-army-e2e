use super::super::adb::tests::{FakeAdb, call, packet, read_exact};
use super::super::protocol::tests::Wire;
use super::*;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::channel;

pub fn hello() -> Vec<u8> {
    let texts = ["16", "Pixel", "emulator", "osk", "en-US", "app_process"];
    let wire = texts.into_iter().fold(Wire::default().int(36), Wire::text);
    [1080, 2400, 420, 0].into_iter().fold(wire, Wire::int).0
}

pub fn answer(stream: &mut TcpStream, id: u32, status: u8, delivered: bool, body: &[u8]) {
    let frame = [&(body.len() as u32 + 6).to_be_bytes()[..], &id.to_be_bytes(), &[status, delivered.into()], body].concat();
    let _ = stream.write_all(&frame);
}

/// Reads one request: its id, its operation, and its arguments.
pub fn request(stream: &mut TcpStream) -> Option<(u32, u8, Vec<u8>)> {
    let mut length = [0; 4];
    stream.read_exact(&mut length).ok()?;
    let frame = read_exact(stream, u32::from_be_bytes(length) as usize);
    Some((u32::from_be_bytes(frame[..4].try_into().unwrap()), frame[4], frame[5..].to_vec()))
}

/// Takes a pushed file and says `OKAY`.
pub fn take_push(stream: &mut TcpStream) {
    loop {
        let header = read_exact(stream, 8);
        if &header[..4] == b"DONE" {
            let _ = stream.write_all(b"OKAY\0\0\0\0");
            return;
        }
        read_exact(stream, u32::from_le_bytes(header[4..].try_into().unwrap()) as usize);
    }
}

pub fn host_until_closed(stream: &mut TcpStream) {
    let _ = stream.write_all(&packet(1, b"INSTRUMENTATION_STATUS: e2e-ready=true\n"));
    let _ = std::io::copy(stream, &mut std::io::sink());
}

/// A device whose server answers with `serve`, once it said hello.
fn device(serve: impl Fn(&mut TcpStream, u32, u8, Vec<u8>) + Send + Sync + 'static) -> FakeAdb {
    FakeAdb::new(move |service, stream| {
        if service == "sync:" {
            take_push(stream);
        } else if service.starts_with("shell") {
            host_until_closed(stream);
        } else if service.starts_with("localabstract:") {
            while let Some((id, operation, arguments)) = request(stream) {
                if operation == Operation::Hello as u8 { answer(stream, id, 0, false, &hello()) } else { serve(stream, id, operation, arguments) }
            }
        }
    })
}

#[test]
fn a_device_that_refuses_the_dex_runs_the_apk() {
    let adb = FakeAdb::new(|service, stream| match service {
        "sync:" => {
            read_exact(stream, 8);
            let _ = stream.write_all(b"FAIL\x09\0\0\0read-only");
        }
        listing if listing.starts_with("abb_exec:package\0list") => write!(stream, "package:{} versionCode:1", artifacts::PACKAGE).unwrap(),
        install if install.starts_with("abb_exec:package\0install") => {
            assert_eq!(read_exact(stream, artifacts::APK.len()), artifacts::APK);
            let _ = stream.write_all(b"Success");
        }
        other if other.starts_with("shell") => host_until_closed(stream),
        other if other.starts_with("localabstract:") => {
            while let Some((id, ..)) = request(stream) {
                answer(stream, id, 0, false, &hello());
            }
        }
        _ => {}
    });
    let (agent, hello) = Agent::start(adb.device(), &call(5000)).unwrap();
    assert_eq!((agent.hosting, hello.model.as_str(), hello.avd.as_deref()), (Hosting::Instrumentation, "Pixel", Some("osk")));
    let services = adb.services();
    // The other version is removed first, since it cannot be replaced when it is newer.
    let steps: Vec<_> = services.iter().map(|service| service.split(['\0', ' ']).take(2).collect::<Vec<_>>().join(" ")).collect();
    assert_eq!(steps[..5], ["sync:", "abb_exec:package list", "abb_exec:package uninstall", "abb_exec:package install", "shell,v2,raw:am instrument"]);
}

#[test]
fn a_device_that_refuses_both_says_what_each_said() {
    let adb = FakeAdb::new(|service, stream| match service {
        "sync:" => take_push(stream),
        shell if shell.starts_with("shell") => {
            let _ = stream.write_all(&[packet(1, b"Killed by the vendor\n"), packet(3, &[137])].concat());
        }
        listing if listing.starts_with("abb_exec:package\0list") => {}
        _ => {
            let _ = stream.write_all(b"Failure [INSTALL_FAILED_USER_RESTRICTED]");
            let _ = stream.shutdown(std::net::Shutdown::Write);
            let _ = std::io::copy(stream, &mut std::io::sink());
        }
    });
    let failure = Agent::start(adb.device(), &call(5000)).err().unwrap();
    assert!(failure.message.contains("Killed by the vendor") && failure.message.contains("INSTALL_FAILED_USER_RESTRICTED"), "{}", failure.message);
}

#[test]
fn a_start_that_was_slow_or_lost_its_connection_installs_nothing() {
    assert!(did_not_start(DriverFailure::new(DriverErrorCode::Timeout, "openSession ran out of time")).retryable);
    let adb = FakeAdb::new(|service, stream| {
        if service == "sync:" {
            take_push(stream);
        }
    });
    let failure = Agent::start(adb.device(), &call(5000)).err().unwrap();
    assert_eq!((failure.code, failure.retryable), (DriverErrorCode::EngineFailure, true));
    assert!(!adb.services().iter().any(|service| service.starts_with("abb_exec:package")), "{:?}", adb.services());
}

#[test]
fn a_server_that_came_up_and_cannot_be_reached_installs_nothing() {
    let adb = FakeAdb::refusing(
        |service| service.starts_with("localabstract:").then_some("closed"),
        |service, stream| if service == "sync:" { take_push(stream) } else { host_until_closed(stream) },
    );
    let failure = Agent::start(adb.device(), &call(5000)).err().unwrap();
    assert_eq!((failure.code, failure.message.as_str()), (DriverErrorCode::EngineFailure, "test: ADB refused: closed"));
    assert!(!adb.services().iter().any(|service| service.starts_with("abb_exec:package")), "{:?}", adb.services());
}

#[test]
fn a_taken_uiautomation_place_is_waited_for() {
    let starts = AtomicUsize::new(0);
    let adb = FakeAdb::new(move |service, stream| match service {
        "sync:" => take_push(stream),
        shell if shell.starts_with("shell") => {
            if starts.fetch_add(1, Ordering::SeqCst) < 2 {
                let _ = stream.write_all(&[packet(1, b"UiAutomationService already registered!\n"), packet(3, &[1])].concat());
            } else {
                host_until_closed(stream);
            }
        }
        _ => {
            while let Some((id, ..)) = request(stream) {
                answer(stream, id, 0, false, &hello());
            }
        }
    });
    assert_eq!(Agent::start(adb.device(), &call(5000)).unwrap().0.hosting, Hosting::AppProcess);
}

#[test]
fn a_reply_that_comes_after_its_call_ended_answers_no_other() {
    let (release, released) = channel::<()>();
    let released = Mutex::new(released);
    let adb = device(move |stream, id, operation, _| {
        if operation == Operation::ReadClipboard as u8 {
            released.lock().unwrap().recv().unwrap();
        }
        answer(stream, id, 0, false, if operation == Operation::ReadClipboard as u8 { b"late" } else { b"now" });
    });
    let (mut agent, _) = Agent::start(adb.device(), &call(5000)).unwrap();
    let none = Arguments::default();
    assert_eq!(agent.request(Operation::ReadClipboard, &none, &call(60)).unwrap_err().code, DriverErrorCode::Timeout);
    release.send(()).unwrap();
    assert_eq!(agent.request(Operation::Foreground, &none, &call(5000)).unwrap(), b"now");
}

#[test]
fn a_gesture_whose_time_ends_behind_an_earlier_one_is_never_sent() {
    let (release, released) = channel::<()>();
    let (seen, gestures) = channel();
    let released = Mutex::new(released);
    let adb = device(move |stream, id, operation, _| {
        seen.send(operation).unwrap();
        if operation == Operation::Drag as u8 {
            released.lock().unwrap().recv().unwrap();
        }
        answer(stream, id, 0, true, b"");
    });
    let (mut agent, _) = Agent::start(adb.device(), &call(5000)).unwrap();
    let none = Arguments::default();
    let first = agent.request(Operation::Drag, &none, &call(60)).unwrap_err();
    let second = agent.request(Operation::Touch, &none, &call(60)).unwrap_err();
    assert_eq!([&first, &second].map(|failure| (failure.code, failure.delivered)), [(DriverErrorCode::Timeout, true), (DriverErrorCode::Timeout, false)]);
    release.send(()).unwrap();
    agent.request(Operation::Key, &none, &call(5000)).unwrap();
    assert_eq!(gestures.try_iter().collect::<Vec<_>>(), [Operation::Drag as u8, Operation::Key as u8]);
    assert_eq!(adb.services().iter().filter(|service| service.contains("app_process")).count(), 1, "it was slow, not gone");
}

#[test]
fn a_lost_change_counts_as_delivered_and_the_next_call_starts_the_server_again() {
    let adb = device(|stream, id, operation, _| {
        if operation == Operation::Key as u8 {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        } else {
            answer(stream, id, 0, false, b"back");
        }
    });
    let (mut agent, _) = Agent::start(adb.device(), &call(5000)).unwrap();
    let lost = agent.key(4, 0, KeyGoal::Focus, &call(5000)).unwrap_err();
    assert_eq!((lost.code, lost.delivered), (DriverErrorCode::EngineFailure, true));
    assert_eq!(agent.request(Operation::Foreground, &Arguments::default(), &call(5000)).unwrap(), b"back");
    assert_eq!(adb.services().iter().filter(|service| service.contains("app_process")).count(), 2);
}

#[test]
fn a_read_the_server_died_on_is_asked_again_once() {
    let deaths = AtomicUsize::new(0);
    let adb = device(move |stream, id, operation, _| {
        if operation == Operation::Apps as u8 || deaths.fetch_add(1, Ordering::SeqCst) == 0 {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        } else {
            answer(stream, id, 0, false, b"back");
        }
    });
    let (mut agent, _) = Agent::start(adb.device(), &call(5000)).unwrap();
    let none = Arguments::default();
    assert_eq!(agent.request(Operation::Foreground, &none, &call(5000)).unwrap(), b"back");
    assert!(agent.request(Operation::Apps, &none, &call(5000)).unwrap_err().retryable, "one that kills it each time is given up");
}

#[test]
fn a_refusal_keeps_its_meaning_and_whether_input_went_out() {
    let adb = device(|stream, id, _, _| answer(stream, id, 3, true, b"no text field has the focus"));
    let (mut agent, _) = Agent::start(adb.device(), &call(5000)).unwrap();
    let failure = agent.request(Operation::Focus, &Arguments::default(), &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert_eq!(failure.message, "test: no text field has the focus");
}
