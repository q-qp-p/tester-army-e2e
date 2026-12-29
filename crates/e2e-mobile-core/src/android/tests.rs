use super::adb::tests::{FakeAdb, call, packet, read_exact};
use super::agent::tests as server;
use super::protocol::tests::Wire;
use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

#[test]
fn the_kind_of_a_device_comes_from_what_it_says_it_is() {
    let kinds = [("emulator-5554", "emulator", true), ("10.0.0.2:5555", "nosdcard", true), ("R58M123", "phone", false), ("emulator-5556", "tv,emulator", true)];
    assert_eq!(
        kinds.map(|(serial, characteristics, virtual_device)| kind_of(serial, characteristics, virtual_device)),
        [DeviceKind::Emulator, DeviceKind::Emulator, DeviceKind::Device, DeviceKind::Tv]
    );
}

#[test]
fn a_device_that_cannot_be_asked_keeps_the_name_adb_has() {
    let adb = FakeAdb::new(|_, stream| {
        let _ = stream.write_all(&[packet(1, b"=16\n=emulator\n=Pixel_9\n=1\n"), packet(3, &[0])].concat());
    });
    let listed = |state: &str| Listed { serial: "emulator-5554".into(), state: state.into(), model: Some("sdk gphone64".into()) };
    let ready = describe(&adb.server, &listed("device"), &call(5000));
    assert_eq!((ready.name.as_str(), ready.os_version.as_deref(), ready.booted), ("Pixel 9", Some("16"), true));
    let offline = describe(&adb.server, &listed("offline"), &call(5000));
    assert_eq!((offline.name.as_str(), offline.os_version, offline.booted), ("sdk gphone64", None, false));
}

#[test]
fn virtual_devices_are_listed_with_the_reason_why_no_other_is() {
    let adb = FakeAdb::refusing(|_| Some("protocol fault"), |_, _| {});
    let avd = emulator::Avd { name: "Pixel_9".into(), directory: None };
    let list = list_all(&adb.server, &[avd], &call(5000)).unwrap();
    assert_eq!(list.devices.iter().map(|device| device.id.as_str()).collect::<Vec<_>>(), ["Pixel_9"]);
    assert!(matches!(&list.warnings[..], [warning] if warning.contains("protocol fault")), "{:?}", list.warnings);
    assert_eq!(list_all(&adb.server, &[], &call(5000)).unwrap_err().code, DriverErrorCode::EngineFailure);
}

fn config(serial: &str) -> DeviceSessionConfig {
    DeviceSessionConfig { platform: Platform::Android, device_id: serial.into(), backend: None, coordinates: None }
}

#[test]
fn droidsim_behind_adb_is_no_device_of_this_backend() {
    let adb = FakeAdb::new(|asked, stream| {
        let list = "emulator-5554 device model:sdk_gphone64_arm64\n127.0.0.1:5600 device product:droidsim model:droidsim device:droidsim\n";
        let _ = match asked {
            "host:devices-l" => write!(stream, "{:04x}{list}", list.len()),
            _ => stream.write_all(&[packet(1, b"demo\n"), packet(3, &[0])].concat()),
        };
    });
    let listed = android_devices(&adb.server, &call(5000)).unwrap();
    assert_eq!(listed.iter().map(|device| device.serial.as_str()).collect::<Vec<_>>(), ["emulator-5554"]);
    let config = config("127.0.0.1:5600");
    let mut claim = Claim::on_nothing();
    claim.adb = Some(adb.server.clone());
    let refused = Android::default().open(&config, &claim, &call(5000)).err().unwrap();
    assert_eq!((refused.code, refused.hint.as_deref()), (DriverErrorCode::UnsupportedCapability, Some("name it as apksim:demo instead")));
}

/// The words of a system service's command.
fn words(service: &str) -> Option<String> {
    Some(service.strip_prefix("abb_exec:")?.replace('\0', " "))
}

/// A phone that takes every command. `service` answers one, and says whether it did; `serve` answers the server's operations.
fn phone(
    service: impl Fn(&str, &mut TcpStream) -> bool + Send + Sync + 'static,
    serve: impl Fn(u8, &[u8]) -> Vec<u8> + Send + Sync + 'static,
) -> (FakeAdb, AndroidSession) {
    device("R58M123", service, serve)
}

/// The same with a serial of its own, which tells an emulator from a phone.
fn device(
    serial: &str,
    service: impl Fn(&str, &mut TcpStream) -> bool + Send + Sync + 'static,
    serve: impl Fn(u8, &[u8]) -> Vec<u8> + Send + Sync + 'static,
) -> (FakeAdb, AndroidSession) {
    served(serial, service, move |operation, arguments| Ok(serve(operation, arguments)))
}

/// The same with a server that answers, or refuses with a status.
fn served(
    serial: &str,
    service: impl Fn(&str, &mut TcpStream) -> bool + Send + Sync + 'static,
    serve: impl Fn(u8, &[u8]) -> Result<Vec<u8>, u8> + Send + Sync + 'static,
) -> (FakeAdb, AndroidSession) {
    let adb = FakeAdb::new(move |asked, stream| {
        if asked.contains("app_process") {
            server::host_until_closed(stream);
        } else if asked.starts_with("localabstract:") {
            while let Some((id, operation, arguments)) = server::request(stream) {
                let answer = if operation == Operation::Hello as u8 { Ok(server::hello()) } else { serve(operation, &arguments) };
                let (status, mut answer) = answer.map_or_else(|refused| (refused, Vec::new()), |answer| (0, answer));
                if status == 0 && operation == Operation::LockState as u8 && answer.is_empty() {
                    answer = vec![0, 1, 0];
                }
                if status == 0 && operation == Operation::HasCrashed as u8 && answer.is_empty() {
                    answer = vec![0];
                }
                server::answer(stream, id, status, false, &answer);
            }
        } else if service(asked, stream) {
        } else if asked == "sync:" {
            server::take_push(stream);
        } else if asked.starts_with("shell") {
            let _ = stream.write_all(&packet(3, &[0]));
        }
    });
    let config = config(serial);
    let session = AndroidSession::open(&adb.server, &config, &call(5000)).unwrap();
    (adb, session)
}

/// A phone whose commands print what `print` says, or nothing.
fn printing(print: impl Fn(&str) -> Option<&'static str> + Send + Sync + 'static) -> (FakeAdb, AndroidSession) {
    let service = move |asked: &str, stream: &mut TcpStream| {
        let Some(text) = words(asked).and_then(|words| print(&words)) else { return false };
        stream.write_all(text.as_bytes()).is_ok()
    };
    phone(service, |_, _| Vec::new())
}

/// The commands that ran, as words.
fn commands(adb: &FakeAdb) -> Vec<String> {
    adb.services().iter().filter_map(|service| words(service)).collect()
}

/// A window of one app: its root, then buttons in it, the later over the earlier.
fn screen(density: i32, buttons: &[(&str, [i32; 4])]) -> Vec<u8> {
    let buttons: Vec<_> = buttons.iter().map(|(text, bounds)| (protocol::bits::CLICKABLE, "android.widget.Button", *text, *bounds)).collect();
    window_of(density, &buttons)
}

/// The same with the bits and the class of each element. All are visible and enabled, and those bits turn it off.
fn window_of(density: i32, elements: &[(u32, &str, &str, [i32; 4])]) -> Vec<u8> {
    window_under(None, density, elements)
}

/// The same with a keyboard over it, which takes the touches in its box.
fn window_under(keyboard: Option<[i32; 4]>, density: i32, elements: &[(u32, &str, &str, [i32; 4])]) -> Vec<u8> {
    use protocol::bits;
    let ints = |wire: Wire, values: [i32; 4]| values.into_iter().fold(wire, Wire::int);
    let null = 0xffff;
    let whole = [0, 0, 1080, 2400];
    let mut wire = ints(Wire::default(), [1080, 2400, density, 0]).int(1000).int(-1).byte(0).short(1 + u16::from(keyboard.is_some()));
    wire = ints(ints(wire.int(1).byte(1).byte(1).int(1), whole), whole).text("App").byte(1);
    let node = |wire: Wire, bits: u32, view: u16, bounds| ints(wire.int((bits ^ (bits::VISIBLE | bits::ENABLED)) as i32).int(view.into()), bounds).short(view);
    wire = node(wire, 0, 0, whole).text("android.view.View").text("dev.app").short(null).short(null).short(null).short(null).short(elements.len() as u16);
    for (view, (bits, class, text, bounds)) in (1..).zip(elements) {
        wire = node(wire, *bits, view, *bounds).text(class).text("dev.app");
        wire = wire.short(null).text(text).short(null).short(null).short(0);
    }
    if let Some(keys) = keyboard {
        wire = ints(ints(wire.int(2).byte(2).byte(0).int(2), whole), keys).text("Keys").byte(0);
    }
    wire.0
}

fn relaunch() -> AppOpenParams {
    AppOpenParams { bundle_id: Some("dev.app".into()), url: None, relaunch: true, arguments: vec![], environment: Default::default() }
}

