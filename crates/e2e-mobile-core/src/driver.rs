//! What a backend implements, and the sessions the engine opens on one.

use crate::android;
use crate::call::{Call, CancelToken};
use crate::types::*;
#[cfg(target_os = "macos")]
use crate::{ios_sim, ios_xctest};
use std::any::Any;
use std::collections::HashMap;
use std::fs::{File, TryLockError};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// One way to reach devices: CoreSimulator, an XCTest runner, ADB, or apksim.
///
/// Every method runs on a blocking thread, so it blocks freely as long as it keeps to its `Call`. Calls come from several
/// threads at once.
pub trait MobileBackend: Send + Sync {
    /// What could not be read is a warning as long as there is a device to name.
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList>;

    /// Boots a device and returns once a session can open on it. A booted one is left as it is.
    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo>;

    /// The virtual devices that a running emulator may have been booted from, by the ids `boot` takes. It is every one there
    /// is when the emulator does not tell.
    fn booted_from(&self, _device_id: &str, _call: &Call) -> Vec<String> {
        Vec::new()
    }

    /// Connects to a booted device. The caller holds the device: no other session opens on it until this one is dropped. A
    /// backend whose work can go on after that keeps a clone of `claim` for as long.
    fn open(&self, config: &DeviceSessionConfig, claim: &Claim, call: &Call) -> Outcome<OpenedSession>;

    /// What this machine, and the device when one is named, lack. A problem found is a failed check; an error means the
    /// checks themselves could not run.
    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>>;
}

/// How long an open waits for the session before it to let go of the device.
const HANDOFF: Duration = Duration::from_secs(5);
const HANDOFF_POLL: Duration = Duration::from_millis(25);

/// How long a reservation waits to hear which virtual device an emulator runs.
const LOOK: Duration = Duration::from_secs(3);

/// The hold on a device, which is free again once every clone is gone.
#[derive(Clone)]
pub struct Claim {
    _file: Arc<LockedFile>,
    /// The ADB server that was claimed on, which is the one to connect to.
    pub(crate) adb: Option<android::Server>,
}

/// Unlocked by hand: a child that was just forked holds a copy of the file until it runs its own program, and the lock with it.
pub(crate) struct LockedFile(pub(crate) File);

