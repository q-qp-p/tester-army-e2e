use super::*;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Instant;

const LONG: Duration = Duration::from_secs(60);

const SIM: &str = "8A1B2C3D-0000-4000-8000-00000000000F";
const AVD: &str = "Pixel_9";
const EMULATOR: &str = "emulator-5554";
/// An emulator whose console does not answer.
const MUTE: &str = "emulator-5584";

type Hook = Box<dyn FnOnce() + Send>;

/// What the fake devices saw, in order.
#[derive(Clone, Default)]
struct Journal {
    entries: Arc<Mutex<Vec<String>>>,
    /// Runs once, while a call asks what an emulator was booted from.
    meanwhile: Arc<Mutex<Option<Hook>>>,
}

impl Journal {
    fn add(&self, entry: impl Into<String>) {
        lock(&self.entries).push(entry.into());
    }

    fn read(&self) -> Vec<String> {
        lock(&self.entries).clone()
    }
}

struct Fake {
    backend: DeviceBackend,
    devices: Vec<&'static str>,
    journal: Journal,
}

fn device(id: &str, backend: DeviceBackend) -> DeviceInfo {
    let platform = if matches!(backend, DeviceBackend::Android | DeviceBackend::Apksim) { Platform::Android } else { Platform::Ios };
    DeviceInfo { id: id.into(), name: id.into(), platform, kind: DeviceKind::Simulator, backend, os_version: None, booted: true }
}

impl MobileBackend for Fake {
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList> {
        if self.devices == ["slow"] {
            // Its caller leaves meanwhile.
            call.token().cancel();
            call.check()?;
        }
        if self.devices == ["late"] {
            call.wait(LONG)?;
        }
        if self.devices.is_empty() {
            return Err(DriverFailure::engine(format!("{} found no tools", backend_name(self.backend))));
        }
        Ok(self.devices.iter().map(|id| device(id, self.backend)).collect::<Vec<_>>().into())
    }

    fn boot(&self, device_id: &str, _: &Call) -> Outcome<DeviceInfo> {
        Ok(device(device_id, self.backend))
    }

    fn booted_from(&self, device_id: &str, _: &Call) -> Vec<String> {
        let meanwhile = lock(&self.journal.meanwhile).take();
        if let Some(meanwhile) = meanwhile {
            meanwhile();
        }
        match device_id {
            MUTE => vec![AVD.into(), "Tablet".into()],
            _ if device_id.starts_with("emulator-") => vec![AVD.into()],
            _ => Vec::new(),
        }
    }

    fn open(&self, config: &DeviceSessionConfig, _: &Claim, call: &Call) -> Outcome<OpenedSession> {
        if config.device_id == "slow" {
            // A backend that finishes opening although its caller left.
            let _ = call.wait(LONG);
        }
        let session = Box::new(FakeSession { journal: self.journal.clone() });
        Ok(OpenedSession { device: device(&config.device_id, self.backend), unit: CoordinateUnit::Pt, scale: 3.0, session })
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        if device_id == Some("slow") {
            // Its caller leaves meanwhile.
            call.token().cancel();
        }
        Ok(vec![DoctorCheck { name: backend_name(self.backend).into(), status: DoctorStatus::Warn, detail: String::new(), hint: None }])
    }
}

struct FakeSession {
    journal: Journal,
}

impl MobileSession for FakeSession {
    fn close(&mut self, _: &Call) -> Outcome<()> {
        self.journal.add("close");
        Ok(())
    }

    fn write_clipboard(&mut self, text: &str, _: &Call) -> Outcome<()> {
        self.journal.add(text);
        Ok(())
    }
}

impl Drop for FakeSession {
    fn drop(&mut self) {
        self.journal.add("drop");
    }
}

struct Rig {
    manager: Arc<SessionManager>,
    journal: Journal,
    claims: PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.claims);
    }
}

