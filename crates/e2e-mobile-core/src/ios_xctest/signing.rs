//! What signs the runner for a phone, and what Xcode's many refusals mean.
//!
//! A session names no team: the certificates in the keychain and Xcode's own profiles say which one can sign for the phone, and
//! the environment can choose another. Nothing here changes an Apple account. Xcode does so only when provisioning updates are
//! allowed.

use super::tool;
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use plist::Value;
use std::path::Path;
use std::process::Command;
use std::time::SystemTime;

const TEAM: &str = "E2E_IOS_TEAM_ID";
const BUNDLE_PREFIX: &str = "E2E_IOS_BUNDLE_PREFIX";
const UPDATE_PROFILES: &str = "E2E_IOS_ALLOW_PROVISIONING_UPDATES";

/// How a runner for a phone is signed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Signing {
    pub team: String,
    /// The start of the runner's bundle ids. One team alone can own an id, so each team needs its own.
    pub bundle_prefix: String,
    pub update_profiles: bool,
}

impl Signing {
    pub fn new(team: &str, bundle_prefix: Option<&str>, update_profiles: bool) -> Outcome<Self> {
        if team.len() != 10 || !team.chars().all(|char| char.is_ascii_uppercase() || char.is_ascii_digit()) {
            return Err(DriverFailure::invalid_config(format!("\"{team}\" is not an Apple team id, which is 10 capital letters and digits"))
                .with_hint(format!("set {TEAM} to the one under Membership details at developer.apple.com/account")));
        }
        let bundle_prefix = match bundle_prefix {
            Some(prefix) => valid_prefix(prefix)?.to_owned(),
            None => default_prefix(team),
        };
        Ok(Self { team: team.into(), bundle_prefix, update_profiles })
    }

    /// Takes what the environment says, and else the team that can sign for the phone.
    pub fn resolve(udid: Option<&str>, keys: &impl Keys) -> Outcome<Self> {
        let set = |name: &str| keys.variable(name).filter(|value| !value.is_empty());
        let prefix = set(BUNDLE_PREFIX);
        let update_profiles = match set(UPDATE_PROFILES).as_deref() {
            None | Some("0" | "false") => false,
            Some("1" | "true") => true,
            Some(other) => return Err(DriverFailure::invalid_config(format!("{UPDATE_PROFILES} is 1 or true, and not \"{other}\""))),
        };
        let team = match set(TEAM) {
            Some(team) => team,
            None => detect(&keys.identities()?, || keys.profiles(), prefix.as_deref(), udid)?,
        };
        Self::new(&team, prefix.as_deref(), update_profiles)
    }

    /// The bundle id of the runner on the phone.
    pub fn runner_id(&self) -> String {
        runner_id(&self.bundle_prefix)
    }
}

pub fn runner_id(bundle_prefix: &str) -> String {
    format!("{bundle_prefix}.runner.xctrunner")
}

fn default_prefix(team: &str) -> String {
    format!("dev.e2e.{}", team.to_lowercase())
}

/// Where the signing comes from.
pub trait Keys {
    fn variable(&self, name: &str) -> Option<String>;
    fn identities(&self) -> Outcome<Vec<Identity>>;
    fn profiles(&self) -> Vec<Profile>;
}

pub struct ThisMac<'a>(pub &'a Call);

impl Keys for ThisMac<'_> {
    fn variable(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }

    fn identities(&self) -> Outcome<Vec<Identity>> {
        let security = |arguments: &[&str]| {
            let output = tool::run(Command::new("/usr/bin/security").args(arguments), self.0)?;
            if output.ok {
                return Ok(output.text());
            }
            Err(DriverFailure::engine(format!("{}: the keychain could not be read: {}", self.0.label(), output.complaint()))
                .with_hint(format!("unlock it, or set {TEAM} to the id of your Apple team")))
        };
        let valid = security(&["find-identity", "-v", "-p", "codesigning"])?;
        // There may be no certificate at all, which `find-certificate` takes for a failure.
        if developer_hashes(&valid).is_empty() {
            return Ok(Vec::new());
        }
        Ok(identities_in(&valid, &security(&["find-certificate", "-a", "-Z", "-p"])?))
    }

    /// The ones Xcode keeps on this machine.
    fn profiles(&self) -> Vec<Profile> {
        let home = std::env::home_dir().unwrap_or_default();
        ["Library/Developer/Xcode/UserData/Provisioning Profiles", "Library/MobileDevice/Provisioning Profiles"]
            .iter()
            .filter_map(|dir| std::fs::read_dir(home.join(dir)).ok())
            .flat_map(|entries| entries.flatten())
            .filter(|entry| entry.path().extension().is_some_and(|extension| extension == "mobileprovision"))
            .filter_map(|entry| Profile::read(&entry.path()))
            .collect()
    }
}

