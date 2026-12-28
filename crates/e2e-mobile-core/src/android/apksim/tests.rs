use super::cli::tests::{kill, started};
use super::instance::{Instance, Instances};
use super::secrets::{Ime, Secrets};
use super::session::ApksimSession;
use super::socket::Control;
use super::tree::{FieldId, Frames, Limits, Views, cover, listed, read};
use super::*;
use crate::android::adb::tests::call;
use crate::android::protocol::{Node, bits};
use crate::call::CancelToken;
use crate::driver::MobileSession;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const COMPOSE: &[u8] = include_bytes!("fixtures/comp-dump-views.reply");
const REACT_NATIVE: &[u8] = include_bytes!("fixtures/login-dump-views.reply");
const WEB: &[u8] = include_bytes!("fixtures/web-dump-views.reply");
const ALERT: &[u8] = include_bytes!("fixtures/alert-dump-views.reply");
const ALERT_WINDOWS: &[u8] = include_bytes!("fixtures/alert-windows.reply");
const LAYERS: &[u8] = include_bytes!("fixtures/comp-layers.reply");
const SECURE_IME: &[u8] = include_bytes!("fixtures/secure-input_ime.reply");
const UNKNOWN_COMMAND: &[u8] = include_bytes!("fixtures/comp-bogus.reply");

/// What a captured answer holds after its header.
fn payload(reply: &[u8]) -> &[u8] {
    let end = reply.iter().position(|byte| *byte == b'\n').unwrap();
    assert_eq!(reply[..end], *format!("OK {}", reply.len() - end - 1).as_bytes());
    &reply[end + 1..]
}

fn ok(payload: impl AsRef<[u8]>) -> Vec<u8> {
    [format!("OK {}\n", payload.as_ref().len()).as_bytes(), payload.as_ref()].concat()
}

/// The instances of a test, in a directory whose path is short enough for a socket, which `TMPDIR` may not be.
struct Home(PathBuf);

/// One that only its user writes in, whatever this user lets others do by default.
fn own_directory(path: &Path) {
    std::fs::DirBuilder::new().recursive(true).mode(0o755).create(path).unwrap();
}

impl Home {
    fn new() -> Self {
        static HOMES: AtomicU64 = AtomicU64::new(0);
        let root = PathBuf::from(format!("/tmp/e2e-as{}-{}", std::process::id(), HOMES.fetch_add(1, Ordering::Relaxed)));
        own_directory(&root.join("run"));
        Self(root)
    }

    fn instances(&self) -> Instances {
        Instances::at(self.0.clone())
    }

    fn create(&self, name: &str) -> Instance {
        own_directory(&self.0.join("run").join(name));
        self.instances().instance(name, &call(5000)).unwrap()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An engine that answers from a script, one connection at a time as the real one does.
struct FakeEngine {
    home: Home,
    asked: Arc<Mutex<Vec<String>>>,
}

impl FakeEngine {
    fn new(mut answer: impl FnMut(&str, &mut UnixStream) + Send + 'static) -> Self {
        let home = Home::new();
        let listener = UnixListener::bind(home.create("demo").directory.join("control.sock")).unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut line = String::new();
                if BufReader::new(&stream).read_line(&mut line).is_err() || line.is_empty() {
                    continue;
                }
                let command = line.strip_suffix('\n').expect("a command is one whole line");
                log.lock().unwrap().push(command.to_owned());
                answer(command, &mut stream);
            }
        });
        Self { home, asked }
    }

    /// One that answers each command with a whole reply.
    fn replying(mut reply: impl FnMut(&str) -> Vec<u8> + Send + 'static) -> Self {
        Self::new(move |command, stream| {
            let _ = stream.write_all(&reply(command));
        })
    }

    fn control(&self) -> Control {
        self.home.create("demo").control()
    }

    fn session(&self) -> ApksimSession {
        ApksimSession::open(self.home.create("demo"), AndroidCoordinates::Px, &call(5000)).unwrap()
    }

    /// The commands that change something.
    fn changes(&self) -> Vec<String> {
        let reads = ["ping", "dump-views", "windows", "layers", "input ime", "screenshot"];
        self.asked.lock().unwrap().iter().filter(|command| !reads.contains(&command.as_str())).cloned().collect()
    }
}

fn found(views: &Views, matches: impl Fn(&Node) -> bool) -> Vec<&Node> {
    views.tree.windows.iter().flat_map(|window| &window.nodes).filter(|node| matches(node)).collect()
}

fn named_node<'a>(views: &'a Views, id: &str) -> &'a Node {
    let nodes = found(views, |node| node.resource_id.as_deref() == Some(id));
    assert_eq!(nodes.len(), 1, "{id}");
    nodes[0]
}

fn views_of(reply: &[u8]) -> Views {
    read(payload(reply), Limits::default(), &call(5000)).unwrap()
}

fn texts(snapshot: &RawSnapshot) -> String {
    serde_json::to_string(&snapshot.nodes).unwrap()
}

const WHOLE: SnapshotParams = SnapshotParams { interactive_only: false, max_depth: None, max_children: None, for_screenshot: None };

#[test]
fn an_answer_is_read_whole_however_it_is_cut() {
    let image: Vec<u8> = (0..200_000u32).flat_map(u32::to_le_bytes).collect();
    let sent = image.clone();
    let engine = FakeEngine::new(move |_, stream| {
        let reply = ok(&sent);
        for part in [&reply[..1], &reply[1..5], &reply[5..12], &reply[12..]] {
            stream.write_all(part).unwrap();
        }
        // What follows the payload is no part of it.
        let _ = stream.write_all(b"more");
    });
    assert!(engine.control().read("screenshot", &call(5000)).unwrap() == image);
}

