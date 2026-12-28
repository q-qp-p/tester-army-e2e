use super::super::adb::tests::{FakeAdb, call, packet};
use super::*;
use std::io::Write;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn virtual_devices_are_the_ini_files_of_the_avd_directory() {
    let home = std::env::temp_dir().join(format!("e2e-avds-{}", std::process::id()));
    let config = |name: &str, text: &str| {
        let directory = home.join(format!("{name}.avd"));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("config.ini"), text).unwrap();
        std::fs::write(home.join(format!("{name}.ini")), format!("avd.ini.encoding=UTF-8\npath={}\ntarget=android-36\n", directory.display())).unwrap();
    };
    config("Pixel_9", "avd.ini.displayname=Pixel 9 Pro\ntag.id = google_apis\n");
    config("Living_Room", "tag.id=android-tv\n");
    let read: Vec<_> = avds_in(&home).iter().map(Avd::info).map(|info| (info.id, info.name, info.kind, info.booted)).collect();
    std::fs::remove_dir_all(&home).unwrap();
    assert_eq!(
        read,
        [("Living_Room".into(), "Living Room".into(), DeviceKind::Tv, false), ("Pixel_9".into(), "Pixel 9 Pro".into(), DeviceKind::Emulator, false)]
    );
    assert!(avds_in(&home).is_empty(), "a machine without a directory has none");
}

#[test]
fn an_emulator_whose_console_does_not_answer_may_run_any_virtual_device() {
    let avds = ["Pixel_9", "Tablet"].map(|name| Avd { name: name.into(), directory: None });
    let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
    let sources = |serial: &str| sources_of(serial, &avds, &Call::new("reserve", Duration::from_secs(5), crate::call::CancelToken::default()));
    assert_eq!(sources(&format!("emulator-{port}")), ["Pixel_9", "Tablet"]);
    assert!(sources("R5CT10ABCDE").is_empty(), "a phone runs none");
}

#[cfg(unix)]
#[test]
fn an_emulator_runs_on_after_its_boot_and_is_waited_for_when_it_ends() {
    let mut child = Command::new("/bin/cat").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).spawn().unwrap();
    let (input, pid) = (child.stdin.take(), child.id() as libc::pid_t);
    let waiter = reap(child).unwrap();
    assert!(!waiter.is_finished(), "it still runs");
    drop(input);
    waiter.join().unwrap();
    // SAFETY: a signal of 0 is not sent, and only asks whether the process is there. A zombie would be.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
}

#[test]
fn boots_under_way_at_once_never_share_a_port() {
    let claims = std::env::temp_dir().join(format!("e2e-ports-{}", std::process::id()));
    let reserve = || reserve_port(&claims, &[]).unwrap().unwrap();
    let held = std::thread::scope(|scope| [(); 2].map(|()| scope.spawn(reserve)).map(|boot| boot.join().unwrap()));
    // Another process has only the files in common, and any handle of its own finds them locked.
    let is_locked = |port: u16| File::open(claims.join(format!("~emulator-port-{port}.lock"))).unwrap().try_lock().is_err();
    let ports = held.each_ref().map(|(port, _)| *port);
    assert_ne!(ports[0], ports[1]);
    assert_eq!(ports.map(is_locked), [true, true]);
    drop(held);
    assert_eq!(ports.map(is_locked), [false, false], "a boot that ended leaves its port to the next one");
    std::fs::remove_dir_all(&claims).unwrap();
}

#[test]
fn an_emulator_that_never_got_its_port_leaves_the_one_that_did_alone() {
    let console = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    console.set_nonblocking(true).unwrap();
    let port = console.local_addr().unwrap().port();
    // It ends well, as the launcher on Windows does.
    let mut child = Command::new(std::env::current_exe().unwrap()).arg("--help").stdout(std::process::Stdio::null()).spawn().unwrap();
    child.wait().unwrap();
    end(&mut child, "Pixel_9", port, false, &Call::new("boot", Duration::from_secs(5), crate::call::CancelToken::default()));
    assert_eq!(console.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock, "nothing spoke to the other emulator");
}

#[test]
fn an_emulator_that_booted_leaves_a_lock_screen_unless_it_has_a_credential() {
    for (secure, left, dismissals) in [(false, true, 2), (true, false, 0)] {
        let sent = Arc::new(AtomicUsize::new(0));
        let dismissed = sent.clone();
        let adb = FakeAdb::new(move |asked, stream| {
            if asked.ends_with("window\0dismiss-keyguard") {
                dismissed.fetch_add(1, Ordering::SeqCst);
            } else if asked.ends_with("dumpsys window policy") {
                let showing = dismissed.load(Ordering::SeqCst) < 2;
                let policy = format!(
                    "    showing=false\n    KeyguardServiceDelegate\n      showing={showing}\n      inputRestricted=false\n      secure={secure}\n    Looper state:\n      secure=true\n"
                );
                let _ = stream.write_all(&[packet(1, policy.as_bytes()), packet(3, &[0])].concat());
            }
        });
        let device = adb.server.device("emulator-5554", &call(5000)).unwrap();
        assert_eq!((leave_lock_screen(&device, &call(5000)), sent.load(Ordering::SeqCst)), (Ok(left), dismissals));
    }
}
