//! What a simulator needs from this Mac, checked one part at a time.

use super::ax::Accessibility;
use super::device::{Device, Simulators};
use super::hid::is_suspect;
use super::objc::*;
use super::screen::Screen;
use super::tree;
use crate::call::Call;
use crate::ios_xctest::developer_dir;
use crate::types::*;
use objc2::sel;
use std::path::Path;
use std::time::{Duration, Instant};

fn check(name: &str, status: DoctorStatus, detail: impl Into<String>) -> DoctorCheck {
    DoctorCheck { name: name.into(), status, detail: detail.into(), hint: None, on_device: false }
}

fn from_failure(name: &str, failure: DriverFailure) -> DoctorCheck {
    DoctorCheck { hint: failure.hint, ..check(name, DoctorStatus::Fail, failure.message) }
}

fn plist_text(path: &Path, key: &str) -> Option<String> {
    guarded(|| entry_text(as_dict(&*read_plist(path)?)?, key))
}

pub fn run(device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let mut checks = vec![xcode()];
    let simulators = match Simulators::connect() {
        Ok(simulators) => simulators,
        Err(failure) => {
            checks.push(from_failure("CoreSimulator", failure));
            return Ok(checks);
        }
    };
    checks.push(core_simulator());
    match simulators.devices() {
        Ok(devices) if devices.is_empty() => checks.push(DoctorCheck {
            hint: Some("add one in Xcode > Window > Devices and Simulators, or run `xcodebuild -downloadPlatform iOS`".into()),
            ..check("Simulators", DoctorStatus::Warn, "no simulator with an installed runtime")
        }),
        Ok(devices) => {
            let booted = devices.iter().filter(|device| device.is_booted()).count();
            checks.push(check("Simulators", DoctorStatus::Pass, format!("{} available, {booted} booted", devices.len())));
        }
        Err(failure) => checks.push(from_failure("Simulators", failure)),
    }
    if let Some(id) = device_id {
        let mut found = Vec::new();
        match simulators.find(id) {
            Ok(device) => device_checks(&device, call, &mut found)?,
            Err(failure) => found.push(from_failure("Device", failure)),
        }
        checks.extend(found.into_iter().map(DoctorCheck::on_device));
    }
    Ok(checks)
}

fn xcode() -> DoctorCheck {
    let directory = developer_dir();
    let version = plist_text(&directory.join("../version.plist"), "CFBundleShortVersionString");
    match version {
        Some(version) => check("Xcode", DoctorStatus::Pass, format!("{version} at {}", directory.display())),
        None => DoctorCheck {
            hint: Some("install Xcode, and select it with `sudo xcode-select -s /Applications/Xcode.app`".into()),
            ..check("Xcode", DoctorStatus::Fail, format!("no Xcode at {}", directory.display()))
        },
    }
}

fn core_simulator() -> DoctorCheck {
    const INFO: &str = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Resources/Info.plist";
    let version = plist_text(Path::new(INFO), "CFBundleVersion").unwrap_or_else(|| "an unknown version".into());
    // Private methods come and go with Xcode, and each is needed for what it is named after.
    let needed = [
        ("starting apps", sel!(launchApplicationWithID:options:pid:error:)),
        ("reading the screen's elements", sel!(sendAccessibilityRequestAsync:completionQueue:completionHandler:)),
        ("finding input and the screen", sel!(io)),
        ("permissions", sel!(setPrivacyAccessForService:bundleID:granted:error:)),
        ("typing", sel!(setHardwareKeyboardEnabled:keyboardType:error:)),
        ("biometrics and the lock", sel!(darwinNotificationSetState:name:error:)),
        ("the locale", sel!(spawnWithPath:options:terminationQueue:terminationHandler:pid:error:)),
    ];
    let missing: Vec<&str> = match class(c"SimDevice") {
        Ok(device) => needed.iter().filter(|(_, selector)| device.instance_method(*selector).is_none()).map(|(what, _)| *what).collect(),
        Err(failure) => return from_failure("CoreSimulator", failure),
    };
    if missing.is_empty() {
        check("CoreSimulator", DoctorStatus::Pass, version)
    } else {
        DoctorCheck {
            hint: Some("use an Xcode version this driver supports, or report it".into()),
            ..check("CoreSimulator", DoctorStatus::Fail, format!("{version} has no method for {}", missing.join(", ")))
        }
    }
}

fn device_checks(device: &Device, call: &Call, checks: &mut Vec<DoctorCheck>) -> Outcome<()> {
    let name = format!("{}, {}", device.name(), device.runtime_name());
    if !device.is_booted() {
        checks.push(DoctorCheck {
            hint: Some(format!("boot it with `xcrun simctl boot {}`", device.udid())),
            ..check("Device", DoctorStatus::Warn, format!("{name}, is not booted"))
        });
        return Ok(());
    }
    checks.push(check("Device", DoctorStatus::Pass, name));
    let mut add = |name: &str, result: Outcome<String>| -> Outcome<()> {
        call.check()?;
        checks.push(result.map_or_else(|failure| from_failure(name, failure), |detail| check(name, DoctorStatus::Pass, detail)));
        Ok(())
    };
    let step = || call.capped(Duration::from_secs(10));
    let timed = |started: Instant| format!("in {:.0} ms", started.elapsed().as_secs_f64() * 1000.0);
    add("Accessibility", {
        let started = Instant::now();
        let call = step();
        Accessibility::connect(device).and_then(|mut accessibility| {
            let app = accessibility.front(&call)?;
            let elements = accessibility.elements(&app, &call)?.ok_or_else(|| DriverFailure::engine("the app in front did not answer"))?;
            let root = elements.list.first().map_or("nothing", |root| tree::name(root.kind));
            Ok(format!("read {} elements under {root} {}", elements.list.len(), timed(started)))
        })
    })?;
    add("Screen", {
        let started = Instant::now();
        Screen::connect(device, &step()).and_then(|screen| screen.frame()).map(|frame| format!("{}x{} {}", frame.width, frame.height, timed(started)))
    })?;
    checks.push(match is_suspect(device, &step()) {
        // Only a session tests it, since that shows on the screen.
        Ok(true) => DoctorCheck { status: DoctorStatus::Warn, ..from_failure("Input", super::hid::taken_over(device)) },
        Ok(false) => check("Input", DoctorStatus::Pass, "ready"),
        Err(failure) => from_failure("Input", failure),
    });
    Ok(())
}
