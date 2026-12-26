//! The native driver of `@e2e-dev/mobile-experimental`, called from the engine's JavaScript through NAPI-RS.
//! `e2e-mobile-core` does the work; this crate turns its types into JavaScript values and back.
//!
//! Every call that reaches a device runs on a blocking thread and resolves with an envelope (`{ ok: true, value }` or
//! `{ ok: false, error }`), never a rejection. A call is registered before the function returns its promise, so `cancel`
//! reaches it from the next line on.

use e2e_mobile_core::types::*;
use e2e_mobile_core::{Owner, SessionManager, Ticket};
use napi::bindgen_prelude::{Buffer, Object, PromiseRaw, ToNapiValue, spawn_blocking};
use napi::{Env, Result};
use napi_derive::napi;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::cell::RefCell;
use std::future::Future;
use std::sync::LazyLock;
use std::time::Duration;

static SESSIONS: LazyLock<SessionManager> = LazyLock::new(SessionManager::default);

thread_local! {
    /// The JavaScript environment of this thread: the main one's, or a worker's.
    static OWNER: RefCell<Option<Owner>> = const { RefCell::new(None) };
}

/// Longer than any call takes, and short enough to add to a clock.
const LONGEST_CALL_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

#[napi(object)]
pub struct CallOptions {
    /// Names this call among the live ones of its session, so `cancel` can stop it.
    pub request_id: Option<String>,
    /// The call fails with `TIMEOUT` after this long, the wait for the session's earlier calls included.
    pub timeout_ms: f64,
}

/// Who this environment's sessions are for. A worker that is terminated runs no more JavaScript, so the hook ends what it
/// left open; on a thread of its own, since the environment waits for the hook and a device can be slow to let go.
fn owner(env: &Env) -> Result<Owner> {
    if let Some(owner) = OWNER.with_borrow(Clone::clone) {
        return Ok(owner);
    }
    let owner = Owner::default();
    env.add_env_cleanup_hook(owner.clone(), |owner| {
        let _ = OWNER.try_with(RefCell::take);
        std::thread::spawn(move || SESSIONS.retire(&owner));
    })?;
    OWNER.set(Some(owner.clone()));
    Ok(owner)
}

fn begin(env: &Env, label: &'static str, session_id: Option<&str>, options: &CallOptions) -> Outcome<Ticket> {
    let timeout = Duration::from_millis(options.timeout_ms.clamp(0.0, LONGEST_CALL_MS) as u64);
    let owner = owner(env).map_err(|error| DriverFailure::engine(format!("{label}: {error}")))?;
    Ok(SESSIONS.begin(label, session_id, options.request_id.as_deref(), timeout)?.owned_by(&owner))
}

/// Runs `work` on a blocking thread, and gives the call's id back when it is done.
async fn blocking<T: Send + 'static>(ticket: Outcome<Ticket>, work: impl FnOnce(&Ticket) -> Outcome<T> + Send + 'static) -> Outcome<T> {
    let ticket = ticket?;
    let label = ticket.call().label();
    spawn_blocking(move || work(&ticket))
        .await
        .unwrap_or_else(|error| Err(DriverFailure::engine(format!("{label}: the native call failed: {error}")).delivered()))
}

async fn answer<T: Serialize + Send + 'static>(ticket: Outcome<Ticket>, work: impl FnOnce(&Ticket) -> Outcome<T> + Send + 'static) -> Result<Value> {
    Ok(envelope(blocking(ticket, work).await))
}

fn read<T: DeserializeOwned>(label: &str, value: Value) -> Outcome<T> {
    serde_json::from_value(value).map_err(|error| DriverFailure::invalid_argument(format!("{label}: {error}")))
}

fn spawn<'env, T: ToNapiValue + Send + 'static>(env: &'env Env, work: impl Future<Output = Result<T>> + Send + 'static) -> Result<PromiseRaw<'env, T>> {
    env.spawn_future(work)
}

