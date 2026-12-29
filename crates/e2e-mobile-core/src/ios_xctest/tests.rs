//! The client and the session against a runner that a test scripts.

use super::client::{Client, Effect, Link, Route};
use super::protocol::{prove, reply_frame};
use super::session::{Host, Session};
use super::*;
use crate::call::CancelToken;
use crate::driver::MobileSession;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TOKEN: &str = "0123456789abcdef";

enum Answer {
    Json(Value),
    Bytes(Vec<u8>),
    Refuse(&'static str, bool),
    /// Closes the connection with no answer.
    Hang,
    /// Leaves the request without an answer, and the connection open.
    Silence,
}

struct Runner {
    port: u16,
    seen: Receiver<Value>,
}

impl Runner {
    /// Serves one client after another. `answer` gets each request and how many came before it.
    fn start(mut answer: impl FnMut(&Value, usize) -> Answer + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (sender, seen) = channel();
        std::thread::spawn(move || {
            let mut count = 0;
            for stream in listener.incoming().flatten() {
                serve(stream, &sender, &mut count, &mut answer);
            }
        });
        Self { port, seen }
    }

    fn link(&self) -> Link {
        Link { route: Route::Tcp { host: "127.0.0.1".into(), port: self.port }, token: TOKEN.into() }
    }

    fn client(&self) -> Client {
        Client::new(self.link(), None)
    }

    fn session(&self) -> Session {
        Session::new(self.link(), 3.0, Arc::new(Mac::default()), |_: &Call| Err(DriverFailure::engine("it stays gone").retryable()))
    }

    /// The requests so far, without their token.
    fn requests(&self) -> Vec<Value> {
        self.seen.try_iter().collect()
    }

    fn ops(&self) -> Vec<String> {
        self.requests().iter().map(|request| request["op"].as_str().unwrap_or_default().to_owned()).collect()
    }
}

fn serve(mut stream: TcpStream, seen: &Sender<Value>, count: &mut usize, answer: &mut impl FnMut(&Value, usize) -> Answer) {
    let mut first = [0; 4];
    while stream.read_exact(&mut first).is_ok() {
        let mut body = vec![0; u32::from_be_bytes(first) as usize];
        stream.read_exact(&mut body).unwrap();
        let mut request: Value = serde_json::from_slice(&body).unwrap();
        let token = request.as_object_mut().unwrap().remove("token");
        if request["op"] == "hello" {
            assert_eq!(token, None);
            let proof = json!({ "proof": prove(TOKEN, request["nonce"].as_str().unwrap()) });
            stream.write_all(&reply_frame(true, &proof.to_string(), b"")).unwrap();
            continue;
        }
        assert_eq!(token, Some(TOKEN.into()));
        let _ = seen.send(request.clone());
        let frame = match answer(&request, *count) {
            Answer::Json(value) => reply_frame(true, &value.to_string(), b""),
            Answer::Bytes(bytes) => reply_frame(true, "null", &bytes),
            Answer::Refuse(code, delivered) => reply_frame(false, &json!({ "code": code, "message": "no", "delivered": delivered }).to_string(), b""),
            Answer::Hang => {
                *count += 1;
                return;
            }
            Answer::Silence => {
                *count += 1;
                continue;
            }
        };
        *count += 1;
        stream.write_all(&frame).unwrap();
    }
}

fn call(timeout: u64) -> Call {
    Call::new("tap", Duration::from_millis(timeout), CancelToken::default())
}

fn tap() -> Value {
    json!({ "op": "tap", "x": 1, "y": 2 })
}

#[test]
fn a_read_whose_answer_was_lost_is_asked_again() {
    let runner = Runner::start(|_, count| if count == 0 { Answer::Hang } else { Answer::Json(json!(true)) });
    assert!(runner.client().send(Effect::Read, json!({ "op": "ping" }), &call(5000)).unwrap().read::<bool>().unwrap());
    assert_eq!(runner.ops(), ["ping", "ping"]);
}

#[test]
fn input_whose_answer_was_lost_is_delivered_and_never_sent_twice() {
    let runner = Runner::start(|_, _| Answer::Hang);
    let failure = runner.client().send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.code, failure.delivered, failure.retryable), (DriverErrorCode::EngineFailure, true, false));
    assert_eq!(runner.ops(), ["tap"]);
}

#[test]
fn input_still_out_when_the_time_ends_is_delivered_and_a_read_is_not() {
    let runner = Runner::start(|_, _| Answer::Silence);
    let failure = |effect| runner.client().send(effect, tap(), &call(120)).err().unwrap();
    let (act, read) = (failure(Effect::Act), failure(Effect::Read));
    assert_eq!((act.code, act.delivered), (DriverErrorCode::Timeout, true));
    assert_eq!((read.code, read.delivered), (DriverErrorCode::Timeout, false));
}

#[test]
fn a_cancel_ends_a_request_that_is_still_out() {
    let runner = Runner::start(|_, _| Answer::Silence);
    let token = CancelToken::default();
    let cancelled = Call::new("tap", Duration::from_secs(60), token.clone());
    let mut client = runner.client();
    let started = Instant::now();
    let sending = std::thread::spawn(move || client.send(Effect::Act, tap(), &cancelled).err().unwrap());
    runner.seen.recv().unwrap();
    token.cancel();
    let failure = sending.join().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    assert!(started.elapsed() < Duration::from_secs(30));
}

#[test]
fn a_busy_runner_is_waited_for_and_then_gets_the_input_once() {
    let runner = Runner::start(|_, count| if count < 3 { Answer::Refuse("BUSY", false) } else { Answer::Json(Value::Null) });
    runner.client().send(Effect::Act, tap(), &call(5000)).unwrap();
    assert_eq!(runner.ops().len(), 4);

    // The first request finds it busy, and from then on nothing answers, so the time ends before the input is sent again.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port() }, token: TOKEN.into() };
    let (sender, seen) = channel();
    let taken = std::thread::spawn(move || {
        serve(listener.accept().unwrap().0, &sender, &mut 0, &mut |_, _| Answer::Refuse("BUSY", false));
        listener
    });
    let failure = Client::new(link, None).send(Effect::Act, tap(), &call(1500)).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert!(failure.message.contains("another client"));
    assert_eq!(seen.iter().count(), 1);
    drop(taken.join().unwrap());
}