#[test]
fn a_relaunch_that_ended_the_app_and_did_not_start_it_is_delivered() {
    let (adb, mut session) = printing(|command| match command {
        "activity get-current-user" => Some("0"),
        command if command.starts_with("package resolve-activity") => Some("dev.app/.Main"),
        command if command.starts_with("activity start-activity") => Some("Error: Activity not started"),
        _ => None,
    });
    let failure = session.open_app(&relaunch(), &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert!(commands(&adb).contains(&"activity force-stop dev.app".into()));
    let bring_back = AppOpenParams { relaunch: false, ..relaunch() };
    assert!(!session.open_app(&bring_back, &call(5000)).unwrap_err().delivered, "nothing was ended");
}

/// What the server says is in front.
fn front(package: &str, pid: i32, home: bool) -> Vec<u8> {
    Wire::default().text(package).text(package).int(pid).byte(home.into()).0
}

/// A phone on which every app starts, and which then has `shown` in front.
fn shows_after_a_start(locked: bool, shown: impl Fn(usize) -> Vec<u8> + Send + Sync + 'static) -> (FakeAdb, AndroidSession) {
    let looks = AtomicUsize::new(0);
    let service = |asked: &str, stream: &mut TcpStream| {
        let answer: &[u8] = match words(asked) {
            Some(command) if command.starts_with("package resolve-activity") => b"dev.app/.Main",
            Some(command) if command.starts_with("package path") => b"package:/data/app/dev.app/base.apk",
            _ => return false,
        };
        stream.write_all(answer).is_ok()
    };
    phone(service, move |operation, _| match operation {
        value if value == Operation::Foreground as u8 => shown(looks.fetch_add(1, Ordering::SeqCst)),
        value if value == Operation::LockState as u8 => vec![locked.into(), 1, 0],
        _ => Vec::new(),
    })
}

#[test]
fn an_app_is_open_once_it_is_in_front_or_under_a_prompt() {
    let (_adb, mut session) = shows_after_a_start(false, |look| if look < 2 { front("dev.launcher", 5, true) } else { front("dev.app", 7, false) });
    let opened = session.open_app(&relaunch(), &call(5000)).unwrap();
    assert_eq!((opened.bundle_id.as_str(), opened.pid), ("dev.app", Some(7)));

    let (_adb, mut session) = shows_after_a_start(false, |_| front("com.google.android.permissioncontroller", 9, false));
    let opened = session.open_app(&relaunch(), &call(5000)).unwrap();
    assert_eq!((opened.bundle_id.as_str(), opened.pid), ("dev.app", None));

    let (_adb, mut session) = shows_after_a_start(false, |_| front("dev.launcher", 5, true));
    let failure = session.open_app(&relaunch(), &call(60_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, true));
    assert!(failure.message.contains("dev.launcher"), "{}", failure.message);
    assert_eq!(session.foreground_app(&call(5000)).unwrap(), None, "no app was opened");
}

#[test]
fn a_locked_screen_refuses_an_app_relaunch_before_stopping_the_app() {
    let (adb, mut session) = shows_after_a_start(true, |_| front("dev.app", 7, false));
    let failure = session.open_app(&relaunch(), &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, false));
    assert!(failure.hint.is_some_and(|hint| hint.contains("unlock")));
    assert!(commands(&adb).iter().all(|command| !command.starts_with("activity force-stop ") && !command.starts_with("activity start-activity ")));
}

#[test]
fn an_app_at_its_crash_dialog_is_left_for_a_relaunch_with_the_options_it_starts_with() {
    let bring_forward = AppOpenParams { relaunch: false, ..relaunch() };
    for (crashed, opens) in [(Ok(vec![1]), false), (Ok(vec![0]), true), (Err(1), true)] {
        let service = |asked: &str, stream: &mut TcpStream| {
            words(asked).is_some_and(|command| command.starts_with("package resolve-activity")) && stream.write_all(b"dev.app/.Main").is_ok()
        };
        let (adb, mut session) = served("R58M123", service, move |operation, _| match operation {
            value if value == Operation::Foreground as u8 => Ok(front("dev.app", 7, false)),
            value if value == Operation::HasCrashed as u8 => crashed.clone(),
            _ => Ok(Vec::new()),
        });
        let failure = session.open_app(&bring_forward, &call(5000)).err().map(|failure| (failure.code, failure.delivered));
        assert_eq!(failure, (!opens).then_some((DriverErrorCode::AppCrashed, false)));
        let changes = |command: &&String| command.starts_with("activity force-stop ") || command.starts_with("activity start-activity ");
        assert_eq!(commands(&adb).iter().filter(changes).count(), usize::from(opens));
    }
}

#[test]
fn an_app_that_crashes_as_it_starts_is_not_open_under_its_crash_dialog() {
    let service = |asked: &str, stream: &mut TcpStream| {
        words(asked).is_some_and(|command| command.starts_with("package resolve-activity")) && stream.write_all(b"dev.app/.Main").is_ok()
    };
    for shown in ["android", "dev.app"] {
        let (_adb, mut session) = phone(service, move |operation, _| match operation {
            value if value == Operation::Foreground as u8 => front(shown, 3, false),
            value if value == Operation::HasCrashed as u8 => vec![1],
            _ => Vec::new(),
        });
        let failure = session.open_app(&relaunch(), &call(5000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, true));
        assert!(failure.message.contains("crashed"), "{}", failure.message);
    }
}

/// An app builds its screens from the link it starts with, so the link has to be what starts it, whatever its own arguments name.
#[test]
fn a_relaunch_on_a_link_starts_the_app_with_that_link_alone() {
    let (adb, mut session) = shows_after_a_start(false, |_| front("dev.app", 7, false));
    let arguments = ["-d", "shop://welcome"].map(String::from).to_vec();
    session.open_app(&AppOpenParams { url: Some("app://orders/42".into()), arguments, ..relaunch() }, &call(5000)).unwrap();
    let sent: Vec<_> =
        commands(&adb).into_iter().filter(|command| command.starts_with("activity force-stop ") || command.starts_with("activity start-activity ")).collect();
    let link = "-a android.intent.action.VIEW -d app://orders/42";
    let start = format!("activity start-activity -W {link} -c android.intent.category.BROWSABLE -p dev.app -f 0x10208000 -d shop://welcome {link}");
    assert_eq!(sent, ["activity force-stop dev.app", &start]);
}

#[test]
fn a_link_that_an_app_starts_with_and_does_not_survive_is_a_failure() {
    let (_adb, mut session) = shows_after_a_start(false, |_| front("dev.launcher", 5, true));
    let link = AppOpenParams { url: Some("app://orders/42".into()), ..relaunch() };
    let failure = session.open_app(&link, &call(60_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, true));
}

/// Android ends an app whose permission is taken away, and the link that comes next starts it again. One that runs may leave
/// for another app.
#[test]
fn a_link_that_starts_an_app_that_was_open_before_waits_for_it() {
    for (pid, other_opened, opens) in [("", false, false), ("", true, false), ("7", false, true)] {
        let service = move |asked: &str, stream: &mut TcpStream| {
            let answer = match words(asked) {
                Some(command) if command.starts_with("package resolve-activity") => b"dev.app/.Main\ndev.other/.Main".to_vec(),
                Some(command) if command.starts_with("package path") => b"package:/data/app/dev.app/base.apk".to_vec(),
                None if asked.contains("pidof 'dev.app'") => [packet(1, pid.as_bytes()), packet(3, &[0])].concat(),
                _ => return false,
            };
            stream.write_all(&answer).is_ok()
        };
        let looks = AtomicUsize::new(0);
        let (_adb, mut session) = phone(service, move |operation, _| match operation {
            value if value == Operation::Foreground as u8 => match looks.fetch_add(1, Ordering::SeqCst) {
                0 => front("dev.app", 7, false),
                1 if other_opened => front("dev.other", 8, false),
                _ => front("dev.launcher", 5, true),
            },
            _ => Vec::new(),
        });
        session.open_app(&relaunch(), &call(5000)).unwrap();
        if other_opened {
            session.open_app(&AppOpenParams { bundle_id: Some("dev.other".into()), ..relaunch() }, &call(5000)).unwrap();
        }
        let link = AppOpenParams { url: Some("app://orders/42".into()), relaunch: false, ..relaunch() };
        let failure = session.open_app(&link, &call(60_000)).err().map(|failure| failure.code);
        assert_eq!(failure, (!opens).then_some(DriverErrorCode::AppNotOpen));
    }
}

#[test]
fn an_app_with_two_launcher_activities_starts_with_the_first_one() {
    for category in ["android.intent.category.LAUNCHER", "android.intent.category.LEANBACK_LAUNCHER"] {
        let service = move |asked: &str, stream: &mut TcpStream| {
            let answer = match words(asked) {
                Some(command) if !command.contains(&format!("-c {category} ")) => return false,
                Some(command) if command.starts_with("package resolve-activity") => {
                    "priority=0 preferredOrder=0 match=0x0 specificIndex=-1 isDefault=false\nandroid/com.android.internal.app.ResolverActivity\n"
                }
                Some(command) if command.starts_with("package query-activities") => {
                    "2 activities found:\n  Activity #0:\n    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n    dev.app/.First\n  \
                     Activity #1:\n    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n    dev.app/.Second\n"
                }
                _ => return false,
            };
            stream.write_all(answer.as_bytes()).is_ok()
        };
        let (adb, mut session) = phone(service, |operation, _| if operation == Operation::Foreground as u8 { front("dev.app", 7, false) } else { Vec::new() });
        session.open_app(&relaunch(), &call(5000)).unwrap();
        let start = commands(&adb).pop().unwrap();
        assert_eq!(start, format!("activity start-activity -W -a android.intent.action.MAIN -c {category} -f 0x10208000 -n dev.app/.First"));
    }
}

/// A device whose lock screen shows what `look` says after so many looks and dismissals: locked, awake, and with a credential.
fn locks(serial: &str, look: impl Fn(usize, usize) -> [bool; 3] + Send + Sync + 'static) -> (Arc<AtomicUsize>, Arc<AtomicUsize>, FakeAdb, AndroidSession) {
    let (looks, dismissals) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (looked, dismissed, sent) = (looks.clone(), dismissals.clone(), dismissals.clone());
    let service = move |asked: &str, stream: &mut TcpStream| {
        let answer = match words(asked).as_deref() {
            Some("window dismiss-keyguard") => {
                sent.fetch_add(1, Ordering::SeqCst);
                ""
            }
            Some("device_state print-states") => "DeviceState{identifier=0, name='CLOSED'},\nDeviceState{identifier=2, name='OPENED'},\n",
            Some("device_state print-state") => "0",
            _ => return false,
        };
        stream.write_all(answer.as_bytes()).is_ok()
    };
    let (adb, session) = device(serial, service, move |operation, _| {
        if operation != Operation::LockState as u8 {
            return Vec::new();
        }
        let looks = looked.fetch_add(1, Ordering::SeqCst);
        look(looks, dismissed.load(Ordering::SeqCst)).into_iter().fold(Wire::default(), |wire, flag| wire.byte(flag.into())).0
    });
    (looks, dismissals, adb, session)
}