/// The devices of a platform, booted or not.
#[napi(ts_args_type = "platform: Platform, call: CallOptions", ts_return_type = "Promise<Envelope<DeviceList>>")]
pub fn list_devices<'env>(env: &'env Env, platform: Value, call: CallOptions) -> Result<PromiseRaw<'env, Value>> {
    spawn(env, answer(begin(env, "listDevices", None, &call), move |ticket| SESSIONS.list_devices(read("listDevices", platform)?, ticket)))
}

/// Boots a simulator or emulator, or starts the runner on an iPhone, and resolves once a session can open on it. A booted
/// one is left as it is.
#[napi(ts_args_type = "platform: Platform, deviceId: string, call: CallOptions", ts_return_type = "Promise<Envelope<DeviceInfo>>")]
pub fn boot_device<'env>(env: &'env Env, platform: Value, device_id: String, call: CallOptions) -> Result<PromiseRaw<'env, Value>> {
    spawn(env, answer(begin(env, "bootDevice", None, &call), move |ticket| SESSIONS.boot_device(read("bootDevice", platform)?, &device_id, ticket)))
}

/// Holds a device for this process until `releaseDevice`, over every process on this machine and before it is booted.
/// Fails with `DEVICE_BUSY` when another run or session has it. Sessions of this run open on it as before. `bootedFrom` is
/// the virtual device this thread holds and booted the emulator from, whose hold moves to the emulator.
#[napi(ts_args_type = "platform: Platform, deviceId: string, bootedFrom: string | null, call: CallOptions", ts_return_type = "Promise<Envelope<null>>")]
pub fn reserve_device<'env>(
    env: &'env Env,
    platform: Value,
    device_id: String,
    booted_from: Option<String>,
    call: CallOptions,
) -> Result<PromiseRaw<'env, Value>> {
    let work = move |ticket: &Ticket| SESSIONS.reserve_device(read("reserveDevice", platform)?, &device_id, booted_from.as_deref(), ticket);
    spawn(env, answer(begin(env, "reserveDevice", None, &call), work))
}

/// Ends the hold that `reserveDevice` began on this thread.
#[napi(ts_args_type = "platform: Platform, deviceId: string", ts_return_type = "Envelope<null>")]
pub fn release_device(env: &Env, platform: Value, device_id: String) -> Result<Value> {
    let owner = owner(env)?;
    Ok(envelope(read("releaseDevice", platform).map(|platform| SESSIONS.release_device(platform, &device_id, &owner))))
}

/// What this machine, and the device when one is named, need before a session can open.
#[napi(ts_args_type = "platform: Platform, deviceId: string | null, call: CallOptions", ts_return_type = "Promise<Envelope<DoctorReport>>")]
pub fn doctor<'env>(env: &'env Env, platform: Value, device_id: Option<String>, call: CallOptions) -> Result<PromiseRaw<'env, Value>> {
    spawn(env, answer(begin(env, "doctor", None, &call), move |ticket| SESSIONS.doctor(read("doctor", platform)?, device_id.as_deref(), ticket)))
}

/// Opens a session on a booted device. One device has one session at a time, over every process on this machine.
#[napi(ts_args_type = "config: DeviceSessionConfig, call: CallOptions", ts_return_type = "Promise<Envelope<SessionInfo>>")]
pub fn open_session<'env>(env: &'env Env, config: Value, call: CallOptions) -> Result<PromiseRaw<'env, Value>> {
    let work = move |ticket: &Ticket| {
        let config = serde_json::from_value(config).map_err(|error| DriverFailure::invalid_config(format!("openSession: {error}")))?;
        SESSIONS.open_session(&config, ticket)
    };
    spawn(env, answer(begin(env, "openSession", None, &call), work))
}

/// Cancels the session's other calls, ends it, and frees its device. The app stays as it is.
#[napi(ts_args_type = "sessionId: string, call: CallOptions", ts_return_type = "Promise<Envelope<null>>")]
pub fn close_session<'env>(env: &'env Env, session_id: String, call: CallOptions) -> Result<PromiseRaw<'env, Value>> {
    spawn(env, answer(begin(env, "closeSession", Some(&session_id), &call), move |ticket| SESSIONS.close_session(&session_id, ticket)))
}

