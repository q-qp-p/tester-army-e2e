//! The runner's own build: made once for each Xcode, version of the runner, and signature, and kept in the home folder.
//!
//! The driver carries the runner's sources, since an npm package holds the compiled driver alone.

use super::signing::{Profile, Signing, explain, runner_id};
use super::tool;
use crate::call::Call;
use crate::types::{DriverFailure, Outcome};
use plist::{Dictionary, Value};
use sha2::{Digest, Sha256};
use std::fs::{File, TryLockError};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// The start of the runner's bundle ids on a simulator, which needs no signature.
const SIMULATOR_PREFIX: &str = "dev.e2e.mobile";
const TARGET: &str = "E2EMobileRunner";

macro_rules! sources {
    ($($path:literal),* $(,)?) => {
        [$(($path, include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/ios-runner/", $path)).as_slice())),*]
    };
}

const SOURCES: [(&str, &[u8]); 9] = sources![
    "E2EMobileRunner.xcodeproj/project.pbxproj",
    "E2EMobileRunner.xcodeproj/xcshareddata/xcschemes/E2EMobileRunner.xcscheme",
    "Host/HostApp.swift",
    "Runner/Device.swift",
    "Runner/Pending.h",
    "Runner/Private.h",
    "Runner/Private.m",
    "Runner/Runner.swift",
    "Runner/Server.swift",
];

/// A built runner.
#[derive(Clone, Debug)]
pub struct Artifact {
    /// What it was built from, and for.
    pub key: String,
    dir: PathBuf,
    phone: bool,
    pub bundle_id: String,
}

fn failed(what: &str, path: &Path) -> impl Fn(std::io::Error) -> DriverFailure {
    let place = format!("{what} {}", path.display());
    move |error| DriverFailure::engine(format!("{place}: {error}"))
}

/// Makes a folder that only its owner reads: a session's token is inside.
pub fn private_dir(path: &Path) -> Outcome<()> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path).map_err(failed("cannot create", path))
}

/// Writes a file that only its owner reads, whole or not at all.
pub fn private_file(path: &Path, content: &[u8]) -> Outcome<()> {
    let scratch = path.with_extension(format!("{}.partial", std::process::id()));
    let written = File::options().write(true).create(true).truncate(true).mode(0o600).open(&scratch).and_then(|mut file| file.write_all(content));
    written.and_then(|()| std::fs::rename(&scratch, path)).map_err(failed("cannot write", path))
}

/// Names a build by everything that changes it.
fn key(xcode: &str, signing: Option<&Signing>, sources: &[(&str, &[u8])]) -> String {
    let mut hash = Sha256::new();
    let mut field = |bytes: &[u8]| {
        // Its length keeps one field from running into the next.
        hash.update((bytes.len() as u64).to_be_bytes());
        hash.update(bytes);
    };
    field(xcode.as_bytes());
    match signing {
        Some(signing) => [signing.team.as_str(), &signing.bundle_prefix].iter().for_each(|part| field(part.as_bytes())),
        None => field(b"simulator"),
    }
    for (path, content) in sources {
        field(path.as_bytes());
        field(content);
    }
    let platform = if signing.is_some() { "iphoneos" } else { "iphonesimulator" };
    format!("{platform}-{}", hash.finalize().iter().take(10).map(|byte| format!("{byte:02x}")).collect::<String>())
}

/// The name of the build this machine needs now, which tells whether a runner that is up came from it.
pub fn current_key(signing: Option<&Signing>) -> Outcome<String> {
    let (_, build) = tool::xcode_version()?;
    Ok(key(&format!("{build} {}", tool::developer_dir().display()), signing, &SOURCES))
}

impl Artifact {
    fn at(cache: &Path, key: String, signing: Option<&Signing>) -> Self {
        let prefix = signing.map_or(SIMULATOR_PREFIX, |signing| &signing.bundle_prefix);
        Self { dir: cache.join(&key), key, phone: signing.is_some(), bundle_id: runner_id(prefix) }
    }

    /// The app that hosts the runner.
    pub fn app(&self) -> PathBuf {
        self.dir.join(if self.phone { "Release-iphoneos" } else { "Release-iphonesimulator" }).join(format!("{TARGET}-Runner.app"))
    }

    fn installs(&self) -> PathBuf {
        self.dir.with_extension("installs.lock")
    }

    /// Keeps the build where it is, together with others that install it, until the file is dropped.
    fn keep(&self, call: &Call) -> Outcome<File> {
        lock_as(&self.installs(), File::try_lock_shared, call)
    }

    /// Puts new products in the place of the build, once nobody installs that one any more.
    fn replace(&self, products: &Path, call: &Call) -> Outcome<()> {
        let _alone = lock(&self.installs(), call)?;
        // A build that expired is in the way. A runner that still runs from it keeps its open files.
        let old = self.dir.with_extension("old");
        let _ = std::fs::remove_dir_all(&old);
        let _ = std::fs::rename(&self.dir, &old);
        std::fs::rename(products, &self.dir).map_err(failed("cannot move the build to", &self.dir))?;
        let _ = std::fs::remove_dir_all(&old);
        Ok(())
    }

    fn plan(&self) -> PathBuf {
        self.dir.join("runner.xctestrun")
    }

    pub fn profile(&self) -> Option<Profile> {
        Profile::read(&self.app().join("embedded.mobileprovision"))
    }

    /// Whether the build is there, and a phone would still run it.
    fn is_usable(&self, udid: Option<&str>) -> bool {
        let signed = || self.profile().is_some_and(|profile| !profile.has_expired() && udid.is_none_or(|udid| profile.covers_device(udid)));
        self.plan().exists() && (!self.phone || signed())
    }

    /// A copy of the test plan that carries one session's environment.
    pub fn session_plan(&self, udid: &str, environment: &[(&str, String)]) -> Outcome<PathBuf> {
        let mut plan = Value::from_file(self.plan()).map_err(|error| DriverFailure::engine(format!("the runner's test plan could not be read: {error}")))?;
        patch(&mut plan, environment)?;
        // It stays beside the products, since `__TESTROOT__` in it means its own folder.
        let path = self.dir.join(format!("session-{udid}.xctestrun"));
        private_file(&path, &xml(&plan)?)?;
        Ok(path)
    }
}

fn xml(plan: &Value) -> Outcome<Vec<u8>> {
    let mut bytes = Vec::new();
    plan.to_writer_xml(&mut bytes).map_err(|error| DriverFailure::engine(format!("the runner's test plan could not be written: {error}")))?;
    Ok(bytes)
}

/// Turns off what Xcode adds to a test run and a server has no use for: a screen recording that runs all along, its
/// attachments and diagnostics, and libraries that watch the app for slow code. Sets the runner's environment.
fn patch(plan: &mut Value, environment: &[(&str, String)]) -> Outcome<()> {
    let test = plan.as_dictionary_mut().and_then(|plan| plan.get_mut(TARGET)?.as_dictionary_mut());
    let test = test.ok_or_else(|| DriverFailure::engine(format!("the runner's test plan has no {TARGET}")))?;
    for (name, value) in [("PreferredScreenCaptureFormat", "screenshots"), ("SystemAttachmentLifetime", "keepNever"), ("UserAttachmentLifetime", "keepNever")] {
        test.insert(name.into(), value.into());
    }
    test.insert("DiagnosticCollectionPolicy".into(), 0.into());
    test.remove("UITargetAppPerformanceAntipatternCheckerEnabled");
    test.remove("ProcessNamesForCrashReportCollection");
    if !test.contains_key("EnvironmentVariables") {
        test.insert("EnvironmentVariables".into(), Dictionary::new().into());
    }
    for place in ["EnvironmentVariables", "TestingEnvironmentVariables"] {
        let Some(variables) = test.get_mut(place).and_then(Value::as_dictionary_mut) else { continue };
        // Xcode 27 inserts libRPAC.dylib here, which slows down every call into the app.
        let kept = variables
            .get("DYLD_INSERT_LIBRARIES")
            .and_then(Value::as_string)
            .map(|libraries| libraries.split(':').filter(|library| !library.is_empty() && !library.ends_with("libRPAC.dylib")).collect::<Vec<_>>().join(":"));
        match kept {
            Some(kept) if kept.is_empty() => drop(variables.remove("DYLD_INSERT_LIBRARIES")),
            Some(kept) => drop(variables.insert("DYLD_INSERT_LIBRARIES".into(), kept.into())),
            None => {}
        }
    }
    if let Some(variables) = test.get_mut("EnvironmentVariables").and_then(Value::as_dictionary_mut) {
        for (name, value) in environment {
            variables.insert((*name).into(), value.as_str().into());
        }
    }
    Ok(())
}

/// The runner, built first when it is not there. One process builds while the others that need the same build wait. No
/// other build takes its place until the file is dropped, so keep that until the runner is installed.
pub fn ensure(cache: &Path, key: String, signing: Option<&Signing>, udid: Option<&str>, call: &Call) -> Outcome<(Artifact, File)> {
    let artifact = Artifact::at(cache, key, signing);
    private_dir(cache)?;
    let installing = artifact.keep(call)?;
    if artifact.is_usable(udid) {
        return Ok((artifact, installing));
    }
    drop(installing);
    let _turn = lock(&cache.join(format!("{}.lock", artifact.key)), call)?;
    let installing = artifact.keep(call)?;
    if artifact.is_usable(udid) {
        return Ok((artifact, installing));
    }
    drop(installing);
    let scratch = cache.join(format!("{}.partial", artifact.key));
    // What an earlier build left when its process was killed.
    let _ = std::fs::remove_dir_all(&scratch);
    let built = build(&artifact, &scratch, signing, udid, call);
    let _ = std::fs::remove_dir_all(&scratch);
    built?;
    let installing = artifact.keep(call)?;
    if !artifact.is_usable(udid) {
        let team = signing.map(|signing| signing.team.as_str()).unwrap_or_default();
        return Err(DriverFailure::invalid_config(format!(
            "the runner is built, and the profile that signs it does not include this device or has expired (team {team})"
        ))
        .with_hint(
            "register the device at developer.apple.com and refresh the profile in Xcode, or set E2E_IOS_ALLOW_PROVISIONING_UPDATES=1 to let Xcode do both",
        ));
    }
    Ok((artifact, installing))
}

/// A lock that every process on the machine shares, and that the system releases when its holder ends.
pub fn lock(path: &Path, call: &Call) -> Outcome<File> {
    lock_as(path, File::try_lock, call)
}

fn lock_as(path: &Path, try_lock: fn(&File) -> Result<(), TryLockError>, call: &Call) -> Outcome<File> {
    let file = File::options().create(true).truncate(false).write(true).mode(0o600).open(path).map_err(failed("cannot open", path))?;
    loop {
        match try_lock(&file) {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) => call.wait(Duration::from_millis(50))?,
            Err(TryLockError::Error(error)) => return Err(failed("cannot lock", path)(error)),
        }
    }
}