#[test]
fn an_answer_that_cannot_be_used_says_whether_the_command_may_have_run() {
    use DriverErrorCode::*;
    let refused = |reason: &str| format!("ERR {reason}\n").into_bytes();
    for (reply, code, delivered) in [
        (Vec::new(), AppNotOpen, true),
        (b"OK 10\nshort".to_vec(), AppNotOpen, true),
        (b"OK many\n".to_vec(), EngineFailure, true),
        (b"OK 99999999999\n".to_vec(), EngineFailure, true),
        (vec![b'x'; 4096], EngineFailure, true),
        (refused("point is off the display"), EngineFailure, true),
        (refused("no app process in this instance"), AppNotOpen, false),
    ] {
        let shown = String::from_utf8_lossy(&reply[..reply.len().min(40)]).into_owned();
        let engine = FakeEngine::replying(move |_| reply.clone());
        let failure = engine.control().act("input tap 1 1", &call(5000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (code, delivered), "{shown}");
    }
    let engine = FakeEngine::replying(|_| UNKNOWN_COMMAND.to_vec());
    let failure = engine.control().read("bogus", &call(5000)).unwrap_err();
    assert_eq!(failure.message, "test: the apksim engine refused `bogus`: unknown command 'bogus' (try help)");
}

#[test]
fn an_engine_that_is_not_there_was_sent_nothing() {
    let home = Home::new();
    let instance = home.create("demo");
    let failure = instance.control().act("back", &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, false));
    // The socket of an engine that was killed stays on the disk.
    drop(UnixListener::bind(instance.directory.join("control.sock")).unwrap());
    let failure = instance.control().act("back", &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, false));
}

#[test]
fn a_text_that_a_field_refuses_fails_and_is_not_repeated() {
    let command = r#"input text "hunter2""#;
    for reply in [ok("editor=TextField inputType=0x81 text=\"hunter2\" FAILED\n"), b"ERR bad argument: \"hunter2\"\n".to_vec()] {
        let engine = FakeEngine::replying(move |_| reply.clone());
        let failure = engine.control().deliver(command, || DriverFailure::engine("no field takes it"), &call(5000)).unwrap_err();
        assert!(failure.delivered);
        assert!(!format!("{failure:?}").contains("hunter2"), "{failure:?}");
    }
    let engine = FakeEngine::replying(|_| ok("text=\"FAILED\" inputType=0x1 ok\n"));
    assert!(engine.control().deliver(command, || DriverFailure::engine("no field takes it"), &call(5000)).is_ok(), "only the last word is the verdict");
}

#[test]
fn a_command_is_one_line() {
    let engine = FakeEngine::replying(|_| ok("ok"));
    let failure = engine.control().act("input key ENTER\nquit", &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::InvalidArgument, false));
    assert!(engine.changes().is_empty());
}

#[test]
fn an_engine_that_hangs_holds_no_call_past_its_cancel_or_deadline() {
    let token = CancelToken::default();
    let (cancel, mut held) = (token.clone(), Vec::new());
    let engine = FakeEngine::new(move |command, stream| {
        held.push(stream.try_clone().unwrap());
        if command == "back" {
            cancel.cancel();
        }
    });
    let long = Call::new("test", Duration::from_secs(60), token);
    let cancelled = engine.control().act("back", &long).unwrap_err();
    assert_eq!((cancelled.code, cancelled.delivered), (DriverErrorCode::Cancelled, true));
    let late = engine.control().act("input tap 1 1", &call(50)).unwrap_err();
    assert_eq!((late.code, late.delivered), (DriverErrorCode::Timeout, true));
    let asked = Instant::now();
    assert_eq!(engine.control().answers(&call(60_000)), Ok(false));
    assert!(asked.elapsed() < Duration::from_secs(30), "a ping has a limit of its own");
}

#[test]
fn an_engine_that_takes_no_connection_holds_no_call() {
    let home = Home::new();
    let instance = home.create("demo");
    let listener = UnixListener::bind(instance.directory.join("control.sock")).unwrap();
    // SAFETY: the socket is open. It listens already, and this makes its queue short.
    assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 1) }, 0);
    let control = instance.control();
    // Each leaves a connection behind that nobody takes, until the queue is full and the command does not go out.
    let budget = if cfg!(target_os = "linux") { 50 } else { 1_000 };
    let full = (0..50).map(|_| control.act("back", &call(budget)).unwrap_err()).find(|failure| !failure.delivered).unwrap();
    assert_eq!(full.code, if cfg!(target_os = "linux") { DriverErrorCode::Timeout } else { DriverErrorCode::AppNotOpen });
    assert_eq!(control.answers(&call(60_000)), Ok(false));
    // macOS does not tell a full queue from no engine at all.
    assert_eq!(control.listens(), cfg!(target_os = "linux"));

    let token = CancelToken::default();
    token.cancel();
    let cancelled = control.act("back", &Call::new("test", Duration::from_secs(60), token)).unwrap_err();
    assert_eq!((cancelled.code, cancelled.delivered), (DriverErrorCode::Cancelled, false));

    let (engine, _) = started(&home.0.join("cli"));
    let asked = Instant::now();
    engine.stop(&instance, &call(60_000));
    assert!(asked.elapsed() < Duration::from_secs(30), "an engine that takes no `quit` is killed");
}