fn rig() -> Rig {
    static RIGS: AtomicU64 = AtomicU64::new(0);
    let claims = std::env::temp_dir().join(format!("e2e-mobile-core-{}-{}", std::process::id(), RIGS.fetch_add(1, Ordering::Relaxed)));
    let journal = Journal::default();
    let fake = |backend, devices: &[&'static str]| Box::new(Fake { backend, devices: devices.to_vec(), journal: journal.clone() });
    let backends = Backends {
        ios_sim: fake(DeviceBackend::IosSim, &[SIM, "slow"]),
        ios_xctest: fake(DeviceBackend::IosXctest, &[]),
        android: fake(DeviceBackend::Android, &[]),
        apksim: fake(DeviceBackend::Apksim, &["apksim:demo"]),
    };
    Rig { manager: Arc::new(SessionManager { handoff: Duration::ZERO, ..SessionManager::new(backends, claims.clone()) }), journal, claims }
}

fn config(device_id: &str) -> DeviceSessionConfig {
    DeviceSessionConfig { platform: Platform::Ios, device_id: device_id.into(), backend: None, coordinates: None, adb_host: None, adb_port: None }
}

impl Rig {
    fn ticket(&self, session: Option<&str>) -> Ticket {
        self.manager.begin("call", session, None, LONG).expect("a call with no id always begins")
    }

    fn open(&self, device_id: &str) -> Outcome<String> {
        self.manager.open_session(&config(device_id), &self.ticket(None)).map(|info| info.session_id)
    }

    /// A manager as another process has it, which shares only the directory of claims.
    fn other_process(&self) -> SessionManager {
        let fake = |backend, devices| Box::new(Fake { backend, devices, journal: Journal::default() });
        let (ios_sim, android) = (fake(DeviceBackend::IosSim, vec![SIM]), fake(DeviceBackend::Android, vec![]));
        SessionManager { handoff: Duration::ZERO, ..SessionManager::new(Backends { ios_sim, android, ..Backends::default() }, self.claims.clone()) }
    }

    /// Starts an operation that holds the session until its call ends or `Held::release`, and returns once it runs.
    fn hold(&self, session: &str) -> Held {
        let (running, started) = channel();
        let (release, released): (Sender<()>, Receiver<()>) = channel();
        let (manager, id) = (Arc::clone(&self.manager), session.to_owned());
        let thread = std::thread::spawn(move || {
            let ticket = manager.begin("snapshot", Some(&id), Some("held"), LONG)?;
            manager.run(&id, &ticket, |_, call| {
                running.send(()).expect("the test waits for it");
                while released.try_recv().is_err() {
                    call.wait(Duration::from_millis(1))?;
                }
                Ok(())
            })
        });
        started.recv().expect("the operation started");
        Held { release, thread }
    }
}

struct Held {
    release: Sender<()>,
    thread: std::thread::JoinHandle<Outcome<()>>,
}

impl Held {
    fn release(self) -> Outcome<()> {
        let _ = self.release.send(());
        self.thread.join().expect("the operation does not panic")
    }
}

fn code<T>(outcome: Outcome<T>) -> DriverErrorCode {
    outcome.err().expect("it fails").code
}

#[test]
fn operations_on_a_session_run_one_at_a_time() {
    let rig = rig();
    let id = rig.open(SIM).unwrap();
    let held = rig.hold(&id);
    let writer = {
        let (manager, id) = (Arc::clone(&rig.manager), id.clone());
        std::thread::spawn(move || {
            let ticket = manager.begin("writeClipboard", Some(&id), None, LONG)?;
            manager.run(&id, &ticket, |session, call| session.write_clipboard("second", call))
        })
    };
    let quick = rig.manager.begin("tap", Some(&id), None, Duration::from_millis(30)).unwrap();
    let failure = rig.manager.run(&id, &quick, |_, _| Ok(())).expect_err("the snapshot still runs");
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert_eq!(failure.message, "tap ran out of time waiting for snapshot to finish");
    assert_eq!(rig.journal.read(), Vec::<String>::new(), "the write waits for its turn");
    held.release().unwrap();
    writer.join().unwrap().unwrap();
    assert_eq!(rig.journal.read(), ["second"]);
}

#[test]
fn a_cancel_reaches_a_running_call_a_waiting_one_and_one_that_has_not_started() {
    let rig = rig();
    let id = rig.open(SIM).unwrap();
    let held = rig.hold(&id);
    let waiting = {
        let (manager, id) = (Arc::clone(&rig.manager), id.clone());
        let ticket = manager.begin("tap", Some(&id), Some("waiting"), LONG).unwrap();
        std::thread::spawn(move || manager.run(&id, &ticket, |_, _| Ok(())))
    };
    assert!(rig.manager.cancel(Some(&id), "waiting"));
    assert_eq!(code(waiting.join().unwrap()), DriverErrorCode::Cancelled);
    assert!(rig.manager.cancel(Some(&id), "held"));
    assert_eq!(code(held.thread.join().unwrap()), DriverErrorCode::Cancelled);

    let early = rig.manager.begin("tap", Some(&id), Some("early"), LONG).unwrap();
    assert!(rig.manager.cancel(Some(&id), "early"));
    assert_eq!(code(rig.manager.run(&id, &early, |_, _| -> Outcome<()> { panic!("it must not run") })), DriverErrorCode::Cancelled);
    drop(early);
    assert!(!rig.manager.cancel(Some(&id), "early"), "a finished call is not live");
    assert_eq!(rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| Ok(7)), Ok(7), "the session is still good");
}

