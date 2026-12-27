//! Android emulators and phones, driven through the ADB server and a small server on the device.
//!
//! `adb` speaks to the ADB server, `agent` starts the server on the device and speaks to it over `protocol`, and `console`
//! reaches an emulator's sensors. `input`, `control`, and `video` are the operations of a session on top of them, and `tree`
//! is what the device's tree means. The device's side is in `android-server`. `apksim` is a backend of its own, which runs an app
//! with no device at all and shares the tree and the way to aim.

mod adb;
mod agent;
mod apksim;
mod artifacts;
mod console;
mod control;
mod doctor;
mod emulator;
mod input;
mod protocol;
mod tree;
mod video;

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, MobileSession, OpenedSession};
use crate::types::*;
pub(crate) use adb::Server;
use adb::{Device, Listed};
use agent::Agent;
pub(crate) use apksim::Apksim;
use control::StandIn;
use input::{Screen, keycode};
use protocol::{Arguments, Hello, Operation, Reader, Tree};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tree::{Gap, Geometry};
use video::{Recording, Touches};

/// The part of a longer wait that the server on the device waits in one go, so a cancelled call leaves it free again soon.
const SETTLE_SLICE: Duration = Duration::from_millis(250);

/// Enough for a device that answers, also when some connections to it are lost, so one that hangs does not hide the others.
const DESCRIBE: Duration = Duration::from_secs(5);

/// Enough to put a device back as it was after a call that has no time left.
const CLEANUP: Duration = Duration::from_secs(5);

/// How long a screen that changes under a read may stay incomplete, and the wait before it is read again.
const TEARS: Duration = Duration::from_millis(500);
const FRAME: Duration = Duration::from_millis(16);

const JPEG_QUALITY: u8 = 80;

/// What droidsim says it is in ADB's list. Android Studio connects one there, and its ADB side runs no server of ours.
const DROIDSIM: &str = "droidsim";

#[derive(Default)]
pub struct Android {}

/// Whether a device id is one of apksim's, and no ADB serial.
pub(crate) fn is_apksim(device_id: &str) -> bool {
    apksim::instance_of(device_id).is_some()
}

fn is_droidsim(device: &Listed) -> bool {
    device.model.as_deref() == Some(DROIDSIM)
}

/// The devices ADB lists, less the ones that only pretend to be Android.
fn android_devices(server: &Server, call: &Call) -> Outcome<Vec<Listed>> {
    Ok(server.devices(call)?.into_iter().filter(|device| !is_droidsim(device)).collect())
}

/// Refuses a serial behind which droidsim is, which would take a connection and then run nothing.
fn refuse_droidsim(server: &Server, listed: &[Listed], serial: &str, call: &Call) -> Outcome<()> {
    if !listed.iter().any(|device| device.serial == serial && is_droidsim(device)) {
        return Ok(());
    }
    let limited = call.capped(DESCRIBE);
    let name = server.device(serial, &limited).and_then(|device| device.shell("getprop ro.droidsim.instance", &limited)).map(|answer| answer.text());
    call.check()?;
    let name = name.ok().filter(|name| !name.is_empty()).unwrap_or_else(|| "<instance>".to_owned());
    Err(DriverFailure::unsupported(format!("{}: {serial} is droidsim, which does not run what this driver needs over ADB", call.label()))
        .with_hint(format!("name it as {} instead", apksim::id_of(&name))))
}

/// Waits until a change that went out shows, and fails with `missing` when it does not. It is delivered either way.
fn confirm(call: &Call, limit: Duration, gap: Duration, missing: DriverFailure, mut done: impl FnMut() -> Outcome<bool>) -> Outcome<()> {
    let shown = call.until(limit, gap, || Ok(done()?.then_some(())));
    shown.and_then(|shown| shown.ok_or(missing)).map_err(DriverFailure::delivered)
}

fn kind_of(serial: &str, characteristics: &str, virtual_device: bool) -> DeviceKind {
    if characteristics.split(',').any(|characteristic| characteristic.trim() == "tv") {
        DeviceKind::Tv
    } else if virtual_device || console::port_of(serial).is_some() {
        DeviceKind::Emulator
    } else {
        DeviceKind::Device
    }
}