#[test]
fn a_runner_that_is_gone_is_started_again_before_the_input() {
    let gone = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let runner = Runner::start(|_, _| Answer::Json(Value::Null));
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: gone }, token: TOKEN.into() };
    let failure = Client::new(link.clone(), None).send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.delivered, failure.retryable), (false, true));
    let started = runner.link();
    Client::new(link, Some(Box::new(move |_, _| Ok(started.clone())))).send(Effect::Act, tap(), &call(5000)).unwrap();
    assert_eq!(runner.ops(), ["tap"]);
}

#[test]
fn input_is_not_out_when_the_app_does_not_come_back_with_its_runner() {
    let gone = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: gone }, token: TOKEN.into() };
    let restart = |_: Option<&str>, _: &Call| Err(DriverFailure::engine("the app did not start").delivered());
    let failure = Client::new(link, Some(Box::new(restart))).send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.message.as_str(), failure.delivered), ("the app did not start", false));
}

#[test]
fn a_screenshot_comes_whole_with_the_scale_the_session_opened_with() {
    let png = [b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".as_slice(), &1206u32.to_be_bytes(), &2622u32.to_be_bytes(), &[7; 300_000]].concat();
    let sent = png.clone();
    let runner = Runner::start(move |_, _| Answer::Bytes(sent.clone()));
    // As a phone, whose status bar stays as it is.
    let params = ScreenshotParams { normalize_status_bar: true };
    let taken = runner.session().screenshot(&params, &call(5000)).unwrap();
    assert_eq!((taken.width, taken.height, taken.scale), (1206, 2622, 3.0));
    assert!(taken.data == png);
    assert_eq!(runner.ops(), ["screenshot"]);
}

/// A screen of one window with these rows in it.
fn screen(app: &str, rows: Vec<Value>) -> Value {
    let mut nodes = vec![json!([0, 2, 0, 0, 0, 400, 800, "", "Shop"]), json!([1, 4, 0, 0, 0, 400, 800])];
    nodes.extend(rows);
    json!({ "app": app, "orientation": 1, "scale": 3.0, "screen": [400, 800], "truncated": false, "nodes": nodes })
}

fn field(value: &str, focused: bool) -> Value {
    json!([2, 49, if focused { 4 } else { 0 }, 20, 100, 360, 40, "email", "", value, "you@example.com"])
}

fn fill(text: &str) -> FillParams {
    FillParams { point: Point { x: 200.0, y: 120.0 }, target: None, text: text.into(), sensitive: false, key_delay_ms: None }
}

/// A field that a tap focuses and that takes keys at its end, or after `caret` characters.
fn typing(value: &str, focused: bool, caret: Option<usize>) -> Runner {
    let row = |text: &str, focused| field(if text.is_empty() { "you@example.com" } else { text }, focused);
    typing_into(row, value, focused, caret).0
}

/// The same for a password field, with what is really in it.
fn typing_a_secret(value: &str, caret: Option<usize>) -> (Runner, Arc<Mutex<String>>) {
    let row = |text: &str, focused| {
        let shown = if text.is_empty() { "Password".to_owned() } else { "\u{2022}".repeat(text.len()) };
        json!([2, 50, if focused { 4 } else { 0 }, 20, 100, 360, 40, "password", "", shown, "Password"])
    };
    typing_into(row, value, false, caret)
}

fn typing_into(row: impl Fn(&str, bool) -> Value + Send + 'static, value: &str, mut focused: bool, mut caret: Option<usize>) -> (Runner, Arc<Mutex<String>>) {
    let content = Arc::new(Mutex::new(value.to_owned()));
    let shared = Arc::clone(&content);
    let mut selected = false;
    let runner = Runner::start(move |request, _| {
        let mut text = shared.lock().unwrap();
        match request["op"].as_str().unwrap() {
            "snapshot" => return Answer::Json(screen("com.example.shop", vec![row(&text, focused)])),
            "tap" => focused = true,
            "multi_tap" => selected = true,
            "type_text" => {
                for key in request["text"].as_str().unwrap().chars() {
                    if std::mem::take(&mut selected) {
                        text.clear();
                        caret = None;
                        if key == '\u{8}' {
                            continue;
                        }
                    }
                    let at = caret.unwrap_or(text.len());
                    if key == '\u{8}' {
                        if at > 0 {
                            text.remove(at - 1);
                            caret = caret.map(|at| at - 1);
                        }
                    } else {
                        text.insert(at, key);
                        caret = caret.map(|at| at + 1);
                    }
                }
            }
            _ => {}
        }
        Answer::Json(Value::Null)
    });
    (runner, content)
}

fn value_after(runner: &Runner, session: &mut Session) -> (Option<String>, Vec<String>) {
    let ops = runner.ops().into_iter().filter(|op| op != "snapshot").collect();
    let snapshot = session.snapshot(&SnapshotParams { interactive_only: false, for_screenshot: None }, &call(5000)).unwrap();
    let field = snapshot.nodes.into_iter().find(|node| node.role == "TextField").unwrap();
    (field.value.filter(|_| !field.hint_showing), ops)
}

#[test]
fn a_fill_replaces_what_the_field_holds() {
    let runner = typing("old", false, None);
    let mut session = runner.session();
    session.fill(&fill("new"), &call(5000)).unwrap();
    assert_eq!(value_after(&runner, &mut session), (Some("new".into()), vec!["tap".into(), "type_text".into()]));
    // It has the focus now, and a tap would only move the caret.
    session.fill(&fill(""), &call(5000)).unwrap();
    assert_eq!(value_after(&runner, &mut session), (None, vec!["type_text".into()]));
}

#[test]
fn text_that_is_the_same_as_the_placeholder_is_replaced_too() {
    const HINT: &str = "you@example.com";
    let row = |text: &str, focused| field(if text.is_empty() { HINT } else { text }, focused);
    for caret in [None, Some(3)] {
        for text in ["ada", HINT, ""] {
            let (runner, content) = typing_into(row, HINT, false, caret.filter(|_| !text.is_empty()));
            runner.session().fill(&fill(text), &call(20_000)).unwrap();
            assert_eq!(*content.lock().unwrap(), text, "the caret at {caret:?}");
        }
    }
    // An empty field looks the same, and an app may leave it on a backspace.
    let (runner, content) = typing_into(row, "", false, None);
    runner.session().fill(&fill("ada"), &call(20_000)).unwrap();
    assert_eq!(*content.lock().unwrap(), "ada");
    let keys: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").map(|request| request["text"].clone()).collect();
    assert_eq!(keys, [json!("ada")]);

    let dots = |text: &str, focused| {
        let shown = "\u{2022}".repeat(if text.is_empty() { 3 } else { text.len() });
        json!([2, 50, if focused { 4 } else { 0 }, 20, 100, 360, 40, "password", "", shown, "\u{2022}\u{2022}\u{2022}"])
    };
    let (runner, content) = typing_into(dots, "abc", false, None);
    runner.session().fill(&FillParams { sensitive: true, ..fill("secret") }, &call(20_000)).unwrap();
    assert_eq!(*content.lock().unwrap(), "secret");
}

#[test]
fn a_fill_with_the_caret_inside_the_old_text_leaves_none_of_it() {
    let runner = typing("old text", false, Some(3));
    let mut session = runner.session();
    session.fill(&fill("new"), &call(5000)).unwrap();
    assert_eq!(value_after(&runner, &mut session), (Some("new".into()), ["tap", "type_text", "multi_tap", "type_text", "type_text"].map(Into::into).into()));
}

#[test]
fn text_that_lost_a_key_is_typed_again_slowly() {
    for secret in [false, true] {
        let content = Arc::new(Mutex::new(String::new()));
        let (shared, mut typed) = (Arc::clone(&content), 0);
        let runner = Runner::start(move |request, _| {
            let mut text = shared.lock().unwrap();
            match request["op"].as_str().unwrap() {
                "snapshot" if secret => {
                    let row = json!([2, 50, 4, 20, 100, 360, 40, "password", "", "\u{2022}".repeat(text.len()), "Password"]);
                    return Answer::Json(screen("com.example.shop", vec![row]));
                }
                "snapshot" => return Answer::Json(screen("com.example.shop", vec![field(if text.is_empty() { "you@example.com" } else { &text }, true)])),
                "type_text" => {
                    let keys = request["text"].as_str().unwrap();
                    if keys.starts_with('\u{8}') {
                        text.clear();
                    } else {
                        typed += 1;
                        text.push_str(&if typed == 1 { keys.replacen('e', "", 1) } else { keys.to_owned() });
                    }
                }
                _ => {}
            }
            Answer::Json(Value::Null)
        });
        runner.session().fill(&fill("tester"), &call(5000)).unwrap();
        assert_eq!(*content.lock().unwrap(), "tester");
        let rates: Vec<_> =
            runner.requests().into_iter().filter(|request| request["text"] == "tester").map(|request| request["rate"].as_u64().unwrap()).collect();
        assert!(rates.len() == 2 && rates[1] < rates[0], "{rates:?}");
    }
}

/// What a form holds, and which of its fields has the focus.
struct Form {
    kind: u32,
    values: Vec<String>,
    focused: usize,
}

/// A form of unnamed fields, one below the other, that hands each request's keys to `takes`. A backspace erases a character.
fn form(kind: u32, values: &[&str], mut takes: impl FnMut(&mut Form, &str) + Send + 'static) -> (Runner, Arc<Mutex<Form>>) {
    let form = Arc::new(Mutex::new(Form { kind, values: values.iter().map(|value| (*value).to_owned()).collect(), focused: 0 }));
    let shared = Arc::clone(&form);
    let runner = Runner::start(move |request, _| {
        let mut form = shared.lock().unwrap();
        match request["op"].as_str().unwrap() {
            "snapshot" => {
                let row =
                    |(at, value): (usize, &String)| json!([2, form.kind, if form.focused == at { 4 } else { 0 }, 20, 100 + 100 * at, 360, 40, "", "", value]);
                return Answer::Json(screen("com.example.shop", form.values.iter().enumerate().map(row).collect()));
            }
            "type_text" => {
                let keys = request["text"].as_str().unwrap();
                let text = keys.trim_start_matches('\u{8}');
                let at = form.focused;
                for _ in 0..keys.len() - text.len() {
                    form.values[at].pop();
                }
                if !text.is_empty() {
                    takes(&mut form, text);
                }
            }
            _ => {}
        }
        Answer::Json(Value::Null)
    });
    (runner, form)
}

/// The texts that went out, each without the backspaces before it.
fn typed_into(runner: &Runner) -> Vec<String> {
    let texts = runner.requests().into_iter().filter(|request| request["op"] == "type_text");
    texts.map(|request| request["text"].as_str().unwrap().trim_start_matches('\u{8}').to_owned()).filter(|text| !text.is_empty()).collect()
}

#[test]
fn a_field_that_the_app_moves_on_to_is_neither_erased_nor_typed_into() {
    // A code that goes on after its last digit, and a line break that goes on to the next field.
    for (kind, text, next) in [(49, "1234", "1"), (49, "anna\n", "ann"), (50, "1234", "1")] {
        let (runner, form) = form(kind, &["", next], |form, keys| {
            form.values[0].push_str(keys.trim_end());
            form.focused = 1;
        });
        runner.session().fill(&fill(text), &call(20_000)).unwrap();
        assert_eq!(form.lock().unwrap().values, [text.trim_end(), next]);
        assert_eq!(typed_into(&runner), [text]);
    }
}

#[test]
fn a_long_text_stops_at_the_part_after_which_the_app_moved_on() {
    for kind in [49, 50] {
        let (runner, form) = form(kind, &["", ""], |form, keys| {
            form.values[form.focused].push_str(keys);
            form.focused = 1;
        });
        let slow = FillParams { key_delay_ms: Some(80), ..fill("1234567890123") };
        let failure = runner.session().fill(&slow, &call(20_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
        assert_eq!(form.lock().unwrap().values, ["123456789012", ""]);
    }
}

#[test]
fn a_field_that_only_the_last_erase_empties_is_filled() {
    for (paragraphs, filled) in [(12, true), (13, false)] {
        let (mut held, mut selected) = (vec!["x".repeat(20); paragraphs], false);
        let runner = Runner::start(move |request, _| {
            match request["op"].as_str().unwrap() {
                "snapshot" => return Answer::Json(screen("com.example.shop", vec![json!([2, 52, 4, 20, 100, 360, 40, "note", "", held.join("\n")])])),
                "multi_tap" => selected = true,
                "type_text" if std::mem::take(&mut selected) => drop(held.pop()),
                "type_text" => held.push(request["text"].as_str().unwrap().to_owned()),
                _ => {}
            }
            Answer::Json(Value::Null)
        });
        let outcome = runner.session().fill(&fill("new"), &call(20_000));
        assert_eq!(outcome.map_err(|failure| failure.code), if filled { Ok(()) } else { Err(DriverErrorCode::ElementNotActionable) });
        assert_eq!(typed_into(&runner), if filled { vec!["new"] } else { vec![] });
    }
}

#[test]
fn a_full_field_keeps_what_it_has_and_one_that_lost_its_last_keys_gets_them() {
    for kind in [49, 50] {
        let (runner, form) = form(kind, &[""], |form, keys| {
            form.values[0].push_str(keys);
            form.values[0].truncate(4);
        });
        runner.session().fill(&fill("123456"), &call(20_000)).unwrap();
        assert_eq!(form.lock().unwrap().values, ["1234"]);
        assert_eq!(typed_into(&runner), ["123456", "5"], "the text is not typed twice");
    }
    let mut first = true;
    let (runner, form) = form(49, &[""], move |form, keys| form.values[0].push_str(if std::mem::take(&mut first) { "1234" } else { keys }));
    runner.session().fill(&fill("123456"), &call(20_000)).unwrap();
    assert_eq!(form.lock().unwrap().values, ["123456"]);
    assert_eq!(typed_into(&runner), ["123456", "5", "6"]);
}

#[test]
fn text_that_loses_a_key_twice_is_a_failure_and_not_typed_a_third_time() {
    for kind in [49, 50] {
        let (runner, _) = form(kind, &[""], |form, keys| form.values[0].push_str(&keys.replacen('2', "", 1)));
        let failure = runner.session().fill(&fill("1234"), &call(20_000)).unwrap_err();
        assert!(failure.delivered && !failure.message.contains("124"), "{}", failure.message);
        assert_eq!(typed_into(&runner).iter().filter(|text| *text == "1234").count(), 2);
    }
}

#[test]
fn a_field_that_drops_every_key_is_a_failure() {
    let (runner, _) = form(49, &[""], |form, keys| form.values[0].extend(keys.chars().filter(char::is_ascii_digit)));
    let failure = runner.session().fill(&fill("abc"), &call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert_eq!(typed_into(&runner), ["abc"]);
}

#[test]
fn a_fill_of_something_that_takes_no_focus_fails_and_types_nothing() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![json!([2, 9, 0, 20, 100, 360, 40, "", "Buy"])])),
        _ => Answer::Json(Value::Null),
    });
    let failure = runner.session().fill(&fill("new"), &call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert!(!runner.ops().contains(&"type_text".into()));
}