#[test]
fn a_request_id_names_one_live_call_of_its_session() {
    let rig = rig();
    let first = rig.manager.begin("tap", Some("a"), Some("1"), LONG).unwrap();
    assert_eq!(code(rig.manager.begin("tap", Some("a"), Some("1"), LONG)), DriverErrorCode::InvalidArgument);
    let other = rig.manager.begin("tap", Some("b"), Some("1"), LONG).unwrap();
    assert!(rig.manager.cancel(Some("b"), "1"));
    assert!(other.call().token().is_cancelled() && !first.call().token().is_cancelled());
    drop(first);
    assert!(rig.manager.begin("tap", Some("a"), Some("1"), LONG).is_ok());
}

#[test]
fn two_adb_servers_can_each_have_a_device_of_one_name() {
    let rig = rig();
    // Each is named in full, since the environment may name a server of its own.
    let open = |host: &str, port| {
        let config = DeviceSessionConfig { platform: Platform::Android, adb_host: Some(host.into()), adb_port: Some(port), ..config("emulator-5554") };
        rig.manager.open_session(&config, &rig.ticket(None)).is_ok()
    };
    assert_eq!([open("127.0.0.1", 5037), open("sandbox-1", 5037), open("sandbox-2", 5037), open("127.0.0.1", 5038)], [true; 4]);
    assert!(!open("localhost", 5037), "the usual server, by its other name");
}

#[test]
fn a_doctor_whose_call_was_cancelled_reports_nothing() {
    let rig = rig();
    assert!(rig.manager.doctor(Platform::Ios, Some(SIM), &rig.ticket(None)).is_ok());
    assert_eq!(code(rig.manager.doctor(Platform::Ios, Some("slow"), &rig.ticket(None))), DriverErrorCode::Cancelled);
}

/// As every child does between its fork and the program it runs.
#[test]
fn a_device_is_free_although_a_copy_of_its_file_is_still_open() {
    let rig = rig();
    let claim = rig.manager.claim(&config(SIM)).unwrap();
    let copy = claim._file.0.try_clone().unwrap();
    assert!(rig.manager.claim(&config(SIM)).is_err());
    drop(claim);
    assert!(rig.manager.claim(&config(SIM)).is_ok());
    drop(copy);
}

#[test]
fn a_device_has_one_session_until_that_one_closes() {
    let rig = rig();
    let id = rig.open(SIM).unwrap();
    let refused = rig.open(SIM).expect_err("the device is taken");
    assert_eq!((refused.code, refused.retryable), (DriverErrorCode::DeviceBusy, true));
    let elsewhere = rig.other_process();
    let ticket = elsewhere.begin("openSession", None, None, LONG).unwrap();
    assert!(elsewhere.open_session(&config(SIM), &ticket).is_err());
    rig.manager.close_session(&id, &rig.ticket(Some(&id))).unwrap();
    assert_eq!(rig.journal.read(), ["close", "drop"]);
    assert!(elsewhere.open_session(&config(SIM), &ticket).is_ok());
}