/// What a connected device says about itself. One that does not answer keeps the name ADB has for it.
fn describe(server: &Server, listed: &Listed, call: &Call) -> DeviceInfo {
    const PROPERTIES: &str =
        "for name in ro.build.version.release ro.build.characteristics ro.boot.qemu.avd_name ro.boot.qemu; do echo \"=$(getprop $name)\"; done";
    let limited = call.capped(DESCRIBE);
    let read = || Some(server.device(&listed.serial, &limited).ok()?.shell(PROPERTIES, &limited).ok()?.text());
    let answer = if listed.is_ready() { read() } else { None }.unwrap_or_default();
    let mut values = answer.lines().map(|line| line.trim().trim_start_matches('=')).chain(std::iter::repeat(""));
    let mut next = || values.next().filter(|value| !value.is_empty());
    let (release, characteristics, avd, qemu) = (next(), next(), next(), next());
    DeviceInfo {
        id: listed.serial.clone(),
        name: avd.map(|avd| avd.replace('_', " ")).or_else(|| listed.model.clone()).unwrap_or_else(|| listed.serial.clone()),
        platform: Platform::Android,
        kind: kind_of(&listed.serial, characteristics.unwrap_or_default(), qemu == Some("1")),
        backend: DeviceBackend::Android,
        os_version: release.map(str::to_owned),
        booted: listed.is_ready(),
    }
}

fn describe_all(server: &Server, listed: &[Listed], call: &Call) -> Vec<DeviceInfo> {
    std::thread::scope(|scope| {
        let asked: Vec<_> = listed.iter().map(|device| scope.spawn(|| describe(server, device, call))).collect();
        asked.into_iter().filter_map(|answer| answer.join().ok()).collect()
    })
}

/// The devices of a server, and the virtual ones of this machine that do not run.
fn list_all(server: &Server, avds: &[emulator::Avd], call: &Call) -> Outcome<DeviceList> {
    let mut list = match android_devices(server, call) {
        Ok(listed) => DeviceList::from(describe_all(server, &listed, call)),
        // The virtual devices of this machine are there to boot although no ADB server is.
        Err(failure) if avds.is_empty() || failure.code != DriverErrorCode::EngineFailure => return Err(failure),
        Err(failure) => DeviceList { devices: Vec::new(), warnings: vec![failure.message] },
    };
    call.check()?;
    for avd in avds {
        let runs = list.devices.iter().any(|device| device.kind != DeviceKind::Device && device.name == avd.name.replace('_', " "));
        if !runs {
            list.devices.push(avd.info());
        }
    }
    Ok(list)
}

impl MobileBackend for Android {
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList> {
        let server = Server::new(None, None);
        let avds = if server.is_local() { emulator::avds() } else { Vec::new() };
        list_all(&server, &avds, call)
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        let server = Server::new(None, None);
        let listed = server.devices(call)?;
        refuse_droidsim(&server, &listed, device_id, call)?;
        if listed.iter().any(|device| device.serial == device_id) {
            return emulator::wait_until_booted(&server, device_id, None, call);
        }
        let avd = emulator::avds().into_iter().find(|avd| avd.name == device_id && server.is_local());
        let avd = avd.ok_or_else(|| {
            DriverFailure::invalid_argument(format!("{}: {device_id} is neither a connected device nor a virtual device of this machine", call.label()))
                .with_hint("name a serial from `adb devices` or a virtual device from `emulator -list-avds`")
        })?;
        let described = describe_all(&server, &listed, call);
        let running = described.into_iter().find(|device| device.kind != DeviceKind::Device && device.name == avd.name.replace('_', " "));
        // While one starts, only its console knows its name. Android runs no second one.
        let starting = || listed.iter().find(|device| emulator::avd_of(&device.serial, call).as_ref() == Some(&avd.name)).map(|device| device.serial.clone());
        match running.map(|device| device.id).or_else(starting) {
            Some(serial) => emulator::wait_until_booted(&server, &serial, None, call),
            None => emulator::boot(&server, &avd.name, call),
        }
    }

    fn booted_from(&self, device_id: &str, call: &Call) -> Vec<String> {
        if Server::new(None, None).is_local() { emulator::sources_of(device_id, &emulator::avds(), call) } else { Vec::new() }
    }

    fn open(&self, config: &DeviceSessionConfig, claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        let server = claim.adb.clone().unwrap_or_else(|| Server::new(config.adb_host.as_deref(), config.adb_port));
        refuse_droidsim(&server, &server.devices(call)?, &config.device_id, call)?;
        let session = AndroidSession::open(&server, config, call)?;
        Ok(OpenedSession { device: session.info.clone(), unit: session.geometry.unit(), scale: session.geometry.scale(), session: Box::new(session) })
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        doctor::examine(&Server::new(None, None), device_id, call)
    }
}

