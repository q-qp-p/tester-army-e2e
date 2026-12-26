use super::*;
use crate::call::CancelToken;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

type Heard = Arc<Mutex<Vec<String>>>;

/// A console that answers each line with `answer`, and says nothing for `None`.
fn console(greeting: &'static str, answer: impl Fn(&str) -> Option<&'static str> + Send + 'static) -> (u16, Heard) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let heard = Heard::default();
    let log = heard.clone();
    thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        write!(stream, "{greeting}\r\n").unwrap();
        for line in BufReader::new(stream.try_clone().unwrap()).lines() {
            let Ok(line) = line else { return };
            log.lock().unwrap().push(line.clone());
            if let Some(answer) = answer(&line) {
                write!(stream, "{answer}\r\n").unwrap();
            }
        }
    });
    (port, heard)
}

fn call(ms: u64) -> Call {
    Call::new("test", Duration::from_millis(ms), CancelToken::default())
}

#[test]
fn a_locked_console_takes_the_token_and_a_wrong_one_is_never_repeated() {
    let greeting = "Android Console: Authentication required\r\nAndroid Console: type 'auth <auth_token>' to authenticate\r\nOK";
    let answer = |line: &str| Some(if line == "auth s3cret" { "Android Console: type 'help'\r\nOK" } else { "KO: authentication token does not match" });
    let token = std::env::temp_dir().join(format!("e2e-console-token-{}", std::process::id()));
    std::fs::write(&token, "s3cret\n").unwrap();
    assert!(Console::open_with(console(greeting, answer).0, Some(&token), &call(5000)).is_ok());
    std::fs::write(&token, "wr0ng").unwrap();
    let refused = Console::open_with(console(greeting, answer).0, Some(&token), &call(5000)).err().unwrap();
    std::fs::remove_file(&token).unwrap();
    assert!(refused.hint.unwrap().contains(".emulator_console_auth_token"));
    assert!(!refused.message.contains("wr0ng"));
}

#[test]
fn a_place_is_sent_longitude_first() {
    let (port, heard) = console("OK", |_| Some("OK"));
    Console::open_with(port, None, &call(5000)).unwrap().set_location(50.0614, 19.9366, &call(5000)).unwrap();
    assert_eq!(*heard.lock().unwrap(), ["geo fix 19.9366 50.0614"]);
}

#[test]
fn a_shake_that_is_cancelled_still_puts_the_sensor_back() {
    let token = CancelToken::default();
    let cancel = token.clone();
    let (port, heard) = console("OK", move |line| {
        if line.contains("-20") {
            cancel.cancel();
        }
        Some(if line.starts_with("sensor get") { "acceleration = 0:9.77631:0.812349\r\nOK" } else { "OK" })
    });
    let shaking = Call::new("shake", Duration::from_secs(5), token);
    let failure = Console::open_with(port, None, &shaking).unwrap().shake(&shaking).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    assert_eq!(heard.lock().unwrap()[1], "sensor set acceleration 20:9.77631:0.812349");
    let is_back = || Ok(heard.lock().unwrap().last().is_some_and(|line| line == "sensor set acceleration 0:9.77631:0.812349").then_some(()));
    let restored = call(5000).until(Duration::from_secs(5), Duration::from_millis(1), is_back).unwrap();
    assert!(restored.is_some(), "{:?}", heard.lock().unwrap());
}

#[test]
fn a_fingerprint_that_is_cancelled_still_lifts_the_finger() {
    let token = CancelToken::default();
    let cancel = token.clone();
    let (port, heard) = console("OK", move |line| {
        // The touch is out, and no answer to it comes.
        if line.starts_with("finger touch") {
            cancel.cancel();
            return None;
        }
        Some("OK")
    });
    let touching = Call::new("fingerprint", Duration::from_secs(5), token);
    let failure = Console::open_with(port, None, &touching).unwrap().touch_fingerprint(true, &touching).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    assert_eq!(*heard.lock().unwrap(), ["finger touch 1", "finger remove"]);
}

#[test]
fn a_fingerprint_is_out_unless_the_console_itself_refused_it() {
    let (port, heard) = console("OK", |_| Some("KO: no fingerprint sensor"));
    let refused = Console::open_with(port, None, &call(5000)).unwrap().touch_fingerprint(true, &call(5000)).unwrap_err();
    assert!(!refused.delivered && refused.message.contains("no fingerprint sensor"), "{refused:?}");
    assert_eq!(*heard.lock().unwrap(), ["finger touch 1"]);

    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        stream.write_all(b"OK\r\n").unwrap();
        BufReader::new(stream).read_line(&mut String::new()).unwrap();
    });
    let lost = Console::open_with(port, None, &call(5000)).unwrap().touch_fingerprint(true, &call(5000)).unwrap_err();
    assert_eq!((lost.code, lost.delivered), (DriverErrorCode::EngineFailure, true));
}

#[test]
fn only_an_enabled_hinge_folds() {
    let hinge = |status: &'static str| Console::open_with(console("OK", move |_| Some(status)).0, None, &call(5000)).unwrap().has_hinge(&call(5000)).unwrap();
    assert!(hinge("acceleration: enabled.\r\nhinge-angle0: enabled.\r\nOK"));
    assert!(!hinge("acceleration: enabled.\r\nhinge-angle0: disabled.\r\nOK"));
}

/// `posture` on an emulator with no hinge.
#[test]
fn a_command_that_is_never_answered_ends_with_the_call() {
    let (port, _) = console("OK", |_| None);
    let failure = Console::open_with(port, None, &call(5000)).unwrap().set_posture(Posture::Closed, &call(60)).unwrap_err();
    assert_eq!(failure.code, DriverErrorCode::Timeout);
}

#[test]
fn a_serial_names_the_console_port() {
    assert_eq!(["emulator-5554", "R58M123", "10.0.0.2:5555", "emulator-x"].map(port_of), [Some(5554), None, None, None]);
}