#[test]
fn a_reserved_device_stays_with_its_run_between_the_sessions_of_its_workers() {
    let rig = rig();
    let (run, worker, other) = (rig.other_process(), &rig.manager, rig.other_process());
    let main = Owner::default();
    let reserve =
        |manager: &SessionManager, id: &str| manager.reserve_device(Platform::Ios, id, None, &owned(&rig, None, &main)).map_err(|failure| failure.code);
    reserve(&run, SIM).unwrap();
    for _ in 0..2 {
        let session = rig.open(SIM).unwrap();
        worker.close_session(&session, &rig.ticket(Some(&session))).unwrap();
        assert_eq!(reserve(&other, &SIM.to_lowercase()), Err(DriverErrorCode::DeviceBusy), "no matter the case of the UDID");
    }
    // The run ends while a worker of it does not.
    let orphan = rig.open(SIM).unwrap();
    run.release_device(Platform::Ios, SIM, &main);
    assert_eq!(reserve(&other, SIM), Err(DriverErrorCode::DeviceBusy));
    worker.close_session(&orphan, &rig.ticket(Some(&orphan))).unwrap();
    assert_eq!(reserve(&other, SIM), Ok(()));
    other.retire(&main);
    assert_eq!(reserve(&run, SIM), Err(DriverErrorCode::Cancelled), "a caller that ended reserves nothing");
    assert_eq!(run.reserve_device(Platform::Ios, SIM, None, &rig.ticket(None)), Ok(()));
}

#[test]
fn an_emulator_that_a_run_still_boots_is_no_other_runs_to_reserve() {
    let rig = rig();
    let (run, other) = (rig.other_process(), rig.other_process());
    let (main, thread) = (Owner::default(), Owner::default());
    let reserve = |manager: &SessionManager, id: &str, from, owner: &Owner| {
        manager.reserve_device(Platform::Android, id, from, &owned(&rig, None, owner)).map_err(|failure| failure.code)
    };
    let busy = Err(DriverErrorCode::DeviceBusy);
    reserve(&run, AVD, None, &main).unwrap();
    assert_eq!(reserve(&other, EMULATOR, None, &main), busy);
    // Nor another thread's of its own process, or a second pool's on its own thread.
    assert_eq!(reserve(&run, EMULATOR, Some(AVD), &thread), busy);
    assert_eq!(reserve(&run, EMULATOR, None, &main), busy);
    run.release_device(Platform::Android, AVD, &thread);
    assert_eq!(reserve(&other, AVD, None, &main), busy, "another owner cannot let go of it");
    reserve(&run, EMULATOR, Some(AVD), &main).unwrap();
    assert_eq!(reserve(&other, EMULATOR, None, &main), busy);
    assert_eq!(reserve(&other, "emulator-5556", None, &main), Ok(()), "an AVD can run more than once");
}

#[test]
fn an_emulator_that_does_not_tell_its_virtual_device_waits_for_every_boot_of_another_run() {
    let rig = rig();
    let (run, other) = (rig.other_process(), rig.other_process());
    let main = Owner::default();
    let reserve = |manager: &SessionManager, id: &str, from| {
        manager.reserve_device(Platform::Android, id, from, &owned(&rig, None, &main)).map_err(|failure| failure.code)
    };
    reserve(&run, AVD, None).unwrap();
    reserve(&other, "Tablet", None).unwrap();
    assert_eq!(reserve(&rig.other_process(), MUTE, None), Err(DriverErrorCode::DeviceBusy));
    reserve(&run, MUTE, Some(AVD)).expect("the run that booted it knows what it is");
    run.release_device(Platform::Android, MUTE, &main);
    other.release_device(Platform::Android, "Tablet", &main);
    assert_eq!(reserve(&other, MUTE, None), Ok(()), "nothing boots any more");
}

#[test]
fn a_hold_lost_during_a_reservation_stays_with_whoever_took_it() {
    type Lose = fn(&SessionManager, &Owner);
    let ways: [(Lose, DriverErrorCode); 2] = [
        (|manager, main| manager.retire(main), DriverErrorCode::Cancelled),
        (|manager, main| manager.release_device(Platform::Android, AVD, main), DriverErrorCode::DeviceBusy),
    ];
    for (lose, refusal) in ways {
        let rig = rig();
        let (main, thread) = (Owner::default(), Owner::default());
        let reserve = |manager: &SessionManager, id: &str, from, owner: &Owner| manager.reserve_device(Platform::Android, id, from, &owned(&rig, None, owner));
        reserve(&rig.manager, AVD, None, &main).unwrap();
        let (manager, before, ticket) = (Arc::clone(&rig.manager), main.clone(), owned(&rig, None, &thread));
        *lock(&rig.journal.meanwhile) = Some(Box::new(move || {
            lose(&manager, &before);
            manager.reserve_device(Platform::Android, AVD, None, &ticket).unwrap();
        }));
        assert_eq!(code(reserve(&rig.manager, EMULATOR, Some(AVD), &main)), refusal);
        assert_eq!(code(reserve(&rig.other_process(), AVD, None, &thread)), DriverErrorCode::DeviceBusy, "its new owner lost it");
        reserve(&rig.manager, EMULATOR, Some(AVD), &thread).unwrap();
    }
}