/// A development certificate whose private key is in the keychain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub team: String,
    /// When Apple issued it, as `YYYYMMDDHHMMSSZ`.
    issued: String,
}

/// The SHA-1 hashes of the identities that sign for development, out of `find-identity -v`, which lists no expired one. The id
/// in their name is the developer's own, and not the team's.
fn developer_hashes(valid: &str) -> Vec<&str> {
    let hash = |line: &'_ str| -> Option<(usize, usize)> {
        let (before, name) = line.split_once(" \"")?;
        let hash = before.split_whitespace().next_back()?;
        let signs = ["Apple Development:", "iPhone Developer:"].iter().any(|start| name.starts_with(start));
        (signs && hash.len() == 40).then(|| (before.len() - hash.len(), before.len()))
    };
    valid.lines().filter_map(|line| hash(line).map(|(start, end)| &line[start..end])).collect()
}

/// `certificates` is what `find-certificate -a -Z -p` prints: the hashes of each certificate, and then the certificate.
fn identities_in(valid: &str, certificates: &str) -> Vec<Identity> {
    let hashes = developer_hashes(valid);
    let mut found: Vec<Identity> = Vec::new();
    for certificate in certificates.split("SHA-1 hash: ").skip(1) {
        let is_valid = certificate.lines().next().is_some_and(|hash| hashes.iter().any(|valid| valid.eq_ignore_ascii_case(hash.trim())));
        let encoded = certificate.split_once("-----BEGIN CERTIFICATE-----").and_then(|(_, rest)| rest.split_once("-----END CERTIFICATE-----"));
        let Some((encoded, _)) = encoded.filter(|_| is_valid) else { continue };
        let encoded: String = encoded.split_whitespace().collect();
        let identity = plist::Data::from_xml_format(&encoded).ok().and_then(|der| Identity::parse(&Vec::from(der)));
        found.extend(identity.filter(|identity| !found.contains(identity)));
    }
    found
}

/// The values one after another in DER, each with its tag.
fn der(mut bytes: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    std::iter::from_fn(move || {
        let (tag, rest) = bytes.split_first()?;
        let (length, rest) = rest.split_first()?;
        let (length, rest) = match length {
            0..0x80 => (usize::from(*length), rest),
            _ => {
                let (digits, rest) = rest.split_at_checked(usize::from(length & 0x7f)).filter(|(digits, _)| digits.len() <= 4)?;
                (digits.iter().fold(0, |length, digit| length << 8 | usize::from(*digit)), rest)
            }
        };
        let (content, rest) = rest.split_at_checked(length)?;
        bytes = rest;
        Some((*tag, content))
    })
}

impl Identity {
    /// Reads an X.509 certificate, in which Apple puts the team as the subject's organizational unit.
    fn parse(certificate: &[u8]) -> Option<Self> {
        const VERSION: u8 = 0xA0;
        const UTC_TIME: u8 = 0x17;
        const ORGANIZATIONAL_UNIT: &[u8] = &[0x55, 0x04, 0x0B];
        let signed = der(der(certificate).next()?.1).next()?.1;
        // The serial number, the algorithm, and the issuer come first.
        let mut fields = der(signed).filter(|(tag, _)| *tag != VERSION).map(|(_, content)| content).skip(3);
        let (validity, subject) = (fields.next()?, fields.next()?);
        let (tag, issued) = der(validity).next()?;
        let issued = std::str::from_utf8(issued).ok()?;
        let century = if tag != UTC_TIME {
            ""
        } else if issued >= "5" {
            "19"
        } else {
            "20"
        };
        let team = der(subject).flat_map(|(_, set)| der(set)).find_map(|(_, attribute)| {
            let mut attribute = der(attribute).map(|(_, content)| content);
            (attribute.next()? == ORGANIZATIONAL_UNIT).then(|| attribute.next())?
        });
        Some(Self { team: std::str::from_utf8(team?).ok()?.to_owned(), issued: format!("{century}{issued}") })
    }
}