#[test]
fn a_session_ends_its_own_app_and_none_that_took_its_place() {
    let (sender, app) = std::sync::mpsc::channel();
    let engine = FakeEngine::replying(move |command| {
        if command == "quit" {
            kill(app.recv().unwrap());
        }
        ok("ok\n")
    });
    let session = |directory: &str| {
        let (own, pid) = started(&engine.home.0.join(directory));
        let mut session = engine.session();
        session.engine = Some(own);
        (session, pid)
    };
    let (mut replaced, pid) = session("replaced");
    kill(pid);
    let waiting = call(30_000);
    while !replaced.engine.as_ref().unwrap().has_ended() {
        waiting.wait(Duration::from_millis(5)).expect("the app ends");
    }
    replaced.close(&call(5000)).unwrap();
    assert!(engine.changes().is_empty());

    let (mut running, pid) = session("running");
    sender.send(pid).unwrap();
    running.close(&call(5000)).unwrap();
    assert_eq!(engine.changes(), ["quit"]);
}

#[test]
fn a_call_that_is_over_ends_no_app() {
    let engine = FakeEngine::replying(|_| ok("ok\n"));
    let mut session = engine.session();
    session.engine = Some(started(&engine.home.0.join("cli")).0);
    let failure = session.stop(&call(0)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert!(engine.changes().is_empty() && session.engine.as_ref().is_some_and(|engine| !engine.has_ended()));
    drop(session.engine.take());
}

#[test]
fn instances_are_found_by_their_sockets_and_only_where_no_other_user_writes() {
    let engine = FakeEngine::replying(|_| ok("pong\n"));
    let home = &engine.home;
    home.create("off");
    for odd in [".hidden", "-rf", "123"] {
        std::fs::create_dir(home.0.join("run").join(odd)).unwrap();
    }
    std::os::unix::fs::symlink(home.0.join("run/demo"), home.0.join("run/linked")).unwrap();
    for (name, mode) in [("open", 0o757), ("shared", 0o775)] {
        std::fs::set_permissions(home.create(name).directory, PermissionsExt::from_mode(mode)).unwrap();
    }
    assert_eq!(home.instances().found(&call(5000)).unwrap(), [("demo".to_owned(), true), ("off".to_owned(), false)]);
    for refused in ["linked", "open", "shared"] {
        assert_eq!(home.instances().instance(refused, &call(5000)).err().map(|failure| failure.code), Some(DriverErrorCode::InvalidConfig), "{refused}");
    }
}

#[test]
fn a_device_id_leads_to_no_directory_but_an_instance() {
    for id in ["apksim:", "apksim:../demo", "apksim:a/b", "apksim:-rf", "apksim:42", "apksim:a b"] {
        assert_eq!(named(id, &call(5000)).map_err(|failure| failure.code), Err(DriverErrorCode::InvalidConfig), "{id}");
    }
    assert_eq!(named("apksim:demo-2.x", &call(5000)), Ok("demo-2.x"));
}

#[test]
fn the_reason_of_a_crash_is_told_and_its_log_is_not() {
    let home = Home::new();
    let instance = home.create("demo");
    let before = instance.last_report();
    std::fs::write(instance.crash_report(), "package: dev.app\nreason: SIGSEGV at 0x2b8\n----- log -----\nreason: typed hunter2\n").unwrap();
    assert!(instance.last_report() != before);
    assert_eq!(instance.crash_reason().as_deref(), Some("SIGSEGV at 0x2b8"));
    std::fs::write(instance.crash_report(), "package: dev.app\n----- log -----\nreason: typed hunter2\n").unwrap();
    assert_eq!(instance.crash_reason(), None);
}

#[test]
fn clearing_an_app_removes_links_and_not_what_they_lead_to() {
    let home = Home::new();
    let instance = home.create("demo");
    let data = instance.directory.join("data/data/dev.app");
    std::fs::create_dir_all(data.join("files")).unwrap();
    let outside = home.0.join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("kept"), "").unwrap();
    std::os::unix::fs::symlink(&outside, data.join("link")).unwrap();
    instance.clear_data("dev.app").unwrap();
    assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0);
    // The app's own directory can be a link too.
    std::os::unix::fs::symlink(&outside, instance.directory.join("data/data/dev.linked")).unwrap();
    assert!(instance.clear_data("dev.linked").is_err());
    assert!(outside.join("kept").exists());
}

#[test]
fn a_compose_screen_becomes_the_tree_of_a_device() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => COMPOSE.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => SECURE_IME.to_vec(),
    });
    let mut session = ApksimSession::open(engine.home.create("demo"), AndroidCoordinates::Dp, &call(5000)).unwrap();
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    let node = |id: &str| screen.nodes.iter().find(|node| node.identifier.as_deref() == Some(id)).unwrap();
    assert_eq!((screen.app_bundle_id.as_deref(), screen.scale, screen.unit), (Some("dev.e2e.examples.compose"), 2.625, CoordinateUnit::Dp));
    assert_eq!(
        (node("name").role.as_str(), node("name").rect),
        ("android.widget.EditText", Rect { x: 24.0, y: 733.0 / 2.625, width: 954.0 / 2.625, height: 56.0 })
    );
    assert_eq!((node("greet").role.as_str(), node("greet").rect.center()), ("android.widget.Button", Point { x: 540.0 / 2.625, y: 985.0 / 2.625 }));
    assert_eq!(screen.warnings, Vec::<String>::new(), "an empty field holds nothing back");
}

