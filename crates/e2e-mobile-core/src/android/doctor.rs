//! What a machine, and one device, need before a session can open.

use super::adb::{Listed, Server, adb_binary, sdk_tool};
use super::emulator;
use crate::call::Call;
use crate::types::{DoctorCheck, DoctorStatus, Outcome};
use std::ffi::OsStr;
use std::path::Path;
use std::time::Duration;

/// The oldest Android the server runs on: 9.
const OLDEST_SDK: u32 = 28;

const DEVICE: Duration = Duration::from_secs(10);

pub(super) fn check(name: &str, status: DoctorStatus, detail: impl Into<String>, hint: Option<&str>) -> DoctorCheck {
    DoctorCheck { name: name.into(), status, detail: detail.into(), hint: hint.map(str::to_owned), on_device: false }
}

fn is_found(tool: &OsStr) -> bool {
    if Path::new(tool).is_absolute() {
        return true;
    }
    std::env::var_os("PATH").is_some_and(|path| std::env::split_paths(&path).any(|directory| directory.join(tool).is_file()))
}

/// The devices a session could open on. With none of them, and none to boot, no test can run.
fn pool(devices: &[Listed], can_boot: bool) -> DoctorCheck {
    use DoctorStatus::*;
    let ready = devices.iter().filter(|device| device.is_ready()).count();
    match (ready, devices.len()) {
        (0, 0) => check(
            "android devices",
            if can_boot { Warn } else { Fail },
            "none is connected",
            Some("boot an emulator, or connect a phone with USB debugging on"),
        ),
        (ready, all) if ready < all => {
            let refused: Vec<String> =
                devices.iter().filter(|device| !device.is_ready()).map(|device| format!("{} is {}", device.serial, device.state)).collect();
            check(
                "android devices",
                Warn,
                format!("{ready} of {all} are ready: {}", refused.join(", ")),
                Some("unlock the phone and accept its debugging prompt, or reconnect it"),
            )
        }
        (ready, _) => check("android devices", Pass, format!("ready: {ready}"), None),
    }
}

pub fn examine(server: &Server, serial: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    use DoctorStatus::*;
    let mut checks = Vec::new();
    let adb = adb_binary();
    checks.push(if is_found(&adb) {
        check("android sdk", Pass, format!("adb is {}", adb.to_string_lossy()), None)
    } else {
        check(
            "android sdk",
            Warn,
            "adb is not installed, so a missing ADB server cannot be started",
            Some("install Android's platform-tools and set ANDROID_HOME"),
        )
    });
    let avds = emulator::avds();
    let emulator = sdk_tool("emulator", "emulator");
    let has_emulator = is_found(&emulator);
    checks.push(match (has_emulator, avds.len()) {
        (true, 0) => check("android emulator", Warn, "no virtual device is set up", Some("create one in Android Studio's device manager, or connect a phone")),
        (true, count) => check("android emulator", Pass, format!("virtual devices: {count}"), None),
        (false, _) => check("android emulator", Warn, "the emulator is not installed, so only connected devices can be used", None),
    });
    match server.version(call) {
        Ok(version) => {
            let version = u32::from_str_radix(&version, 16).map_or(version, |version| version.to_string());
            checks.push(check("adb server", Pass, format!("version {version} answers at {}", server.address()), None));
        }
        Err(failure) => {
            call.check()?;
            checks.push(check("adb server", Fail, failure.message, failure.hint.as_deref()));
            return Ok(checks);
        }
    }
    let devices = super::android_devices(server, call)?;
    let Some(serial) = serial else {
        checks.push(pool(&devices, has_emulator && server.is_local() && !avds.is_empty()));
        return Ok(checks);
    };
    let found = match devices.iter().find(|device| device.serial == serial) {
        None if avds.iter().any(|avd| avd.name == serial) => {
            check("android device", Pass, format!("{serial} is a virtual device that is not running"), Some("boot it first"))
        }
        None => check("android device", Fail, format!("{serial} is not connected"), Some("list the connected devices with `adb devices`")),
        Some(device) if !device.is_ready() => {
            check("android device", Fail, format!("{serial} is {}", device.state), Some("unlock the device and accept its debugging prompt, or reconnect it"))
        }
        Some(_) => {
            let limited = call.capped(DEVICE);
            let read = server.device(serial, &limited).and_then(|device| device.shell("getprop ro.build.version.sdk; getprop sys.boot_completed", &limited));
            match read.map(|output| output.text()) {
                Err(failure) => {
                    call.check()?;
                    check("android device", Fail, failure.message, failure.hint.as_deref())
                }
                Ok(answer) => {
                    let mut lines = answer.lines();
                    let sdk = lines.next().and_then(|sdk| sdk.trim().parse::<u32>().ok()).unwrap_or_default();
                    if sdk < OLDEST_SDK {
                        check("android device", Fail, format!("{serial} runs API {sdk}"), Some("use Android 9 (API 28) or later"))
                    } else if lines.next().map(str::trim) != Some("1") {
                        check("android device", Fail, format!("{serial} is still booting"), Some("wait for it to reach the home screen"))
                    } else {
                        check("android device", Pass, format!("{serial} is ready and runs API {sdk}"), None)
                    }
                }
            }
        }
    };
    checks.push(found.on_device());
    Ok(checks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_device_is_a_failure_unless_one_can_be_booted() {
        let phone = |state: &str| Listed { serial: "R58M123".into(), state: state.into(), model: None };
        assert_eq!([pool(&[], false).status, pool(&[], true).status], [DoctorStatus::Fail, DoctorStatus::Warn]);
        assert_eq!([pool(&[phone("device")], false).status, pool(&[phone("offline")], false).status], [DoctorStatus::Pass, DoctorStatus::Warn]);
    }
}