fn arguments(project: &Path, output: &Path, signing: Option<&Signing>, udid: Option<&str>) -> Vec<String> {
    let mut arguments: Vec<String> = ["build-for-testing", "-quiet", "-scheme", TARGET, "-project"].map(Into::into).into();
    arguments.extend([project.display().to_string(), "-derivedDataPath".into(), output.display().to_string()]);
    // The user's Xcode may put products in a folder of its own, and then not in the one above.
    arguments.push("-IDEBuildLocationStyle=Unique".into());
    // Xcode registers only the phone it builds for.
    let registers = udid.filter(|_| signing.is_some_and(|signing| signing.update_profiles));
    let platform = registers.map_or_else(
        || if signing.is_some() { "generic/platform=iOS".to_owned() } else { "generic/platform=iOS Simulator".to_owned() },
        |udid| format!("id={udid}"),
    );
    arguments.extend(["-destination".into(), platform]);
    if registers.is_some() {
        arguments.extend(["-destination-timeout", "20", "-allowProvisioningDeviceRegistration"].map(Into::into));
    }
    arguments.extend(["COMPILER_INDEX_STORE_ENABLE=NO", "DEBUG_INFORMATION_FORMAT=dwarf"].map(Into::into));
    // A simulator runs on this Mac, whose chip may not be an iPhone's.
    let chip = if signing.is_none() && std::env::consts::ARCH == "x86_64" { "x86_64" } else { "arm64" };
    arguments.extend([format!("ARCHS={chip}"), "ONLY_ACTIVE_ARCH=NO".into()]);
    if let Some(Signing { team, bundle_prefix, update_profiles }) = signing {
        arguments.extend([format!("DEVELOPMENT_TEAM={team}"), "CODE_SIGN_STYLE=Automatic".into(), format!("E2E_BUNDLE_PREFIX={bundle_prefix}")]);
        if *update_profiles {
            arguments.push("-allowProvisioningUpdates".into());
        }
    }
    arguments
}