#[test]
fn a_view_with_no_name_has_no_id_and_a_library_class_is_the_one_it_extends() {
    let views = views_of(REACT_NATIVE);
    assert!(found(&views, |node| node.resource_id.as_deref().is_some_and(|id| id.starts_with('#'))).is_empty());
    let submit = found(&views, |node| node.text.as_deref() == Some("Submit"));
    assert_eq!(submit.iter().map(|node| node.class.as_deref()).collect::<Vec<_>>(), [Some("android.widget.TextView")]);
    let keys: Vec<_> = views.fields.iter().map(|field| field.key.as_ref().map(|(_, id)| id.clone())).collect();
    assert_eq!(keys, ["#0xcc", "#0xd2", "#0xe2"].map(|id| Some(FieldId::Named(id.into()))), "the number still tells one field from another");
}

#[test]
fn a_web_view_whose_page_is_unknown_is_partial() {
    let views = views_of(WEB);
    let page = found(&views, |node| node.class.as_deref() == Some("android.webkit.WebView"));
    assert_eq!(page.iter().map(|node| node.has(bits::PARTIAL)).collect::<Vec<_>>(), [true]);
    assert_eq!(views.warnings.len(), 1);
}

#[test]
fn a_dialog_covers_the_screen_and_compose_repeats_nothing() {
    let mut views = views_of(ALERT);
    named_node(&views, "agree");
    cover(&mut views.tree, &listed(payload(ALERT_WINDOWS), &call(5000)).unwrap());
    let dialog = &views.tree.windows[1];
    assert_eq!((dialog.bounds.left, dialog.bounds.right), (28, 1052));
    assert_eq!((dialog.touchable.left, dialog.touchable.top, dialog.touchable.right, dialog.touchable.bottom), (0, 0, 1080, 2400));
}

#[test]
fn a_field_after_a_compose_button_is_still_found_in_the_tree() {
    fn turn(view: &mut Value) {
        if let Some(children) = view.get_mut("children").and_then(Value::as_array_mut) {
            children.iter_mut().for_each(turn);
            children.reverse();
        }
    }
    let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
    turn(&mut dump["windows"][0]["root"]);
    let views = read(dump.to_string().as_bytes(), Limits::default(), &call(5000)).unwrap();
    let ids: Vec<_> = views.fields.iter().map(|field| views.tree.windows[field.window].nodes[field.node].resource_id.as_deref()).collect();
    assert_eq!(ids, [Some("name")]);
}

#[test]
fn a_compose_switch_and_tab_have_their_role_and_other_controls_keep_theirs() {
    let element = |id: i64, class: &str, checked: Option<bool>, children: Vec<Value>| {
        let mut element = json!({ "class": class, "virtualId": id, "bounds": [0, 0, 100, 100], "shown": true, "enabled": true, "children": children });
        if let Some(checked) = checked {
            element["checked"] = checked.into();
        }
        element
    };
    let named = |id: i64, class: &str, checked| element(id, "android.view.View", checked, vec![element(id + 1_000_000_000, class, None, vec![])]);
    let tab = |id: i64, how: &str| {
        let mut tab = named(id, "android.view.View", None);
        tab[how] = true.into();
        tab
    };
    let root = element(
        1,
        "android.view.ViewGroup",
        None,
        vec![
            named(2, "android.view.View", Some(true)),
            named(3, "android.widget.CheckBox", Some(false)),
            named(4, "android.view.View", None),
            element(5, "android.view.View", Some(true), vec![element(6, "android.view.View", None, vec![])]),
            tab(7, "clickable"),
            tab(8, "selected"),
        ],
    );
    let screen = json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 });
    let dump = json!({ "display": screen, "windows": [{ "type": 1, "frame": [0, 0, 1080, 2400], "appDisplay": screen, "root": root }] });
    let views = read(dump.to_string().as_bytes(), Limits::default(), &call(5000)).unwrap();
    let roles: Vec<_> = views.tree.windows[0].nodes[1..].iter().map(|node| (node.class.as_deref().unwrap(), node.role_description.as_deref())).collect();
    const VIEW: (&str, Option<&str>) = ("android.view.View", None);
    const TAB: (&str, Option<&str>) = ("android.view.View", Some("Tab"));
    assert_eq!(roles, [("android.view.View", Some("Switch")), ("android.widget.CheckBox", None), VIEW, VIEW, VIEW, VIEW, TAB, TAB]);
}

#[test]
fn a_window_that_has_no_place_yet_is_no_part_of_the_screen() {
    let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
    let popup = json!({ "name": "PopupDecorView@1", "title": "PopupWindow:1", "type": 1002, "root": { "class": "android.view.View", "shown": true } });
    dump["windows"].as_array_mut().unwrap().insert(0, popup);
    let views = read(dump.to_string().as_bytes(), Limits::default(), &call(5000)).unwrap();
    assert_eq!(views.tree.windows.len(), 1);
}

