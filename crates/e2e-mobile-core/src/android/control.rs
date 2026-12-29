//! Apps, permissions, and the state of the device outside the screen.

use super::adb::{Device, Shell, quote, said};
use super::console::{Console, Posture, port_of};
use super::input::{Screen, keycode};
use super::protocol::{Arguments, KeyGoal, LockState, Operation, Reader};
use super::tree::PROMPTS;
use super::{AndroidSession, CLEANUP, confirm};
use crate::call::Call;
use crate::types::*;
use std::fs::File;
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(32);

/// Longer than Android takes to turn a radio or the display, and short enough to go on when it does not.
const TAKES_EFFECT: Duration = Duration::from_secs(3);

/// How long a change that Android accepted may take to show. A busy device takes many times what an idle one does, and giving
/// up sooner fails a call whose change is still on its way.
const SHOWS: Duration = Duration::from_secs(20);

/// How long Android may take to turn Wi-Fi off by itself after airplane mode came on. It tells the Wi-Fi service only after
/// the setting shows.
const WIFI_FOLLOWS: Duration = Duration::from_millis(1500);

const FOLDS: Duration = Duration::from_secs(15);

/// The lock screen can come up a moment after an emulator folded, so it has to stay away for this many looks in a row.
const CLEAR_LOOKS: u32 = 3;
const CLEAR_LOOK_GAP: Duration = Duration::from_millis(250);

/// How long an app may take to be in front once Android said that it started.
const COMES_TO_FRONT: Duration = Duration::from_secs(5);

/// How long an emulator's GPS takes to start once location is on. It drops a place that comes earlier.
const GPS_STARTS: Duration = Duration::from_millis(250);

/// `Intent.FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_RESET_TASK_IF_NEEDED`, with which a launcher brings a running app back.
const AS_LAUNCHER: &str = "0x10200000";
/// The same with `FLAG_ACTIVITY_CLEAR_TASK`. The screens other apps put on top of the ended one stay otherwise.
const AFRESH: &str = "0x10208000";

/// The location providers an app can ask, each of which a phone lets the shell stand in for.
const PROVIDERS: [&str; 3] = ["gps", "network", "fused"];

/// The Android permissions behind each name. The older ones are what an older app declares.
fn android_permissions(permission: Permission) -> Option<&'static [&'static str]> {
    Some(match permission {
        Permission::All | Permission::Siri => return None,
        Permission::Camera => &["android.permission.CAMERA"],
        Permission::Microphone => &["android.permission.RECORD_AUDIO"],
        Permission::Photos => &[
            "android.permission.READ_MEDIA_IMAGES",
            "android.permission.READ_MEDIA_VIDEO",
            "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
            "android.permission.READ_EXTERNAL_STORAGE",
        ],
        Permission::Contacts => &["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"],
        Permission::Notifications => &[NOTIFICATIONS],
        // Android keeps reminders in the calendar.
        Permission::Calendar | Permission::Reminders => &["android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"],
        Permission::Location => &["android.permission.ACCESS_COARSE_LOCATION", "android.permission.ACCESS_FINE_LOCATION"],
        Permission::Motion => &["android.permission.ACTIVITY_RECOGNITION", "android.permission.BODY_SENSORS"],
        Permission::MediaLibrary => &[
            "android.permission.READ_MEDIA_AUDIO",
            "android.permission.READ_MEDIA_IMAGES",
            "android.permission.READ_MEDIA_VIDEO",
            "android.permission.READ_EXTERNAL_STORAGE",
            "android.permission.WRITE_EXTERNAL_STORAGE",
        ],
    })
}

const NOTIFICATIONS: &str = "android.permission.POST_NOTIFICATIONS";

/// What the package manager says of a permission that a user cannot set either, such as one a device policy holds.
const FIXED: [&str; 3] = ["not a changeable permission", "managed by role", "is not a runtime permission"];

impl AndroidSession {
    /// Runs a command that changes something and prints nothing when it worked.
    fn silent(&mut self, arguments: &[&str], call: &Call) -> Outcome<()> {
        silent(&self.device, arguments, call)
    }

    fn put_setting(&mut self, namespace: &str, name: &str, value: Option<&str>, call: &Call) -> Outcome<()> {
        match value {
            Some(value) => self.silent(&["settings", "put", namespace, name, value], call),
            None => self.device.cmd(&["settings", "delete", namespace, name], call).map(drop),
        }
    }

    // Apps

    fn user(&mut self, call: &Call) -> Outcome<String> {
        if self.user.is_none() {
            let user = self.device.ask(&["activity", "get-current-user"], call)?;
            self.user = Some(if user.parse::<u32>().is_ok() { user } else { "0".into() });
        }
        Ok(self.user.clone().unwrap_or_default())
    }

    fn is_installed(&mut self, package: &str, call: &Call) -> Outcome<bool> {
        let user = self.user(call)?;
        Ok(self.device.ask(&["package", "path", "--user", &user, package], call)?.starts_with("package:"))
    }

    fn require_installed(&mut self, package: &str, call: &Call) -> Outcome<()> {
        if self.is_installed(package, call)? {
            return Ok(());
        }
        Err(DriverFailure::new(DriverErrorCode::AppNotInstalled, format!("{}: {package} is not installed on {}", call.label(), self.device.serial())))
    }