#[test]
fn a_reservation_that_was_cancelled_holds_nothing() {
    let rig = rig();
    let ticket = rig.ticket(None);
    ticket.call().token().cancel();
    assert_eq!(code(rig.manager.reserve_device(Platform::Ios, SIM, None, &ticket)), DriverErrorCode::Cancelled);
    rig.other_process().reserve_device(Platform::Ios, SIM, None, &rig.ticket(None)).unwrap();
}

#[test]
fn an_open_waits_for_the_session_before_it_to_let_go() {
    let mut rig = rig();
    let claim = rig.manager.claim(&config(SIM)).unwrap();
    Arc::get_mut(&mut rig.manager).unwrap().handoff = LONG;
    std::thread::scope(|scope| {
        let (done, opened) = channel();
        let rig = &rig;
        scope.spawn(move || done.send(rig.open(SIM)));
        assert!(opened.recv_timeout(Duration::from_millis(100)).is_err(), "it answered while the device was taken");
        drop(claim);
        assert!(opened.recv().unwrap().is_ok());
    });
}

#[test]
fn devices_whose_ids_differ_never_share_a_claim() {
    let names = ["apksim:demo", "apksim:Demo", "apksim_demo", "10.0.0.5:5555", "10.0.0.5_5555"].map(|id| claim_name(id, Platform::Android, None));
    // File names on a Mac and on Windows ignore case.
    let distinct: std::collections::HashSet<_> = names.iter().map(|name| name.to_ascii_lowercase()).collect();
    assert_eq!(distinct.len(), names.len(), "{names:?}");
}

#[test]
fn closing_cancels_what_still_runs_and_ends_the_session() {
    let rig = rig();
    let id = rig.open(SIM).unwrap();
    let held = rig.hold(&id);
    rig.manager.close_session(&id, &rig.ticket(Some(&id))).unwrap();
    assert_eq!(code(held.thread.join().unwrap()), DriverErrorCode::Cancelled);
    assert_eq!(rig.journal.read(), ["close", "drop"]);
    assert_eq!(code(rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| Ok(()))), DriverErrorCode::InvalidArgument);
    assert_ne!(rig.open(SIM).unwrap(), id, "an id is never used twice");
}

#[test]
fn a_close_that_gives_up_waiting_still_frees_the_device() {
    // Its time runs out, or it is cancelled while it waits.
    for (timeout, code_then) in [(Duration::from_millis(20), DriverErrorCode::Timeout), (LONG, DriverErrorCode::Cancelled)] {
        let rig = rig();
        let id = rig.open(SIM).unwrap();
        let (running, started) = channel();
        let (release, released) = channel::<()>();
        let stuck = {
            let (manager, id) = (Arc::clone(&rig.manager), id.clone());
            std::thread::spawn(move || {
                let ticket = manager.begin("snapshot", Some(&id), None, LONG)?;
                manager.run(&id, &ticket, |_, _| {
                    running.send(()).unwrap();
                    released.recv().unwrap();
                    Ok(())
                })
            })
        };
        started.recv().unwrap();
        let closing = {
            let (manager, id) = (Arc::clone(&rig.manager), id.clone());
            let ticket = manager.begin("closeSession", Some(&id), Some("close"), timeout).unwrap();
            let started = Instant::now();
            std::thread::spawn(move || (manager.close_session(&id, &ticket), started.elapsed()))
        };
        if code_then == DriverErrorCode::Cancelled {
            let waits = || lock(&rig.manager.closing).get(&id).is_some_and(|slot| lock(&slot.state).life == Life::Closing);
            while !waits() {
                std::thread::yield_now();
            }
            assert!(rig.manager.cancel(Some(&id), "close"));
        }
        let (closed, took) = closing.join().unwrap();
        assert_eq!(code(closed), code_then);
        assert!(took < LONG / 2, "it waited for its deadline");
        assert!(rig.open(SIM).is_err(), "the operation still has the device");
        release.send(()).unwrap();
        stuck.join().unwrap().unwrap();
        assert_eq!(rig.journal.read(), ["drop"]);
        assert!(rig.open(SIM).is_ok());
    }
}