/// Android drops one that comes while the display still turns on.
#[test]
fn a_dismissal_that_the_lock_screen_missed_is_sent_again() {
    let (_, dismissals, _adb, mut session) = locks("R58M123", |_, dismissals| [dismissals < 3, dismissals > 0, false]);
    session.unlock(&call(5000)).unwrap();
    assert_eq!(dismissals.load(Ordering::SeqCst), 3);

    let (_, dismissals, _adb, mut session) = locks("R58M123", |_, _| [true, true, true]);
    assert_eq!(session.unlock(&call(5000)).unwrap_err().code, DriverErrorCode::UnsupportedCapability);
    assert_eq!(dismissals.load(Ordering::SeqCst), 0, "a PIN is asked for");
}

/// An emulator's serial, whose console says that it has a hinge.
fn foldable() -> String {
    let console = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let serial = format!("emulator-{}", console.local_addr().unwrap().port());
    std::thread::spawn(move || {
        for mut stream in console.incoming().flatten() {
            let _ = stream.write_all(b"OK\r\n");
            for line in BufReader::new(stream.try_clone().unwrap()).lines().map_while(Result::ok) {
                let _ = stream.write_all(if line == "sensor status" { b"hinge-angle0: enabled.\r\nOK\r\n" } else { b"OK\r\n" });
            }
        }
    });
    serial
}

#[test]
fn a_fold_ends_only_after_the_lock_screen_that_comes_late() {
    let (looks, dismissals, _adb, mut session) = locks(&foldable(), |looks, dismissals| [looks >= 2 && dismissals == 0, true, false]);
    session.fold(FoldPose::Closed, &call(20_000)).unwrap();
    assert_eq!((looks.load(Ordering::SeqCst), dismissals.load(Ordering::SeqCst)), (6, 1), "clear twice, locked, then clear three times");

    let (_, _, _adb, mut session) = locks(&foldable(), |_, _| [true, true, true]);
    let failure = session.fold(FoldPose::Closed, &call(60_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true), "a lock screen that stays: {}", failure.message);
}

/// A tree of one window with no node, which is what comes when the app does not answer.
fn silent_screen() -> Vec<u8> {
    let whole = |wire: Wire| [0, 0, 1080, 2400].into_iter().fold(wire, Wire::int);
    let display = [1080, 2400, 420, 0].into_iter().fold(Wire::default(), Wire::int);
    whole(whole(display.int(1000).int(-1).byte(0).short(1).int(1).byte(1).byte(1).int(1))).text("App").byte(0).0
}

#[test]
fn a_screen_no_window_answers_for_is_a_failure_to_retry_and_an_empty_one_is_not() {
    let params = SnapshotParams { interactive_only: true, for_screenshot: None };
    let (_adb, mut session) = phone(|_, _| false, |operation, _| if operation == Operation::Tree as u8 { silent_screen() } else { Vec::new() });
    let failure = session.snapshot(&params, &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered, failure.retryable), (DriverErrorCode::EngineFailure, false, true));

    let app = |operation, _: &[u8]| match operation {
        _ if operation == Operation::Tree as u8 => screen(420, &[]),
        _ if operation == Operation::App as u8 => Wire::default().text("dev.app").text("App").text("1").byte(0).0,
        _ => Vec::new(),
    };
    let (_adb, mut session) = phone(|_, _| false, app);
    let empty = session.snapshot(&params, &call(5000)).unwrap();
    assert!(empty.nodes.is_empty() && !empty.truncated);
}

#[test]
fn a_read_that_a_change_of_the_screen_tore_is_done_again_and_a_gap_that_stays_is_told() {
    let params = SnapshotParams { interactive_only: false, for_screenshot: None };
    for (torn, expected) in [(1, (false, 2)), (usize::MAX, (true, 2))] {
        let reads = Arc::new(AtomicUsize::new(0));
        let asked = reads.clone();
        let (_adb, mut session) = phone(
            |_, _| false,
            move |operation, _| match operation {
                _ if operation == Operation::Tree as u8 => {
                    let bits = if asked.fetch_add(1, Ordering::SeqCst) < torn { protocol::bits::PARTIAL } else { 0 };
                    window_of(420, &[(bits, "android.widget.FrameLayout", "Row", [0, 0, 1080, 200])])
                }
                _ if operation == Operation::App as u8 => Wire::default().text("dev.app").text("App").text("1").byte(0).0,
                _ => Vec::new(),
            },
        );
        let read = session.snapshot(&params, &call(5000)).unwrap();
        assert_eq!((read.truncated, reads.load(Ordering::SeqCst)), expected);
    }
}

/// The opcode and the body of every request the device server got.
type Asked = Arc<Mutex<Vec<(u8, Vec<u8>)>>>;

/// A phone that notes the requests that fill a field, and answers each with a status.
fn fills(status: impl Fn(u8) -> u8 + Send + Sync + 'static) -> (Asked, FakeAdb, AndroidSession) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    let adb = FakeAdb::new(move |asked, stream| {
        if asked.contains("app_process") {
            server::host_until_closed(stream);
        } else if asked.starts_with("localabstract:") {
            while let Some((id, operation, arguments)) = server::request(stream) {
                if operation == Operation::Hello as u8 {
                    server::answer(stream, id, 0, false, &server::hello());
                    continue;
                }
                log.lock().unwrap().push((operation, arguments));
                server::answer(stream, id, status(operation), false, &[]);
            }
        } else if asked == "sync:" {
            server::take_push(stream);
        } else if asked.starts_with("shell") {
            let _ = stream.write_all(&packet(3, &[0]));
        }
    });
    let session = AndroidSession::open(&adb.server, &config("R58M123"), &call(5000)).unwrap();
    (sent, adb, session)
}

#[test]
fn a_secret_is_bound_to_its_field_and_never_goes_out_key_by_key_unchecked() {
    let fill = |sensitive, key_delay_ms| FillParams { point: Point { x: 100.0, y: 200.0 }, target: None, text: "hunter2".into(), sensitive, key_delay_ms };
    let flagged = |flag: u8, text: &str| [&[flag], text.as_bytes()].concat();
    for sensitive in [true, false] {
        let flag = u8::from(sensitive);
        let (sent, _adb, mut session) = fills(|_| 0);
        session.fill(&fill(sensitive, None), &call(5000)).unwrap();
        session.fill(&fill(sensitive, Some(1)), &call(5000)).unwrap();
        let sent = sent.lock().unwrap();
        let focuses: Vec<_> = sent.iter().filter(|(operation, _)| *operation == Operation::Focus as u8).collect();
        assert!(focuses.len() == 2 && focuses.iter().all(|(_, arguments)| arguments.len() == 13 && arguments[12] == flag));
        // What a plain field holds is read, and what a secret's does is not.
        let is_entry = |operation: u8| operation != Operation::Focus as u8 && (sensitive || operation != Operation::Tree as u8);
        let texts: Vec<_> = sent.iter().filter(|(operation, _)| is_entry(*operation)).cloned().collect();
        let goal = if sensitive { KeyGoal::SecretField } else { KeyGoal::FilledApp };
        let keys = "hunter2".chars().map(|key| (Operation::Type as u8, [&(goal as i32).to_be_bytes(), key.to_string().as_bytes()].concat()));
        let set = |text| (Operation::SetText as u8, flagged(flag, text));
        assert_eq!(texts, [set("hunter2"), set("")].into_iter().chain(keys).collect::<Vec<_>>());
    }

    // `Refusal.TEXT_REFUSED`: a field that takes only what a keyboard sends.
    let refuses = |operation| if operation == Operation::SetText as u8 { 4 } else { 0 };
    let operations = |sent: &Mutex<Vec<(u8, Vec<u8>)>>| sent.lock().unwrap().iter().map(|(operation, _)| *operation).collect::<Vec<_>>();
    let (sent, _adb, mut session) = fills(refuses);
    let failure = session.fill(&fill(true, None), &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert_eq!(operations(&sent), [Operation::Focus as u8, Operation::SetText as u8]);
    let (sent, _adb, mut session) = fills(refuses);
    session.fill(&fill(false, None), &call(5000)).unwrap();
    assert_eq!(operations(&sent).last(), Some(&(Operation::Type as u8)), "a text that is no secret is typed");
    let goal = (KeyGoal::FilledApp as i32).to_be_bytes();
    let keys = sent.lock().unwrap().iter().filter(|(operation, _)| *operation == Operation::Key as u8).map(|(_, keys)| keys[8..] == goal).collect::<Vec<_>>();
    assert_eq!(keys, [true, true], "the keys that empty the field stay in its app");

    let (sent, _adb, mut session) = fills(|_| 0);
    let failure = session.type_text(&TypeParams { text: "hunter2".into(), sensitive: true, key_delay_ms: None }, &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::UnsupportedCapability, false));
    assert!(operations(&sent).is_empty(), "no field was named for it");
}