#[test]
fn a_deep_tree_is_read_and_an_endless_one_refused() {
    let nested = |depth: usize| {
        let mut dump = String::from(r#"{"display":{"width":1080,"height":2400,"rotation":0},"windows":[{"type":1,"frame":[0,0,1080,2400],"root":"#);
        dump.push_str(&r#"{"shown":true,"children":["#.repeat(depth));
        dump.push_str(&"]}".repeat(depth));
        dump.push_str("}]}");
        read(dump.as_bytes(), Limits::default(), &call(60_000)).map(|views| views.tree.windows[0].nodes.len()).map_err(|failure| failure.code)
    };
    assert_eq!(nested(1_500), Ok(1_500));
    assert_eq!(nested(100_000), Err(DriverErrorCode::EngineFailure));
}

#[test]
fn a_screen_is_read_again_until_the_app_followed_a_turn() {
    let mut looks = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => {
            looks += 1;
            let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
            let turned = json!({ "width": 2400, "height": 1080, "densityDpi": 420, "rotation": 90 });
            dump["display"] = turned.clone();
            if looks > 2 {
                dump["windows"][0]["appDisplay"] = turned;
                dump["windows"][0]["title"] = "dev.turned/dev.turned.Main".into();
            }
            ok(dump.to_string())
        }
        "layers" => LAYERS.to_vec(),
        _ => SECURE_IME.to_vec(),
    });
    let screen = engine.session().snapshot(&WHOLE, &call(5000)).unwrap();
    assert_eq!((screen.app_bundle_id.as_deref(), screen.orientation), (Some("dev.turned"), Orientation::LandscapeLeft));
}

/// A field of the app that `form` runs.
#[derive(Clone)]
struct FormField {
    text: String,
    kind: u32,
    /// What it takes at most.
    most: usize,
    /// The end of the text that a tap selects.
    selected: String,
    /// The command that makes the app give the focus to the next field: `delete`, `text`, or the name of a key.
    moves_on: &'static str,
}

fn field(text: &str, kind: u32) -> FormField {
    FormField { text: text.into(), kind, most: 100, selected: String::new(), moves_on: "" }
}

const PLAIN: u32 = 0x1;
const SECRET: u32 = 0x81;

/// How long the keyboard's side of a focus that the app moved stays behind.
const LAGS: Duration = Duration::from_millis(30);

/// A Compose app with a column of fields, each 100 pixels high.
fn form(mut fields: Vec<FormField>) -> FakeEngine {
    let (mut focus, mut starts, mut frame) = (None::<usize>, 1, 1);
    let mut moved = None::<Instant>;
    FakeEngine::replying(move |command| {
        let words: Vec<&str> = command.splitn(3, ' ').collect();
        match words[..] {
            ["ping"] => return ok("pong\n"),
            ["layers"] => return ok(json!({ "root": { "id": 0, "children": [{ "id": 3, "buffer": { "frame": frame } }] } }).to_string()),
            ["input", "ime"] => {
                let lags = usize::from(moved.is_some_and(|at| at.elapsed() < LAGS));
                let kind = focus.map_or(0, |at| fields[at - lags].kind);
                let starts = starts - lags;
                let start = format!("reason=START_INPUT editor{{inputType=0x{kind:x} fieldId=0xffffffff package=dev.form}} connection=true");
                return ok(json!({ "startInputs": starts, "lastStartInput": start, "editorInputType": format!("0x{kind:x}") }).to_string());
            }
            ["dump-views"] => {
                let display = json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 });
                let rows: Vec<Value> = fields
                    .iter()
                    .enumerate()
                    .map(|(at, field)| {
                        json!({ "class": "android.widget.EditText", "virtualId": at + 1, "id": format!("field{at}"), "shown": true, "enabled": true, "clickable": true,
                            "selection": [0, 0], "text": field.text, "focused": focus == Some(at), "bounds": [0, at * 100, 1080, at * 100 + 100] })
                    })
                    .collect();
                let root = json!({ "class": "android.widget.FrameLayout", "shown": true, "enabled": true, "bounds": [0, 0, 1080, 2400], "children": rows });
                let window = json!({ "name": "ViewRootImpl@1", "title": "dev.form/dev.form.Main", "type": 1, "frame": [0, 0, 1080, 2400], "focused": true, "appDisplay": display, "root": root });
                return ok(json!({ "display": display, "windows": [window] }).to_string());
            }
            _ => {}
        }
        frame += 1;
        let was = focus;
        let answer = match (words[1], focus) {
            ("tap", _) => {
                let row = words[2].split(' ').next_back().unwrap().parse::<usize>().unwrap() / 100;
                if row < fields.len() && focus != Some(row) {
                    (focus, starts, moved) = (Some(row), starts + 1, None);
                }
                ok("ok\n")
            }
            ("delete", Some(at)) => {
                fields[at].text = fields[at].selected.clone();
                ok("ok\n")
            }
            ("key", Some(at)) => {
                if words[2] == "DEL" {
                    fields[at].text.clear();
                }
                ok("ok\n")
            }
            ("text", Some(at)) => {
                let typed: String = serde_json::from_str(words[2]).unwrap();
                let field = &mut fields[at];
                field.text = field.text.chars().chain(typed.chars()).take(field.most).collect();
                ok(format!("text={typed:?} connection=RecordingInputConnection inputType=0x{:x}\n", field.kind))
            }
            _ => ok("FAILED\n"),
        };
        if let Some(at) = was.filter(|at| [words[1], words[2]].contains(&fields[*at].moves_on)) {
            (focus, starts, moved) = (Some(at + 1), starts + 1, Some(Instant::now()));
        }
        answer
    })
}

fn fill(row: usize, text: &str, sensitive: bool) -> FillParams {
    FillParams { point: Point { x: 500.0, y: row as f64 * 100.0 + 50.0 }, target: None, text: text.into(), sensitive, key_delay_ms: None }
}