/// Stops the live call that was given `requestId`: it sends no input from then on and fails with `CANCELLED`, though what
/// it sent stays sent. `sessionId` is `null` for a call that takes no session. False when no such call is live.
#[napi]
pub fn cancel(#[napi(ts_arg_type = "string | null")] session_id: Option<String>, request_id: String) -> bool {
    SESSIONS.cancel(session_id.as_deref(), &request_id)
}

#[napi(object, object_from_js = false)]
pub struct ScreenshotImage {
    /// The encoded file.
    pub data: Buffer,
    /// Pixels, as `height` is.
    pub width: u32,
    pub height: u32,
    /// Pixels per unit of the session.
    pub scale: f64,
    #[napi(ts_type = "ImageFormat")]
    pub format: &'static str,
}

/// An envelope that is built as a JavaScript object, for the one value that holds bytes and so cannot cross as JSON.
pub struct ScreenshotAnswer(Outcome<ScreenshotImage>);

impl ToNapiValue for ScreenshotAnswer {
    unsafe fn to_napi_value(env: napi::sys::napi_env, answer: Self) -> Result<napi::sys::napi_value> {
        let mut envelope = Object::new(&Env::from_raw(env))?;
        envelope.set("ok", answer.0.is_ok())?;
        match answer.0 {
            Ok(image) => envelope.set("value", image)?,
            Err(failure) => envelope.set("error", serde_json::to_value(failure)?)?,
        }
        // SAFETY: `envelope` was made in this `env`, in the scope that is still open.
        unsafe { Object::to_napi_value(env, envelope) }
    }
}

/// Captures the screen.
#[napi(ts_args_type = "sessionId: string, params: ScreenshotParams, call: CallOptions", ts_return_type = "Promise<Envelope<ScreenshotImage>>")]
pub fn screenshot<'env>(env: &'env Env, session_id: String, params: Value, call: CallOptions) -> Result<PromiseRaw<'env, ScreenshotAnswer>> {
    let captured = blocking(begin(env, "screenshot", Some(&session_id), &call), move |ticket| {
        let params: ScreenshotParams = read("screenshot", params)?;
        SESSIONS.run(&session_id, ticket, |session, call| session.screenshot(&params, call))
    });
    spawn(env, async move {
        Ok(ScreenshotAnswer(captured.await.map(|ScreenshotResult { data, width, height, scale, format }| ScreenshotImage {
            data: data.into(),
            width,
            height,
            scale,
            format: match format {
                ImageFormat::Png => "png",
                ImageFormat::Jpeg => "jpeg",
            },
        })))
    })
}