#[test]
fn text_is_typed_only_into_something_that_has_the_focus() {
    let runner = typing("", false, None);
    let mut session = runner.session();
    let hello = TypeParams { text: "hello".into(), sensitive: true, key_delay_ms: None };
    assert_eq!(session.type_text(&hello, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    session.tap(&TapParams { point: Point { x: 200.0, y: 120.0 }, target: None }, &call(5000)).unwrap();
    runner.requests();
    session.type_text(&hello, &call(5000)).unwrap();
    let typed = runner.requests().pop().unwrap();
    assert_eq!((&typed["op"], &typed["text"], &typed["sensitive"]), (&json!("type_text"), &json!("hello"), &json!(true)));
}

/// The home screen's own icons are in SpringBoard's tree behind its alert.
fn prompt() -> Vec<Value> {
    vec![
        json!([2, 44, 0, 20, 500, 60, 60, "", "Maps"]),
        json!([2, 7, 0, 60, 300, 280, 180, "", "Allow \u{201c}Shop\u{201d} to use the microphone?"]),
        json!([3, 9, 0, 70, 430, 120, 40, "", "Don\u{2019}t Allow"]),
        json!([3, 9, 0, 210, 430, 120, 40, "", "Allow"]),
    ]
}

#[test]
fn a_system_alert_is_shown_over_the_app_and_answered_by_its_labels() {
    let mut up = true;
    let runner = Runner::start(move |request, _| {
        let app = vec![json!([2, 9, 0, 20, 100, 360, 40, "", "Record"])];
        match request["op"].as_str().unwrap() {
            "snapshot" if up && request["app"].is_null() => Answer::Json(screen("com.apple.springboard", prompt())),
            "snapshot" => Answer::Json(screen("com.example.shop", app)),
            "foreground_app" if up && request["app"].is_null() => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
            "foreground_app" => Answer::Json(json!({ "bundleId": "com.example.shop", "pid": 42 })),
            "tap" => {
                // The left button refuses.
                assert!(request["x"].as_f64().unwrap() < 200.0);
                up = false;
                Answer::Json(Value::Null)
            }
            _ => Answer::Json(Value::Null),
        }
    });
    let mut session = runner.session();
    let open = AppOpenParams { bundle_id: Some("com.example.shop".into()), url: None, relaunch: false, arguments: vec![], environment: Default::default() };
    assert_eq!(session.open_app(&open, &call(10_000)).unwrap().pid, Some(42));
    let shown = session.snapshot(&SnapshotParams { interactive_only: false, for_screenshot: None }, &call(5000)).unwrap();
    assert_eq!(shown.app_bundle_id.as_deref(), Some("com.example.shop"));
    let hittable: Vec<_> = shown.nodes.iter().filter(|node| node.hittable).map(|node| (node.role.as_str(), node.bundle_id.as_deref())).collect();
    assert_eq!(hittable, [("Alert", Some("com.apple.springboard")), ("Button", Some("com.apple.springboard")), ("Button", Some("com.apple.springboard"))]);
    assert!(!shown.nodes.iter().any(|node| node.label.as_deref() == Some("Maps")));
    assert_eq!(session.foreground_app(&call(5000)).unwrap().unwrap().bundle_id, "com.example.shop");
    session.alert(AlertAction::Dismiss, &call(5000)).unwrap();
    assert_eq!(session.alert(AlertAction::Accept, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotFound);
}

#[test]
fn a_tap_goes_where_the_element_is_once_it_holds_still() {
    let runner = Runner::start(|request, count| match request["op"].as_str() {
        // It slides up for the first reads.
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![json!([2, 9, 0, 0, 700 - 100 * count.min(4), 400, 40, "buy", "Buy"])])),
        _ => Answer::Json(Value::Null),
    });
    let target = NodeTarget {
        role: "Button".into(),
        identifier: Some("buy".into()),
        label: Some("Buy".into()),
        rect: Rect { x: 0.0, y: 700.0, width: 400.0, height: 40.0 },
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
    };
    runner.session().tap(&TapParams { point: Point { x: 200.0, y: 720.0 }, target: Some(target) }, &call(5000)).unwrap();
    assert_eq!(runner.requests().pop().unwrap(), json!({ "op": "tap", "x": 200.0, "y": 320.0 }));
}

#[test]
fn a_program_that_took_the_runners_port_never_sees_the_token() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (sender, heard) = channel();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut length = [0; 4];
            stream.read_exact(&mut length).unwrap();
            let mut all = vec![0; u32::from_be_bytes(length) as usize];
            stream.read_exact(&mut all).unwrap();
            stream.write_all(&reply_frame(true, r#"{"proof":"00"}"#, b"")).unwrap();
            let _ = stream.read_to_end(&mut all);
            sender.send(String::from_utf8(all).unwrap()).unwrap();
        }
    });
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port }, token: TOKEN.into() };
    let failure = Client::new(link.clone(), None).send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::InvalidConfig, false));
    let said = heard.recv().unwrap();
    assert!(said.contains("hello") && !said.contains(TOKEN) && !said.contains("tap"), "{said}");
    // This machine's own runner is started again, and gets the input.
    let runner = Runner::start(|_, _| Answer::Json(Value::Null));
    let started = runner.link();
    Client::new(link, Some(Box::new(move |_, _| Ok(started.clone())))).send(Effect::Act, tap(), &call(5000)).unwrap();
    assert_eq!(runner.ops(), ["tap"]);
}