impl Drop for LockedFile {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

#[cfg(test)]
impl Claim {
    /// A hold on no device.
    pub(crate) fn on_nothing() -> Self {
        let file = std::env::current_exe().and_then(File::open).expect("a test runs from a file");
        Self { _file: Arc::new(LockedFile(file)), adb: None }
    }
}

pub struct OpenedSession {
    pub device: DeviceInfo,
    pub unit: CoordinateUnit,
    /// Screen pixels per unit.
    pub scale: f64,
    pub session: Box<dyn MobileSession>,
}

/// Generates the trait's operations: each refuses as unsupported until a backend implements it.
macro_rules! operations {
    ($($(#[$meta:meta])* fn $name:ident($($param:ident: $type:ty),*) -> $answer:ty;)*) => {
        $(
            $(#[$meta])*
            fn $name(&mut self, $($param: $type,)* call: &Call) -> Outcome<$answer> {
                $(let _ = $param;)*
                Err(DriverFailure::unsupported(format!("this device does not support {}", call.label())))
            }
        )*
    };
}

/// One open device. The session manager runs one operation at a time, each on whichever blocking thread is free, so
/// nothing here may depend on the thread it was opened on.
///
/// An operation a backend leaves out answers `UNSUPPORTED_CAPABILITY`. A failure after input went out is `delivered`.
/// `Drop` must release what the session holds on the device, for a session whose `close` never ran.
pub trait MobileSession: Send {
    /// Ends the session and leaves the app and the device as they are.
    fn close(&mut self, call: &Call) -> Outcome<()>;

    operations! {
        fn open_app(params: &AppOpenParams) -> ForegroundAppInfo;
        fn close_app(bundle_id: &str) -> ();
        fn install_app(params: &AppInstallParams) -> InstalledAppInfo;
        /// Whether the app was there to remove.
        fn uninstall_app(bundle_id: &str) -> bool;
        fn list_apps() -> Vec<InstalledAppInfo>;
        /// Clears the app's data, and leaves it installed and closed.
        fn clear_app_data(bundle_id: &str) -> ();
        /// `None` on the home screen, except on Android while an app the session opened is not closed: then it is the launcher.
        fn foreground_app() -> Option<ForegroundAppInfo>;

        fn snapshot(params: &SnapshotParams) -> RawSnapshot;
        fn screenshot(params: &ScreenshotParams) -> ScreenshotResult;
        /// Waits for the screen to hold still.
        fn settle(params: &SettleParams) -> SettleResult;

        fn tap(params: &TapParams) -> ();
        fn multi_tap(params: &MultiTapParams) -> ();
        fn long_press(params: &LongPressParams) -> ();
        fn hover(point: Point) -> ();
        fn swipe(params: &SwipeParams) -> ();
        fn drag(params: &DragParams) -> ();
        fn fill(params: &FillParams) -> ();
        fn type_text(params: &TypeParams) -> ();
        fn press_key(params: &PressKeyParams) -> ();
        fn dismiss_keyboard() -> ();

        fn back() -> ();
        fn home() -> ();
        fn press_button(button: HardwareButton) -> ();
        fn press_remote(key: RemoteKey) -> ();
        fn alert(action: AlertAction) -> ();
        fn shake() -> ();
        fn lock() -> ();
        fn unlock() -> ();
        fn is_locked() -> bool;

        fn set_permission(params: &PermissionParams) -> ();
        fn set_location(params: &LocationParams) -> ();
        fn clear_location() -> ();
        fn set_appearance(appearance: Appearance) -> ();
        /// Sets the device's language and region from a BCP 47 tag, or removes the setting.
        fn set_locale(locale: Option<&str>) -> LocaleChange;
        fn set_orientation(orientation: Orientation) -> ();
        fn set_wifi(enabled: bool) -> ();
        fn set_airplane_mode(enabled: bool) -> ();
        fn fold(pose: FoldPose) -> ();
        fn biometric(params: &BiometricParams) -> ();
        fn enroll_biometric(params: &EnrollBiometricParams) -> ();
        fn clear_keychain() -> ();
        fn read_clipboard() -> String;
        fn write_clipboard(text: &str) -> ();

        /// Starts recording the screen, and returns once frames are written.
        fn start_video(params: &VideoStartParams) -> ();
        fn stop_video() -> VideoStopResult;
    }
}

/// The backends a manager opens sessions on.
pub struct Backends {
    pub ios_sim: Box<dyn MobileBackend>,
    pub ios_xctest: Box<dyn MobileBackend>,
    pub android: Box<dyn MobileBackend>,
    pub apksim: Box<dyn MobileBackend>,
}

impl Default for Backends {
    fn default() -> Self {
        Self {
            #[cfg(target_os = "macos")]
            ios_sim: Box::new(ios_sim::IosSim::default()),
            #[cfg(target_os = "macos")]
            ios_xctest: Box::new(ios_xctest::IosXctest::default()),
            #[cfg(not(target_os = "macos"))]
            ios_sim: Box::new(NeedsMac("iOS simulators run on a Mac only")),
            #[cfg(not(target_os = "macos"))]
            ios_xctest: Box::new(NeedsMac("iPhones are driven from a Mac only, since Xcode runs nowhere else")),
            android: Box::new(android::Android::default()),
            apksim: Box::new(android::Apksim::default()),
        }
    }
}

/// Stands in for a backend that needs a Mac, and says so.
#[cfg(not(target_os = "macos"))]
struct NeedsMac(&'static str);

#[cfg(not(target_os = "macos"))]
impl MobileBackend for NeedsMac {
    fn list_devices(&self, _: &Call) -> Outcome<DeviceList> {
        Err(DriverFailure::unsupported(self.0))
    }

    fn boot(&self, _: &str, _: &Call) -> Outcome<DeviceInfo> {
        Err(DriverFailure::unsupported(self.0))
    }

    fn open(&self, _: &DeviceSessionConfig, _: &Claim, _: &Call) -> Outcome<OpenedSession> {
        Err(DriverFailure::unsupported(self.0))
    }

    fn doctor(&self, _: Option<&str>, _: &Call) -> Outcome<Vec<DoctorCheck>> {
        Err(DriverFailure::unsupported(self.0))
    }
}

impl Backends {
    fn get(&self, backend: DeviceBackend) -> &dyn MobileBackend {
        match backend {
            DeviceBackend::IosSim => &*self.ios_sim,
            DeviceBackend::IosXctest => &*self.ios_xctest,
            DeviceBackend::Android => &*self.android,
            DeviceBackend::Apksim => &*self.apksim,
        }
    }
}

fn backends_of(platform: Platform) -> &'static [DeviceBackend] {
    match platform {
        Platform::Ios => &[DeviceBackend::IosSim, DeviceBackend::IosXctest],
        Platform::Android => &[DeviceBackend::Android, DeviceBackend::Apksim],
    }
}

/// A simulator's id is a UUID, and a phone's never is.
pub(crate) fn is_simulator(udid: &str) -> bool {
    let parts: Vec<usize> = udid.split('-').map(str::len).collect();
    parts == [8, 4, 4, 4, 12] && udid.chars().all(|char| char.is_ascii_hexdigit() || char == '-')
}

/// The backend that a device of this id opens on, by the id alone: a simulator whose runtime is gone is still no phone.
fn backend_of(platform: Platform, device_id: &str) -> DeviceBackend {
    match platform {
        Platform::Ios if is_simulator(device_id) => DeviceBackend::IosSim,
        Platform::Ios => DeviceBackend::IosXctest,
        Platform::Android if android::is_apksim(device_id) => DeviceBackend::Apksim,
        Platform::Android => DeviceBackend::Android,
    }
}

/// A call that is registered, so `SessionManager::cancel` reaches it until the ticket is dropped.
pub struct Ticket {
    call: Call,
    owner: Option<Owner>,
    registered: Option<(Arc<CallRegistry>, CallKey)>,
}

/// Who a session is for, such as one JavaScript thread. A session belongs to whoever opened or used it last.
#[derive(Clone, Debug, Default)]
pub struct Owner(Arc<AtomicBool>);

impl Owner {
    fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    fn is_gone(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

impl Ticket {
    /// Hands the session of the call to `owner` once the call reaches it.
    pub fn owned_by(mut self, owner: &Owner) -> Self {
        self.owner = Some(owner.clone());
        self
    }

    pub fn call(&self) -> &Call {
        &self.call
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        if let Some((registry, key)) = &self.registered {
            lock(&registry.0).remove(key);
        }
    }
}

/// The session a call is on, `None` for one that is on no session yet, and the id its caller gave it.
type CallKey = (Option<String>, String);

#[derive(Default)]
struct CallRegistry(Mutex<HashMap<CallKey, CancelToken>>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Every open session of the process. Node's worker threads share the addon, and so share this.
pub struct SessionManager {
    backends: Backends,
    claims: PathBuf,
    sessions: Mutex<HashMap<String, Arc<Slot>>>,
    /// The sessions whose close waits for the operation that still runs, where a cancel of the close finds them.
    closing: Mutex<HashMap<String, Arc<Slot>>>,
    /// The devices that runs of this process hold between their sessions, by the name of their claim.
    reservations: Mutex<HashMap<String, (LockedFile, Owner)>>,
    calls: Arc<CallRegistry>,
    opened: AtomicU64,
    handoff: Duration,
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new(Backends::default(), claims())
    }
}

/// The directory of the locks that every process on the machine shares.
pub fn claims() -> PathBuf {
    std::env::home_dir().unwrap_or_else(std::env::temp_dir).join(".e2e").join("devices")
}

impl SessionManager {
    /// `claims` is the directory of the files that mark a device as taken, which every process on the machine must share.
    pub fn new(backends: Backends, claims: PathBuf) -> Self {
        Self {
            backends,
            claims,
            sessions: Mutex::default(),
            closing: Mutex::default(),
            reservations: Mutex::default(),
            calls: Arc::default(),
            opened: AtomicU64::new(0),
            handoff: HANDOFF,
        }
    }

    /// Registers a call before any of its work starts, so a cancel that follows it at once is not lost. `request_id` is
    /// unique among the live calls of its session.
    pub fn begin(&self, label: &'static str, session_id: Option<&str>, request_id: Option<&str>, timeout: Duration) -> Outcome<Ticket> {
        let token = CancelToken::default();
        let call = Call::new(label, timeout, token.clone());
        let Some(request_id) = request_id else { return Ok(Ticket { call, owner: None, registered: None }) };
        let key = (session_id.map(str::to_owned), request_id.to_owned());
        let mut calls = lock(&self.calls.0);
        if calls.contains_key(&key) {
            return Err(DriverFailure::invalid_argument(format!("{label}: a call with the id \"{request_id}\" is still running")));
        }
        calls.insert(key.clone(), token);
        Ok(Ticket { call, owner: None, registered: Some((Arc::clone(&self.calls), key)) })
    }

    /// Cancels a live call, one still waiting for its device included. False when no such call is live.
    pub fn cancel(&self, session_id: Option<&str>, request_id: &str) -> bool {
        let key = (session_id.map(str::to_owned), request_id.to_owned());
        let Some(token) = lock(&self.calls.0).get(&key).cloned() else { return false };
        token.cancel();
        for slot in [&self.sessions, &self.closing].iter().filter_map(|slots| lock(slots).get(session_id?).cloned()) {
            slot.wake();
        }
        true
    }

    /// The devices every backend of the platform lists. It fails when one could not and the others have none.
    pub fn list_devices(&self, platform: Platform, ticket: &Ticket) -> Outcome<DeviceList> {
        let mut list = DeviceList { devices: Vec::new(), warnings: Vec::new() };
        let mut refused = None;
        for backend in backends_of(platform) {
            match self.backends.get(*backend).list_devices(&ticket.call) {
                Ok(more) => {
                    list.devices.extend(more.devices);
                    list.warnings.extend(more.warnings);
                }
                Err(failure) => {
                    list.warnings.push(failure.message.clone());
                    refused.get_or_insert(failure);
                }
            }
            // A backend's failure is a warning, and so is running out of time, but a cancel is none.
            if ticket.call.token().is_cancelled() {
                ticket.call.check()?;
            }
        }
        match refused {
            Some(failure) if list.devices.is_empty() => Err(failure),
            _ => Ok(list),
        }
    }

    pub fn boot_device(&self, platform: Platform, device_id: &str, ticket: &Ticket) -> Outcome<DeviceInfo> {
        self.backends.get(backend_of(platform, device_id)).boot(device_id, &ticket.call)
    }

    pub fn doctor(&self, platform: Platform, device_id: Option<&str>, ticket: &Ticket) -> Outcome<DoctorReport> {
        let mut checks = Vec::new();
        let named = device_id.map(|id| backend_of(platform, id));
        for backend in backends_of(platform).iter().filter(|backend| named.is_none_or(|named| named == **backend)) {
            ticket.call.check()?;
            match self.backends.get(*backend).doctor(device_id, &ticket.call) {
                Ok(found) => checks.extend(found),
                Err(failure) => {
                    checks.push(DoctorCheck { name: backend_name(*backend).into(), status: DoctorStatus::Fail, detail: failure.message, hint: failure.hint })
                }
            }
        }
        // A backend may tell of a cancel as a check that failed.
        ticket.call.check()?;
        Ok(DoctorReport { ok: checks.iter().all(|check| check.status != DoctorStatus::Fail), checks })
    }

    /// Holds a device for the call's owner until `release_device`, over every process on the machine and before the device is
    /// booted. The sessions of one run come and go on it, in worker processes of their own, and no other run gets it in
    /// between. `booted_from` is the virtual device that its owner holds and booted this one from: that hold moves here.
    pub fn reserve_device(&self, platform: Platform, device_id: &str, booted_from: Option<&str>, ticket: &Ticket) -> Outcome<()> {
        let call = &ticket.call;
        let owner = ticket.owner.clone().unwrap_or_default();
        let name_of = |id: &str| claim_name(id, platform, adb_server(platform, id, None, None).as_ref());
        let name = name_of(device_id);
        // A run holds the virtual device it boots, and gets to the serial last, when others have long seen it.
        let sources = self.backends.get(backend_of(platform, device_id)).booted_from(device_id, &call.capped(LOOK));
        let sources: Vec<_> = sources.iter().map(|id| name_of(id)).collect();
        // That look can take long. From here on no owner of this process takes, frees or loses a device.
        let mut reservations = lock(&self.reservations);
        if owner.is_gone() {
            return Err(caller_ended(call));
        }
        let own = booted_from.map(name_of).filter(|own| reservations.get(own).is_some_and(|(_, holder)| holder.is(&owner)));
        if !own.as_ref().is_some_and(|own| sources.contains(own)) {
            for source in &sources {
                drop(self.lock_run(source, device_id)?);
            }
        }
        let run = self.lock_run(&name, device_id)?;
        // The run before may be gone while a session of it still lets go.
        drop(self.lock_session(&name, device_id)?);
        // Nobody would release what a cancelled call reserved.
        call.check()?;
        reservations.insert(name, (run, owner));
        if let Some(own) = own {
            reservations.remove(&own);
        }
        Ok(())
    }

    /// Ends what `reserve_device` began for this owner. A session that is open on the device keeps it.
    pub fn release_device(&self, platform: Platform, device_id: &str, owner: &Owner) {
        let name = claim_name(device_id, platform, adb_server(platform, device_id, None, None).as_ref());
        let mut reservations = lock(&self.reservations);
        if reservations.get(&name).is_some_and(|(_, holder)| holder.is(owner)) {
            reservations.remove(&name);
        }
    }

    /// Opens a session on a device no other session holds, in this process or another. A session that is on its way out is
    /// waited for. It is up to the caller to have reserved the device.
    pub fn open_session(&self, config: &DeviceSessionConfig, ticket: &Ticket) -> Outcome<SessionInfo> {
        let call = &ticket.call;
        validate(config)?;
        let backend = config.backend.unwrap_or_else(|| backend_of(config.platform, &config.device_id));
        let claimed = call.until(self.handoff, HANDOFF_POLL, || match self.claim(config) {
            Err(failure) if failure.code == DriverErrorCode::DeviceBusy => Ok(None),
            claimed => claimed.map(Some),
        })?;
        let claim = claimed.ok_or_else(|| session_has(&config.device_id))?;
        call.check()?;
        let opened = guarded(call, || self.backends.get(backend).open(config, &claim, call)).unwrap_or_else(Err)?;
        if call.token().is_cancelled() {
            // Its caller is gone, and would never close it.
            return Err(call.check().expect_err("a cancelled call fails its check"));
        }
        let session_id = format!("{}-{}", backend_name(backend), self.opened.fetch_add(1, Ordering::Relaxed) + 1);
        let info = SessionInfo { session_id: session_id.clone(), device: opened.device, backend, unit: opened.unit, scale: opened.scale };
        lock(&self.sessions).insert(session_id, Arc::new(Slot::new(opened.session, claim, ticket.owner.clone())));
        // Its owner may have ended while it opened, and looked for its sessions before this one was there.
        if let Some(owner) = ticket.owner.as_ref().filter(|owner| owner.is_gone()) {
            self.retire(owner);
            return Err(caller_ended(call));
        }
        Ok(info)
    }

    /// Ends every session of an owner that is gone, cancels what still runs on them, and frees the devices it reserved.
    pub fn retire(&self, owner: &Owner) {
        owner.0.store(true, Ordering::SeqCst);
        lock(&self.reservations).retain(|_, (_, holder)| !holder.is(owner));
        let ended: Vec<_> = lock(&self.sessions).extract_if(|_, slot| lock(&slot.state).owner.as_ref().is_some_and(|holder| holder.is(owner))).collect();
        for (session_id, slot) in ended {
            self.cancel_calls_on(&session_id, None);
            slot.abandon();
        }
    }

    fn cancel_calls_on(&self, session_id: &str, but: Option<&CancelToken>) {
        for (key, token) in lock(&self.calls.0).iter() {
            if key.0.as_deref() == Some(session_id) && !but.is_some_and(|but| token.same(but)) {
                token.cancel();
            }
        }
    }

    /// Cancels what still runs on the session, ends it, and frees its device.
    pub fn close_session(&self, session_id: &str, ticket: &Ticket) -> Outcome<()> {
        // The session of an owner that is gone is another's by now.
        if ticket.owner.as_ref().is_some_and(Owner::is_gone) {
            return Err(caller_ended(&ticket.call));
        }
        let slot = {
            let mut sessions = lock(&self.sessions);
            let slot = sessions.remove(session_id).ok_or_else(|| not_open(session_id))?;
            lock(&self.closing).insert(session_id.to_owned(), slot.clone());
            slot
        };
        self.cancel_calls_on(session_id, Some(ticket.call.token()));
        let lease = slot.close(&ticket.call);
        lock(&self.closing).remove(session_id);
        let mut lease = lease?;
        // A session that crashed is already gone.
        let Some(session) = lease.session.as_mut() else { return Ok(()) };
        let closed = guarded(&ticket.call, || session.close(&ticket.call)).unwrap_or_else(Err);
        // Calls that were in line may keep the slot a moment longer, and not the device.
        lease.discard();
        closed
    }

    /// Runs one operation once the session's earlier ones are done. A backend that panics ends its session: what it left
    /// on the device is unknown.
    pub fn run<T>(&self, session_id: &str, ticket: &Ticket, operation: impl FnOnce(&mut dyn MobileSession, &Call) -> Outcome<T>) -> Outcome<T> {
        let call = &ticket.call;
        let slot = lock(&self.sessions).get(session_id).cloned().ok_or_else(|| not_open(session_id))?;
        let mut lease = slot.wait(call, Life::Open, ticket.owner.as_ref())?;
        let Some(session) = lease.session.as_mut() else {
            return Err(DriverFailure::engine("the session ended when the driver crashed; open a new one"));
        };
        guarded(call, || operation(&mut **session, call)).unwrap_or_else(|panic| {
            lease.discard();
            Err(panic)
        })
    }

    fn claim(&self, config: &DeviceSessionConfig) -> Outcome<Claim> {
        let DeviceSessionConfig { platform, device_id, .. } = config;
        let adb = adb_server(*platform, device_id, config.adb_host.as_deref(), config.adb_port);
        let file = self.lock_session(&claim_name(device_id, *platform, adb.as_ref()), device_id)?;
        Ok(Claim { _file: Arc::new(file), adb })
    }

    fn lock_run(&self, name: &str, device: &str) -> Outcome<LockedFile> {
        // No claim of a device has a `~` in its name.
        self.lock_file(&format!("{name}~run"), device, run_has)
    }

    fn lock_session(&self, name: &str, device: &str) -> Outcome<LockedFile> {
        self.lock_file(name, device, session_has)
    }

    /// A lock on a file, which the system releases when the process ends, however it ends.
    fn lock_file(&self, name: &str, device: &str, busy: fn(&str) -> DriverFailure) -> Outcome<LockedFile> {
        let path = self.claims.join(format!("{name}.lock"));
        let failed = |error: std::io::Error| DriverFailure::engine(format!("could not claim the device {device}: {}: {error}", path.display()));
        std::fs::create_dir_all(&self.claims).map_err(failed)?;
        let file = File::options().create(true).truncate(false).write(true).open(&path).map_err(failed)?;
        match file.try_lock() {
            Ok(()) => Ok(LockedFile(file)),
            Err(TryLockError::WouldBlock) => Err(busy(device)),
            Err(TryLockError::Error(error)) => Err(failed(error)),
        }
    }
}

fn run_has(device: &str) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::DeviceBusy, format!("another run holds the device {device}"))
        .with_hint("wait until that run ends, or give this one another device")
        .retryable()
}

fn session_has(device: &str) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::DeviceBusy, format!("another session drives the device {device}"))
        .with_hint("close that session, or give this one another device")
        .retryable()
}

fn adb_server(platform: Platform, device_id: &str, host: Option<&str>, port: Option<u16>) -> Option<android::Server> {
    (backend_of(platform, device_id) == DeviceBackend::Android).then(|| android::Server::new(host, port))
}

/// The one name of a device among the claims, whatever its id is made of, also where file names ignore case.
fn claim_name(device_id: &str, platform: Platform, adb: Option<&android::Server>) -> String {
    use std::fmt::Write as _;
    // Apple's tools take a UDID in either case.
    let id = if platform == Platform::Ios { device_id.to_ascii_lowercase() } else { device_id.to_owned() };
    // Two ADB servers can each have an `emulator-5554`.
    let mut parts = adb.map(android::Server::qualifiers).unwrap_or_default();
    parts.push(id);
    let escaped = parts.iter().map(|part| {
        part.bytes().fold(String::new(), |mut name, byte| {
            match byte {
                b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' => name.push(byte.into()),
                _ => drop(write!(name, "%{byte:02x}")),
            }
            name
        })
    });
    escaped.collect::<Vec<_>>().join("+")
}

fn validate(config: &DeviceSessionConfig) -> Outcome<()> {
    if config.device_id.trim().is_empty() {
        return Err(DriverFailure::invalid_config("deviceId is empty"));
    }
    if config.platform == Platform::Ios && config.coordinates.is_some() {
        return Err(DriverFailure::invalid_config("coordinates is an Android option: an iOS session always measures in points"));
    }
    if config.platform == Platform::Ios && (config.adb_host.is_some() || config.adb_port.is_some()) {
        return Err(DriverFailure::invalid_config("adbHost and adbPort name an ADB server, which an iOS session does not use"));
    }
    let named = backend_of(config.platform, &config.device_id);
    if named == DeviceBackend::Apksim && (config.adb_host.is_some() || config.adb_port.is_some()) {
        return Err(DriverFailure::invalid_config("adbHost and adbPort name an ADB server, which an apksim session does not use"));
    }
    match config.backend {
        Some(backend) if !backends_of(config.platform).contains(&backend) => {
            Err(DriverFailure::invalid_config(format!("the {} backend does not drive this platform", backend_name(backend))))
        }
        // The XCTest runner drives simulators too.
        Some(backend) if config.platform == Platform::Android && named != backend => {
            Err(DriverFailure::invalid_config(format!("the {} backend has no device {}", backend_name(backend), config.device_id)))
        }
        _ => Ok(()),
    }
}

fn backend_name(backend: DeviceBackend) -> &'static str {
    match backend {
        DeviceBackend::IosSim => "ios-sim",
        DeviceBackend::IosXctest => "ios-xctest",
        DeviceBackend::Android => "android",
        DeviceBackend::Apksim => "apksim",
    }
}

fn caller_ended(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::Cancelled, format!("{}: its caller ended", call.label()))
}