    pub(super) fn launch_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        if !params.environment.is_empty() {
            return Err(DriverFailure::unsupported(format!("{}: Android starts an app with no environment of its own; pass launch arguments", call.label())));
        }
        let bundle_id = params.bundle_id.as_deref();
        let mut command = vec!["activity", "start-activity", "-W"];
        let (category, component);
        let link = params.url.as_deref().map(|url| ["-a", "android.intent.action.VIEW", "-d", url]);
        match (link, bundle_id) {
            (Some(link), _) => {
                command.extend(link);
                command.extend(["-c", "android.intent.category.BROWSABLE"]);
                if let Some(package) = bundle_id {
                    self.require_installed(package, call)?;
                    command.extend(["-p", package]);
                }
                if params.relaunch {
                    command.extend(["-f", AFRESH]);
                }
            }
            (None, Some(package)) => {
                (category, component) = self.launcher_of(package, call)?;
                command.extend([
                    "-a",
                    "android.intent.action.MAIN",
                    "-c",
                    category,
                    "-f",
                    if params.relaunch { AFRESH } else { AS_LAUNCHER },
                    "-n",
                    &component,
                ]);
            }
            (None, None) => return Err(DriverFailure::invalid_argument(format!("{}: name an app, a url, or both", call.label()))),
        }
        command.extend(params.arguments.iter().map(String::as_str));
        // The app's own arguments may name another link, and the last one counts. Those that end the options end them before this.
        command.extend(link.iter().flatten());
        if !self.is_tv() && self.lock_state(call)?.locked {
            return Err(DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: the Android screen is locked", call.label()))
                .with_hint("unlock the device before opening the app"));
        }
        let ended = bundle_id.filter(|_| params.relaunch);
        if let Some(package) = ended {
            self.stop_app(package, call)?;
        } else if let Some(package) = bundle_id
            && self.has_crashed(package, call)?
        {
            return Err(DriverFailure::new(DriverErrorCode::AppCrashed, format!("{}: {package} crashed, and its crash dialog is up", call.label()))
                .with_hint("relaunch the app"));
        }
        let starts = ended.is_some() || bundle_id.is_some_and(|package| link.is_some() && self.is_gone(package, call));
        let started = self.device.cmd(&command, call).and_then(|answer| {
            let started = started_package(&answer).map_err(|reason| said(call, "Android did not open the app", &reason))?;
            let package = bundle_id.or(started).map(str::to_owned);
            package.ok_or_else(|| said(call, "Android did not name the app it opened", &answer).delivered())
        });
        let package = started.map_err(|failure| if ended.is_some() { failure.delivered() } else { failure })?;
        // A link may leave an app that already ran for another one.
        if params.url.is_none() || starts {
            let front = self.wait_for_front(&package, call).map_err(DriverFailure::delivered)?;
            self.opened = Some(package);
            return Ok(front);
        }
        self.opened = Some(package.clone());
        let front = self.front(call).ok().flatten().filter(|front| front.bundle_id == package);
        Ok(front.unwrap_or(ForegroundAppInfo { bundle_id: package, name: None, pid: None }))
    }

    /// Waits until the app is in front, or under a prompt of the system.
    fn wait_for_front(&mut self, package: &str, call: &Call) -> Outcome<ForegroundAppInfo> {
        let mut other = None;
        let front = call.until(COMES_TO_FRONT, POLL, || {
            let front = self.foreground(call)?;
            // Android names a crashed app as the one in front when a screen from before is left under the crash dialog.
            if self.has_crashed(package, call)? {
                return Err(DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: {package} crashed as it started", call.label()))
                    .with_hint("look for its crash in logcat"));
            }
            Ok(match front.package {
                Some(shown) if shown == package => Some(ForegroundAppInfo { bundle_id: shown, name: front.label, pid: front.pid }),
                Some(shown) if PROMPTS.contains(&shown.as_str()) => Some(ForegroundAppInfo { bundle_id: package.to_owned(), name: None, pid: None }),
                shown => {
                    other = shown;
                    None
                }
            })
        })?;
        front.ok_or_else(|| {
            let other = other.as_deref().unwrap_or("no app");
            DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: {package} did not come to the front, where {other} is", call.label()))
                .with_hint("the app may have crashed as it started")
        })
    }

    /// The activity a launcher starts for the app, after the category that has it.
    fn launcher_of(&mut self, package: &str, call: &Call) -> Outcome<(&'static str, String)> {
        let categories = if self.is_tv() { [LEANBACK, LAUNCHER] } else { [LAUNCHER, LEANBACK] };
        let user = self.user(call)?;
        for category in categories {
            // An app with two such activities resolves to the system's chooser, and only the query names them.
            for lookup in ["resolve-activity", "query-activities"] {
                let command = ["package", lookup, "--brief", "--user", &user, "-a", "android.intent.action.MAIN", "-c", category, package];
                let answer = self.device.ask(&command, call)?;
                if let Some(component) = answer.lines().map(str::trim).find(|line| line.starts_with(&format!("{package}/"))) {
                    return Ok((category, component.to_owned()));
                }
            }
        }
        self.require_installed(package, call)?;
        Err(DriverFailure::engine(format!("{}: {package} has no screen a launcher can open", call.label())).with_hint("open it with a url it handles"))
    }

    pub(super) fn stop_app(&mut self, package: &str, call: &Call) -> Outcome<()> {
        self.silent(&["activity", "force-stop", package], call)?;
        self.has_ended(package);
        Ok(())
    }

    /// Whether the app sits at its crash dialog, where bringing it to the front does nothing. A device that cannot tell, as for
    /// an app of another user, does not keep the app from opening.
    fn has_crashed(&mut self, package: &str, call: &Call) -> Outcome<bool> {
        self.agent.attempt(Operation::HasCrashed, &Arguments::default().text(package), call)?.map_or(Ok(false), |answer| Reader::new(&answer).flag())
    }

    /// Whether the app does not run, as after a permission was taken from it, so that a link starts it.
    fn is_gone(&self, package: &str, call: &Call) -> bool {
        self.device.shell(&format!("pidof {}", quote(package)), call).is_ok_and(|answer| answer.text().is_empty())
    }

    fn has_ended(&mut self, package: &str) {
        self.opened.take_if(|opened| opened == package);
    }

    pub(super) fn install(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let unreadable = |error: std::io::Error| DriverFailure::invalid_argument(format!("{}: could not read {}: {error}", call.label(), params.path));
        let file = File::open(&params.path).map_err(unreadable)?;
        let metadata = file.metadata().map_err(unreadable)?;
        if !metadata.is_file() {
            return Err(DriverFailure::invalid_argument(format!("{}: {} is not an APK file", call.label(), params.path)));
        }
        let size = metadata.len();
        let user = self.user(call)?;
        let mut removed = false;
        if params.reinstall {
            let package = params.bundle_id.as_deref();
            let package = package.ok_or_else(|| DriverFailure::invalid_argument(format!("{}: name the app a reinstall removes", call.label())))?;
            removed = self.remove_app(package, call)?;
        }
        self.install_file(params, file, size, &user, call).map_err(|failure| if removed { failure.delivered() } else { failure })
    }

    fn install_file(&mut self, params: &AppInstallParams, file: File, size: u64, user: &str, call: &Call) -> Outcome<InstalledAppInfo> {
        let bytes = size.to_string();
        let command = ["package", "install", "-r", "-t", "--user", user, "-S", &bytes];
        let answer = self.device.cmd_with_file(&command, file, size, call)?;
        if !answer.contains("Success") {
            let failure = said(call, "Android did not install the app", &answer);
            let clashes = ["INSTALL_FAILED_UPDATE_INCOMPATIBLE", "INSTALL_FAILED_VERSION_DOWNGRADE"].iter().any(|reason| answer.contains(reason));
            return Err(if clashes {
                failure.with_hint("the installed copy cannot be updated to this one: reinstall it, which removes its data")
            } else {
                failure
            });
        }
        let installed = match &params.bundle_id {
            Some(package) => package.clone(),
            None => {
                let newest = self.agent.request(Operation::NewestApp, &Arguments::default(), call).map_err(DriverFailure::delivered)?;
                Reader::new(&newest).text()?.ok_or_else(|| said(call, "Android did not name the app it installed", "").delivered())?
            }
        };
        let answer = self.agent.request(Operation::App, &Arguments::default().text(&installed), call).map_err(|failure| {
            let named = params.bundle_id.is_some() && failure.code == DriverErrorCode::AppNotInstalled;
            let failure = if named { failure.with_hint("the APK holds another app: check its bundle id") } else { failure };
            failure.delivered()
        })?;
        Ok(installed_info(Reader::new(&answer).app()?))
    }

    pub(super) fn remove_app(&mut self, package: &str, call: &Call) -> Outcome<bool> {
        if !self.is_installed(package, call)? {
            return Ok(false);
        }
        let user = self.user(call)?;
        let answer = self.device.cmd(&["package", "uninstall", "--user", &user, package], call)?;
        self.has_ended(package);
        if answer.contains("Success") { Ok(true) } else { Err(said(call, &format!("Android did not remove {package}"), &answer)) }
    }

    pub(super) fn installed_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        let answer = self.agent.request(Operation::Apps, &Arguments::default(), call)?;
        Ok(Reader::new(&answer).list(Reader::app)?.into_iter().map(installed_info).collect())
    }

    pub(super) fn clear_data(&mut self, package: &str, call: &Call) -> Outcome<()> {
        self.require_installed(package, call)?;
        let user = self.user(call)?;
        let answer = self.device.cmd(&["package", "clear", "--user", &user, package], call)?;
        self.has_ended(package);
        if answer.contains("Success") { Ok(()) } else { Err(said(call, &format!("Android did not clear {package}"), &answer)) }
    }

    fn foreground(&mut self, call: &Call) -> Outcome<super::protocol::Foreground> {
        let answer = self.agent.request(Operation::Foreground, &Arguments::default(), call)?;
        Reader::new(&answer).foreground()
    }

    /// The app in front. The home screen is an app too, but only where the user went there from one: with none open, it is what
    /// is left.
    pub(super) fn front(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let front = self.foreground(call)?;
        let leftover = front.is_home && self.opened.is_none();
        Ok(front.package.filter(|_| !leftover).map(|bundle_id| ForegroundAppInfo { bundle_id, name: front.label, pid: front.pid }))
    }

    /// Android goes home a moment after it took the key, and the app stays in front until then.
    pub(super) fn go_home(&mut self, call: &Call) -> Outcome<()> {
        self.agent.key(keycode::HOME, 0, KeyGoal::Focus, call)?;
        let missing = DriverFailure::engine(format!("{}: the home screen did not show", call.label())).with_hint("unlock the device first, if it is locked");
        confirm(call, SHOWS, POLL, missing, || Ok(self.foreground(call)?.is_home))
    }

    /// The name of an app under its icon, asked for once.
    pub(super) fn learn_name(&mut self, package: &str, call: &Call) -> Outcome<()> {
        if self.app_names.contains_key(package) {
            return Ok(());
        }
        let name = match self.agent.attempt(Operation::App, &Arguments::default().text(package), call)? {
            Ok(answer) => Reader::new(&answer).app()?.label,
            Err(_) => None,
        };
        self.app_names.insert(package.to_owned(), name);
        Ok(())
    }

    // Permissions

    pub(super) fn change_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let package = params.bundle_id.as_str();
        // Before Android 13 every app may notify until the user turns it off in Settings.
        let asks_to_notify = self.hello.sdk >= 33;
        if params.permission == Permission::Notifications && !asks_to_notify {
            return Err(DriverFailure::unsupported(format!("{}: notifications are no permission before Android 13", call.label())));
        }
        let wanted = match params.permission {
            Permission::All => None,
            named => Some(android_permissions(named).ok_or_else(|| DriverFailure::unsupported(format!("{}: Android has no Siri permission", call.label())))?),
        };
        let answer = self.agent.request(Operation::Permissions, &Arguments::default().text(package), call)?;
        let declared = Reader::new(&answer).list(|reader| Ok(reader.text()?.unwrap_or_default()))?;
        let mut targets: Vec<&str> = declared.iter().map(String::as_str).filter(|name| wanted.is_none_or(|wanted| wanted.contains(name))).collect();
        if !asks_to_notify {
            targets.retain(|name| *name != NOTIFICATIONS);
        }
        if let (Some(wanted), true, PermissionState::Grant) = (wanted, targets.is_empty(), params.state) {
            return Err(DriverFailure::invalid_argument(format!("{}: {package} asks for none of {}", call.label(), wanted.join(", ")))
                .with_hint("declare the permission in the app's manifest"));
        }
        if params.state == PermissionState::Reset && self.hello.sdk < 33 {
            self.require_forgettable(package, &targets, call)?;
        }
        for (at, permission) in targets.iter().enumerate() {
            let changed = self.change_one(package, permission, params.state, wanted.is_none(), call);
            changed.map_err(|failure| if at > 0 { failure.delivered() } else { failure })?;
        }
        Ok(())
    }

    /// Before Android 13 no command makes Android ask again for what the user denied for good, so a reset would change nothing
    /// and say that it did.
    fn require_forgettable(&mut self, package: &str, permissions: &[&str], call: &Call) -> Outcome<()> {
        let user = self.user(call)?;
        let dump = self.device.shell(&format!("dumpsys package {}", quote(package)), call)?.text();
        if !dump.contains(&format!("Package [{package}]")) {
            return Err(said(
                call,
                &format!("Android did not say which permissions of {package} are denied for good"),
                dump.lines().next().unwrap_or_default(),
            ));
        }
        match denied_for_good(&dump, &user).find(|name| permissions.contains(name)) {
            None => Ok(()),
            Some(permission) => Err(DriverFailure::unsupported(format!(
                "{}: {permission} was denied for good, which Android forgets on command only from version 13 on",
                call.label()
            ))
            .with_hint("clear the app's data, which resets its permissions too")),
        }
    }

    fn change_one(&mut self, package: &str, permission: &str, state: PermissionState, skip_fixed: bool, call: &Call) -> Outcome<()> {
        let user = self.user(call)?;
        let verb = if state == PermissionState::Grant { "grant" } else { "revoke" };
        let answer = self.device.cmd(&["package", verb, "--user", &user, package, permission], call)?;
        if skip_fixed && FIXED.iter().any(|reason| answer.contains(reason)) {
            return Ok(());
        }
        if is_complaint(&answer) {
            return Err(said(call, &format!("Android did not {verb} {permission}"), &answer));
        }
        // Android asks again only once it forgot that the user was asked, and stops asking once the user said no for good.
        let verb = match state {
            // Before Android 13 there is no command that says either.
            _ if self.hello.sdk < 33 => return Ok(()),
            PermissionState::Reset => "clear-permission-flags",
            PermissionState::Deny => "set-permission-flags",
            PermissionState::Grant => return Ok(()),
        };
        let command = ["package", verb, "--user", &user, package, permission, "user-set", "user-fixed"];
        self.silent(&command, call).map_err(DriverFailure::delivered)
    }

    // Radios, looks, and place

    pub(super) fn switch_wifi(&mut self, enabled: bool, call: &Call) -> Outcome<()> {
        if self.hello.sdk < 30 {
            let output = self.device.shell_change(&format!("svc wifi {}", if enabled { "enable" } else { "disable" }), call)?;
            return if output.code == 0 { Ok(()) } else { Err(said(call, "Android did not switch Wi-Fi", &output.text())) };
        }
        self.silent(&["wifi", "set-wifi-enabled", if enabled { "enabled" } else { "disabled" }], call)?;
        confirm(call, SHOWS, POLL, did_not_follow("Wi-Fi", call), || Ok(self.wifi_is_enabled(call)? == enabled))
    }

    fn wifi_is_enabled(&mut self, call: &Call) -> Outcome<bool> {
        let status = self.device.ask(&["wifi", "status"], call)?;
        match (status.contains("Wifi is enabled"), status.contains("Wifi is disabled")) {
            (true, false) => Ok(true),
            (false, true) => Ok(false),
            _ => Err(said(call, "Android did not say whether Wi-Fi is on", &status)),
        }
    }

    pub(super) fn switch_airplane_mode(&mut self, enabled: bool, call: &Call) -> Outcome<()> {
        if self.hello.sdk < 30 {
            return Err(DriverFailure::unsupported(format!("{}: airplane mode takes Android 11 or later", call.label())));
        }
        if enabled {
            // Android remembers if Wi-Fi was enabled during an earlier airplane-mode window (`wifi_apm_state=1`)
            // and leaves Wi-Fi connected on later toggles; clearing it ensures airplane mode cuts both radios.
            let _ = self.device.cmd(&["settings", "put", "secure", "wifi_apm_state", "0"], call);
        }
        self.silent(&["connectivity", "airplane-mode", if enabled { "enable" } else { "disable" }], call)?;
        let wanted = if enabled { "1" } else { "0" };
        let is_set = || Ok(self.device.ask(&["settings", "get", "global", "airplane_mode_on"], call)? == wanted);
        confirm(call, SHOWS, POLL, did_not_follow("airplane mode", call), is_set)?;
        let followed = if enabled { self.cut_wifi(call) } else { self.give_back_wifi(call) };
        followed.map_err(DriverFailure::delivered)
    }

    /// Makes sure that Wi-Fi is off in airplane mode. Android turns it on again afterwards only when it turned it off itself,
    /// so this does it only when Android does not.
    fn cut_wifi(&mut self, call: &Call) -> Outcome<()> {
        if call.until(WIFI_FOLLOWS, POLL, || Ok((!self.wifi_is_enabled(call)?).then_some(())))?.is_some() {
            return Ok(());
        }
        // Before the switch, whose answer may get lost.
        self.airplane_disabled_wifi = true;
        self.switch_wifi(false, call)
    }

    /// Turns Wi-Fi on again when airplane mode did not turn it off by itself.
    pub(super) fn give_back_wifi(&mut self, call: &Call) -> Outcome<()> {
        if self.airplane_disabled_wifi {
            self.switch_wifi(true, call)?;
            self.airplane_disabled_wifi = false;
        }
        Ok(())
    }

    pub(super) fn switch_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        let mode = if appearance == Appearance::Dark { "yes" } else { "no" };
        let answer = self.device.cmd(&["uimode", "night", mode], call)?;
        if answer.contains(&format!("Night mode: {mode}")) { Ok(()) } else { Err(said(call, "Android did not change its appearance", &answer)) }
    }

    /// The emulator's console, which listens on the machine the emulator runs on alone.
    fn console(&self, call: &Call) -> Option<Outcome<Console>> {
        let port = port_of(self.device.serial()).filter(|_| self.device.server().is_local())?;
        Some(Console::open(port, call))
    }

    fn require_console(&self, needs: &str, call: &Call) -> Outcome<Console> {
        self.console(call).unwrap_or_else(|| Err(DriverFailure::unsupported(format!("{}: {needs} takes an emulator on this machine", call.label()))))
    }

    fn enable_location(&mut self, enabled: bool, call: &Call) -> Outcome<()> {
        match self.hello.sdk {
            30.. => self.silent(&["location", "set-location-enabled", if enabled { "true" } else { "false" }], call),
            29 => self.put_setting("secure", "location_mode", Some(if enabled { "3" } else { "0" }), call),
            // Android 9 goes by its providers, each of which is added or removed by itself.
            _ => self.put_setting("secure", "location_providers_allowed", Some(if enabled { "+gps,+network" } else { "-gps,-network" }), call),
        }
    }

    pub(super) fn place(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        let LocationParams { latitude, longitude } = *params;
        if !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
            return Err(DriverFailure::invalid_argument(format!("{}: no place on Earth is at {latitude}, {longitude}", call.label())));
        }
        if let Some(console) = self.console(call) {
            let mut console = console?;
            return self.with_location(call, |_, starts| {
                console.set_location(latitude, longitude, call)?;
                if starts {
                    call.wait(GPS_STARTS)?;
                    console.set_location(latitude, longitude, call)?;
                }
                Ok(())
            });
        }
        self.place_by_provider(latitude, longitude, call)
    }

    /// Stands in for the providers of a phone, which has no console.
    pub(super) fn place_by_provider(&mut self, latitude: f64, longitude: f64, call: &Call) -> Outcome<()> {
        if self.hello.sdk < 31 {
            return Err(DriverFailure::unsupported(format!("{}: a phone takes a location from Android 12 on", call.label())));
        }
        self.with_location(call, |session, _| {
            session.stand_in.report(&session.device, &format!("{latitude},{longitude}"), call).inspect_err(|_| {
                // Half a stand-in would leave the phone with no place at all.
                let _ = session.stop_standing_in(&call.cleanup(CLEANUP));
            })
        })
    }

    /// Turns location on for a place that `set_up` gives the device. It stays on with the place, and goes off again when there
    /// is none and it was off before. `set_up` learns whether it only starts now.
    fn with_location(&mut self, call: &Call, set_up: impl FnOnce(&mut Self, bool) -> Outcome<()>) -> Outcome<()> {
        let off = !self.location_is_enabled(call)?;
        self.location_was_off |= off;
        let enabled = if off { self.enable_location(true, call) } else { Ok(()) };
        let placed = enabled.and_then(|()| set_up(self, off).map_err(DriverFailure::delivered));
        if placed.is_ok() {
            self.location_was_off = false;
        } else {
            let _ = self.give_back_location(&call.cleanup(CLEANUP));
        }
        placed
    }

    fn location_is_enabled(&mut self, call: &Call) -> Outcome<bool> {
        if self.hello.sdk < 29 {
            let allowed = self.device.ask(&["settings", "get", "secure", "location_providers_allowed"], call)?;
            return Ok(allowed.split(',').any(|provider| matches!(provider, "gps" | "network")));
        }
        if self.hello.sdk < 31 {
            return Ok(!matches!(self.device.ask(&["settings", "get", "secure", "location_mode"], call)?.as_str(), "0" | "null"));
        }
        let answer = self.device.ask(&["location", "is-location-enabled"], call)?;
        answer.parse().map_err(|_| said(call, "Android did not say whether location is on", &answer))
    }

    /// Turns location off when a place that could not be set up turned it on.
    pub(super) fn give_back_location(&mut self, call: &Call) -> Outcome<()> {
        if self.location_was_off {
            self.enable_location(false, call)?;
            self.location_was_off = false;
        }
        Ok(())
    }

    /// Gives a phone its own location back.
    pub(super) fn stop_standing_in(&mut self, call: &Call) -> Outcome<()> {
        self.stand_in.end(&self.device, call)
    }

    pub(super) fn forget_place(&mut self, call: &Call) -> Outcome<()> {
        let ended = self.stop_standing_in(call).map_err(DriverFailure::delivered);
        self.location_was_off = true;
        ended.and(self.give_back_location(call))
    }

    pub(super) fn change_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let read = |session: &mut Self| {
            let answer = session.agent.request(Operation::ReadLocale, &Arguments::default(), call)?;
            Reader::new(&answer).text()
        };
        // Every language of the device, in order, since only all of them put it back as it was.
        let previous = read(self)?;
        let is_set = |now: &Option<String>, wanted: &str| {
            now.as_deref().is_some_and(|now| now == wanted || (!wanted.contains(',') && now.split(',').next() == Some(wanted)))
        };
        let wanted = locale.or(self.hello.factory_locale.as_deref()).unwrap_or("en-US").to_owned();
        if !is_set(&previous, &wanted) {
            // Arm rollback before dispatch so a lost write reply cannot lose the device's original language list.
            if self.locale_to_restore.is_none() {
                self.locale_to_restore = previous.clone();
            }
            let write = self.agent.request(Operation::WriteLocale, &Arguments::default().text(&wanted), call);
            let confirmed = write.and_then(|_| confirm(call, SHOWS, POLL, did_not_follow("the locale", call), || Ok(is_set(&read(self)?, &wanted))));
            if let Err(failure) = confirmed {
                if let Err(rollback) = self.restore_locale(&call.cleanup(CLEANUP)) {
                    return Err(failure.with_hint(format!("restoring the previous locale also failed: {}", rollback.message)));
                }
                return Err(failure);
            }
            self.locale_to_restore = None;
        }
        Ok(LocaleChange { previous })
    }

    pub(super) fn restore_locale(&mut self, call: &Call) -> Outcome<()> {
        let Some(previous) = self.locale_to_restore.clone() else { return Ok(()) };
        self.agent.request(Operation::WriteLocale, &Arguments::default().text(&previous), call)?;
        self.locale_to_restore = None;
        Ok(())
    }

    pub(super) fn turn(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.read_tree(call)?;
        let rotation = self.geometry.rotation_for(orientation).to_string();
        if self.hello.sdk >= 30 {
            // Android 12 gave the command its shorter name.
            let command = if self.hello.sdk >= 31 { "user-rotation" } else { "set-user-rotation" };
            self.silent(&["window", command, "lock", &rotation], call)?;
        } else {
            self.put_setting("system", "accelerometer_rotation", Some("0"), call)?;
            self.put_setting("system", "user_rotation", Some(&rotation), call).map_err(DriverFailure::delivered)?;
        }
        // An app may keep to one orientation, so a screen that does not turn is no failure.
        let turned = call.until(TAKES_EFFECT, POLL, || {
            self.read_tree(call)?;
            Ok((self.geometry.orientation() == orientation).then_some(()))
        });
        turned.map(drop).map_err(DriverFailure::delivered)
    }

    // Emulator sensors

    pub(super) fn shake_device(&mut self, call: &Call) -> Outcome<()> {
        if self.is_tv() {
            return Err(DriverFailure::unsupported(format!("{}: a TV has no accelerometer", call.label())));
        }
        self.require_console("a shake", call)?.shake(call)
    }

    pub(super) fn answer_biometric(&mut self, params: &BiometricParams, call: &Call) -> Outcome<()> {
        if params.sensor != BiometricSensor::Fingerprint {
            return Err(DriverFailure::unsupported(format!("{}: Android simulates a fingerprint alone", call.label())));
        }
        let known = params.result == BiometricMatch::Match;
        self.require_console("a fingerprint", call)?.touch_fingerprint(known, call)
    }

    pub(super) fn set_fold(&mut self, pose: FoldPose, call: &Call) -> Outcome<()> {
        let mut console = self.require_console("a fold", call)?;
        let (posture, state) = match pose {
            FoldPose::Closed => (Posture::Closed, "CLOSED"),
            FoldPose::HalfOpen => (Posture::HalfOpened, "HALF_OPENED"),
            FoldPose::Open => (Posture::Opened, "OPENED"),
        };
        let states = self.device.ask(&["device_state", "print-states"], call)?;
        let id = match device_state(&states, state) {
            Some(id) if console.has_hinge(call)? => id,
            _ => {
                return Err(DriverFailure::unsupported(format!("{}: {} does not fold that way", call.label(), self.info.name))
                    .with_hint("use an emulator with a foldable profile"));
            }
        };
        self.display_switched = true;
        console.set_posture(posture, call).map_err(DriverFailure::delivered)?;
        let missing = DriverFailure::engine(format!("{}: the emulator did not reach {state}", call.label()));
        confirm(call, FOLDS, POLL, missing, || {
            let state = self.device.ask(&["device_state", "print-state"], call)?;
            Ok(state.split(|char: char| !char.is_ascii_digit()).find(|digits| !digits.is_empty()) == Some(id.as_str()))
        })?;
        // The display that comes on can start at the lock screen.
        let (gap, looks) = if pose == FoldPose::Closed { (CLEAR_LOOK_GAP, CLEAR_LOOKS) } else { (POLL, 1) };
        let mut clear = 0;
        let opened = call.until(TAKES_EFFECT, gap, || {
            let is_clear = self.dismiss_lock(call)?;
            clear = if is_clear { clear + 1 } else { 0 };
            Ok((clear == looks).then_some(()))
        });
        let locked = || DriverFailure::engine(format!("{}: the emulator reached {state}, but its screen is still locked", call.label()));
        opened.and_then(|opened| opened.ok_or_else(locked)).map_err(DriverFailure::delivered)
    }

    // Lock

    pub(super) fn lock_state(&mut self, call: &Call) -> Outcome<LockState> {
        let answer = self.agent.request(Operation::LockState, &Arguments::default(), call)?;
        Reader::new(&answer).lock_state()
    }

    fn refuse_tv_lock(&self, call: &Call) -> Outcome<()> {
        if self.is_tv() { Err(DriverFailure::unsupported(format!("{}: a TV has no lock screen", call.label()))) } else { Ok(()) }
    }

    pub(super) fn lock_screen(&mut self, call: &Call) -> Outcome<()> {
        self.refuse_tv_lock(call)?;
        if self.lock_state(call)?.locked {
            return Ok(());
        }
        let user = self.user(call)?;
        if self.device.ask(&["lock_settings", "get-disabled", "--user", &user], call)? == "true" {
            return Err(DriverFailure::unsupported(format!("{}: the device's screen lock is set to None, so nothing locks it", call.label()))
                .with_hint("set the screen lock to Swipe in Settings > Security"));
        }
        self.agent.key(keycode::SLEEP, 0, KeyGoal::Focus, call)?;
        // A lock with a credential may wait for its "lock after screen timeout" first, up to a minute.
        let waiting = Duration::from_secs(65);
        let missing = DriverFailure::engine(format!("{}: the display is off, but Android still reports the screen unlocked", call.label()));
        confirm(call, waiting, POLL, missing, || Ok(self.lock_state(call)?.locked))
    }

    fn wake(&mut self, call: &Call) -> Outcome<()> {
        self.agent.key(keycode::WAKEUP, 0, KeyGoal::Focus, call)?;
        self.device.cmd(&["window", "dismiss-keyguard"], call).map(drop).map_err(DriverFailure::delivered)
    }

    /// Whether the screen is on and unlocked. Android drops a dismissal that comes while the display still turns on, so each
    /// look that finds the lock sends another.
    fn dismiss_lock(&mut self, call: &Call) -> Outcome<bool> {
        let state = self.lock_state(call)?;
        if state.locked && !state.credential {
            self.wake(call)?;
        }
        Ok(state.awake && !state.locked)
    }

    pub(super) fn unlock_screen(&mut self, call: &Call) -> Outcome<()> {
        self.refuse_tv_lock(call)?;
        let state = self.lock_state(call)?;
        if state.locked && state.credential {
            return Err(DriverFailure::unsupported(format!("{}: the screen lock asks for a PIN, a pattern, or a password", call.label()))
                .with_hint("unlock the device by hand, or set its screen lock to Swipe"));
        }
        if state.awake && !state.locked {
            return Ok(());
        }
        self.wake(call)?;
        let missing = DriverFailure::engine(format!("{}: Android still reports the screen locked", call.label()));
        confirm(call, SHOWS, POLL, missing, || self.dismiss_lock(call))
    }

    // Clipboard

    pub(super) fn clipboard(&mut self, call: &Call) -> Outcome<String> {
        let answer = self.agent.request(Operation::ReadClipboard, &Arguments::default(), call)?;
        Ok(Reader::new(&answer).text()?.unwrap_or_default())
    }

    pub(super) fn copy(&mut self, text: &str, call: &Call) -> Outcome<()> {
        self.agent.request(Operation::WriteClipboard, &Arguments::default().text(text), call).map(drop)
    }

    // The status bar of a screenshot

    /// Shows a fixed time, a full battery, and full signal while `capture` runs.
    pub(super) fn with_demo_status_bar<T>(&mut self, call: &Call, capture: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        const ALLOWED: &str = "sysui_demo_allowed";
        let before = self.device.ask(&["settings", "get", "global", ALLOWED], call)?;
        let shows: [&[&str]; 4] = [
            &["clock", "-e", "hhmm", "0941"],
            &["battery", "-e", "level", "100", "-e", "plugged", "false"],
            &["network", "-e", "wifi", "show", "-e", "level", "4", "-e", "fully", "true"],
            &["notifications", "-e", "visible", "false"],
        ];
        let allowed = self.put_setting("global", ALLOWED, Some("1"), call);
        let shown = allowed.and_then(|()| shows.iter().try_for_each(|show| self.demo(show, call)));
        let captured = shown.and_then(|()| {
            self.changed_at = Instant::now();
            self.wait_still(&SettleParams { quiet_ms: 100, timeout_ms: 1000 }, call)?;
            capture(self)
        });
        // The device gets its own status bar back even when the call gave up, and the setting even when the exit hangs.
        let left = self.demo(&["exit"], &call.cleanup(TAKES_EFFECT));
        let restored = self.put_setting("global", ALLOWED, Some(before.as_str()).filter(|before| *before != "null"), &call.cleanup(TAKES_EFFECT));
        let captured = captured?;
        left.and(restored).map(|()| captured)
    }

    fn demo(&mut self, command: &[&str], call: &Call) -> Outcome<()> {
        let broadcast = ["activity", "broadcast", "-a", "com.android.systemui.demo", "-e", "command"];
        let command: Vec<&str> = broadcast.iter().chain(command).copied().collect();
        self.device.cmd(&command, call).map(drop)
    }
}