fn build(artifact: &Artifact, scratch: &Path, signing: Option<&Signing>, udid: Option<&str>, call: &Call) -> Outcome<()> {
    let project = scratch.join("source");
    for (path, content) in SOURCES {
        let path = project.join(path);
        std::fs::create_dir_all(path.parent().unwrap_or(&project)).and_then(|()| std::fs::write(&path, content)).map_err(failed("cannot write", &path))?;
    }
    let output = scratch.join("output");
    let mut xcodebuild: Command = tool::xcode_tool("xcodebuild")?;
    let ran = tool::run(xcodebuild.args(arguments(&project.join(format!("{TARGET}.xcodeproj")), &output, signing, udid)), call)?;
    let products = output.join("Build/Products");
    let plan = std::fs::read_dir(&products)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().is_some_and(|extension| extension == "xctestrun"));
    let Some(plan) = plan.filter(|_| ran.ok) else {
        let log = format!("{}\n{}", String::from_utf8_lossy(&ran.stdout), ran.stderr);
        if let Some(explained) = signing.and_then(|signing| explain(&log, signing)) {
            return Err(explained);
        }
        let errors: Vec<&str> = log.lines().filter(|line| line.contains("error:")).take(6).collect();
        let shown = if errors.is_empty() { tool::tail(&log, 8) } else { errors.join("\n") };
        return Err(DriverFailure::engine(format!("Xcode could not build the XCTest runner:\n{shown}")));
    };
    std::fs::rename(&plan, products.join("runner.xctestrun")).map_err(failed("cannot move", &plan))?;
    artifact.replace(&products, call)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(dir: &Path, root: &Path, found: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let (path, name) = (entry.path(), entry.file_name());
            if ["xcuserdata", "project.xcworkspace", ".DS_Store"].iter().any(|own| name == *own) {
                continue;
            }
            if path.is_dir() { files(&path, root, found) } else { found.push(path.strip_prefix(root).unwrap().to_string_lossy().into_owned()) }
        }
    }

    #[test]
    fn the_driver_carries_every_source_of_the_runner() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("ios-runner");
        let mut found = Vec::new();
        files(&root, &root, &mut found);
        found.sort();
        assert_eq!(found, SOURCES.map(|(path, _)| path));
    }

    #[test]
    fn a_new_build_waits_for_the_installs_of_the_one_it_replaces() {
        let cache = std::env::temp_dir().join(format!("e2e-build-{}", std::process::id()));
        let artifact = Artifact::at(&cache, "iphoneos-1".into(), None);
        let products = cache.join("products");
        for (dir, content) in [(&artifact.dir, "old"), (&products, "new")] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("runner.xctestrun"), content).unwrap();
        }
        let call = Call::new("boot", Duration::from_secs(60), crate::call::CancelToken::default());
        let installs = [artifact.keep(&call).unwrap(), artifact.keep(&call).unwrap()];
        std::thread::scope(|scope| {
            let (done, replaced) = std::sync::mpsc::channel();
            let (artifact, products, call) = (&artifact, &products, &call);
            scope.spawn(move || done.send(artifact.replace(products, call)));
            for install in installs {
                assert!(replaced.recv_timeout(Duration::from_millis(100)).is_err(), "it was replaced while a phone installed it");
                assert_eq!(std::fs::read_to_string(artifact.plan()).unwrap(), "old");
                drop(install);
            }
            replaced.recv().unwrap().unwrap();
        });
        assert_eq!(std::fs::read_to_string(artifact.plan()).unwrap(), "new");
        std::fs::remove_dir_all(&cache).unwrap();
    }

    #[test]
    fn an_event_that_raises_or_never_ends_holds_up_no_later_one() {
        let own = Path::new(env!("CARGO_MANIFEST_DIR"));
        let program = std::env::temp_dir().join(format!("e2e-pending-{}", std::process::id()));
        let mut clang = Command::new("/usr/bin/clang");
        clang
            .args(["-fobjc-arc", "-fblocks", "-Wall", "-Werror", "-Wno-unused-parameter", "-framework", "Foundation", "-I"])
            .arg(own.join("ios-runner/Runner"));
        let compiled = clang.arg(own.join("src/ios_xctest/pending_test.m")).arg("-o").arg(&program).output().unwrap();
        assert!(compiled.status.success(), "{}", String::from_utf8_lossy(&compiled.stderr));
        let ran = Command::new(&program).output().unwrap();
        let _ = std::fs::remove_file(&program);
        assert!(ran.status.success(), "{}", String::from_utf8_lossy(&ran.stderr));
    }

    #[test]
    fn a_build_is_named_by_everything_that_changes_it() {
        let team = |team: &str, prefix: &str, update| Signing { team: team.into(), bundle_prefix: prefix.into(), update_profiles: update };
        let source: [(&str, &[u8]); 1] = [("a", b"b")];
        let base = key("27A1", None, &source);
        assert!(base.starts_with("iphonesimulator-") && base.len() == "iphonesimulator-".len() + 20);
        assert_eq!(base, key("27A1", None, &source));
        let mine = team("AAAAAAAAAA", "dev.e2e.a", false);
        let all = [
            base,
            key("27A2", None, &source),
            key("27A1", None, &[("ab", b"")]),
            key("27A1", Some(&mine), &source),
            key("27A1", Some(&team("BBBBBBBBBB", "dev.e2e.a", false)), &source),
            key("27A1", Some(&team("AAAAAAAAAA", "dev.e2e.b", false)), &source),
        ];
        assert_eq!(all.iter().collect::<std::collections::HashSet<_>>().len(), all.len());
        // It says how to get a profile, and the build is the same.
        assert_eq!(key("27A1", Some(&team("AAAAAAAAAA", "dev.e2e.a", true)), &source), all[3]);
    }

    #[test]
    fn xcode_changes_the_apple_account_only_when_told_to() {
        let built = |update_profiles| {
            let signing = Signing { team: "AAAAAAAAAA".into(), bundle_prefix: "dev.e2e.a".into(), update_profiles };
            arguments(Path::new("/p"), Path::new("/o"), Some(&signing), Some("00008150-001A2B3C4D5E6F70"))
        };
        let to = |arguments: &[String]| arguments[arguments.iter().position(|argument| argument == "-destination").unwrap() + 1].clone();
        assert!(!built(false).iter().any(|argument| argument.contains("rovisioning")));
        assert_eq!(to(&built(false)), "generic/platform=iOS");
        assert!(["-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration"].iter().all(|flag| built(true).iter().any(|argument| argument == flag)));
        assert_eq!(to(&built(true)), "id=00008150-001A2B3C4D5E6F70", "Xcode registers no phone for a generic build");
        assert!(built(false).contains(&"E2E_BUNDLE_PREFIX=dev.e2e.a".into()));
    }

    /// Xcode takes the setting only with its `=`.
    #[test]
    fn the_products_go_where_the_driver_looks_whatever_xcode_is_set_to() {
        assert!(arguments(Path::new("/p"), Path::new("/o"), None, None).contains(&"-IDEBuildLocationStyle=Unique".into()));
    }

    #[test]
    fn a_test_plan_loses_what_xcode_adds_and_gets_the_session() {
        let plan = r#"<?xml version="1.0"?><plist version="1.0"><dict><key>E2EMobileRunner</key><dict>
            <key>PreferredScreenCaptureFormat</key><string>screenRecording</string>
            <key>UITargetAppPerformanceAntipatternCheckerEnabled</key><true/>
            <key>TestBundlePath</key><string>__TESTHOST__/PlugIns/E2EMobileRunner.xctest</string>
            <key>EnvironmentVariables</key><dict><key>DYLD_INSERT_LIBRARIES</key><string>/usr/lib/libRPAC.dylib</string><key>OS_ACTIVITY_DT_MODE</key><string>YES</string></dict>
            <key>TestingEnvironmentVariables</key><dict><key>DYLD_INSERT_LIBRARIES</key><string>__TESTHOST__/Frameworks/libXCTestBundleInject.dylib:/usr/lib/libRPAC.dylib</string></dict>
            </dict><key>__xctestrun_metadata__</key><dict/></dict></plist>"#;
        let mut plan = Value::from_reader_xml(plan.as_bytes()).unwrap();
        patch(&mut plan, &[("E2E_PORT", "4711".into())]).unwrap();
        let test = plan.as_dictionary().unwrap()[TARGET].as_dictionary().unwrap();
        assert_eq!(test["PreferredScreenCaptureFormat"].as_string(), Some("screenshots"));
        assert_eq!(test["UserAttachmentLifetime"].as_string(), Some("keepNever"));
        assert!(!test.contains_key("UITargetAppPerformanceAntipatternCheckerEnabled") && test.contains_key("TestBundlePath"));
        let environment = test["EnvironmentVariables"].as_dictionary().unwrap();
        assert!(!environment.contains_key("DYLD_INSERT_LIBRARIES") && environment.contains_key("OS_ACTIVITY_DT_MODE"));
        assert_eq!(environment["E2E_PORT"].as_string(), Some("4711"));
        // What injects the tests themselves has to stay.
        let injected = test["TestingEnvironmentVariables"].as_dictionary().unwrap()["DYLD_INSERT_LIBRARIES"].as_string();
        assert_eq!(injected, Some("__TESTHOST__/Frameworks/libXCTestBundleInject.dylib"));
        assert!(patch(&mut Value::Dictionary(Dictionary::new()), &[]).is_err());
    }
}