fn not_open(session_id: &str) -> DriverFailure {
    DriverFailure::invalid_argument(format!("no session \"{session_id}\" is open"))
}

/// Runs a backend's code; the outer error is its panic, which may have come after it sent input.
fn guarded<T>(call: &Call, work: impl FnOnce() -> Outcome<T>) -> Result<Outcome<T>, DriverFailure> {
    catch_unwind(AssertUnwindSafe(work))
        .map_err(|panic| DriverFailure::engine(format!("{}: the driver crashed: {}", call.label(), panic_text(&*panic))).delivered())
}

pub(crate) fn panic_text(panic: &(dyn Any + Send)) -> &str {
    panic.downcast_ref::<String>().map(String::as_str).or_else(|| panic.downcast_ref::<&str>().copied()).unwrap_or("no message")
}

/// A session, and the turn to use it.
struct Slot {
    state: Mutex<SlotState>,
    freed: Condvar,
}

struct SlotState {
    /// Out while an operation runs, and gone for good once one crashed.
    session: Option<Box<dyn MobileSession>>,
    running: Option<&'static str>,
    life: Life,
    owner: Option<Owner>,
    /// Gone with a session that crashed, so another can open.
    claim: Option<Claim>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Life {
    Open,
    /// The close is next in line, and takes the session from the operation that still has it.
    Closing,
    /// The close gave up waiting, so whoever has the session drops it.
    Abandoned,
}

impl Slot {
    fn new(session: Box<dyn MobileSession>, claim: Claim, owner: Option<Owner>) -> Self {
        Self { state: Mutex::new(SlotState { session: Some(session), running: None, life: Life::Open, owner, claim: Some(claim) }), freed: Condvar::new() }
    }