fn did_not_follow(what: &str, call: &Call) -> DriverFailure {
    DriverFailure::engine(format!("{}: Android accepted the change, but {what} did not follow", call.label()))
}

fn silent(device: &Device, arguments: &[&str], call: &Call) -> Outcome<()> {
    let answer = device.cmd(arguments, call)?;
    if is_complaint(&answer) { Err(said(call, "Android refused", &answer)) } else { Ok(()) }
}

/// What reports a place instead of a phone's own sensors. Each part is noted before it is set up, so that one that failed, or
/// whose answer was lost, is taken back as well.
#[derive(Default)]
pub struct StandIn {
    /// What the shell could do before it was let stand in for a provider.
    allowed: Option<String>,
    providers: Vec<&'static str>,
    reporter: Option<Reporter>,
}

impl StandIn {
    /// What is still to be taken back.
    #[cfg(test)]
    pub fn left(&self) -> (bool, &[&'static str]) {
        (self.allowed.is_some(), &self.providers)
    }

    fn report(&mut self, device: &Device, place: &str, call: &Call) -> Outcome<()> {
        if self.allowed.is_none() {
            self.allowed = Some(mock_location_mode(&device.ask(&["appops", "get", "com.android.shell", "android:mock_location"], call)?));
        }
        silent(device, &["appops", "set", "com.android.shell", "android:mock_location", "allow"], call)?;
        for provider in PROVIDERS {
            if self.reporter.is_none() {
                if !self.providers.contains(&provider) {
                    self.providers.push(provider);
                }
                silent(device, &["location", "providers", "add-test-provider", provider], call)?;
                silent(device, &["location", "providers", "set-test-provider-enabled", provider, "true"], call)?;
            }
        }
        self.stop_reporter(device, call)?;
        for provider in PROVIDERS {
            silent(device, &["location", "providers", "set-test-provider-location", provider, "--location", place], call)?;
        }
        self.reporter = Some(Reporter::start(device, place, call)?);
        Ok(())
    }

    fn stop_reporter(&mut self, device: &Device, call: &Call) -> Outcome<()> {
        if let Some(reporter) = &self.reporter {
            reporter.end(device, call)?;
            self.reporter = None;
        }
        Ok(())
    }

    /// Takes back every part it can, and keeps the others for the next time.
    fn end(&mut self, device: &Device, call: &Call) -> Outcome<()> {
        let mut ended = self.stop_reporter(device, call);
        let mut take_back = |command: &[&str]| {
            let taken = silent(device, command, call);
            let left = taken.is_err();
            ended = std::mem::replace(&mut ended, Ok(())).and(taken);
            left
        };
        self.providers.retain(|provider| take_back(&["location", "providers", "remove-test-provider", provider]));
        self.allowed.take_if(|before| !take_back(&["appops", "set", "com.android.shell", "android:mock_location", before]));
        ended
    }
}

/// The mode `appops get` answers for the shell itself, next to one its uid may have. Android has none for an app nobody set
/// one for, which is the default.
fn mock_location_mode(answer: &str) -> String {
    let mode = answer.lines().find_map(|line| line.trim().strip_prefix("MOCK_LOCATION:")).unwrap_or_default();
    let mode: String = mode.trim_start().chars().take_while(char::is_ascii_alphabetic).collect();
    if mode.is_empty() { "default".into() } else { mode }
}

/// Reports a phone's place once a second, as its GPS does. An app that asks where it is waits for a report newer than its
/// question.
struct Reporter {
    pid: String,
    /// The loop ends when this closes, however this process ends.
    _reporter: Shell,
}

impl Reporter {
    fn start(device: &Device, place: &str, call: &Call) -> Outcome<Self> {
        let report =
            format!("for provider in {}; do cmd location providers set-test-provider-location $provider --location {place}; done", PROVIDERS.join(" "));
        let mut reporter = device.start(&format!("echo e2e-pid=$$; while echo; do {report}; sleep 1; done"), call)?;
        Ok(Self { pid: reporter.line_after("e2e-pid=", call)?, _reporter: reporter })
    }