#[test]
fn a_read_that_the_runner_calls_delivered_changed_nothing_and_can_be_tried_again() {
    let runner = Runner::start(|_, _| Answer::Refuse("ENGINE_FAILURE", true));
    let mut client = runner.client();
    let mut refused = |effect| client.send(effect, tap(), &call(5000)).err().unwrap();
    let (read, act) = (refused(Effect::Read), refused(Effect::Act));
    assert_eq!((read.delivered, read.retryable), (false, true));
    assert_eq!((act.delivered, act.retryable), (true, false));
}

#[test]
fn input_cancelled_while_its_runner_starts_is_never_sent() {
    let gone = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let runner = Runner::start(|_, _| Answer::Json(Value::Null));
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: gone }, token: TOKEN.into() };
    let token = CancelToken::default();
    let cancelled = Call::new("tap", Duration::from_secs(60), token.clone());
    let started = runner.link();
    let restart = move |_: Option<&str>, _: &Call| {
        token.cancel();
        Ok(started.clone())
    };
    let failure = Client::new(link, Some(Box::new(restart))).send(Effect::Act, tap(), &cancelled).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, false));
    assert_eq!(runner.ops(), [""; 0]);
}

fn target(role: &str, identifier: &str, rect: Rect) -> NodeTarget {
    NodeTarget { role: role.into(), identifier: Some(identifier.into()), label: None, rect, parent: None, secure: false, bundle_id: None, content: None }
}