    /// The last turn: calls still in line fail from here on.
    fn close(&self, call: &Call) -> Outcome<Lease<'_>> {
        lock(&self.state).life = Life::Closing;
        self.freed.notify_all();
        self.wait(call, Life::Closing, None).inspect_err(|_| self.abandon())
    }

    fn abandon(&self) {
        let mut state = lock(&self.state);
        state.life = Life::Abandoned;
        let session = state.session.take();
        drop(state);
        self.freed.notify_all();
        drop(session);
    }

    /// The session is `owner`'s from its turn on, and not while the call is still in line.
    fn wait(&self, call: &Call, during: Life, owner: Option<&Owner>) -> Outcome<Lease<'_>> {
        let mut state = lock(&self.state);
        loop {
            if state.life != during {
                return Err(DriverFailure::new(DriverErrorCode::Cancelled, format!("{}: the session closed", call.label())));
            }
            call.check().map_err(|failure| match state.running {
                Some(running) if failure.code == DriverErrorCode::Timeout => {
                    DriverFailure::new(failure.code, format!("{} ran out of time waiting for {running} to finish", call.label()))
                }
                _ => failure,
            })?;
            // `retire` marks an owner before it looks for its sessions, so a late call hands it none.
            if owner.is_some_and(Owner::is_gone) {
                return Err(caller_ended(call));
            }
            if state.running.is_none() {
                if let Some(owner) = owner {
                    state.owner = Some(owner.clone());
                }
                state.running = Some(call.label());
                return Ok(Lease { slot: self, session: state.session.take() });
            }
            state = self.freed.wait_timeout(state, call.remaining()).unwrap_or_else(PoisonError::into_inner).0;
        }
    }

    /// Makes the calls in line look at their tokens again.
    fn wake(&self) {
        drop(lock(&self.state));
        self.freed.notify_all();
    }
}

/// One operation's turn, with the session unless it crashed. It hands the session on when the turn ends.
struct Lease<'a> {
    slot: &'a Slot,
    session: Option<Box<dyn MobileSession>>,
}

impl Lease<'_> {
    fn discard(&mut self) {
        // One that the driver crashed in may crash again as it goes.
        let session = self.session.take();
        let _ = catch_unwind(AssertUnwindSafe(|| drop(session)));
        lock(&self.slot.state).claim = None;
    }
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let mut state = lock(&self.slot.state);
        state.running = None;
        if state.life != Life::Abandoned {
            state.session = self.session.take();
        }
        drop(state);
        self.slot.freed.notify_all();
    }
}

#[cfg(test)]
mod tests;