/// The team whose profiles fit the phone best, and among equals the one with the newest certificate.
fn detect(identities: &[Identity], profiles: impl FnOnce() -> Vec<Profile>, prefix: Option<&str>, udid: Option<&str>) -> Outcome<String> {
    let Some(first) = identities.first() else { return Err(no_identity(&profiles())) };
    if identities.iter().all(|identity| identity.team == first.team) {
        return Ok(first.team.clone());
    }
    let profiles = profiles();
    let fit = |team: &str| {
        let runner = runner_id(&prefix.map_or_else(|| default_prefix(team), str::to_owned));
        let live = profiles.iter().filter(|profile| profile.team == team && !profile.has_expired());
        live.filter(|profile| profile.signs_tests_on(udid)).map(|profile| (profile.devices.is_some(), profile.covers_app(&runner))).max()
    };
    let best = identities.iter().max_by_key(|identity| (fit(&identity.team), &identity.issued, &identity.team));
    Ok(best.unwrap_or(first).team.clone())
}

/// The prefix becomes a build setting and part of a bundle id, so nothing else may be in it.
fn valid_prefix(prefix: &str) -> Outcome<&str> {
    let part = |part: &str| !part.is_empty() && part.chars().all(|char| char.is_ascii_alphanumeric() || char == '-');
    if prefix.contains('.') && prefix.len() <= 120 && prefix.split('.').all(part) {
        return Ok(prefix);
    }
    Err(DriverFailure::invalid_config(format!("\"{prefix}\" is not the start of a bundle id"))
        .with_hint(format!("set {BUNDLE_PREFIX} to one such as com.example.e2e")))
}

#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub name: String,
    pub team: String,
    pub team_name: String,
    /// The app ids it covers, without the team: `dev.e2e.*`, or `*`.
    app_id: String,
    pub expires: SystemTime,
    /// The phones it covers; `None` for every phone. One for the App Store covers none.
    devices: Option<Vec<String>>,
    /// Whether a debugger may attach, as only a development profile allows. An ad hoc one lists phones too, and signs no test.
    develops: bool,
}

impl Profile {
    /// Reads the property list inside the profile's signature.
    fn parse(bytes: &[u8]) -> Option<Self> {
        let find = |needle: &[u8]| bytes.windows(needle.len()).position(|window| window == needle);
        let (start, end) = (find(b"<?xml")?, find(b"</plist>")? + b"</plist>".len());
        let plist = Value::from_reader_xml(bytes.get(start..end)?).ok()?.into_dictionary()?;
        let text = |key: &str| plist.get(key).and_then(Value::as_string).map(str::to_owned);
        let texts = |value: &Value| value.as_array().map(|all| all.iter().filter_map(|one| Some(one.as_string()?.to_owned())).collect::<Vec<_>>());
        let team = texts(plist.get("TeamIdentifier")?)?.into_iter().next()?;
        let entitlements = plist.get("Entitlements")?.as_dictionary()?;
        let app = entitlements.get("application-identifier")?.as_string()?;
        Some(Self {
            name: text("Name").unwrap_or_default(),
            team_name: text("TeamName").unwrap_or_default(),
            app_id: app.split_once('.')?.1.to_owned(),
            team,
            expires: plist.get("ExpirationDate")?.as_date()?.into(),
            devices: match plist.get("ProvisionsAllDevices").and_then(Value::as_boolean) {
                Some(true) => None,
                _ => Some(plist.get("ProvisionedDevices").and_then(texts).unwrap_or_default()),
            },
            develops: entitlements.get("get-task-allow").and_then(Value::as_boolean) == Some(true),
        })
    }

    pub fn read(path: &Path) -> Option<Self> {
        Self::parse(&std::fs::read(path).ok()?)
    }

    pub fn covers_app(&self, bundle_id: &str) -> bool {
        self.app_id.strip_suffix('*').map_or(self.app_id == bundle_id, |start| bundle_id.starts_with(start))
    }

    /// Whether a test runs with it on the phone, or on any when none is named.
    pub fn signs_tests_on(&self, udid: Option<&str>) -> bool {
        self.develops && udid.is_none_or(|udid| self.covers_device(udid))
    }