#[test]
fn a_tap_at_an_element_that_is_covered_or_disabled_goes_nowhere() {
    let covered = vec![
        json!([2, 9, 0, 0, 380, 400, 40, "submit", ""]),
        json!([2, 7, 0, 60, 300, 280, 180, "", "Are you sure?"]),
        json!([3, 9, 0, 70, 380, 260, 40, "", "OK"]),
    ];
    let disabled = vec![json!([2, 9, 1, 0, 380, 400, 40, "submit", ""])];
    for (rows, why) in [(covered, "something covers the element"), (disabled, "the element is disabled")] {
        let runner = Runner::start(move |_, _| Answer::Json(screen("com.example.shop", rows.clone())));
        let submit = target("Button", "submit", Rect { x: 0.0, y: 380.0, width: 400.0, height: 40.0 });
        let tap = TapParams { point: Point { x: 200.0, y: 400.0 }, target: Some(submit) };
        let failure = runner.session().tap(&tap, &call(200)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
        assert!(failure.message.contains(why), "{}", failure.message);
        assert!(runner.ops().iter().all(|op| op == "snapshot"));
    }
}

/// Under a system alert one look takes several reads, so the time ends inside one of them.
#[test]
fn a_tap_whose_time_ends_inside_a_read_still_says_what_was_in_its_way() {
    let runner = Runner::start(|_, count| {
        let covered = vec![json!([2, 9, 0, 0, 380, 400, 40, "submit", ""]), json!([2, 7, 0, 60, 300, 280, 180, "", "Are you sure?"])];
        if count < 4 { Answer::Json(screen("com.example.shop", covered)) } else { Answer::Silence }
    });
    let submit = target("Button", "submit", Rect { x: 0.0, y: 380.0, width: 400.0, height: 40.0 });
    let failure = runner.session().tap(&TapParams { point: Point { x: 200.0, y: 400.0 }, target: Some(submit) }, &call(400)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert_eq!(failure.message, "tap: something covers the element");
}

/// Two fields with no names, the first with the focus. A tap gives it to whatever `moves` says, if anything.
fn two_fields(moves: Option<usize>) -> Runner {
    let mut focused = 0;
    Runner::start(move |request, _| {
        if request["op"] == "tap" {
            focused = moves.unwrap_or(focused);
        }
        if request["op"] != "snapshot" {
            return Answer::Json(Value::Null);
        }
        // Everything moves up for the keyboard.
        let top = |at: usize| if focused == 0 { 100 + 100 * at } else { 40 + 100 * at };
        let row = |at: usize, value: &str| json!([2, 49, if focused == at { 4 } else { 0 }, 20, top(at), 360, 40, "", "", value]);
        Answer::Json(screen("com.example.shop", vec![row(0, "old"), row(1, ""), row(2, "")]))
    })
}

#[test]
fn a_fill_never_types_into_the_field_that_kept_the_focus() {
    let second = || FillParams { point: Point { x: 200.0, y: 220.0 }, ..fill("new") };
    let ignored = two_fields(None);
    let failure = ignored.session().fill(&second(), &call(400)).unwrap_err();
    assert!(failure.delivered, "the tap went out");
    assert!(!ignored.ops().contains(&"type_text".into()));
    // The field itself, though it moved, and another one that the app hands the focus to.
    for focused in [1, 2] {
        let runner = two_fields(Some(focused));
        let _ = runner.session().fill(&second(), &call(2000));
        let typed: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").collect();
        assert_eq!(typed[0]["text"], "new", "nothing of the first field's text is erased");
    }
}

#[test]
fn a_secret_never_goes_to_a_field_that_took_the_focus_from_its_own() {
    let secret = || FillParams { point: Point { x: 200.0, y: 220.0 }, sensitive: true, ..fill("1234") };
    let runner = two_fields(Some(2));
    let failure = runner.session().fill(&secret(), &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert!(!runner.ops().contains(&"type_text".into()));
    // Its own field moves with the keyboard, and gets it.
    let runner = two_fields(Some(1));
    let _ = runner.session().fill(&secret(), &call(2000));
    assert!(runner.ops().contains(&"type_text".into()));
}

#[test]
fn a_secret_is_typed_only_while_its_own_field_is_there_and_hides_it() {
    let password = |kind: u32, identifier: &str| vec![json!([2, kind, 4, 20, 100, 360, 40, identifier, ""])];
    let (shop, other) = ("com.example.shop", "com.example.other");
    for (app, after, is_typed) in [
        (shop, password(50, "password"), true),
        (shop, password(49, "password"), false),
        (shop, password(50, "confirm"), false),
        (other, password(50, "password"), false),
    ] {
        // The field changes after it was seen to hold still.
        let runner = Runner::start(move |request, count| match request["op"].as_str() {
            Some("snapshot") if count < 2 => Answer::Json(screen(shop, password(50, "password"))),
            Some("snapshot") => Answer::Json(screen(app, after.clone())),
            _ => Answer::Json(Value::Null),
        });
        let of = target("SecureTextField", "password", Rect { x: 20.0, y: 100.0, width: 360.0, height: 40.0 });
        let secret = FillParams { target: Some(NodeTarget { bundle_id: Some(shop.into()), ..of }), sensitive: true, ..fill("1234") };
        let outcome = runner.session().fill(&secret, &call(20_000));
        assert_eq!(runner.ops().contains(&"type_text".into()), is_typed);
        let failure = outcome.err().map(|failure| (failure.code, failure.delivered));
        assert_eq!(failure, (!is_typed).then_some((DriverErrorCode::ElementNotActionable, false)));
    }
}

#[test]
fn a_field_that_gets_the_focus_in_another_app_gets_neither_a_key_nor_a_second_tap() {
    let password = |state: u32| vec![json!([2, 50, state, 20, 100, 360, 40, "password", ""])];
    for sensitive in [false, true] {
        let mut is_tapped = false;
        let runner = Runner::start(move |request, _| {
            is_tapped |= request["op"] == "tap";
            let (app, state) = if is_tapped { ("com.example.other", 4) } else { ("com.example.shop", 0) };
            Answer::Json(if request["op"] == "snapshot" { screen(app, password(state)) } else { Value::Null })
        });
        let failure = runner.session().fill(&FillParams { sensitive, ..fill("1234") }, &call(20_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
        let inputs: Vec<_> = runner.ops().into_iter().filter(|op| op != "snapshot").collect();
        assert_eq!(inputs, ["tap"]);
    }
}

/// The shop with a field that has the focus, and an alert of the system over it with one that any tap gives the focus.
fn a_shop_under_an_alert(kind: u32) -> (Runner, Session) {
    let (mut focused, mut held) = ("shop", 3);
    let runner = Runner::start(move |request, _| {
        let row = |name: &str, depth: u32, top: u32, held: usize| {
            json!([depth, kind, if focused == name { 4 } else { 0 }, 80, top, 240, 40, "password", "", "\u{2022}".repeat(held)])
        };
        let is_front = request["app"].is_null();
        match request["op"].as_str().unwrap() {
            "snapshot" if is_front => {
                let alert = vec![json!([2, 7, 0, 60, 300, 280, 180, "", "Sign in"]), row("alert", 3, 360, held)];
                return Answer::Json(screen("com.apple.springboard", alert));
            }
            "snapshot" => return Answer::Json(screen("com.example.shop", vec![row("shop", 2, 100, 0)])),
            "foreground_app" => {
                let front = if is_front { "com.apple.springboard" } else { "com.example.shop" };
                return Answer::Json(json!({ "bundleId": front, "pid": 42 }));
            }
            "tap" => focused = "alert",
            "type_text" => {
                for key in request["text"].as_str().unwrap().chars() {
                    held = if key == '\u{8}' { held.saturating_sub(1) } else { held + 1 };
                }
            }
            _ => {}
        }
        Answer::Json(Value::Null)
    });
    let mut session = runner.session();
    let open = AppOpenParams { bundle_id: Some("com.example.shop".into()), url: None, relaunch: false, arguments: vec![], environment: Default::default() };
    session.open_app(&open, &call(10_000)).unwrap();
    runner.requests();
    (runner, session)
}

#[test]
fn a_password_field_of_a_system_alert_is_emptied_and_filled() {
    let (runner, mut session) = a_shop_under_an_alert(50);
    let secret = FillParams { point: Point { x: 200.0, y: 380.0 }, sensitive: true, ..fill("1234") };
    session.fill(&secret, &call(20_000)).unwrap();
    let typed: Vec<_> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").map(|request| request["text"].clone()).collect();
    assert_eq!(typed, [json!("\u{8}\u{8}\u{8}"), json!("1234")]);
}

#[test]
fn a_text_for_an_app_never_goes_to_a_field_of_the_alert_over_it() {
    let (runner, mut session) = a_shop_under_an_alert(49);
    let failure = session.fill(&FillParams { point: Point { x: 200.0, y: 250.0 }, ..fill("1234") }, &call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    let inputs: Vec<_> = runner.ops().into_iter().filter(|op| op == "tap" || op == "type_text").collect();
    assert_eq!(inputs, ["tap"]);
}

/// Counts how often an app was started.
#[derive(Default)]
struct Mac(AtomicUsize);

impl Host for Mac {
    fn launch(&self, _: &AppOpenParams, _: &str, _: &Call) -> Outcome<()> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn terminate(&self, _: &str, _: &Call) -> Outcome<()> {
        Ok(())
    }

    fn install(&self, _: &AppInstallParams, _: &Call) -> Outcome<InstalledAppInfo> {
        Err(DriverFailure::engine("no test installs one"))
    }

    fn uninstall(&self, _: &str, _: &Call) -> Outcome<bool> {
        Ok(true)
    }

    fn list_apps(&self, _: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        Ok(Vec::new())
    }
}

#[test]
fn a_runner_that_is_started_again_brings_back_only_an_app_that_was_not_left() {
    const APP: &str = "com.example.shop";
    fn shows(home: bool) -> impl Fn(&Value) -> Answer {
        move |request| match request["op"].as_str() {
            Some("snapshot") => Answer::Json(screen(APP, vec![])),
            Some("foreground_app") if home => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
            Some("foreground_app") => Answer::Json(json!({ "bundleId": APP, "pid": 42 })),
            _ => Answer::Json(Value::Null),
        }
    }
    type Leave = fn(&mut Session) -> Outcome<()>;
    let leaves: [(Leave, usize); 3] =
        [(|_| Ok(()), 2), (|session| session.home(&call(5000)), 1), (|session| session.uninstall_app(APP, &call(5000)).map(drop), 1)];
    for (at, (leave, starts)) in leaves.into_iter().enumerate() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port() }, token: TOKEN.into() };
        std::thread::spawn(move || {
            let mut home = false;
            // This runner is gone once a request has no answer.
            serve(listener.accept().unwrap().0, &channel().0, &mut 0, &mut |request, _| {
                home |= request["op"] == "home";
                if request["op"] == "set_location" { Answer::Hang } else { shows(home)(request) }
            });
        });
        let next = Runner::start(|request, _| shows(false)(request));
        let (mac, started) = (Arc::new(Mac::default()), next.link());
        let mut session = Session::new(link, 3.0, mac.clone(), move |_: &Call| Ok(started.clone()));
        let open = AppOpenParams { bundle_id: Some(APP.into()), url: None, relaunch: false, arguments: vec![], environment: Default::default() };
        session.open_app(&open, &call(5000)).unwrap();
        leave(&mut session).unwrap();
        session.set_location(&LocationParams { latitude: 1.0, longitude: 2.0 }, &call(5000)).unwrap_err();
        session.foreground_app(&call(5000)).unwrap();
        assert_eq!(mac.0.load(Ordering::SeqCst), starts, "case {at}");
    }
}

#[test]
fn a_password_is_replaced_whole_however_long_it_is_and_wherever_the_caret_is() {
    for (length, caret) in [(80, None), (80, Some(30)), (250, None), (5, Some(0))] {
        let (runner, content) = typing_a_secret(&"x".repeat(length), caret);
        let secret = FillParams { sensitive: true, ..fill("new") };
        runner.session().fill(&secret, &call(20_000)).unwrap();
        assert_eq!(*content.lock().unwrap(), "new", "{length} characters, the caret at {caret:?}");
    }
    let (runner, content) = typing_a_secret("", None);
    runner.session().fill(&fill("new"), &call(20_000)).unwrap();
    assert_eq!(*content.lock().unwrap(), "new");
    assert_eq!(runner.requests().iter().filter(|request| request["op"] == "type_text").count(), 1, "an empty one is not erased");
}

#[test]
fn a_password_that_stays_in_its_field_is_a_failure_and_nothing_is_typed_after_it() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![json!([2, 50, 4, 20, 100, 360, 40, "password", "", "\u{2022}\u{2022}"])])),
        _ => Answer::Json(Value::Null),
    });
    let failure = runner.session().fill(&fill("new"), &call(300)).unwrap_err();
    assert!(failure.delivered && !failure.message.contains("new"));
    assert!(runner.requests().iter().all(|request| !request["text"].as_str().unwrap_or_default().contains("new")));
}