#[test]
fn a_text_and_backspace_go_only_where_a_field_or_its_keyboard_takes_them() {
    let text = TypeParams { text: "hello".into(), sensitive: false, key_delay_ms: None };
    for (focused, keyboard, takes_keys) in [(false, false, false), (true, false, true), (false, true, true)] {
        let typed = Arc::new(AtomicUsize::new(0));
        let types = typed.clone();
        let (_adb, mut session) = phone(
            |_, _| false,
            move |operation, _| match operation {
                _ if operation == Operation::Keyboard as u8 => Wire::default().byte(keyboard.into()).0,
                _ if operation == Operation::Tree as u8 => {
                    if focused {
                        form(0, "")
                    } else {
                        screen(420, &[])
                    }
                }
                _ if [Operation::Type as u8, Operation::Key as u8].contains(&operation) => {
                    types.fetch_add(1, Ordering::SeqCst);
                    Vec::new()
                }
                _ => Vec::new(),
            },
        );
        let refused = (!takes_keys).then_some((DriverErrorCode::ElementNotActionable, false));
        let failure = |outcome: Outcome<()>| outcome.err().map(|failure| (failure.code, failure.delivered));
        assert_eq!(failure(session.type_text(&text, &call(5000))), refused, "focused {focused}, keyboard {keyboard}");
        assert_eq!(failure(session.press_key(&PressKeyParams { key: Key::Backspace }, &call(5000))), refused);
        assert_eq!(typed.load(Ordering::SeqCst), 2 * usize::from(takes_keys));
        // A button takes this one, and so may the app.
        session.press_key(&PressKeyParams { key: Key::Enter }, &call(5000)).unwrap();
    }
}

/// A screen with one field in it, which has the focus.
fn form(bits: u32, text: &str) -> Vec<u8> {
    let shown = protocol::bits::EDITABLE | protocol::bits::FOCUSED | bits;
    window_of(420, &[(shown, "android.widget.EditText", text, [0, 200, 1080, 300])])
}

/// The device decides, since the focus may have moved on after the tree was read. Without it, only a tap says where a text goes.
#[test]
fn a_field_under_the_keyboard_takes_a_text_only_where_the_device_finds_the_focus_in_it() {
    use protocol::bits::{ENABLED, FOCUSED, PASSWORD, VISIBLE};
    // Android calls a field that is all under the keyboard invisible.
    let field = |bits| (protocol::bits::EDITABLE | PASSWORD | bits, "android.widget.EditText", "", [0, 1000, 1080, 1100]);
    // What is on the screen, whether the device finds the focus in the field, and what goes to the device then.
    let bound = [Operation::Bind as u8, Operation::SetText as u8];
    let cases = [
        (vec![field(FOCUSED)], true, &bound[..]),
        (vec![field(FOCUSED | VISIBLE)], true, &bound[..]),
        (vec![field(FOCUSED | VISIBLE)], false, &bound[..1]),
        (vec![field(FOCUSED | ENABLED)], true, &[]),
        (vec![field(0)], true, &[]),
        (vec![field(0), field(FOCUSED)], true, &[]),
    ];
    for (fields, has_focus, expected) in cases {
        let shown = window_under(Some([0, 900, 1080, 2400]), 420, &fields);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let log = sent.clone();
        let (_adb, mut session) = served(
            "R58M123",
            |_, _| false,
            move |operation, arguments| {
                let answer = if operation == Operation::Tree as u8 { shown.clone() } else { Vec::new() };
                if [Operation::Touch, Operation::Focus, Operation::Bind, Operation::SetText].map(|sent| sent as u8).contains(&operation) {
                    log.lock().unwrap().push((operation, arguments.to_vec()));
                }
                // `Refusal.NO_FIELD`
                if operation == Operation::Bind as u8 && !has_focus { Err(3) } else { Ok(answer) }
            },
        );
        let tree = session.agent.tree(false, &call(5000)).unwrap();
        let node = tree::shown_nodes(&tree, &session.geometry).into_iter().nth(1).unwrap();
        let target = NodeTarget {
            role: node.role,
            identifier: node.identifier,
            label: node.label,
            rect: node.rect,
            parent: None,
            secure: node.secure,
            bundle_id: None,
            content: None,
        };
        let fill = FillParams { point: node.rect.center(), target: Some(target), text: "hunter2".into(), sensitive: true, key_delay_ms: None };
        let outcome = session.fill(&fill, &call(if expected.len() == 2 { 5000 } else { 1000 }));
        let sent = sent.lock().unwrap();
        assert_eq!(sent.iter().map(|(operation, _)| *operation).collect::<Vec<_>>(), expected);
        assert_eq!(outcome.is_ok(), expected.len() == 2);
        if let Some((_, arguments)) = sent.first() {
            let named = [1i32.to_be_bytes(), 540f32.to_be_bytes(), 1050f32.to_be_bytes()].concat();
            assert_eq!(arguments[..], [&named[..], &[1]].concat(), "the view, its center, and that it is a secret");
        }
    }
}

#[test]
fn a_focused_field_takes_no_text_behind_an_overlay_or_under_another_parent() {
    use protocol::bits::{CLICKABLE, EDITABLE, FOCUSED};
    let field = (EDITABLE | FOCUSED, "android.widget.EditText", "", [0, 1000, 1080, 1100]);
    let overlay = (CLICKABLE, "android.view.View", "Saving", [0, 0, 1080, 2400]);
    let (covered, sent) = (Arc::new(AtomicBool::new(true)), Arc::new(Mutex::new(Vec::new())));
    let (over, log) = (covered.clone(), sent.clone());
    let (_adb, mut session) = phone(
        |_, _| false,
        move |operation, _| {
            if operation == Operation::Tree as u8 {
                let shown = if over.load(Ordering::SeqCst) { &[field, overlay][..] } else { &[field] };
                return window_under(Some([0, 900, 1080, 2400]), 420, shown);
            }
            if [Operation::Touch, Operation::Focus, Operation::Bind, Operation::SetText].map(|sent| sent as u8).contains(&operation) {
                log.lock().unwrap().push(operation);
            }
            Vec::new()
        },
    );
    let tree = session.agent.tree(false, &call(5000)).unwrap();
    let node = tree::shown_nodes(&tree, &session.geometry).into_iter().nth(1).unwrap();
    let target = NodeTarget {
        role: node.role,
        identifier: node.identifier,
        label: node.label,
        rect: node.rect,
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
    };
    let fill = FillParams { point: node.rect.center(), target: Some(target.clone()), text: "".into(), sensitive: true, key_delay_ms: None };
    let failure = session.fill(&fill, &call(300)).unwrap_err();
    assert_eq!(
        (failure.code, failure.delivered, failure.message.as_str()),
        (DriverErrorCode::ElementNotActionable, false, "test: something covers the element")
    );
    assert!(sent.lock().unwrap().is_empty());

    covered.store(false, Ordering::SeqCst);
    let elsewhere = NodeTarget { parent: Some(NodeTargetParent { role: "Form".into(), identifier: None, label: None }), ..target };
    let failure = session.fill(&FillParams { target: Some(elsewhere), ..fill.clone() }, &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotFound, false));
    assert!(sent.lock().unwrap().is_empty());

    session.fill(&fill, &call(5000)).unwrap();
    assert_eq!(*sent.lock().unwrap(), [Operation::Bind as u8, Operation::SetText as u8]);
}

#[test]
fn a_secret_for_a_password_field_stays_out_of_a_plain_one_in_its_place() {
    use protocol::bits::{EDITABLE, FOCUSED, PASSWORD};
    for focused in [FOCUSED, 0] {
        let (sent, plain) = (Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicBool::new(false)));
        let (log, shows) = (sent.clone(), plain.clone());
        let (_adb, mut session) = phone(
            |_, _| false,
            move |operation, arguments| {
                if operation == Operation::Tree as u8 {
                    let hides = if shows.load(Ordering::SeqCst) { 0 } else { PASSWORD };
                    return window_of(420, &[(EDITABLE | focused | hides, "android.widget.EditText", "", [0, 200, 1080, 300])]);
                }
                if [Operation::Touch, Operation::Focus, Operation::Bind, Operation::SetText].map(|sent| sent as u8).contains(&operation) {
                    // The device checks that the field it taps is of the app the element is in.
                    assert!(operation != Operation::Focus as u8 || arguments[13..] == *b"dev.app");
                    log.lock().unwrap().push(operation);
                }
                if operation == Operation::Settle as u8 { Wire::default().byte(1).int(1).0 } else { Vec::new() }
            },
        );
        let tree = session.agent.tree(false, &call(5000)).unwrap();
        let node = tree::shown_nodes(&tree, &session.geometry).into_iter().nth(1).unwrap();
        let target = NodeTarget {
            role: node.role,
            identifier: node.identifier,
            label: node.label,
            rect: node.rect,
            parent: None,
            secure: node.secure,
            bundle_id: Some("dev.app".into()),
            content: None,
        };
        let fill = FillParams { point: node.rect.center(), target: Some(target), text: "hunter2".into(), sensitive: true, key_delay_ms: None };
        plain.store(true, Ordering::SeqCst);
        let failure = session.fill(&fill, &call(5000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotFound, false));
        assert!(sent.lock().unwrap().is_empty());
        plain.store(false, Ordering::SeqCst);
        session.fill(&fill, &call(5000)).unwrap();
        let way = if focused == 0 { Operation::Focus } else { Operation::Bind };
        assert_eq!(*sent.lock().unwrap(), [way as u8, Operation::SetText as u8]);
    }
}