#[test]
fn a_crash_ends_the_session_and_is_never_sent_again() {
    let rig = rig();
    let id = rig.open(SIM).unwrap();
    let failure = rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| -> Outcome<()> { panic!("index out of range") }).expect_err("it crashed");
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert_eq!(failure.message, "call: the driver crashed: index out of range");
    assert_eq!(rig.journal.read(), ["drop"]);
    assert_eq!(code(rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| Ok(()))), DriverErrorCode::EngineFailure);
    assert!(rig.open(SIM).is_ok(), "the device is free before the crashed session is closed");
    rig.manager.close_session(&id, &rig.ticket(Some(&id))).unwrap();
}

#[test]
fn an_open_whose_caller_left_leaves_no_session_behind() {
    let rig = rig();
    let ticket = rig.manager.begin("openSession", None, Some("open"), LONG).unwrap();
    let opening = {
        let manager = Arc::clone(&rig.manager);
        std::thread::spawn(move || manager.open_session(&config("slow"), &ticket))
    };
    assert!(rig.manager.cancel(None, "open"));
    assert_eq!(code(opening.join().unwrap()), DriverErrorCode::Cancelled);
    assert!(lock(&rig.manager.sessions).is_empty());
    // Taken again at once: the claim went with the session.
    let file = File::create(rig.claims.join("slow.lock"));
    assert!(file.is_err() || file.unwrap().try_lock().is_ok());
}

/// A ticket of a worker, which is one owner for all of its calls.
fn owned(rig: &Rig, session: Option<&str>, owner: &Owner) -> Ticket {
    rig.ticket(session).owned_by(owner)
}

#[test]
fn an_owner_that_ends_leaves_its_devices_free_and_the_others_alone() {
    let rig = rig();
    let (worker, main) = (Owner::default(), Owner::default());
    let open = |device: &str, owner| rig.manager.open_session(&config(device), &owned(&rig, None, owner)).unwrap().session_id;
    let (mine, other) = (open(SIM, &worker), open("phone", &main));
    let held = rig.hold(&mine);
    rig.manager.retire(&worker);
    assert_eq!(code(held.thread.join().unwrap()), DriverErrorCode::Cancelled, "what it still ran is cancelled");
    assert_eq!(rig.journal.read(), ["drop"]);
    assert_eq!(code(rig.manager.run(&mine, &rig.ticket(Some(&mine)), |_, _| Ok(()))), DriverErrorCode::InvalidArgument);
    assert!(rig.open(SIM).is_ok(), "the device is free again");
    assert_eq!(rig.manager.run(&other, &owned(&rig, Some(&other), &main), |_, _| Ok(7)), Ok(7));
}

#[test]
fn a_session_belongs_to_the_owner_that_used_it_last() {
    let rig = rig();
    let (worker, main) = (Owner::default(), Owner::default());
    let id = rig.manager.open_session(&config(SIM), &owned(&rig, None, &worker)).unwrap().session_id;
    rig.manager.run(&id, &owned(&rig, Some(&id), &main), |_, _| Ok(())).unwrap();
    rig.manager.retire(&worker);
    // A call the worker began before it ended comes late. Nobody waits for it, so it sends nothing and takes nothing back.
    let late = rig.manager.run(&id, &owned(&rig, Some(&id), &worker), |_, _| -> Outcome<()> { panic!("it reached the device") });
    assert_eq!(code(late), DriverErrorCode::Cancelled);
    // Nor does it wait for its turn, or close what is another's by now.
    let held = rig.hold(&id);
    let ticket = rig.manager.begin("tap", Some(&id), None, Duration::from_millis(30)).unwrap().owned_by(&worker);
    assert_eq!(code(rig.manager.run(&id, &ticket, |_, _| Ok(()))), DriverErrorCode::Cancelled);
    assert_eq!(code(rig.manager.close_session(&id, &owned(&rig, Some(&id), &worker))), DriverErrorCode::Cancelled);
    held.release().unwrap();
    rig.manager.retire(&worker);
    assert_eq!(rig.journal.read(), Vec::<String>::new());
    rig.manager.retire(&main);
    assert_eq!(rig.journal.read(), ["drop"]);
}