    fn end(&self, device: &Device, call: &Call) -> Outcome<()> {
        device.shell(&format!("kill {}", self.pid), call).map(drop)
    }
}

const LAUNCHER: &str = "android.intent.category.LAUNCHER";
const LEANBACK: &str = "android.intent.category.LEANBACK_LAUNCHER";

fn installed_info(app: super::protocol::App) -> InstalledAppInfo {
    InstalledAppInfo { bundle_id: app.package, name: app.label, version: app.version, system: app.system }
}

/// The permissions of a user that `dumpsys package` lists as never to be asked for again.
fn denied_for_good<'a>(dump: &'a str, user: &str) -> impl Iterator<Item = &'a str> {
    let heading = format!("User {user}:");
    let mut is_theirs = false;
    dump.lines().map(str::trim).filter_map(move |line| {
        if line.starts_with("User ") {
            is_theirs = line.starts_with(&heading);
        }
        let (permission, state) = line.split_once(": granted=")?;
        (is_theirs && state.contains("USER_FIXED")).then_some(permission)
    })
}

/// A system service's command says what went wrong in words alone.
fn is_complaint(answer: &str) -> bool {
    let answer = answer.trim_start();
    [
        "Error",
        "error",
        "Exception",
        "java.",
        "Failure",
        "Failed",
        "Unknown command",
        "Security exception",
        "Bad argument",
        "Invalid",
        "cmd: Can't find service",
        "Operation not allowed",
    ]
    .iter()
    .any(|start| answer.starts_with(start))
        || answer.contains("Exception occurred while executing")
}

/// The package `start-activity` opened, when it names one, or why it opened none.
fn started_package(answer: &str) -> Result<Option<&str>, String> {
    let lines = || answer.lines().map(str::trim);
    // These repeat the names of the app, which may have any word in them.
    let has_names = |line: &str| line.starts_with("Starting:") || line.starts_with("Activity:");
    if let Some(at) = lines().position(|line| line.starts_with("Error") || (line.contains("Exception") && !has_names(line))) {
        // A command's own usage follows some errors.
        return Err(lines().skip(at).take(2).collect::<Vec<_>>().join(" "));
    }
    let activity = lines().find_map(|line| line.strip_prefix("Activity:"));
    Ok(activity.and_then(|activity| activity.trim().split('/').next()).filter(|package| !package.is_empty()))
}

/// The id of a named posture, out of `device_state print-states`.
fn device_state(states: &str, name: &str) -> Option<String> {
    states
        .lines()
        .find(|line| line.contains(&format!("name='{name}'")))
        .and_then(|line| line.split_once("identifier="))
        .map(|(_, id)| id.chars().take_while(char::is_ascii_digit).collect())
}

#[cfg(test)]
mod tests;