#[test]
fn a_text_that_the_app_drops_or_takes_back_is_a_failure() {
    use protocol::bits::{HINT_SHOWING, PASSWORD};
    // What the field shows, the text, and what it shows then.
    let kept = [
        ((0, ""), "5551234", (0, "555-1234")),
        ((0, ""), "123456", (0, "1234")),
        ((0, "ADA"), "ada", (0, "ADA")),
        ((0, ""), "sent\n", (0, "")),
        ((0, "old"), "", (HINT_SHOWING, "Name")),
        ((0, ""), "a password that is not said to be one", (PASSWORD, "")),
    ];
    let lost =
        [((0, ""), "abc", (0, "")), ((HINT_SHOWING, "Name"), "abc", (HINT_SHOWING, "Name")), ((0, "old"), "new", (0, "old")), ((0, "12"), "123", (0, "12"))];
    let cases = kept.map(|case| (case, true)).into_iter().chain(lost.map(|case| (case, false)));
    for ((before, text, after), is_kept) in cases {
        let is_set = AtomicBool::new(false);
        let (_adb, mut session) = phone(
            |_, _| false,
            move |operation, _| {
                is_set.fetch_or(operation == Operation::SetText as u8, Ordering::SeqCst);
                let (bits, shown) = if is_set.load(Ordering::SeqCst) { after } else { before };
                if operation == Operation::Tree as u8 { form(bits, shown) } else { Vec::new() }
            },
        );
        let fill = FillParams { point: Point { x: 100.0, y: 95.0 }, target: None, text: text.into(), sensitive: false, key_delay_ms: None };
        let failure = session.fill(&fill, &call(5000)).err();
        assert_eq!(failure.is_none(), is_kept, "{text:?} over {before:?} shows as {after:?}");
        if let Some(failure) = failure {
            assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
            assert!(!failure.message.contains(text) && !failure.message.contains(before.1) || before.1.is_empty(), "{}", failure.message);
        }
    }
}

#[test]
fn a_reinstall_from_something_that_is_no_file_removes_nothing() {
    let (adb, mut session) = printing(|command| command.starts_with("package path").then_some("package:/data/app/base.apk"));
    let install = AppInstallParams { path: std::env::temp_dir().to_string_lossy().into_owned(), bundle_id: Some("dev.app".into()), reinstall: true };
    let failure = session.install_app(&install, &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::InvalidArgument, false));
    assert!(!commands(&adb).iter().any(|command| command.starts_with("package uninstall")));
}

#[test]
fn a_reinstall_that_removed_the_app_and_failed_is_delivered() {
    let apk = std::env::temp_dir().join(format!("e2e-reinstall-{}.apk", std::process::id()));
    std::fs::write(&apk, b"apk").unwrap();
    for there in [true, false] {
        let service = move |asked: &str, stream: &mut TcpStream| {
            let Some(command) = words(asked) else { return false };
            let answer = match command.as_str() {
                command if command.starts_with("package path") && there => "package:/data/app/base.apk",
                command if command.starts_with("package uninstall") => "Success",
                command if command.starts_with("package install") => {
                    read_exact(stream, 3);
                    "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"
                }
                _ => return false,
            };
            stream.write_all(answer.as_bytes()).is_ok()
        };
        let (_adb, mut session) = phone(service, |_, _| Vec::new());
        let install = AppInstallParams { path: apk.to_string_lossy().into_owned(), bundle_id: Some("dev.app".into()), reinstall: true };
        let failure = session.install_app(&install, &call(5000)).unwrap_err();
        assert!(failure.message.contains("INSUFFICIENT_STORAGE"), "{}", failure.message);
        assert_eq!(failure.delivered, there);
    }
    std::fs::remove_file(&apk).unwrap();
}

#[test]
fn a_tap_at_a_covered_element_waits_until_it_is_uncovered() {
    let covered = Arc::new(AtomicBool::new(true));
    let (touches, over) = (Arc::new(AtomicUsize::new(0)), covered.clone());
    let touched = touches.clone();
    let submit = ("Submit", [0, 1000, 1080, 1100]);
    let (_adb, mut session) = phone(
        |_, _| false,
        move |operation, _| match operation {
            _ if operation == Operation::Tree as u8 && over.load(Ordering::SeqCst) => screen(420, &[submit, ("OK", [0, 900, 1080, 1200])]),
            _ if operation == Operation::Tree as u8 => screen(420, &[submit]),
            _ if operation == Operation::Settle as u8 => Wire::default().byte(1).int(1).0,
            _ if operation == Operation::Touch as u8 => {
                touched.fetch_add(1, Ordering::SeqCst);
                Vec::new()
            }
            _ => Vec::new(),
        },
    );
    let tree = session.agent.tree(false, &call(5000)).unwrap();
    let nodes = tree::shown_nodes(&tree, &session.geometry);
    let node = nodes.iter().find(|node| node.label.as_deref() == Some("Submit") || node.value.as_deref() == Some("Submit")).unwrap();
    let target = NodeTarget {
        role: node.role.clone(),
        identifier: node.identifier.clone(),
        label: node.label.clone(),
        rect: node.rect,
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
    };
    let tap = TapParams { point: node.rect.center(), target: Some(target) };
    let failure = session.tap(&tap, &call(200)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert!(failure.message.contains("something covers the element"), "{}", failure.message);
    assert_eq!(touches.load(Ordering::SeqCst), 0);
    covered.store(false, Ordering::SeqCst);
    session.tap(&tap, &call(5000)).unwrap();
    assert_eq!(touches.load(Ordering::SeqCst), 1);

    let renamed = NodeTarget { label: Some("Send".into()), ..tap.target.clone().unwrap() };
    let patient = call(120_000);
    let failure = session.tap(&TapParams { target: Some(renamed), ..tap }, &patient).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotFound, false));
    assert!(patient.remaining() > Duration::from_secs(60), "the engine needs time to look for the element anew");
    assert_eq!(touches.load(Ordering::SeqCst), 1);
}

/// A header that draws a button twice in the same place, and fades one of them out.
#[test]
fn a_tap_goes_to_the_button_that_shows_and_not_to_its_faded_copy() {
    let at = [700, 150, 950, 240];
    let follow = move |bits: u32| (protocol::bits::CLICKABLE | bits, "android.widget.Button", "Follow", at);
    let (_adb, mut session) = phone(
        |_, _| false,
        move |operation, _| match operation {
            _ if operation == Operation::Tree as u8 => window_of(420, &[follow(protocol::bits::VISIBLE), follow(0)]),
            _ if operation == Operation::Settle as u8 => Wire::default().byte(1).int(1).0,
            _ => Vec::new(),
        },
    );
    let tree = session.agent.tree(false, &call(5000)).unwrap();
    let nodes = tree::shown_nodes(&tree, &session.geometry);
    let [_, button] = nodes.as_slice() else { panic!("{nodes:?}") };
    let target = NodeTarget {
        role: button.role.clone(),
        identifier: None,
        label: button.label.clone(),
        rect: button.rect,
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
    };
    session.tap(&TapParams { point: button.rect.center(), target: Some(target) }, &call(1000)).unwrap();
}

/// An app that came up goes on drawing frames nobody can tell apart, and so does one that is about to show another screen.
#[test]
fn frames_that_look_the_same_hold_a_tap_only_until_the_last_change_showed() {
    let waits = Arc::new(AtomicUsize::new(0));
    let waited = waits.clone();
    let (_adb, mut session) = phone(
        |_, _| false,
        move |operation, _| match operation {
            _ if operation == Operation::Tree as u8 => {
                let mut tree = screen(420, &[("Submit", [0, 1000, 1080, 1100])]);
                tree[16..24].copy_from_slice(&[0i32.to_be_bytes(), 900i32.to_be_bytes()].concat());
                tree
            }
            _ if operation == Operation::Settle as u8 => {
                waited.fetch_add(1, Ordering::SeqCst);
                Wire::default().byte(1).int(1).0
            }
            _ => Vec::new(),
        },
    );
    let tree = session.agent.tree(false, &call(5000)).unwrap();
    let node = tree::shown_nodes(&tree, &session.geometry).into_iter().find(|node| node.label.as_deref() == Some("Submit")).unwrap();
    let target = NodeTarget {
        role: node.role,
        identifier: node.identifier,
        label: node.label,
        rect: node.rect,
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
    };
    let tap = TapParams { point: node.rect.center(), target: Some(target) };
    session.changed_at = Instant::now() - Duration::from_secs(60);
    session.tap(&tap, &call(5000)).unwrap();
    assert_eq!(waits.load(Ordering::SeqCst), 0, "the change showed, and nothing moved since");
    session.tap(&tap, &call(5000)).unwrap();
    assert_eq!(waits.load(Ordering::SeqCst), 1, "what the first tap leads to did not show yet");
}

#[test]
fn a_point_after_a_fold_is_measured_on_the_display_that_came_on() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let (_adb, mut session) = phone(
        |_, _| false,
        move |operation, arguments| {
            log.lock().unwrap().push((operation, arguments.to_vec()));
            if operation == Operation::Tree as u8 { screen(320, &[]) } else { Vec::new() }
        },
    );
    let tap = TapParams { point: Point { x: 100.0, y: 200.0 }, target: None };
    session.tap(&tap, &call(5000)).unwrap();
    session.display_switched = true;
    session.tap(&tap, &call(5000)).unwrap();
    session.tap(&tap, &call(5000)).unwrap();
    let seen = seen.lock().unwrap();
    let touches: Vec<[f32; 2]> = seen
        .iter()
        .filter(|(operation, _)| *operation == Operation::Touch as u8)
        .map(|(_, arguments)| [0, 4].map(|at| f32::from_be_bytes(arguments[at..at + 4].try_into().unwrap())))
        .collect();
    assert_eq!(touches, [[262.5, 525.0], [200.0, 400.0], [200.0, 400.0]]);
    assert_eq!(seen.iter().filter(|(operation, _)| *operation == Operation::Tree as u8).count(), 1, "one look at the new display does");
}

#[test]
fn only_the_first_slice_of_a_wait_starts_to_look_anew() {
    let anew = Arc::new(Mutex::new(Vec::new()));
    let log = anew.clone();
    let (_adb, mut session) = phone(
        |_, _| false,
        move |_, arguments| {
            let mut log = log.lock().unwrap();
            log.push(*arguments.last().unwrap());
            Wire::default().byte((log.len() % 3 == 0).into()).int(1).0
        },
    );
    let params = SettleParams { quiet_ms: 100, timeout_ms: 60_000 };
    for _ in 0..2 {
        assert_eq!(session.settle(&params, &call(5000)).unwrap().frames, 3);
    }
    assert_eq!(*anew.lock().unwrap(), [1, 0, 0, 1, 0, 0]);
}