#[test]
fn erasing_a_paragraph_is_no_secret_to_a_runner_that_would_log_one() {
    let runner = typing("old text", false, Some(3));
    runner.session().fill(&fill("new"), &call(5000)).unwrap();
    let typed: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").collect();
    assert_eq!(typed.iter().map(|request| &request["sensitive"]).collect::<Vec<_>>(), [&json!(false); 3]);
}

#[test]
fn a_screen_lost_before_a_long_field_is_touched_leaves_the_fill_undelivered() {
    let lost_at = |lost: usize| {
        let mut looks = 0;
        let runner = Runner::start(move |request, _| {
            if request["op"] != "snapshot" {
                return Answer::Json(Value::Null);
            }
            looks += 1;
            if looks == lost { Answer::Refuse("ENGINE_FAILURE", false) } else { Answer::Json(screen("com.example.shop", vec![field(&"x".repeat(300), true)])) }
        });
        let failure = runner.session().fill(&fill("new"), &call(10_000)).unwrap_err();
        (failure.delivered, runner.ops().iter().any(|op| op != "snapshot"))
    };
    assert_eq!([lost_at(2), lost_at(3)], [(false, false), (true, true)]);
}

#[test]
fn a_cancel_ends_a_long_text_after_the_part_that_is_out() {
    let token = CancelToken::default();
    let canceller = token.clone();
    let runner = Runner::start(move |request, _| {
        if request["op"] == "type_text" {
            canceller.cancel();
        }
        Answer::Json(screen("com.example.shop", vec![field("", true)]))
    });
    let long = TypeParams { text: "word ".repeat(100), sensitive: false, key_delay_ms: None };
    let failure = runner.session().type_text(&long, &Call::new("typeText", Duration::from_secs(60), token)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    let typed: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").collect();
    assert_eq!(typed.len(), 1);
    // A second of keys at most.
    assert!(typed[0]["text"].as_str().unwrap().len() as u64 <= typed[0]["rate"].as_u64().unwrap());
}

#[test]
fn four_taps_that_select_a_text_are_input_that_is_out() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("type_text") => Answer::Refuse("ENGINE_FAILURE", false),
        _ => Answer::Json(screen("com.example.shop", vec![field("you@example.com", true)])),
    });
    assert!(runner.session().fill(&fill(""), &call(20_000)).unwrap_err().delivered);
    assert_eq!(runner.ops()[1..], ["multi_tap", "type_text"]);
}