#[test]
fn a_fill_replaces_the_text_of_the_field_under_the_point() {
    let engine = form(vec![field("", PLAIN), field("old", PLAIN)]);
    let mut session = engine.session();
    session.fill(&fill(1, "a \"b\"\u{1f44b}", false), &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 500 150", "input delete 1000000 1000000", "input text \"a \\\"b\\\"\u{1f44b}\""]);
}

#[test]
fn a_fill_removes_the_word_a_tap_selected() {
    let engine = form(vec![FormField { selected: "12".into(), ..field("Ada 12", PLAIN) }]);
    engine.session().fill(&fill(0, "Eve", false), &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 500 50", "input delete 1000000 1000000", "input key DEL", "input text \"Eve\""]);
}

#[test]
fn a_fill_whose_field_loses_the_focus_once_it_is_emptied_leaves_the_next_one_alone() {
    let engine = form(vec![FormField { moves_on: "delete", ..field("old", PLAIN) }, field("kept", PLAIN)]);
    let failure = engine.session().fill(&fill(0, "new", false), &call(10_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert_eq!(engine.changes(), ["input tap 500 50", "input delete 1000000 1000000"]);
}

#[test]
fn the_rest_of_a_fill_stays_out_of_the_field_that_the_focus_moved_on_to() {
    for (next, text, key_delay_ms, moves_on, sent) in [
        (SECRET, "a\nbc", None, "ENTER", &["input text \"a\"", "input key ENTER"][..]),
        (PLAIN, "a\nbc", None, "ENTER", &["input text \"a\"", "input key ENTER"]),
        (SECRET, "abc", Some(1), "text", &["input text \"a\""]),
    ] {
        let engine = form(vec![FormField { moves_on, ..field("", PLAIN) }, field("", next)]);
        let failure = engine.session().fill(&FillParams { key_delay_ms, ..fill(0, text, false) }, &call(10_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true), "{text:?}");
        assert_eq!(engine.changes()[1..], *sent);
    }
}

#[test]
fn typing_follows_the_focus_to_the_next_field_unless_that_is_a_password() {
    let typed = |text: &str, key_delay_ms| TypeParams { text: text.into(), sensitive: false, key_delay_ms };
    let onto = |next, moves_on| {
        let engine = form(vec![FormField { moves_on, ..field("", PLAIN) }, field("", next)]);
        let mut session = engine.session();
        session.tap(&TapParams { point: fill(0, "", false).point, target: None }, &call(10_000)).unwrap();
        (engine, session)
    };
    for (params, moves_on, sent) in
        [(typed("a\nbc", None), "ENTER", &["input text \"a\"", "input key ENTER"][..]), (typed("abc", Some(1)), "text", &["input text \"a\""])]
    {
        let (engine, mut session) = onto(SECRET, moves_on);
        let failure = session.type_text(&params, &call(10_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::UnsupportedCapability, true));
        assert_eq!(engine.changes()[1..], *sent);
    }
    let (engine, mut session) = onto(PLAIN, "ENTER");
    session.type_text(&typed("a\nbc", None), &call(10_000)).unwrap();
    assert_eq!(engine.changes()[1..], ["input text \"a\"", "input key ENTER", "input text \"bc\""]);
}

#[test]
fn typing_waits_until_the_keyboard_knows_the_field_that_just_got_the_focus() {
    for (next, sent) in [(SECRET, false), (PLAIN, true)] {
        let engine = form(vec![FormField { moves_on: "ENTER", ..field("", PLAIN) }, field("", next)]);
        let mut session = engine.session();
        session.fill(&fill(0, "ada", false), &call(10_000)).unwrap();
        // The keyboard still has the type of the first field when this returns.
        session.press_key(&PressKeyParams { key: Key::Enter }, &call(10_000)).unwrap();
        let typed = session.type_text(&TypeParams { text: "hunter2".into(), sensitive: false, key_delay_ms: None }, &call(10_000));
        assert_eq!(typed.map_err(|failure| failure.code), if sent { Ok(()) } else { Err(DriverErrorCode::UnsupportedCapability) });
        assert_eq!(engine.changes().iter().any(|change| change.contains("hunter2")), sent);
    }
}

#[test]
fn a_fill_that_the_field_cuts_short_fails_and_repeats_no_text() {
    let engine = form(vec![FormField { most: 3, ..field("", PLAIN) }]);
    let failure = engine.session().fill(&fill(0, "hunter2", false), &call(10_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert!(!format!("{failure:?}").contains("hun"), "{failure:?}");
}

#[test]
fn a_fill_where_no_field_is_types_nothing() {
    let engine = form(vec![field("", PLAIN)]);
    let failure = engine.session().fill(&fill(9, "lost", false), &call(10_000)).unwrap_err();
    assert_eq!(failure.code, DriverErrorCode::ElementNotActionable);
    assert_eq!(engine.changes(), ["input tap 500 950"]);
}

#[test]
fn a_text_shows_only_once_its_field_is_known_to_be_no_password() {
    let engine = form(vec![field("ada", PLAIN), field("s3cret", SECRET), field("later", PLAIN)]);
    let mut session = engine.session();
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(["ada", "s3cret", "later"].iter().all(|text| !texts(&screen).contains(text)));
    assert!(screen.warnings.len() == 1 && screen.warnings[0].contains("3 field(s)"), "{:?}", screen.warnings);

    session.fill(&fill(0, "grace", false), &call(10_000)).unwrap();
    let refused = session.fill(&fill(1, "hunter2", false), &call(10_000)).unwrap_err();
    assert_eq!(refused.code, DriverErrorCode::UnsupportedCapability);
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(texts(&screen).contains("grace") && !texts(&screen).contains("s3cret") && !texts(&screen).contains("later"));
    assert!(screen.warnings.len() == 1 && screen.warnings[0].contains("1 field(s)"), "{:?}", screen.warnings);
}

#[test]
fn a_password_that_shows_only_with_the_focus_gets_no_text_and_can_be_cleared() {
    let engine = form(vec![field("s3cret", SECRET), field("ada", PLAIN)]);
    let mut session = engine.session();
    let typed = |text: &str| TypeParams { text: text.into(), sensitive: false, key_delay_ms: None };
    for failure in [session.fill(&fill(0, "hunter2", false), &call(10_000)).unwrap_err(), session.type_text(&typed("hunter2"), &call(10_000)).unwrap_err()] {
        assert_eq!(failure.code, DriverErrorCode::UnsupportedCapability);
        assert!(failure.message.contains("crash reports") && !format!("{failure:?}").contains("hunter2"), "{failure:?}");
    }
    assert_eq!(engine.changes(), ["input tap 500 50"]);
    session.fill(&fill(0, "", true), &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 500 50", "input tap 500 50", "input delete 1000000 1000000"]);
    session.fill(&fill(1, "grace", false), &call(10_000)).unwrap();
    session.type_text(&typed("!"), &call(10_000)).unwrap();
}

#[test]
fn no_app_gets_a_sensitive_text_and_one_the_session_did_not_start_outlives_it() {
    let engine = form(vec![field("", SECRET)]);
    let mut session = engine.session();
    let typed = TypeParams { text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    for own in [Some(started(&engine.home.0.join("cli")).0), None] {
        // One that is replaced ends unasked.
        session.engine = own;
        for failure in [session.fill(&fill(0, "hunter2", true), &call(5000)).unwrap_err(), session.type_text(&typed, &call(5000)).unwrap_err()] {
            assert_eq!((failure.code, failure.delivered), (DriverErrorCode::UnsupportedCapability, false));
            assert!(failure.message.contains("crash reports") && !format!("{failure:?}").contains("hunter2"), "{failure:?}");
        }
    }
    session.close(&call(5000)).unwrap();
    drop(session);
    assert!(engine.changes().is_empty());
}

#[test]
fn a_keyboard_that_stays_after_the_focus_moved_is_a_failure_that_changed_something() {
    for (tabs_that_work, delivered) in [(0, false), (1, true)] {
        let mut tabs = 0;
        let engine = FakeEngine::replying(move |command| match command {
            "ping" => b"ERR no\n".to_vec(),
            "input ime" => ok(r#"{ "startInputs": 1, "editorInputType": "0x1", "imeRequestedVisible": true }"#),
            _ => {
                tabs += 1;
                if tabs > tabs_that_work { b"ERR no app process in this instance\n".to_vec() } else { ok("ok\n") }
            }
        });
        let failure = engine.session().dismiss_keyboard(&call(5000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, delivered));
    }
}

fn ime(starts: u64, kind: u32) -> Ime {
    let answer = json!({ "startInputs": starts, "editorInputType": format!("0x{kind:x}"), "lastStartInput": "editor{fieldId=0xffffffff}" });
    Ime::read(answer.to_string().as_bytes(), &call(5000)).unwrap()
}

/// The captured screen, whose secure field has the focus and shows its text.
fn hidden(secrets: &Secrets) -> [Option<String>; 2] {
    let mut views = views_of(ALERT);
    secrets.hide(&mut views);
    ["secure", "oldSecure"].map(|id| named_node(&views, id).text.clone())
}

/// The same screen while the secure field does not have the focus.
fn unfocused() -> Views {
    let mut views = views_of(ALERT);
    let at = views.fields.iter().position(|field| field.key.as_ref().is_some_and(|(_, id)| *id == FieldId::Virtual(5))).unwrap();
    let (window, node) = (views.fields[at].window, views.fields[at].node);
    views.tree.windows[window].nodes[node].bits &= !bits::FOCUSED;
    views
}

#[test]
fn a_field_is_plain_once_the_keyboard_said_so_twice() {
    let started = Instant::now();
    let (soon, later) = (started + Duration::from_millis(20), started + Duration::from_millis(200));
    let mut secrets = Secrets::default();
    for (at, shown) in [(started, None), (soon, None), (later, Some("s3cret9".to_owned()))] {
        secrets.look(&views_of(ALERT), ime(7, PLAIN), true, at);
        assert_eq!(hidden(&secrets), [shown, None], "bullets are a password whatever the type");
    }
    // The app makes the field a secure one.
    secrets.look(&views_of(ALERT), ime(8, SECRET), true, later);
    assert_eq!(hidden(&secrets)[0], None);
    secrets.look(&unfocused(), ime(9, PLAIN), true, later);
    assert_eq!(hidden(&secrets)[0], None, "it stays hidden when the focus moves on at once");
}

#[test]
fn a_new_focus_is_not_judged_by_the_type_of_the_last_field() {
    let started = Instant::now();
    let mut secrets = Secrets::default();
    secrets.look(&unfocused(), ime(7, PLAIN), true, started);
    for later in [100, 300, 500] {
        secrets.look(&views_of(ALERT), ime(7, PLAIN), true, started + Duration::from_millis(later));
        assert_eq!(hidden(&secrets)[0], None, "the keyboard did not start anew since the field had no focus");
    }
}

#[test]
fn the_captured_keyboard_of_a_secure_field_keeps_it_hidden() {
    let started = Instant::now();
    let secure = Ime::read(payload(SECURE_IME), &call(5000)).unwrap();
    let mut secrets = Secrets::default();
    for later in [0, 200, 400] {
        secrets.look(&views_of(ALERT), secure, true, started + Duration::from_millis(later));
    }
    assert_eq!(hidden(&secrets), [None, None]);
}

#[test]
fn a_field_that_was_plain_is_judged_anew_after_a_screen_with_no_fields() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        _ => LAYERS.to_vec(),
    });
    let mut session = engine.session();
    let views = views_of(ALERT);
    session.secrets.learn(views.fields.iter().filter_map(|field| field.key.as_ref()).find(|(_, id)| *id == FieldId::Virtual(5)).unwrap(), PLAIN);
    assert_eq!(hidden(&session.secrets)[0].as_deref(), Some("s3cret9"));
    session.snapshot(&SnapshotParams { max_depth: Some(1), ..WHOLE }, &call(5000)).unwrap();
    assert!(hidden(&session.secrets)[0].is_some(), "a part of the screen does not tell which fields are gone");
    session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert_eq!(hidden(&session.secrets)[0], None);
}

#[test]
fn only_layers_that_show_count_as_frames() {
    let layers = |frame: u64, hidden: bool, pending: u64| {
        let answer = json!({ "pending": pending, "root": { "id": 0, "children": [{ "id": 3, "buffer": { "frame": 5 } }, { "id": 4, "hidden": hidden, "buffer": { "frame": frame } }] } });
        Frames::read(answer.to_string().as_bytes(), &call(5000)).unwrap()
    };
    assert_eq!(layers(9, false, 0).since(&layers(7, false, 0)), Some(2));
    assert_eq!(layers(9, true, 0), layers(7, true, 0));
    assert_eq!(layers(9, false, 0).since(&layers(9, true, 0)), None, "another layer came up");
    assert!(layers(9, false, 1).pending);
}

/// A screen of one gray, as the engine sends a picture.
fn picture(gray: u8) -> Vec<u8> {
    const SIDE: usize = 64;
    let mut image = Vec::new();
    let mut encoder = png::Encoder::new(&mut image, SIDE as u32, SIDE as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.write_header().unwrap().write_image_data(&[gray, gray, gray, 255].repeat(SIDE * SIDE)).unwrap();
    image
}

/// An app that draws a frame each time it is asked, and looks like `gray` says of the frame.
fn drawing(gray: impl Fn(u64) -> u8 + Send + 'static) -> FakeEngine {
    let mut frame = 0;
    FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "screenshot" => ok(picture(gray(frame))),
        _ => {
            frame += 1;
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame } } }).to_string())
        }
    })
}