#[test]
fn a_denied_permission_is_denied_for_good_and_a_reset_one_may_be_asked_for() {
    let (adb, mut session) = phone(
        |_, _| false,
        |operation, _| if operation == Operation::Permissions as u8 { Wire::default().int(1).text("android.permission.CAMERA").0 } else { Vec::new() },
    );
    let mut flags = |state| {
        session.set_permission(&PermissionParams { bundle_id: "dev.app".into(), permission: Permission::Camera, state }, &call(5000)).unwrap();
        commands(&adb).pop().unwrap()
    };
    assert_eq!(flags(PermissionState::Deny), "package set-permission-flags --user 0 dev.app android.permission.CAMERA user-set user-fixed");
    assert_eq!(flags(PermissionState::Reset), "package clear-permission-flags --user 0 dev.app android.permission.CAMERA user-set user-fixed");
    assert_eq!(flags(PermissionState::Grant), "package grant --user 0 dev.app android.permission.CAMERA");
}

/// Android 11 leaves an already revoked permission as it is, so another revoke would not make it ask again.
#[test]
fn an_older_android_resets_no_permission_that_was_denied_for_good() {
    let declared = Wire::default().int(2).text("android.permission.CAMERA").text("android.permission.RECORD_AUDIO").0;
    let (adb, mut session) = phone(
        |asked, stream| {
            let dump = b"Packages:\n  Package [dev.app] (1a2b3c):\n    User 0: installed=true\n      runtime permissions:\n        \
                android.permission.CAMERA: granted=true, flags=[ USER_SET|USER_SENSITIVE_WHEN_GRANTED]\n        \
                android.permission.RECORD_AUDIO: granted=false, flags=[ USER_SET|USER_FIXED|USER_SENSITIVE_WHEN_GRANTED]\n    \
                User 10: installed=true\n      runtime permissions:\n        android.permission.CAMERA: granted=false, flags=[ USER_FIXED]\n";
            asked.contains("dumpsys package 'dev.app'") && stream.write_all(&[packet(1, dump), packet(3, &[0])].concat()).is_ok()
        },
        move |operation, _| if operation == Operation::Permissions as u8 { declared.clone() } else { Vec::new() },
    );
    session.hello.sdk = 30;
    let mut reset = |permission| {
        let done = session.set_permission(&PermissionParams { bundle_id: "dev.app".into(), permission, state: PermissionState::Reset }, &call(5000));
        done.map_err(|failure| (failure.code, failure.delivered))
    };
    assert_eq!([reset(Permission::Microphone), reset(Permission::All)], [const { Err((DriverErrorCode::UnsupportedCapability, false)) }; 2]);
    assert!(!commands(&adb).iter().any(|command| command.starts_with("package revoke")), "all of it is refused before anything changes");
    reset(Permission::Camera).unwrap();
    assert_eq!(commands(&adb).last().unwrap(), "package revoke --user 0 dev.app android.permission.CAMERA");
}

#[test]
fn what_a_device_cannot_do_is_a_failure_and_no_silent_success() {
    let (adb, mut session) = phone(|_, _| false, |_, _| Wire::default().int(1).text("android.permission.POST_NOTIFICATIONS").0);
    session.hello.sdk = 32;
    let before = commands(&adb).len();
    let notifications = |permission| PermissionParams { bundle_id: "dev.app".into(), permission, state: PermissionState::Deny };
    let refused = [
        session.set_permission(&notifications(Permission::Notifications), &call(5000)),
        session.biometric(&BiometricParams { sensor: BiometricSensor::Fingerprint, result: BiometricMatch::Match }, &call(5000)),
    ];
    assert_eq!(refused.map(|outcome| outcome.unwrap_err().code), [DriverErrorCode::UnsupportedCapability; 2]);
    session.set_permission(&notifications(Permission::All), &call(5000)).unwrap();
    assert_eq!(commands(&adb).len(), before, "the permission of a later Android is none here");
}

/// Each command from the version on that has it, in AOSP's own sources of its shell commands.
#[test]
fn an_older_android_gets_only_commands_it_has() {
    const FLAGS: &str = "permission-flags";
    let location = |sdk: u32, command: &str| match (sdk, command) {
        (31.., "location is-location-enabled") => Some("false\n"),
        (_, "location is-location-enabled") => Some("Unknown command: is-location-enabled"),
        (29 | 30, "settings get secure location_mode") => Some("0"),
        (28, "settings get secure location_providers_allowed") => Some("\n"),
        (30, "window user-rotation lock 0") => Some("Unknown command: user-rotation"),
        _ => None,
    };
    for (sdk, turns_on, turns) in [
        (28, "settings put secure location_providers_allowed +gps,+network", "settings put system user_rotation 0"),
        (29, "settings put secure location_mode 3", "settings put system user_rotation 0"),
        (30, "location set-location-enabled true", "window set-user-rotation lock 0"),
        (31, "location set-location-enabled true", "window user-rotation lock 0"),
        (32, "location set-location-enabled true", "window user-rotation lock 0"),
    ] {
        let service = move |asked: &str, stream: &mut TcpStream| {
            if asked.contains("dumpsys package 'dev.app'") {
                return stream.write_all(&[packet(1, b"Packages:\n  Package [dev.app] (1a2b3c):\n"), packet(3, &[0])].concat()).is_ok();
            }
            let Some(text) = words(asked).and_then(|words| location(sdk, &words)) else { return false };
            stream.write_all(text.as_bytes()).is_ok()
        };
        let serve = |operation, _: &[u8]| match operation {
            _ if operation == Operation::Permissions as u8 => Wire::default().int(1).text("android.permission.CAMERA").0,
            _ if operation == Operation::Tree as u8 => screen(420, &[]),
            _ => Vec::new(),
        };
        let (adb, mut session) = device(&foldable(), service, serve);
        session.hello.sdk = sdk;
        for state in [PermissionState::Deny, PermissionState::Reset] {
            session.set_permission(&PermissionParams { bundle_id: "dev.app".into(), permission: Permission::Camera, state }, &call(5000)).unwrap();
        }
        session.set_location(&LocationParams { latitude: 1.0, longitude: 2.0 }, &call(5000)).unwrap();
        session.set_orientation(Orientation::Portrait, &call(5000)).unwrap();
        let commands = commands(&adb);
        assert!(!commands.iter().any(|command| command.contains(FLAGS)), "API {sdk}");
        assert!([turns_on, turns].iter().all(|wanted| commands.iter().any(|command| command == wanted)), "API {sdk}: {commands:?}");
    }
}

#[test]
fn a_place_that_could_not_be_set_up_leaves_the_phone_as_it_was() {
    for (mode, set_back, enabled) in [
        ("No operations.\nDefault mode: deny\n", "default", "true\n"),
        ("Uid mode: MOCK_LOCATION: deny\nMOCK_LOCATION: allow; time=+1m2s ago\n", "allow", "false\n"),
    ] {
        let (adb, mut session) = printing(move |command| match command {
            "location is-location-enabled" => Some(enabled),
            "appops get com.android.shell android:mock_location" => Some(mode),
            "location providers add-test-provider network" => Some("Exception: no provider"),
            _ => None,
        });
        let failure = session.place_by_provider(1.0, 2.0, &call(5000)).unwrap_err();
        assert!(failure.delivered);
        let commands = commands(&adb);
        let taken_back = commands.iter().position(|command| command.starts_with("location providers remove-test-provider")).unwrap();
        let mut expected = vec![
            "location providers remove-test-provider gps".to_owned(),
            "location providers remove-test-provider network".to_owned(),
            format!("appops set com.android.shell android:mock_location {set_back}"),
        ];
        if enabled == "false\n" {
            expected.push("location set-location-enabled false".to_owned());
        }
        assert_eq!(commands[taken_back..], expected);
        assert!(session.stand_in.left() == (false, &[][..]));
    }
}

#[test]
fn a_part_of_a_place_that_stays_is_taken_back_the_next_time() {
    let stuck = Arc::new(AtomicBool::new(true));
    let stays = stuck.clone();
    let (adb, mut session) = printing(move |command| match command {
        "location is-location-enabled" => Some("false\n"),
        "location providers add-test-provider network" => Some("Exception: no provider"),
        "location providers remove-test-provider gps" | "location set-location-enabled false" if stays.load(Ordering::SeqCst) => Some("Exception: busy"),
        _ => None,
    });
    session.place_by_provider(1.0, 2.0, &call(5000)).unwrap_err();
    assert_eq!(session.stand_in.left(), (false, &["gps"][..]), "the rest is taken back all the same");
    stuck.store(false, Ordering::SeqCst);
    let before = commands(&adb).len();
    session.close(&call(5000)).unwrap();
    assert_eq!(commands(&adb)[before..], ["location providers remove-test-provider gps", "location set-location-enabled false"]);
}

