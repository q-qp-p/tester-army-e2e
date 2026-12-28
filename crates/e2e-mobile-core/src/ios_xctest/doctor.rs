//! What this Mac, and the phone when one is named, lack for a session.

use super::devicectl::{self, Phone};
use super::signing::{Keys, Profile, Signing, ThisMac};
use super::tool;
use crate::call::Call;
use crate::types::*;
use std::time::SystemTime;

const RENEW_DAYS: u64 = 14;

fn check_of(name: &str, status: DoctorStatus, detail: impl Into<String>, hint: Option<&str>) -> DoctorCheck {
    DoctorCheck { name: name.into(), status, detail: detail.into(), hint: hint.map(Into::into), on_device: false }
}

fn problem(name: &str, failure: DriverFailure) -> DoctorCheck {
    DoctorCheck { name: name.into(), status: DoctorStatus::Fail, detail: failure.message, hint: failure.hint, on_device: false }
}

pub fn check(device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let mut checks = Vec::new();
    match tool::xcode_version() {
        Ok((version, build)) => checks.push(check_of("Xcode", DoctorStatus::Pass, format!("Xcode {version} ({build})"), None)),
        // Nothing below can be asked without it.
        Err(failure) => return Ok(vec![problem("Xcode", failure)]),
    }
    match devicectl::list(call) {
        Ok(phones) => {
            checks.push(check_of(
                "devicectl",
                DoctorStatus::Pass,
                format!("{} of {} known devices can be reached", phones.iter().filter(|phone| phone.reachable()).count(), phones.len()),
                None,
            ));
            checks.push(DoctorCheck { on_device: device_id.is_some(), ..signing(device_id, &ThisMac(call)) });
            // It tells of a keychain that was not read in time as of one with no team in it.
            call.check()?;
            match device_id {
                Some(udid) => match phones.iter().find(|phone| phone.udid.eq_ignore_ascii_case(udid)) {
                    Some(phone) => checks.extend(state_of(phone, call)?.into_iter().map(DoctorCheck::on_device)),
                    None => checks.push(
                        check_of(
                            "device",
                            DoctorStatus::Fail,
                            format!("this Mac knows no iPhone or iPad {udid}"),
                            Some("connect it with a cable and trust this Mac"),
                        )
                        .on_device(),
                    ),
                },
                None => checks.extend(phones.iter().filter(|phone| phone.reachable()).filter_map(Phone::obstacle).map(|failure| warning("device", failure))),
            }
        }
        Err(failure) => {
            call.check()?;
            checks.push(if device_id.is_some() { problem("devicectl", failure) } else { warning("devicectl", failure) });
        }
    }
    Ok(checks)
}

/// A phone that nobody asked about does not fail the machine.
fn warning(name: &str, failure: DriverFailure) -> DoctorCheck {
    DoctorCheck { status: DoctorStatus::Warn, ..problem(name, failure) }
}

fn state_of(phone: &Phone, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let name = format!("{} ({}, iOS {})", phone.name, phone.model, phone.os_version.as_deref().unwrap_or("unknown"));
    if let Some(obstacle) = phone.obstacle() {
        return Ok(vec![problem("device", obstacle)]);
    }
    let mut checks = vec![check_of("device", DoctorStatus::Pass, format!("{name} is paired and in Developer Mode"), None)];
    if phone.developer_services == Some(false) {
        checks.push(check_of(
            "developer disk image",
            DoctorStatus::Warn,
            "its services do not run yet; the first session starts them",
            Some("if that fails, open Xcode's Devices window with the device connected, or update Xcode"),
        ));
    }
    match devicectl::is_locked(&phone.udid, call) {
        Ok(true) => checks.push(check_of("lock", DoctorStatus::Fail, "the device is locked", Some("unlock it, and turn Auto-Lock off"))),
        Ok(false) => checks.push(check_of("lock", DoctorStatus::Pass, "the device is unlocked", None)),
        Err(failure) => {
            call.check()?;
            checks.push(warning("lock", failure));
        }
    }
    Ok(checks)
}

/// Which team signs the runner, and for how long its profile does.
fn signing(udid: Option<&str>, keys: &impl Keys) -> DoctorCheck {
    const NAME: &str = "signing";
    const RENEW: &str = "renew it in Xcode, or set E2E_IOS_ALLOW_PROVISIONING_UPDATES=1 to let Xcode do so";
    let signing = match Signing::resolve(udid, keys) {
        Ok(signing) => signing,
        Err(failure) if udid.is_some() => return problem(NAME, failure),
        Err(failure) => return warning(NAME, failure),
    };
    // Only a session on a phone needs a profile, and Xcode may be allowed to create it.
    let missing = if udid.is_some() && !signing.update_profiles { DoctorStatus::Fail } else { DoctorStatus::Warn };
    let profiles = keys.profiles();
    let usable = |profile: &&Profile| profile.team == signing.team && profile.covers_app(&signing.runner_id()) && profile.signs_tests_on(udid);
    let Some(best) = profiles.iter().filter(usable).max_by_key(|profile| profile.expires) else {
        let device = if udid.is_some() { " that includes this device" } else { "" };
        return check_of(
            NAME,
            missing,
            format!("the team {} signs, and this Mac has no profile of it for {}{device}", signing.team, signing.runner_id()),
            Some(
                "set E2E_IOS_ALLOW_PROVISIONING_UPDATES=1 to let Xcode create one, E2E_IOS_BUNDLE_PREFIX to an app id that a profile covers, or E2E_IOS_TEAM_ID to another team",
            ),
        );
    };
    let days = best.expires.duration_since(SystemTime::now()).map_or(0, |left| left.as_secs() / 86_400);
    let profile = format!("\"{}\" of the team {} ({})", best.name, best.team, best.team_name);
    if best.has_expired() {
        return check_of(NAME, missing, format!("{profile} has expired"), Some(RENEW));
    }
    let (status, hint) = if days < RENEW_DAYS { (DoctorStatus::Warn, Some(RENEW)) } else { (DoctorStatus::Pass, None) };
    check_of(NAME, status, format!("{profile} is good for {days} more days"), hint)
}