#[test]
fn a_keyboard_that_nothing_can_hide_had_no_input() {
    let keyboard = json!([1, 19, 0, 0, 500, 400, 300, "", ""]);
    let runner = Runner::start(move |request, _| match request["op"].as_str() {
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![keyboard.clone()])),
        _ => Answer::Refuse("UNSUPPORTED_CAPABILITY", false),
    });
    let failure = runner.session().dismiss_keyboard(&call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert_eq!(runner.ops(), ["snapshot", "toggle_keyboard"]);
}

#[test]
fn a_home_press_that_leaves_the_app_in_front_is_a_failure() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("foreground_app") => Answer::Json(json!({ "bundleId": "com.example.shop", "pid": 42 })),
        _ => Answer::Json(Value::Null),
    });
    let failure = runner.session().home(&call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
}

#[test]
fn a_home_press_that_a_system_alert_swallows_is_a_failure() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") if request["app"].is_null() => Answer::Json(screen("com.apple.springboard", prompt())),
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![])),
        Some("foreground_app") if request["app"].is_null() => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
        Some("foreground_app") => Answer::Json(json!({ "bundleId": "com.example.shop", "pid": 42 })),
        _ => Answer::Json(Value::Null),
    });
    let mut session = runner.session();
    let open = AppOpenParams { bundle_id: Some("com.example.shop".into()), url: None, relaunch: false, arguments: vec![], environment: Default::default() };
    session.open_app(&open, &call(10_000)).unwrap();
    let failure = session.home(&call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
}