struct AndroidSession {
    device: Device,
    agent: Agent,
    hello: Hello,
    info: DeviceInfo,
    coordinates: AndroidCoordinates,
    /// The screen as the last tree had it.
    geometry: Geometry,
    /// Another display may have come on since then, with a density of its own.
    display_switched: bool,
    /// When this session last changed something, by whatever way.
    changed_at: Instant,
    /// The apps whose name was asked for, and the name if they have one.
    app_names: HashMap<String, Option<String>>,
    /// The app this session opened and did not end since.
    opened: Option<String>,
    /// The Android user in front, whom packages belong to.
    user: Option<String>,
    recording: Option<Recording>,
    touches: Touches,
    stand_in: StandIn,
    /// Location was turned on for a place that never was, and has to go off again.
    location_was_off: bool,
    /// Wi-Fi was turned off for airplane mode, which Android would leave off afterwards.
    airplane_disabled_wifi: bool,
    /// Original device language list armed before dispatch so a lost write reply still rolls back.
    locale_to_restore: Option<String>,
}

impl AndroidSession {
    /// The tree without the gaps of a screen that changed under the read: a view that went away while its parent still counted
    /// it, or a window that is on its way in or out. An app whose views always count wrong shows the same gaps again.
    fn steady_tree(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<Tree> {
        let started = Instant::now();
        let mut gaps = Vec::new();
        loop {
            let tree = self.agent.tree(params.max_depth, params.max_children, true, call)?;
            let now = tree::gaps(&tree);
            let is_the_apps_own = now == gaps && !now.iter().any(|gap| matches!(gap, Gap::Window(_)));
            if now.is_empty() || is_the_apps_own || started.elapsed() >= TEARS {
                return Ok(tree);
            }
            gaps = now;
            call.wait(FRAME)?;
        }
    }

    fn open(server: &Server, config: &DeviceSessionConfig, call: &Call) -> Outcome<Self> {
        let device = server.device(&config.device_id, call)?;
        let (agent, hello) = Agent::start(device.clone(), call)?;
        let coordinates = config.coordinates.unwrap_or(AndroidCoordinates::Dp);
        let geometry = Geometry::new(hello.display, coordinates);
        let info = DeviceInfo {
            id: config.device_id.clone(),
            name: hello.avd.as_ref().map_or_else(|| hello.model.clone(), |avd| avd.replace('_', " ")),
            platform: Platform::Android,
            kind: kind_of(&config.device_id, &hello.characteristics, hello.avd.is_some()),
            backend: DeviceBackend::Android,
            os_version: Some(hello.release.clone()),
            booted: true,
        };
        Ok(Self {
            device,
            agent,
            hello,
            info,
            coordinates,
            geometry,
            display_switched: false,
            changed_at: Instant::now(),
            app_names: HashMap::new(),
            opened: None,
            user: None,
            recording: None,
            touches: Touches::default(),
            stand_in: StandIn::default(),
            location_was_off: false,
            airplane_disabled_wifi: false,
            locale_to_restore: None,
        })
    }

    fn measure(&mut self, display: protocol::Display) {
        self.geometry = Geometry::new(display, self.coordinates);
        self.display_switched = false;
    }

    fn is_tv(&self) -> bool {
        self.info.kind == DeviceKind::Tv
    }

    fn capture(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let scale = self.current_geometry(call)?.scale();
        let quality = params.quality.unwrap_or(JPEG_QUALITY).clamp(1, 100);
        let arguments = Arguments::default().flag(params.format == ImageFormat::Png).count(quality.into());
        let answer = self.agent.request(Operation::Shot, &arguments, call)?;
        let (width, height, picture) = Reader::new(&answer).picture()?;
        Ok(ScreenshotResult { data: picture.to_vec(), width, height, scale, format: params.format })
    }

    /// Gives back what outlives the server on the device.
    fn release(&mut self, call: &Call) {
        if let Some(mut recording) = self.recording.take() {
            recording.discard(call);
        }
        self.touches.restore(&self.device, &call.cleanup(CLEANUP));
        let _ = self.restore_locale(&call.cleanup(CLEANUP));
        let _ = self.stop_standing_in(&call.cleanup(CLEANUP));
        let _ = self.give_back_location(&call.cleanup(CLEANUP));
        let _ = self.give_back_wifi(&call.cleanup(CLEANUP));
    }
}

impl Drop for AndroidSession {
    /// The server on the device ends by itself when its connection closes.
    fn drop(&mut self) {
        self.release(&Call::new("closeSession", CLEANUP, crate::call::CancelToken::default()));
    }
}

impl MobileSession for AndroidSession {
    fn close(&mut self, call: &Call) -> Outcome<()> {
        self.release(call);
        Ok(())
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        self.changing(|session| session.launch_app(params, call))
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.changing(|session| session.stop_app(bundle_id, call))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        self.app_names.clear();
        self.changing(|session| session.install(params, call))
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        self.app_names.clear();
        self.changing(|session| session.remove_app(bundle_id, call))
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        self.installed_apps(call)
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.changing(|session| session.clear_data(bundle_id, call))
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        self.front(call)
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let tree = self.steady_tree(params, call)?;
        self.measure(tree.display);
        // An empty snapshot would say that nothing is on the screen.
        if let Some(why) = tree::unanswered(&tree) {
            return Err(DriverFailure::engine(format!("{}: {why}", call.label())).retryable());
        }
        let capture_ms = started.elapsed().as_secs_f64() * 1000.0;
        let mut snapshot = tree::snapshot(&tree, &self.geometry, params, &self.app_names, capture_ms);
        if let Some(app) = snapshot.app_bundle_id.clone() {
            self.learn_name(&app, call)?;
            snapshot.app_name = self.app_names.get(&app).cloned().flatten();
        }
        Ok(snapshot)
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        if params.normalize_status_bar {
            return self.with_demo_status_bar(call, |session| session.capture(params, call));
        }
        self.capture(params, call)
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.wait_still(params, call)
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.tap_at(params, call))
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.tap_times(params, call))
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_at(params, call))
    }

    fn hover(&mut self, point: Point, call: &Call) -> Outcome<()> {
        self.changing(|session| session.hover_at(point, call))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.swipe_between(params, call))
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.drag_between(params, call))
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.fill_field(params, call))
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.type_into_focus(params, call))
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press(params.key, call))
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.close_keyboard(call))
    }

    fn back(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.agent.key(keycode::BACK, 0, call))
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.go_home(call))
    }

    fn press_button(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_hardware(button, call))
    }

    fn press_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_on_remote(key, call))
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        self.changing(|session| session.answer_alert(action, call))
    }

    fn shake(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.shake_device(call))
    }

    fn lock(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.lock_screen(call))
    }

    fn unlock(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.unlock_screen(call))
    }

    fn is_locked(&mut self, call: &Call) -> Outcome<bool> {
        Ok(self.lock_state(call)?.locked)
    }

    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.change_permission(params, call))
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.place(params, call))
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.forget_place(call))
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        self.changing(|session| session.switch_appearance(appearance, call))
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        self.app_names.clear();
        self.changing(|session| session.change_locale(locale, call))
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.changing(|session| session.turn(orientation, call))
    }

    fn set_wifi(&mut self, enabled: bool, call: &Call) -> Outcome<()> {
        self.changing(|session| session.switch_wifi(enabled, call))?;
        // The caller's choice stands from here on.
        self.airplane_disabled_wifi = false;
        Ok(())
    }

    fn set_airplane_mode(&mut self, enabled: bool, call: &Call) -> Outcome<()> {
        self.changing(|session| session.switch_airplane_mode(enabled, call))
    }

    fn fold(&mut self, pose: FoldPose, call: &Call) -> Outcome<()> {
        self.changing(|session| session.set_fold(pose, call))
    }

    fn biometric(&mut self, params: &BiometricParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.answer_biometric(params, call))
    }

    fn read_clipboard(&mut self, call: &Call) -> Outcome<String> {
        self.clipboard(call)
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        self.copy(text, call)
    }

    fn start_video(&mut self, params: &VideoStartParams, call: &Call) -> Outcome<()> {
        if self.recording.is_some() {
            return Err(DriverFailure::invalid_argument(format!("{}: a recording is already running", call.label())));
        }
        let started = Recording::start(&self.device, params, &mut self.touches, call);
        self.recording = Some(started.inspect_err(|_| self.touches.restore(&self.device, &call.cleanup(CLEANUP)))?);
        Ok(())
    }

    fn stop_video(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        let recording = self.recording.as_mut().ok_or_else(|| DriverFailure::invalid_argument(format!("{}: no recording is running", call.label())))?;
        let stopped = match recording.stop(call) {
            // One that ran out of time or lost its way here can be stopped by another call. Any other failure would only repeat.
            Err(failure) if failure.retryable || matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled) => return Err(failure),
            Err(failure) => {
                recording.discard(call);
                Err(failure.delivered())
            }
            stopped => stopped,
        };
        self.recording = None;
        self.touches.restore(&self.device, &call.cleanup(CLEANUP));
        stopped
    }
}

#[cfg(test)]
mod tests;