#[test]
fn a_screen_that_never_stops_drawing_settles_once_it_looks_the_same() {
    let params = |timeout_ms| SettleParams { quiet_ms: 100, timeout_ms };
    let still = drawing(|_| 200).session().settle(&params(30_000), &call(60_000)).unwrap();
    assert!(still.settled && still.frames > 0);
    let moving = drawing(|frame| if frame % 2 == 0 { 0 } else { 255 }).session().settle(&params(1_000), &call(60_000)).unwrap();
    assert!(!moving.settled);
}

#[test]
fn the_time_an_engine_takes_to_answer_is_no_quiet_time() {
    let mut frame = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        _ => {
            // The one that `settle` asks for first shows a new frame, and comes late.
            frame += 1;
            std::thread::sleep(Duration::from_millis(if frame == 2 { 200 } else { 0 }));
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame.min(2) } } }).to_string())
        }
    });
    let settled = engine.session().settle(&SettleParams { quiet_ms: 100, timeout_ms: 30_000 }, &call(60_000)).unwrap();
    assert!(settled.settled && settled.waited_ms >= 300.0, "{}", settled.waited_ms);
}

#[test]
fn the_time_a_picture_takes_is_no_quiet_time() {
    let mut frame = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "screenshot" => {
            std::thread::sleep(Duration::from_millis(300));
            ok(picture(200))
        }
        _ => {
            frame += 1;
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame } } }).to_string())
        }
    });
    assert!(engine.session().settle(&SettleParams { quiet_ms: 250, timeout_ms: 30_000 }, &call(60_000)).unwrap().settled);
    let pictures = engine.asked.lock().unwrap().iter().filter(|command| *command == "screenshot").count();
    assert!(pictures > 2, "two pictures in a row say nothing of the time before the first was done");
}

#[test]
fn a_finger_that_cannot_finish_is_lifted_off() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => b"ERR no\n".to_vec(),
        command if command.starts_with("input move") => b"ERR lost\n".to_vec(),
        _ => ok("ok\n"),
    });
    let (from, to) = (Point { x: 10.0, y: 900.0 }, Point { x: 10.0, y: 100.0 });
    let failure = engine.session().swipe(&SwipeParams { from, to, duration_ms: 0 }, &call(5000)).unwrap_err();
    assert!(failure.delivered);
    assert_eq!(engine.changes(), ["input down 10 900", "input move 10 100", "input cancel 10 900"]);
}

#[test]
fn an_alert_is_answered_by_the_button_of_its_dialog() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => ALERT.to_vec(),
        "windows" => ALERT_WINDOWS.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        _ => ok("ok\n"),
    });
    engine.session().alert(AlertAction::Accept, &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 874 1259"]);
}