#[test]
fn a_field_inside_the_one_with_the_focus_is_filled_without_a_tap() {
    let mut held = String::new();
    let runner = Runner::start(move |request, _| {
        if request["op"] == "snapshot" {
            let fields = vec![json!([2, 49, 4, 20, 100, 360, 40, "outer", "Address", held]), json!([3, 49, 0, 20, 100, 360, 40, "inner", "Address"])];
            return Answer::Json(screen("com.apple.mobilesafari", fields));
        }
        held.push_str(request["text"].as_str().unwrap_or_default());
        Answer::Json(Value::Null)
    });
    runner.session().fill(&fill("new"), &call(20_000)).unwrap();
    let ops = runner.ops();
    assert!(ops.contains(&"type_text".into()) && !ops.contains(&"tap".into()), "{ops:?}");
}

#[test]
fn an_alert_that_the_app_has_only_just_asked_for_is_waited_for() {
    let mut answered = false;
    let runner = Runner::start(move |request, count| {
        answered |= request["op"] == "tap";
        let up = count >= 5 && !answered;
        let alert = vec![json!([2, 7, 0, 60, 300, 280, 180, "", "Delete?"]), json!([3, 9, 0, 70, 430, 120, 40, "", "OK"])];
        Answer::Json(screen("com.example.shop", if up { alert } else { vec![] }))
    });
    runner.session().alert(AlertAction::Accept, &call(20_000)).unwrap();
}

#[test]
fn an_alert_is_answered_only_once_it_is_gone_or_another_one_is_up() {
    // iOS drops the taps on an alert that has just come up.
    let answered = |next: Option<&'static str>, dropped: usize| {
        let mut taps = 0;
        let mut message = "Delete the first file?";
        let runner = Runner::start(move |request, _| {
            if request["op"] == "tap" {
                taps += 1;
                message = next.filter(|_| taps > dropped).unwrap_or(message);
                return Answer::Json(Value::Null);
            }
            let rows = vec![
                json!([2, 7, 0, 60, 300, 280, 180, "", "Shop"]),
                json!([3, 48, 0, 70, 340, 260, 40, "", message]),
                json!([3, 9, 0, 70, 430, 120, 40, "", "Cancel"]),
                json!([3, 9, 0, 210, 430, 120, 40, "", "Delete"]),
            ];
            Answer::Json(screen("com.example.shop", rows))
        });
        let outcome = runner.session().alert(AlertAction::Accept, &call(20_000));
        (outcome, runner.ops().iter().filter(|op| *op == "tap").count())
    };
    for dropped in [0, 1] {
        let (outcome, taps) = answered(Some("Delete the second file?"), dropped);
        outcome.unwrap();
        assert_eq!(taps, dropped + 1, "the next alert is not answered too");
    }
    let (outcome, taps) = answered(None, 0);
    let failure = outcome.unwrap_err();
    assert_eq!(taps, 2);
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert_eq!(failure.message, "tap: the alert stayed after a tap on \"Delete\"");
}

#[test]
fn an_alert_that_took_the_place_of_the_one_that_was_read_is_not_answered() {
    let runner = Runner::start(|_, count| {
        let message = if count == 0 { "Save the file?" } else { "Delete the file?" };
        let rows = vec![
            json!([2, 7, 0, 60, 300, 280, 180, "", "Shop"]),
            json!([3, 48, 0, 70, 340, 260, 40, "", message]),
            json!([3, 9, 0, 70, 430, 120, 40, "", "OK"]),
        ];
        Answer::Json(screen("com.example.shop", rows))
    });
    let failure = runner.session().alert(AlertAction::Accept, &call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotFound, false));
    assert!(!runner.ops().contains(&"tap".into()));
}

#[test]
fn a_system_alert_whose_underlying_app_was_not_read_is_marked_truncated() {
    let runner = Runner::start(|request, _| match request["op"].as_str().unwrap() {
        "foreground_app" => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
        _ => {
            let alert = vec![json!([2, 7, 0, 60, 300, 280, 180, "", "Allow?"]), json!([3, 9, 0, 70, 430, 120, 40, "", "Allow"])];
            Answer::Json(screen("com.apple.springboard", alert))
        }
    });
    let shown = runner.session().snapshot(&SnapshotParams { interactive_only: false, for_screenshot: None }, &call(5000)).unwrap();
    assert!(shown.truncated);
    assert!(shown.warnings.iter().any(|warning| warning.contains("own elements were not read")));
}