/// Exports one operation of a session per entry: its JavaScript name, its TypeScript signature, and the call it makes.
macro_rules! operations {
    ($($(#[$meta:meta])* fn $name:ident = $js:tt $args:tt -> $answer:tt |$session:ident, $call:ident $(, $param:ident: $type:ty)?| $run:expr;)*) => {
        $(
            $(#[$meta])*
            #[napi(js_name = $js, ts_args_type = $args, ts_return_type = $answer)]
            pub fn $name<'env>(env: &'env Env, session_id: String, $($param: Value,)? call: CallOptions) -> Result<PromiseRaw<'env, Value>> {
                spawn(env, answer(begin(env, $js, Some(&session_id), &call), move |ticket| {
                    $(let $param: $type = read($js, $param)?;)?
                    SESSIONS.run(&session_id, ticket, |$session, $call| $run)
                }))
            }
        )*
    };
}

operations! {
    #[doc = "Opens an app, or a link in one, and answers what is in front then."]
    fn open_app = "openApp" "sessionId: string, params: AppOpenParams, call: CallOptions" -> "Promise<Envelope<ForegroundAppInfo>>" |session, call, params: AppOpenParams| session.open_app(&params, call);
    #[doc = "Ends the app if it runs."]
    fn close_app = "closeApp" "sessionId: string, bundleId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, bundle_id: String| session.close_app(&bundle_id, call);
    #[doc = "Installs a build, over the one that is there unless `reinstall` is set."]
    fn install_app = "installApp" "sessionId: string, params: AppInstallParams, call: CallOptions" -> "Promise<Envelope<InstalledAppInfo>>" |session, call, params: AppInstallParams| session.install_app(&params, call);
    #[doc = "Removes an app and its data. False when it was not installed."]
    fn uninstall_app = "uninstallApp" "sessionId: string, bundleId: string, call: CallOptions" -> "Promise<Envelope<boolean>>" |session, call, bundle_id: String| session.uninstall_app(&bundle_id, call);
    #[doc = "The installed apps."]
    fn list_apps = "listApps" "sessionId: string, call: CallOptions" -> "Promise<Envelope<InstalledAppInfo[]>>" |session, call| session.list_apps(call);
    #[doc = "Clears the app's data, and leaves it installed and closed."]
    fn clear_app_data = "clearAppData" "sessionId: string, bundleId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, bundle_id: String| session.clear_app_data(&bundle_id, call);
    #[doc = "The app in front; `null` on the home screen, except on Android while an app the session opened is not closed: then it is the launcher."]
    fn foreground_app = "foregroundApp" "sessionId: string, call: CallOptions" -> "Promise<Envelope<ForegroundAppInfo | null>>" |session, call| session.foreground_app(call);
    #[doc = "Reads the accessibility tree."]
    fn snapshot = "snapshot" "sessionId: string, params: SnapshotParams, call: CallOptions" -> "Promise<Envelope<RawSnapshot>>" |session, call, params: SnapshotParams| session.snapshot(&params, call);
    #[doc = "Waits for the screen to hold still."]
    fn settle = "settle" "sessionId: string, params: SettleParams, call: CallOptions" -> "Promise<Envelope<SettleResult>>" |session, call, params: SettleParams| session.settle(&params, call);
    #[doc = "Taps once."]
    fn tap = "tap" "sessionId: string, params: TapParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: TapParams| session.tap(&params, call);
    #[doc = "Taps several times in a row on one spot."]
    fn multi_tap = "multiTap" "sessionId: string, params: MultiTapParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: MultiTapParams| session.multi_tap(&params, call);
    #[doc = "Presses and holds."]
    fn long_press = "longPress" "sessionId: string, params: LongPressParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: LongPressParams| session.long_press(&params, call);
    #[doc = "Moves the pointer over a point without a press."]
    fn hover = "hover" "sessionId: string, point: Point, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, point: Point| session.hover(point, call);
    #[doc = "Moves a finger from one point to another."]
    fn swipe = "swipe" "sessionId: string, params: SwipeParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: SwipeParams| session.swipe(&params, call);
    #[doc = "Picks an element up, carries it, and drops it."]
    fn drag = "drag" "sessionId: string, params: DragParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: DragParams| session.drag(&params, call);
    #[doc = "Replaces what a field holds."]
    fn fill = "fill" "sessionId: string, params: FillParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: FillParams| session.fill(&params, call);
    #[doc = "Types into whatever has the focus."]
    fn type_text = "typeText" "sessionId: string, params: TypeParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: TypeParams| session.type_text(&params, call);
    #[doc = "Presses a key that has a name of its own."]
    fn press_key = "pressKey" "sessionId: string, params: PressKeyParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: PressKeyParams| session.press_key(&params, call);
    #[doc = "Hides the software keyboard."]
    fn dismiss_keyboard = "dismissKeyboard" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.dismiss_keyboard(call);
    #[doc = "Goes back one screen."]
    fn back = "back" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.back(call);
    #[doc = "Goes to the home screen."]
    fn home = "home" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.home(call);
    #[doc = "Presses a button on the side of the device."]
    fn press_button = "pressButton" "sessionId: string, button: HardwareButton, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, button: HardwareButton| session.press_button(button, call);
    #[doc = "Presses a button of a TV remote."]
    fn press_remote = "pressRemote" "sessionId: string, key: RemoteKey, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, key: RemoteKey| session.press_remote(key, call);
    #[doc = "Answers the system alert that is up."]
    fn alert = "alert" "sessionId: string, action: AlertAction, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, action: AlertAction| session.alert(action, call);
    #[doc = "Shakes the device."]
    fn shake = "shake" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.shake(call);
    #[doc = "Locks the screen."]
    fn lock = "lock" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.lock(call);
    #[doc = "Unlocks the screen."]
    fn unlock = "unlock" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.unlock(call);
    #[doc = "Whether the screen is locked."]
    fn is_locked = "isLocked" "sessionId: string, call: CallOptions" -> "Promise<Envelope<boolean>>" |session, call| session.is_locked(call);
    #[doc = "Grants, denies, or resets a permission of an app."]
    fn set_permission = "setPermission" "sessionId: string, params: PermissionParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: PermissionParams| session.set_permission(&params, call);
    #[doc = "Puts the device at a place."]
    fn set_location = "setLocation" "sessionId: string, params: LocationParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: LocationParams| session.set_location(&params, call);
    #[doc = "Ends what `setLocation` set."]
    fn clear_location = "clearLocation" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.clear_location(call);
    #[doc = "Turns dark mode on or off."]
    fn set_appearance = "setAppearance" "sessionId: string, appearance: Appearance, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, appearance: Appearance| session.set_appearance(appearance, call);
    #[doc = "Sets the language and region from a BCP 47 tag, or removes the setting with `null`, and answers what it replaced."]
    fn set_locale = "setLocale" "sessionId: string, locale: string | null, call: CallOptions" -> "Promise<Envelope<LocaleChange>>" |session, call, locale: Option<String>| session.set_locale(locale.as_deref(), call);
    #[doc = "Turns the interface."]
    fn set_orientation = "setOrientation" "sessionId: string, orientation: Orientation, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, orientation: Orientation| session.set_orientation(orientation, call);
    #[doc = "Turns Wi-Fi on or off."]
    fn set_wifi = "setWifi" "sessionId: string, enabled: boolean, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, enabled: bool| session.set_wifi(enabled, call);
    #[doc = "Turns airplane mode on or off."]
    fn set_airplane_mode = "setAirplaneMode" "sessionId: string, enabled: boolean, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, enabled: bool| session.set_airplane_mode(enabled, call);
    #[doc = "Folds or unfolds the device."]
    fn fold = "fold" "sessionId: string, pose: FoldPose, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, pose: FoldPose| session.fold(pose, call);
    #[doc = "Answers the biometric prompt that is up."]
    fn biometric = "biometric" "sessionId: string, params: BiometricParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: BiometricParams| session.biometric(&params, call);
    #[doc = "Enrolls a face or a finger, or removes it."]
    fn enroll_biometric = "enrollBiometric" "sessionId: string, params: EnrollBiometricParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: EnrollBiometricParams| session.enroll_biometric(&params, call);
    #[doc = "Empties the keychain."]
    fn clear_keychain = "clearKeychain" "sessionId: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call| session.clear_keychain(call);
    #[doc = "The text on the clipboard; empty when it holds none."]
    fn read_clipboard = "readClipboard" "sessionId: string, call: CallOptions" -> "Promise<Envelope<string>>" |session, call| session.read_clipboard(call);
    #[doc = "Puts text on the clipboard."]
    fn write_clipboard = "writeClipboard" "sessionId: string, text: string, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, text: String| session.write_clipboard(&text, call);
    #[doc = "Starts recording the screen, and resolves once frames are written."]
    fn start_video = "startVideo" "sessionId: string, params: VideoStartParams, call: CallOptions" -> "Promise<Envelope<null>>" |session, call, params: VideoStartParams| session.start_video(&params, call);
    #[doc = "Ends the recording, and resolves once its file is complete."]
    fn stop_video = "stopVideo" "sessionId: string, call: CallOptions" -> "Promise<Envelope<VideoStopResult>>" |session, call| session.stop_video(call);
}