#[test]
fn a_call_that_never_got_its_turn_takes_no_session() {
    let rig = rig();
    let (worker, main) = (Owner::default(), Owner::default());
    let id = rig.manager.open_session(&config(SIM), &owned(&rig, None, &main)).unwrap().session_id;
    let held = rig.hold(&id);
    let quick = rig.manager.begin("tap", Some(&id), None, Duration::from_millis(30)).unwrap().owned_by(&worker);
    assert_eq!(code(rig.manager.run(&id, &quick, |_, _| Ok(()))), DriverErrorCode::Timeout);
    rig.manager.retire(&worker);
    held.release().unwrap();
    assert_eq!(rig.journal.read(), Vec::<String>::new());
    rig.manager.retire(&main);
    assert_eq!(rig.journal.read(), ["drop"]);
}

#[test]
fn a_session_that_opens_after_its_owner_ended_is_ended_at_once() {
    let rig = rig();
    let worker = Owner::default();
    let ticket = owned(&rig, None, &worker);
    rig.manager.retire(&worker);
    assert_eq!(code(rig.manager.open_session(&config(SIM), &ticket)), DriverErrorCode::Cancelled);
    assert_eq!(rig.journal.read(), ["drop"]);
    assert!(rig.open(SIM).is_ok());
}

#[test]
fn work_that_outlives_its_session_keeps_the_device() {
    let rig = rig();
    let claim = rig.manager.claim(&config(SIM)).unwrap();
    let kept = claim.clone();
    drop(claim);
    assert!(rig.open(SIM).expect_err("the stuck work can still reach the device").retryable);
    drop(kept);
    assert!(rig.open(SIM).is_ok());
}

#[test]
fn an_ios_id_alone_says_which_backend_has_the_device() {
    let rig = rig();
    // No simulator can be listed here, as when the runtime of the only one was removed.
    let fake = |backend| Box::new(Fake { backend, devices: Vec::new(), journal: rig.journal.clone() });
    let backends = Backends { ios_sim: fake(DeviceBackend::IosSim), ios_xctest: fake(DeviceBackend::IosXctest), ..Backends::default() };
    let manager = SessionManager::new(backends, rig.claims.clone());
    for (id, backend) in [
        ("9b1b2c3d-0000-4000-8000-00000000000f", DeviceBackend::IosSim),
        (SIM, DeviceBackend::IosSim),
        ("00008140-000A11223344801C", DeviceBackend::IosXctest),
        ("a1b2c3d4e5f60718293a4b5c6d7e8f9001122334", DeviceBackend::IosXctest),
    ] {
        assert_eq!(manager.boot_device(Platform::Ios, id, &rig.ticket(None)).unwrap().backend, backend, "{id}");
        assert_eq!(manager.open_session(&config(id), &rig.ticket(None)).unwrap().backend, backend, "{id}");
        let report = manager.doctor(Platform::Ios, Some(id), &rig.ticket(None)).unwrap();
        assert_eq!(report.checks.iter().map(|check| check.name.as_str()).collect::<Vec<_>>(), [backend_name(backend)], "{id}");
    }
    let runner = DeviceSessionConfig { backend: Some(DeviceBackend::IosXctest), ..config("7C1B2C3D-0000-4000-8000-00000000000F") };
    assert_eq!(manager.open_session(&runner, &rig.ticket(None)).unwrap().backend, DeviceBackend::IosXctest, "on request");
}

#[cfg(target_os = "macos")]
#[test]
fn a_simulator_that_is_not_there_fails_its_checks() {
    let rig = rig();
    let manager = SessionManager::new(Backends::default(), rig.claims.clone());
    let ticket = manager.begin("doctor", None, None, Duration::from_secs(180)).unwrap();
    let report = manager.doctor(Platform::Ios, Some("00000000-0000-4000-8000-000000000000"), &ticket).unwrap();
    assert!(!report.ok, "{:?}", report.checks);
}