/// Its GPS drops a place that comes before it runs.
#[test]
fn a_place_is_sent_again_when_location_was_off_until_then() {
    let console = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let serial = format!("emulator-{}", console.local_addr().unwrap().port());
    let heard = Arc::new(Mutex::new(Vec::new()));
    let log = heard.clone();
    std::thread::spawn(move || {
        for stream in console.incoming() {
            let mut stream = stream.unwrap();
            let _ = stream.write_all(b"OK\r\n");
            for line in BufReader::new(stream.try_clone().unwrap()).lines().map_while(Result::ok) {
                log.lock().unwrap().push((line, Instant::now()));
                let _ = stream.write_all(b"OK\r\n");
            }
        }
    });
    let on = Arc::new(AtomicBool::new(true));
    let enabled = on.clone();
    let service = move |asked: &str, stream: &mut TcpStream| {
        let answer = match words(asked).as_deref() {
            Some("location is-location-enabled") if enabled.load(Ordering::SeqCst) => "true",
            Some("location is-location-enabled") => "false",
            Some(command) if command.starts_with("location set-location-enabled") => {
                enabled.store(command.ends_with("true"), Ordering::SeqCst);
                ""
            }
            _ => return false,
        };
        stream.write_all(answer.as_bytes()).is_ok()
    };
    let (_adb, mut session) = device(&serial, service, |_, _| Vec::new());
    let mut fixes = || {
        session.set_location(&LocationParams { latitude: 1.0, longitude: 2.0 }, &call(5000)).unwrap();
        std::mem::take(&mut *heard.lock().unwrap())
    };
    assert_eq!(fixes().iter().map(|(line, _)| line.as_str()).collect::<Vec<_>>(), ["geo fix 2 1"], "its GPS ran all along");
    on.store(false, Ordering::SeqCst);
    let sent = fixes();
    assert_eq!(sent.iter().map(|(line, _)| line.as_str()).collect::<Vec<_>>(), ["geo fix 2 1"; 2]);
    assert!(sent[1].1 - sent[0].1 >= Duration::from_millis(200));
    assert!(on.load(Ordering::SeqCst));
    session.clear_location(&call(5000)).unwrap();
    assert!(!on.load(Ordering::SeqCst));
}

#[test]
fn the_locale_is_put_back_with_every_language_the_device_had() {
    let languages = Arc::new(Mutex::new("en-US,pl-PL".to_owned()));
    let (now, ignored) = (languages.clone(), Arc::new(AtomicBool::new(false)));
    let ignores = ignored.clone();
    let (_adb, mut session) = phone(
        |_, _| false,
        move |operation, arguments| {
            let mut now = now.lock().unwrap();
            if operation == Operation::WriteLocale as u8 {
                let wanted = String::from_utf8(arguments.to_vec()).unwrap();
                // A device that takes only what it had.
                *now = if ignores.load(Ordering::SeqCst) && wanted != "en-US,pl-PL" { "de-DE".into() } else { wanted };
                return Vec::new();
            }
            Wire::default().text(&now).0
        },
    );
    let previous = session.set_locale(Some("fr-FR"), &call(5000)).unwrap().previous;
    assert_eq!((previous.as_deref(), languages.lock().unwrap().as_str()), (Some("en-US,pl-PL"), "fr-FR"));
    session.set_locale(previous.as_deref(), &call(5000)).unwrap();
    assert_eq!(*languages.lock().unwrap(), "en-US,pl-PL");
    // Its first language is that already, and the others are no reason to touch it.
    session.set_locale(Some("en-US"), &call(5000)).unwrap();
    assert_eq!(*languages.lock().unwrap(), "en-US,pl-PL");
    ignored.store(true, Ordering::SeqCst);
    assert!(session.set_locale(Some("fr-FR"), &call(300)).unwrap_err().delivered);
    assert_eq!(*languages.lock().unwrap(), "en-US,pl-PL", "a change that did not show is taken back");
}

#[test]
fn a_lost_locale_write_reply_still_restores_all_languages_on_close() {
    let languages = Arc::new(Mutex::new("en-US,pl-PL".to_owned()));
    let writes = Arc::new(AtomicUsize::new(0));
    let (now, count) = (languages.clone(), writes.clone());
    let adb = FakeAdb::new(move |asked, stream| {
        if asked.contains("app_process") {
            server::host_until_closed(stream);
        } else if asked.starts_with("localabstract:") {
            while let Some((id, operation, arguments)) = server::request(stream) {
                if operation == Operation::Hello as u8 {
                    server::answer(stream, id, 0, false, &server::hello());
                } else if operation == Operation::ReadLocale as u8 {
                    let body = Wire::default().text(&now.lock().unwrap()).0;
                    server::answer(stream, id, 0, false, &body);
                } else if operation == Operation::WriteLocale as u8 {
                    let wanted = String::from_utf8(arguments).unwrap();
                    let seen = count.fetch_add(1, Ordering::SeqCst);
                    if seen == 0 {
                        // First write applies fr-FR then drops the link before answering.
                        *now.lock().unwrap() = wanted;
                        return;
                    }
                    if seen == 1 {
                        // Immediate rollback also fails so close() must finish the restore.
                        server::answer(stream, id, 1, false, b"busy");
                        continue;
                    }
                    *now.lock().unwrap() = wanted;
                    server::answer(stream, id, 0, false, &[]);
                } else {
                    server::answer(stream, id, 0, false, &[]);
                }
            }
        } else if asked == "sync:" {
            server::take_push(stream);
        } else if asked.starts_with("shell") {
            let _ = stream.write_all(&packet(3, &[0]));
        }
    });
    let config = config("R58M123");
    let mut session = AndroidSession::open(&adb.server, &config, &call(5000)).unwrap();
    let failure = session.set_locale(Some("fr-FR"), &call(5000)).unwrap_err();
    assert!(failure.delivered);
    assert!(failure.hint.as_deref().is_some_and(|hint| hint.contains("restoring the previous locale also failed")));
    assert_eq!(*languages.lock().unwrap(), "fr-FR");
    session.close(&call(5000)).unwrap();
    assert_eq!(*languages.lock().unwrap(), "en-US,pl-PL");
}

/// What a phone's radios are, and what its Wi-Fi does by itself.
#[derive(Default)]
struct Radios {
    airplane: AtomicBool,
    wifi_off: AtomicBool,
    /// Wi-Fi is on in airplane mode, since the user once turned it on there.
    keeps_wifi: bool,
    /// How many times Wi-Fi still says that it is on after airplane mode came on.
    lags: AtomicUsize,
    /// What Wi-Fi answers in place of its status.
    broken: Option<&'static str>,
}

fn radios(state: Radios) -> (Arc<Radios>, FakeAdb, AndroidSession) {
    let state = Arc::new(state);
    let radios = state.clone();
    let (adb, session) = printing(move |command| {
        let is = |flag: &AtomicBool| flag.load(Ordering::SeqCst);
        Some(match command {
            "connectivity airplane-mode enable" => {
                radios.airplane.store(true, Ordering::SeqCst);
                ""
            }
            "connectivity airplane-mode disable" => {
                radios.airplane.store(false, Ordering::SeqCst);
                ""
            }
            "settings get global airplane_mode_on" => ["0", "1"][usize::from(is(&radios.airplane))],
            "wifi set-wifi-enabled enabled" => {
                radios.wifi_off.store(false, Ordering::SeqCst);
                ""
            }
            "wifi set-wifi-enabled disabled" => {
                radios.wifi_off.store(true, Ordering::SeqCst);
                ""
            }
            "wifi status" if radios.broken.is_some() => radios.broken?,
            "wifi status" => {
                let follows = is(&radios.airplane)
                    && !radios.keeps_wifi
                    && radios.lags.try_update(Ordering::SeqCst, Ordering::SeqCst, |left| left.checked_sub(1)).is_err();
                if follows || is(&radios.wifi_off) { "Wifi is disabled" } else { "Wifi is enabled" }
            }
            _ => return None,
        })
    });
    (state, adb, session)
}

fn wifi_switches(adb: &FakeAdb) -> Vec<String> {
    commands(adb).into_iter().filter_map(|command| Some(command.strip_prefix("wifi set-wifi-enabled ")?.to_owned())).collect()
}

#[test]
fn airplane_mode_leaves_wifi_to_android_when_it_follows_a_moment_later() {
    let (_, adb, mut session) = radios(Radios { lags: AtomicUsize::new(1), ..Default::default() });
    session.set_airplane_mode(true, &call(20_000)).unwrap();
    session.set_airplane_mode(false, &call(20_000)).unwrap();
    drop(session);
    assert!(commands(&adb).contains(&"settings put secure wifi_apm_state 0".into()));
    assert_eq!(wifi_switches(&adb), Vec::<String>::new());
}

#[test]
fn wifi_that_airplane_mode_left_on_is_cut_and_comes_back_afterwards() {
    let kept = || radios(Radios { keeps_wifi: true, ..Default::default() });
    let (state, adb, mut session) = kept();
    session.set_airplane_mode(true, &call(20_000)).unwrap();
    assert!(state.wifi_off.load(Ordering::SeqCst));
    session.set_airplane_mode(false, &call(20_000)).unwrap();
    drop(session);
    assert_eq!(wifi_switches(&adb), ["disabled", "enabled"]);

    // A session that ends in airplane mode does not leave it off either.
    let (_, adb, mut session) = kept();
    session.set_airplane_mode(true, &call(20_000)).unwrap();
    drop(session);
    assert_eq!(wifi_switches(&adb), ["disabled", "enabled"]);

    // The test's own choice stands.
    let (state, _adb, mut session) = kept();
    session.set_airplane_mode(true, &call(20_000)).unwrap();
    session.set_wifi(false, &call(20_000)).unwrap();
    session.set_airplane_mode(false, &call(20_000)).unwrap();
    drop(session);
    assert!(state.wifi_off.load(Ordering::SeqCst));
}