    pub fn covers_device(&self, udid: &str) -> bool {
        self.devices.as_ref().is_none_or(|devices| devices.iter().any(|device| device.eq_ignore_ascii_case(udid)))
    }

    pub fn has_expired(&self) -> bool {
        self.expires <= SystemTime::now()
    }
}

/// The refusal of a phone's session on a Mac that cannot sign, with the teams it has profiles of.
fn no_identity(profiles: &[Profile]) -> DriverFailure {
    let mut teams: Vec<String> =
        profiles.iter().filter(|profile| !profile.has_expired()).map(|profile| format!("{} ({})", profile.team, profile.team_name)).collect();
    teams.sort();
    teams.dedup();
    let known = if teams.is_empty() { String::new() } else { format!("; this Mac has profiles of {}", teams.join(", ")) };
    DriverFailure::invalid_config("an iPhone runs only signed code, and this Mac's keychain has no valid Apple Development certificate").with_hint(format!(
        "in Xcode's settings, sign in under Accounts, then create one under Manage Certificates; or set {TEAM} to a team that Xcode can sign for{known}"
    ))
}

/// Says what a refusal of `xcodebuild` or `devicectl` means and what to do about it; `None` when it is not one of these.
pub fn explain(log: &str, signing: &Signing) -> Option<DriverFailure> {
    let log = log.to_lowercase().replace('\u{2019}', "'");
    let says = |any: &[&str]| any.iter().any(|text| log.contains(text));
    let Signing { team, bundle_prefix, update_profiles } = signing;
    let device = |message: &str, hint: &str| Some(DriverFailure::engine(message).with_hint(hint));
    let config = |message: String, hint: &str| Some(DriverFailure::invalid_config(message).with_hint(hint));

    if says(&["errsecinternalcomponent", "user interaction is not allowed"]) {
        return device("the keychain is locked, so the runner cannot be signed", "unlock it: security unlock-keychain ~/Library/Keychains/login.keychain-db");
    }
    if says(&["cannot be registered to your development team", "failed registering bundle identifier", "is not available. please enter a different string"]) {
        return config(format!("another Apple team owns the bundle id {bundle_prefix}.runner"), &format!("set {BUNDLE_PREFIX} to one that your team owns"));
    }
    if says(&["requires a development team"]) {
        return config("the runner has no team to sign it".into(), &format!("set {TEAM}"));
    }
    if says(&["no signing certificate", "no signing identity", "no certificate for team"]) {
        return config(
            format!("this Mac has no development certificate of the team {team}"),
            &format!("create one in Xcode: Settings, Accounts, Manage Certificates, Apple Development; or name another team in {TEAM}"),
        );
    }
    if says(&["doesn't include the currently selected device", "doesn't include the device", "not registered in your account", "device is not registered"]) {
        return config(
            format!("no profile of the team {team} includes this device"),
            &format!("register it at developer.apple.com, set {UPDATE_PROFILES}=1 to let Xcode do so, or name another team in {TEAM}"),
        );
    }
    if says(&["profile has expired", "provisioning profile is expired", "has expired"]) && says(&["profile"]) {
        return config(format!("the team {team}'s profile has expired"), &format!("renew it in Xcode, or set {UPDATE_PROFILES}=1 to let Xcode do so"));
    }
    if says(&["no profiles for", "requires a provisioning profile", "no provisioning profile"]) {
        let hint = if *update_profiles {
            "check that the account in Xcode's settings belongs to the team and may create profiles".to_owned()
        } else {
            format!(
                "set {UPDATE_PROFILES}=1 to let Xcode create one in the Apple account, {BUNDLE_PREFIX} to an app id that a profile covers, or {TEAM} to another team"
            )
        };
        return config(format!("this Mac has no profile of the team {team} for {}", signing.runner_id()), &hint);
    }
    if says(&["no account for team", "no accounts:", "unable to log in with account"]) {
        return config(
            format!("Xcode has no account of the team {team}"),
            &format!("sign in under Xcode's Settings, Accounts, or name another team in {TEAM}"),
        );
    }
    if says(&["not been explicitly trusted", "certificate is not trusted", "untrusted developer"]) {
        return device(
            "the device does not trust the developer who signed the runner",
            "on the device: Settings, General, VPN & Device Management, then trust the developer",
        );
    }
    if says(&["developer mode disabled", "developer mode is disabled", "developer mode is not enabled", "enable developer mode"]) {
        return device("Developer Mode is off on the device", "on the device: Settings, Privacy & Security, Developer Mode, then restart it");
    }
    if says(&["enabling automation mode", "ui automation is not enabled"]) {
        return device("the device did not allow UI automation", "on the device: Settings, Developer, Enable UI Automation, and keep it unlocked");
    }
    if says(&["developer disk image", "ddiservices", "failed to prepare device for development"]) {
        return device("the device has no developer disk image for its iOS version", "open Xcode's Devices window with the device connected, or update Xcode");
    }
    if says(&[
        "device is locked",
        "because the device was not, or could not be, unlocked",
        "unlock iphone",
        "unlock ipad",
        "kamdmobileimagemounterdevicelocked",
    ]) {
        return Some(DriverFailure::new(DriverErrorCode::EngineFailure, "the device is locked").with_hint("unlock it, and turn Auto-Lock off").retryable());
    }
    if says(&["unable to find a destination", "timed out waiting for all destinations", "device is not connected"]) {
        return Some(DriverFailure::engine("the device cannot be reached").with_hint("connect it with a cable, unlock it, and trust this Mac").retryable());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn signing() -> Signing {
        Signing::new("ABCDE12345", None, false).unwrap()
    }

    fn profile(app: &str, expires: &str) -> Vec<u8> {
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Name</key><string>iOS Team Profile</string>
            <key>TeamName</key><string>Example</string><key>TeamIdentifier</key><array><string>ABCDE12345</string></array>
            <key>ExpirationDate</key><date>{expires}</date><key>ProvisionedDevices</key><array><string>00008150-00AB12CD</string></array>
            <key>Entitlements</key><dict><key>application-identifier</key><string>ABCDE12345.{app}</string>
            <key>get-task-allow</key><true/></dict></dict></plist>"#
        );
        [b"0\x82\x30signed\0".as_slice(), plist.as_bytes(), b"\0\xffsignature"].concat()
    }

    #[test]
    fn a_profile_is_read_from_inside_its_signature() {
        let wildcard = Profile::parse(&profile("*", "2099-01-01T00:00:00Z")).unwrap();
        assert_eq!((wildcard.team.as_str(), wildcard.name.as_str()), ("ABCDE12345", "iOS Team Profile"));
        assert!(wildcard.covers_app("dev.e2e.abcde12345.runner.xctrunner") && !wildcard.has_expired());
        assert!(wildcard.covers_device("00008150-00AB12CD") && !wildcard.covers_device("00008150-00FFFFFF"));
        let old = Profile::parse(&profile("com.example.app", "2020-01-01T00:00:00Z")).unwrap();
        assert!(old.has_expired() && old.covers_app("com.example.app") && !old.covers_app("com.example.app.two"));
        assert_eq!(old.expires, SystemTime::UNIX_EPOCH + Duration::from_secs(1_577_836_800));
        assert_eq!(Profile::parse(b"not a profile"), None);
    }

    #[test]
    fn the_team_makes_the_bundle_prefix_and_neither_can_carry_a_build_setting() {
        assert_eq!(signing().bundle_prefix, "dev.e2e.abcde12345");
        assert_eq!(Signing::new("ABCDE12345", Some("com.example.e2e"), false).unwrap().bundle_prefix, "com.example.e2e");
        for (team, prefix) in [("abc", None), ("ABCDE12345", Some("e2e")), ("ABCDE12345", Some("com.example OTHER=1")), ("ABCDE12345", Some("com..x"))] {
            assert_eq!(Signing::new(team, prefix, false).unwrap_err().code, DriverErrorCode::InvalidConfig);
        }
    }

    fn tlv(tag: u8, content: &[&[u8]]) -> Vec<u8> {
        let content = content.concat();
        let length = match content.len() {
            length @ 0..0x80 => vec![length as u8],
            length => vec![0x82, (length >> 8) as u8, length as u8],
        };
        [&[tag], &length[..], &content].concat()
    }

    /// A certificate as Apple issues one, which the keychain lists under a hash.
    fn certificate(hash: char, team: &str, issued: &str) -> String {
        let attribute = |oid: u8, value: &str| tlv(0x31, &[&tlv(0x30, &[&tlv(0x06, &[&[0x55, 0x04, oid]]), &tlv(0x0C, &[value.as_bytes()])])]);
        let name = |unit: &str| tlv(0x30, &[&attribute(0x03, "Apple Development: Ada (USERID1234)"), &attribute(0x0B, unit), &attribute(0x0A, "Example")]);
        let validity = tlv(0x30, &[&tlv(0x17, &[issued.as_bytes()]), &tlv(0x17, &[b"991231235959Z"])]);
        let (version, serial, algorithm) = (tlv(0xA0, &[&tlv(0x02, &[&[2]])]), tlv(0x02, &[&[7; 16]]), tlv(0x30, &[&tlv(0x06, &[&[0x2A; 9]])]));
        let signed = tlv(0x30, &[&version, &serial, &algorithm, &name("G3"), &validity, &name(team), &tlv(0x30, &[&[0; 300]])]);
        let encoded = plist::Data::new(tlv(0x30, &[&signed, &algorithm, &tlv(0x03, &[&[0; 256]])])).to_xml_format();
        let encoded = encoded.as_bytes().chunks(64).map(String::from_utf8_lossy).collect::<Vec<_>>().join("\n");
        let hash = hash.to_string().repeat(40);
        format!("SHA-256 hash: {hash}{hash}\nSHA-1 hash: {hash}\n-----BEGIN CERTIFICATE-----\n{encoded}\n-----END CERTIFICATE-----\n")
    }

    fn valid(names: &[(char, &str)]) -> String {
        let line = |(at, (hash, name)): (usize, &(char, &str))| format!("  {}) {} \"{name}: Ada (USERID1234)\"\n", at + 1, hash.to_string().repeat(40));
        format!("{}     {} valid identities found\n", names.iter().enumerate().map(line).collect::<String>(), names.len())
    }

    #[test]
    fn an_identity_has_the_team_of_its_certificate_and_not_the_id_in_its_name() {
        let certificates = [
            certificate('A', "TEAMAAAAAA", "250102030405Z"),
            certificate('B', "TEAMBBBBBB", "991231000000Z"),
            certificate('C', "TEAMCCCCCC", "250102030405Z"),
            certificate('D', "TEAMDDDDDD", "250102030405Z"),
            // The same one, from a second keychain.
            certificate('A', "TEAMAAAAAA", "250102030405Z"),
        ]
        .concat();
        // One that distributes signs no test, and D is not valid.
        let listed = valid(&[('A', "Apple Development"), ('B', "iPhone Developer"), ('C', "Apple Distribution")]);
        let identity = |team: &str, issued: &str| Identity { team: team.into(), issued: issued.into() };
        assert_eq!(identities_in(&listed, &certificates), [identity("TEAMAAAAAA", "20250102030405Z"), identity("TEAMBBBBBB", "19991231000000Z")]);
        assert_eq!(identities_in(&valid(&[]), &certificates), []);
        assert_eq!(identities_in(&listed, "SHA-1 hash: AAAA\n-----BEGIN CERTIFICATE-----\n!\n-----END CERTIFICATE-----"), []);
        for cut in [&[][..], &[0x30], &[0x30, 0x84, 0xFF, 0xFF, 0xFF, 0xFF], &[0x30, 0x02, 0x30, 0x00]] {
            assert_eq!(Identity::parse(cut), None);
        }
    }

    const PHONE: &str = "00008150-00AB12CD";

    #[derive(Default)]
    struct Fake {
        variables: Vec<(&'static str, &'static str)>,
        /// Each team, and when its certificate was issued.
        identities: Vec<(&'static str, &'static str)>,
        profiles: Vec<Profile>,
    }

    impl Keys for Fake {
        fn variable(&self, name: &str) -> Option<String> {
            self.variables.iter().find(|(known, _)| *known == name).map(|(_, value)| (*value).to_owned())
        }

        fn identities(&self) -> Outcome<Vec<Identity>> {
            Ok(self.identities.iter().map(|(team, issued)| Identity { team: (*team).into(), issued: (*issued).into() }).collect())
        }

        fn profiles(&self) -> Vec<Profile> {
            self.profiles.clone()
        }
    }

    fn profile_of(team: &str, app_id: &str, devices: Option<&[&str]>) -> Profile {
        let devices = devices.map(|devices| devices.iter().map(|device| (*device).to_owned()).collect());
        Profile { team: team.into(), app_id: app_id.into(), devices, ..Profile::parse(&profile("*", "2099-01-01T00:00:00Z")).unwrap() }
    }

    const TWO: [(&str, &str); 2] = [("OLDTEAM000", "20240101000000Z"), ("NEWTEAM000", "20250101000000Z")];

    #[test]
    fn the_team_whose_profile_fits_the_phone_signs() {
        let expired = Profile { expires: SystemTime::UNIX_EPOCH, ..profile_of("OLDTEAM000", "*", Some(&[PHONE])) };
        let other_phone = || profile_of("NEWTEAM000", "*", Some(&["00008150-00FFFFFF"]));
        for (why, profiles, team) in [
            ("the newest certificate decides with no profiles", vec![], "NEWTEAM000"),
            ("a profile lists the phone", vec![other_phone(), profile_of("OLDTEAM000", "com.example.app", Some(&[PHONE]))], "OLDTEAM000"),
            ("a profile covers every phone", vec![other_phone(), profile_of("OLDTEAM000", "*", None)], "OLDTEAM000"),
            ("a listed phone goes first", vec![profile_of("NEWTEAM000", "*", None), profile_of("OLDTEAM000", "*", Some(&[PHONE]))], "OLDTEAM000"),
            (
                "of two that list it, the one that covers the runner",
                vec![profile_of("NEWTEAM000", "com.example.app", Some(&[PHONE])), profile_of("OLDTEAM000", "dev.e2e.oldteam000.*", Some(&[PHONE]))],
                "OLDTEAM000",
            ),
            ("equals", vec![profile_of("NEWTEAM000", "*", Some(&[PHONE])), profile_of("OLDTEAM000", "*", Some(&[PHONE]))], "NEWTEAM000"),
            ("an expired one counts for nothing", vec![expired], "NEWTEAM000"),
            ("so does one for ad hoc builds", vec![Profile { develops: false, ..profile_of("OLDTEAM000", "*", Some(&[PHONE])) }], "NEWTEAM000"),
            ("so does one of a team with no certificate", vec![profile_of("NOCERT0000", "*", Some(&[PHONE]))], "NEWTEAM000"),
        ] {
            let keys = Fake { identities: TWO.to_vec(), profiles, ..Default::default() };
            let signing = Signing::resolve(Some(PHONE), &keys).unwrap();
            assert_eq!((signing.team.as_str(), signing.update_profiles), (team, false), "{why}");
        }
        // The same team twice, after a certificate was renewed.
        let keys = Fake { identities: vec![("OLDTEAM000", "1"), ("OLDTEAM000", "2")], profiles: vec![other_phone()], ..Default::default() };
        assert_eq!(Signing::resolve(Some(PHONE), &keys).unwrap().bundle_prefix, "dev.e2e.oldteam000");
    }

    #[test]
    fn the_environment_goes_before_the_keychain() {
        let variables = vec![(TEAM, "ENVTEAM000"), (BUNDLE_PREFIX, "com.example.env"), (UPDATE_PROFILES, "true")];
        let keys = Fake { variables, identities: TWO.to_vec(), ..Default::default() };
        let signing = |team: &str, prefix: &str, update_profiles| Signing { team: team.into(), bundle_prefix: prefix.into(), update_profiles };
        assert_eq!(Signing::resolve(Some(PHONE), &keys), Ok(signing("ENVTEAM000", "com.example.env", true)));
        let with = |name, value| Signing::resolve(Some(PHONE), &Fake { variables: vec![(name, value)], identities: TWO.to_vec(), ..Default::default() });
        assert_eq!(with(TEAM, "").unwrap().team, "NEWTEAM000", "an empty one is not set");
        assert_eq!([("1", true), ("0", false), ("", false)].map(|(value, update)| with(UPDATE_PROFILES, value).unwrap().update_profiles == update), [true; 3]);
        for (name, value) in [(TEAM, "team"), (BUNDLE_PREFIX, "com example"), (UPDATE_PROFILES, "yes")] {
            let failure = with(name, value).unwrap_err();
            assert_eq!(failure.code, DriverErrorCode::InvalidConfig);
            assert!(failure.message.contains(name) || failure.hint.unwrap().contains(name));
        }
    }

    #[test]
    fn a_mac_that_cannot_sign_says_how_to_change_that() {
        let live = Profile::parse(&profile("*", "2099-01-01T00:00:00Z")).unwrap();
        let expired = Profile { team: "OLD0000000".into(), expires: SystemTime::UNIX_EPOCH, ..live.clone() };
        let keys = Fake { profiles: vec![live.clone(), expired, live], ..Default::default() };
        let failure = Signing::resolve(Some(PHONE), &keys).unwrap_err();
        assert_eq!(failure.code, DriverErrorCode::InvalidConfig);
        let hint = failure.hint.unwrap();
        assert!(hint.contains("Manage Certificates") && hint.contains(TEAM), "{hint}");
        assert!(hint.ends_with("this Mac has profiles of ABCDE12345 (Example)"), "{hint}");
    }

    #[test]
    fn only_a_profile_that_lets_a_debugger_attach_is_for_development() {
        let text = String::from_utf8_lossy(&profile("*", "2099-01-01T00:00:00Z")).into_owned();
        let develops = |allowed: &str| Profile::parse(text.replace("<key>get-task-allow</key><true/>", allowed).as_bytes()).unwrap().develops;
        assert_eq!(["<key>get-task-allow</key><true/>", "<key>get-task-allow</key><false/>", ""].map(develops), [true, false, false]);
    }

    #[test]
    fn a_profile_for_the_app_store_covers_no_phone() {
        let text = String::from_utf8_lossy(&profile("*", "2099-01-01T00:00:00Z")).into_owned();
        let without = |devices: &str| {
            let changed = text.replace("<key>ProvisionedDevices</key><array><string>00008150-00AB12CD</string></array>", devices);
            Profile::parse(changed.as_bytes()).unwrap().covers_device(PHONE)
        };
        assert!(!without("") && without("<key>ProvisionsAllDevices</key><true/>"));
    }

    #[test]
    fn what_xcode_refuses_is_explained() {
        let cases = [
            ("error: Signing for \"E2EMobileRunner\" requires a development team. Select a development team", "no team to sign"),
            (
                "error: No signing certificate \"iOS Development\" found: No \"iOS Development\" signing certificate matching team ID",
                "no development certificate",
            ),
            (
                "error: Failed Registering Bundle Identifier: The app identifier \"dev.e2e.runner\" cannot be registered to your development team because it is not available.",
                "another Apple team owns",
            ),
            (
                "error: No profiles for 'dev.e2e.runner.xctrunner' were found: Xcode couldn\u{2019}t find any iOS App Development provisioning profiles",
                "no profile",
            ),
            ("error: No Account for Team \"ABCDE12345\". Add a new account in Accounts settings", "no account of the team"),
            ("error: Provisioning profile \"iOS Team\" doesn't include the currently selected device \"Phone\"", "includes this device"),
            ("error: Provisioning profile \"iOS Team\" has expired.", "has expired"),
            ("The application could not be launched because the Developer App Certificate is not trusted.", "does not trust"),
            ("The operation failed because Developer Mode is disabled.", "Developer Mode is off"),
            ("The developer disk image could not be mounted on this device.", "developer disk image"),
            ("Runner encountered an error (Timed out while enabling automation mode.)", "UI automation"),
            ("Unlock iPhone to Continue", "device is locked"),
            ("xcodebuild: error: Unable to find a destination matching the provided destination specifier", "cannot be reached"),
            ("Runner.app: errSecInternalComponent", "keychain is locked"),
        ];
        for (log, means) in cases {
            let failure = explain(log, &signing()).unwrap_or_else(|| panic!("not explained: {log}"));
            assert!(failure.message.contains(means), "{log}: {}", failure.message);
            assert!(failure.hint.is_some(), "{log}");
        }
        assert_eq!(explain("error: cannot find 'foo' in scope", &signing()), None);
    }

    #[test]
    fn only_a_session_that_may_change_the_account_is_told_to_check_it() {
        let hint = |update| explain("No profiles for 'x' were found", &Signing { update_profiles: update, ..signing() }).unwrap().hint.unwrap();
        assert!(hint(false).starts_with("set E2E_IOS_ALLOW_PROVISIONING_UPDATES=1") && hint(false).contains(TEAM));
        assert!(hint(true).starts_with("check that the account"));
    }
}