#[test]
fn a_config_that_cannot_work_is_refused_before_a_device_is_touched() {
    let rig = rig();
    for bad in [
        config("  "),
        DeviceSessionConfig { coordinates: Some(AndroidCoordinates::Px), ..config(SIM) },
        DeviceSessionConfig { adb_port: Some(5038), ..config(SIM) },
        DeviceSessionConfig { backend: Some(DeviceBackend::Android), ..config(SIM) },
        DeviceSessionConfig { platform: Platform::Android, backend: Some(DeviceBackend::Android), ..config("apksim:demo") },
        DeviceSessionConfig { platform: Platform::Android, backend: Some(DeviceBackend::Apksim), ..config("emulator-5596") },
        DeviceSessionConfig { platform: Platform::Android, adb_port: Some(5038), ..config("apksim:demo") },
    ] {
        assert_eq!(code(rig.manager.open_session(&bad, &rig.ticket(None))), DriverErrorCode::InvalidConfig, "{bad:?}");
    }
    assert!(!rig.claims.exists());
}

#[test]
fn a_backend_that_cannot_list_hides_no_devices_of_another() {
    let rig = rig();
    let list = rig.manager.list_devices(Platform::Ios, &rig.ticket(None)).unwrap();
    assert_eq!(list.devices.iter().map(|device| device.id.as_str()).collect::<Vec<_>>(), [SIM, "slow"]);
    assert_eq!(list.warnings, ["ios-xctest found no tools"]);
    let android = rig.manager.list_devices(Platform::Android, &rig.ticket(None)).unwrap();
    assert_eq!((android.devices[0].id.as_str(), &android.warnings[..]), ("apksim:demo", &["android found no tools".to_owned()][..]));
    // Nothing listed by one is no answer for the other.
    let listed = |android: &[&'static str], apksim: &[&'static str], timeout| {
        let fake = |backend, devices: &[&'static str]| Box::new(Fake { backend, devices: devices.to_vec(), journal: Journal::default() });
        let backends = Backends { android: fake(DeviceBackend::Android, android), apksim: fake(DeviceBackend::Apksim, apksim), ..Backends::default() };
        let ticket = rig.manager.begin("listDevices", None, None, timeout).unwrap();
        SessionManager::new(backends, rig.claims.clone()).list_devices(Platform::Android, &ticket)
    };
    assert_eq!(code(listed(&[], &[], LONG)), DriverErrorCode::EngineFailure);
    assert_eq!(code(listed(&["phone"], &["slow"], LONG)), DriverErrorCode::Cancelled, "a cancel is no warning");
    let short = Duration::from_millis(30);
    let found = listed(&["phone"], &["late"], short).unwrap();
    assert_eq!((found.devices.len(), &found.warnings[..]), (1, &["listDevices ran out of time".to_owned()][..]));
    assert_eq!(code(listed(&["late"], &[], short)), DriverErrorCode::Timeout);
}

#[test]
fn only_an_id_that_names_an_instance_reaches_apksim() {
    let rig = rig();
    let open = |device_id: &str| rig.manager.open_session(&DeviceSessionConfig { platform: Platform::Android, ..config(device_id) }, &rig.ticket(None));
    assert_eq!(open("apksim:demo").unwrap().backend, DeviceBackend::Apksim);
    assert_eq!(open("demo").unwrap().backend, DeviceBackend::Android);
    assert!(open("apksim:demo").expect_err("one session has the instance").retryable);
    let checked = |device_id| -> Vec<String> {
        rig.manager.doctor(Platform::Android, device_id, &rig.ticket(None)).unwrap().checks.into_iter().map(|check| check.name).collect()
    };
    assert_eq!([checked(Some("apksim:demo")), checked(Some("emulator-5554")), checked(None)], [vec!["apksim"], vec!["android"], vec!["android", "apksim"]]);
}

#[test]
fn an_ios_device_is_checked_by_the_backend_it_opens_on() {
    let rig = rig();
    let checked = |device_id| -> Vec<String> {
        rig.manager.doctor(Platform::Ios, device_id, &rig.ticket(None)).unwrap().checks.into_iter().map(|check| check.name).collect()
    };
    assert_eq!([checked(Some(SIM)), checked(Some("phone")), checked(None)], [vec!["ios-sim"], vec!["ios-xctest"], vec!["ios-sim", "ios-xctest"]]);
}

#[test]
fn an_operation_a_backend_leaves_out_is_unsupported() {
    let rig = rig();
    let id = rig.open(SIM).unwrap();
    let ticket = rig.manager.begin("shake", Some(&id), None, LONG).unwrap();
    let failure = rig.manager.run(&id, &ticket, |session, call| session.shake(call)).expect_err("the fake has no shake");
    assert_eq!((failure.code, failure.message.as_str()), (DriverErrorCode::UnsupportedCapability, "this device does not support shake"));
}