#[test]
fn airplane_mode_fails_as_delivered_when_wifi_does_not_say_whether_it_is_off() {
    for broken in ["", "Exception occurred while executing 'status'"] {
        let (state, adb, mut session) = radios(Radios { broken: Some(broken), ..Default::default() });
        let failure = session.set_airplane_mode(true, &call(20_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
        assert!(state.airplane.load(Ordering::SeqCst));
        assert_eq!(wifi_switches(&adb), Vec::<String>::new());
    }
}

fn video(name: &str, show_touches: bool) -> VideoStartParams {
    let path = std::env::temp_dir().join(format!("e2e-video-{name}-{}.mp4", std::process::id()));
    VideoStartParams { path: path.to_string_lossy().into_owned(), show_touches }
}

/// A recorder that ends at once when it is interrupted, with a word of it or not, and whose file is sent as `sends` says:
/// nothing is a lost connection.
fn recorder(asked: &str, stream: &mut TcpStream, interrupted: &AtomicBool, last_word: &[u8], sends: impl Fn() -> Vec<u8>) -> bool {
    if asked.contains("exec screenrecord") {
        read_exact(stream, 5);
        interrupted.store(false, Ordering::SeqCst);
        let _ = stream.write_all(&packet(1, b"e2e-pid=42:180\n"));
        while !interrupted.load(Ordering::SeqCst) {
            std::thread::yield_now();
        }
        return stream.write_all(last_word).is_ok();
    }
    if asked.contains("kill -INT 42") {
        interrupted.store(true, Ordering::SeqCst);
        return false;
    }
    let mut kind = [0; 4];
    if asked != "sync:" || stream.peek(&mut kind).is_err() || &kind == b"SEND" {
        return false;
    }
    let mut header = [0; 8];
    while stream.read_exact(&mut header).is_ok() {
        let path = read_exact(stream, u32::from_le_bytes(header[4..].try_into().unwrap()) as usize);
        assert_eq!(String::from_utf8_lossy(&path), "/data/local/tmp/e2e-video-42.mp4", "another machine's recording is not this one's");
        let answer = match &header[..4] {
            b"STAT" => [&b"STAT"[..], &0o100_644u32.to_le_bytes(), &5u32.to_le_bytes(), &[0; 4]].concat(),
            _ => sends(),
        };
        let _ = stream.write_all(&answer);
        if answer.is_empty() {
            break;
        }
    }
    true
}

#[test]
fn a_recording_that_is_lost_fails_once_and_the_next_one_starts() {
    for (last_word, reason) in [(packet(3, &[0]), "no index"), (Vec::new(), "ADB closed the connection")] {
        let interrupted = AtomicBool::new(false);
        let service = move |asked: &str, stream: &mut TcpStream| {
            if words(asked).as_deref() == Some("settings get system show_touches") {
                return stream.write_all(b"0").is_ok();
            }
            recorder(asked, stream, &interrupted, &last_word, || b"DATA\x08\0\0\0\0\0\0\x08ftypDONE\0\0\0\0".to_vec())
        };
        let (adb, mut session) = phone(service, |_, _| Vec::new());
        let params = video("lost", true);
        session.start_video(&params, &call(5000)).unwrap();
        let failure = session.stop_video(&call(5000)).unwrap_err();
        assert!(failure.message.contains(reason), "{}", failure.message);
        assert!(failure.delivered && !failure.retryable, "the recording is gone");
        assert_eq!(commands(&adb).last().unwrap(), "settings put system show_touches 0");
        assert_eq!(session.stop_video(&call(5000)).unwrap_err().code, DriverErrorCode::InvalidArgument, "it is over");
        session.start_video(&params, &call(5000)).unwrap();
        drop(session);
        let _ = std::fs::remove_file(&params.path);
    }
}

#[test]
fn a_recording_that_android_cut_off_is_a_failure() {
    let index = [&36u32.to_be_bytes()[..], b"moov", &28u32.to_be_bytes(), b"mvhd", &[0; 12], &1000u32.to_be_bytes(), &2500u32.to_be_bytes()].concat();
    let whole = [&b"DATA"[..], &(index.len() as u32).to_le_bytes(), &index, b"DONE\0\0\0\0"].concat();
    for (limit, is_whole) in [("180", false), ("0", true)] {
        let (interrupted, whole) = (AtomicBool::new(true), whole.clone());
        let ends = move |asked: &str, stream: &mut TcpStream| {
            if asked.contains("exec screenrecord") {
                read_exact(stream, 5);
                return stream.write_all(&[packet(1, format!("e2e-pid=42:{limit}\n").as_bytes()), packet(3, &[0])].concat()).is_ok();
            }
            recorder(asked, stream, &interrupted, &[], || whole.clone())
        };
        let (adb, mut session) = phone(ends, |_, _| Vec::new());
        let params = video(&format!("limit-{limit}"), false);
        session.start_video(&params, &call(5000)).unwrap();
        let stopped = session.stop_video(&call(5000));
        assert_eq!(stopped.as_ref().map(|video| video.duration_ms).ok(), is_whole.then_some(2500.0));
        if let Err(failure) = stopped {
            assert!(failure.delivered && failure.message.contains("3 minutes"), "{}", failure.message);
        }
        assert!(!adb.services().iter().any(|service| service.contains("kill")), "its process id may be another's by now");
        let _ = std::fs::remove_file(&params.path);
    }
}

#[test]
fn a_recording_whose_transfer_failed_is_brought_here_by_the_next_stop() {
    let (interrupted, transfers) = (AtomicBool::new(false), AtomicUsize::new(0));
    let index = [&36u32.to_be_bytes()[..], b"moov", &28u32.to_be_bytes(), b"mvhd", &[0; 12], &1000u32.to_be_bytes(), &2500u32.to_be_bytes()].concat();
    let whole = [&b"DATA"[..], &(index.len() as u32).to_le_bytes(), &index, b"DONE\0\0\0\0"].concat();
    let sends = move || if transfers.fetch_add(1, Ordering::SeqCst) == 0 { Vec::new() } else { whole.clone() };
    let (adb, mut session) = phone(move |asked, stream| recorder(asked, stream, &interrupted, &packet(3, &[0]), &sends), |_, _| Vec::new());
    let params = video("transfer", false);
    session.start_video(&params, &call(5000)).unwrap();
    let failure = session.stop_video(&call(5000)).unwrap_err();
    assert_eq!((failure.delivered, failure.retryable), (false, true), "{}", failure.message);
    assert_eq!(session.stop_video(&call(5000)).unwrap().duration_ms, 2500.0);
    assert!(adb.services().last().unwrap().ends_with("rm -f /data/local/tmp/e2e-video-42.mp4"));
    let _ = std::fs::remove_file(&params.path);
}

#[cfg(unix)]
#[test]
fn the_touch_setting_comes_back_although_the_answer_to_its_change_was_lost() {
    let failures = AtomicUsize::new(0);
    let service = move |asked: &str, stream: &mut TcpStream| match words(asked).as_deref() {
        Some("settings get system show_touches") => stream.write_all(b"null").is_ok(),
        Some("settings put system show_touches 1") => {
            adb::tests::reset(stream);
            true
        }
        // The first try to put it back fails too.
        Some("settings delete system show_touches") if failures.fetch_add(1, Ordering::SeqCst) == 0 => {
            adb::tests::reset(stream);
            true
        }
        _ => false,
    };
    let (adb, mut session) = phone(service, |_, _| Vec::new());
    assert!(session.start_video(&video("touches", true), &call(5000)).unwrap_err().delivered);
    drop(session);
    let restored = commands(&adb).into_iter().filter(|command| command == "settings delete system show_touches").count();
    assert_eq!(restored, 2, "the end of the session tries again");
}

#[cfg(unix)]
#[test]
fn the_demo_setting_comes_back_although_the_answer_to_its_change_was_lost() {
    let service = |asked: &str, stream: &mut TcpStream| match words(asked).as_deref() {
        Some("settings get global sysui_demo_allowed") => stream.write_all(b"null").is_ok(),
        Some("settings put global sysui_demo_allowed 1") => {
            adb::tests::reset(stream);
            true
        }
        _ => false,
    };
    let (adb, mut session) = phone(service, |_, _| Vec::new());
    let params = ScreenshotParams { normalize_status_bar: true };
    assert!(session.screenshot(&params, &call(5000)).is_err());
    assert_eq!(commands(&adb).last().unwrap(), "settings delete global sysui_demo_allowed");
}

/// Android stays with the app for a while after the home key, and the launcher is what is left once the app was closed.
#[test]
fn home_waits_for_the_launcher_which_is_in_front_only_while_an_app_is_open() {
    let looks = AtomicUsize::new(0);
    let front = move |operation, _: &[u8]| {
        if operation != Operation::Foreground as u8 {
            return Vec::new();
        }
        let (package, home) = if looks.fetch_add(1, Ordering::SeqCst) < 3 { ("dev.app", 0) } else { ("dev.launcher", 1) };
        Wire::default().text(package).text(package).int(7).byte(home).0
    };
    let service = |asked: &str, stream: &mut TcpStream| {
        let start = words(asked).is_some_and(|command| command.starts_with("package resolve-activity"));
        start && stream.write_all(b"dev.app/.Main").is_ok()
    };
    let (_adb, mut session) = phone(service, front);
    assert_eq!(session.open_app(&relaunch(), &call(5000)).unwrap().pid, Some(7));
    session.home(&call(5000)).unwrap();
    assert_eq!(session.foreground_app(&call(5000)).unwrap().map(|app| app.bundle_id), Some("dev.launcher".into()));
    session.close_app("dev.app", &call(5000)).unwrap();
    assert_eq!(session.foreground_app(&call(5000)).unwrap(), None);
}

#[test]
fn a_keyboard_on_its_way_in_is_waited_for_and_closed() {
    for requested in [true, false] {
        let (looks, keys) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let pressed = keys.clone();
        let service = move |asked: &str, stream: &mut TcpStream| {
            let answer = if requested { [packet(1, b"mInputShown=true\n"), packet(3, &[0])].concat() } else { packet(3, &[1]) };
            asked.contains("dumpsys input_method") && stream.write_all(&answer).is_ok()
        };
        let (_adb, mut session) = phone(service, move |operation, _| match operation {
            _ if operation == Operation::Keyboard as u8 => {
                let up = looks.fetch_add(1, Ordering::SeqCst) >= 2 && pressed.load(Ordering::SeqCst) == 0;
                Wire::default().byte(up.into()).0
            }
            _ if operation == Operation::Key as u8 => {
                pressed.fetch_add(1, Ordering::SeqCst);
                Vec::new()
            }
            _ => Vec::new(),
        });
        session.dismiss_keyboard(&call(5000)).unwrap();
        assert_eq!(keys.load(Ordering::SeqCst), usize::from(requested), "going back with no keyboard would leave the screen");
    }
}
