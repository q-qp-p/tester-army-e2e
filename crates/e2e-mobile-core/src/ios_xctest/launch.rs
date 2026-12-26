//! Finds the runner that is up on a device, or starts one.
//!
//! A runner outlives the session and the process that started it, and ends itself when nobody asks it for anything. What
//! the next session needs to find it is in a file only this user can read.

use super::build::{self, Artifact};
use super::client::{Client, Greeting, Link, Route};
use super::devicectl;
use super::signing::{Keys, Signing, explain};
use super::simctl;
use super::tool;
use super::usbmuxd::Usbmuxd;
use crate::call::Call;
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::net::TcpListener;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::time::Duration;

/// How long a runner stays with nobody asking for anything, in seconds.
const IDLE_SECONDS: u32 = 600;
const POLL: Duration = Duration::from_millis(15);
/// A runner that answers at all answers its first ping within this.
const ANSWER: Duration = Duration::from_secs(5);
/// How long ending a runner that no session can use may take.
const CLEANUP: Duration = Duration::from_secs(5);

/// Starts and finds the runners of this machine.
#[derive(Clone, Debug)]
pub struct Launcher {
    /// Holds the builds, and one file for each device's runner.
    root: PathBuf,
}

impl Default for Launcher {
    fn default() -> Self {
        Self { root: std::env::home_dir().unwrap_or_else(std::env::temp_dir).join(".e2e/ios-runner") }
    }
}

/// How to reach the runner that was started last on a device.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    key: String,
    /// The host of a runner in a tunnel; none for a simulator's or a cabled phone's.
    host: Option<String>,
    port: u16,
    token: String,
    /// The `xcodebuild` that keeps a phone's runner alive.
    keeper: Option<u32>,
    device: DeviceInfo,
}

/// A device, and how its runner is built.
#[derive(Clone, Debug)]
pub struct Place {
    pub udid: String,
    /// `None` for a simulator.
    signing: Option<Signing>,
}

pub struct Running {
    pub link: Link,
    pub device: DeviceInfo,
    pub greeting: Greeting,
}

impl Place {
    pub fn new(udid: &str, keys: &impl Keys) -> Outcome<Self> {
        if crate::driver::is_simulator(udid) {
            return Ok(Self { udid: udid.into(), signing: None });
        }
        if udid.is_empty() || !udid.chars().all(|char| char.is_ascii_alphanumeric() || char == '-') {
            return Err(DriverFailure::invalid_config(format!("deviceId \"{udid}\" is not the UDID of an iPhone or iPad"))
                .with_hint("list them with: xcrun devicectl list devices"));
        }
        Ok(Self { udid: udid.into(), signing: Some(Signing::resolve(Some(udid), keys)?) })
    }

    pub fn is_phone(&self) -> bool {
        self.signing.is_some()
    }
}

fn greet(link: &Link, call: &Call) -> Outcome<Greeting> {
    // One that hangs must not take the time that starting another needs.
    let ping = call.capped(ANSWER);
    Client::new(link.clone(), None).greet(&ping)
}

/// A secret for one runner: every app on the device can reach its port.
fn token() -> Outcome<String> {
    let mut bytes = [0; 16];
    let read = std::fs::File::open("/dev/urandom").and_then(|mut random| random.read_exact(&mut bytes));
    read.map_err(|error| DriverFailure::engine(format!("no random numbers: {error}")))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn free_port() -> Outcome<u16> {
    let bound = TcpListener::bind("127.0.0.1:0").and_then(|listener| listener.local_addr());
    bound.map(|address| address.port()).map_err(|error| DriverFailure::engine(format!("no free port: {error}")))
}

impl Launcher {
    fn file(&self, udid: &str, extension: &str) -> PathBuf {
        self.root.join("sessions").join(format!("{}.{extension}", udid.to_uppercase()))
    }

    fn saved(&self, udid: &str) -> Option<Saved> {
        serde_json::from_slice(&std::fs::read(self.file(udid, "json")).ok()?).ok()
    }

    /// Attaches to the runner that is up, or starts one. A runner built from other sources or with another Xcode is replaced.
    pub fn open(&self, place: &Place, call: &Call) -> Outcome<Running> {
        let key = build::current_key(place.signing.as_ref())?;
        if let Some(running) = self.attach(place, &key, call)? {
            return Ok(running);
        }
        let (artifact, _installing) = build::ensure(&self.root, key, place.signing.as_ref(), place.is_phone().then_some(place.udid.as_str()), call)?;
        build::private_dir(&self.root.join("sessions"))?;
        // Two processes that open one device at once would start two runners, and each would end the other's.
        let _turn = build::lock(&self.file(&place.udid, "lock"), call)?;
        if let Some(running) = self.attach(place, &artifact.key, call)? {
            return Ok(running);
        }
        match &place.signing {
            None => self.start_on_simulator(place, &artifact, call),
            Some(signing) => self.start_on_phone(place, &artifact, signing, call),
        }
    }

    fn attach(&self, place: &Place, key: &str, call: &Call) -> Outcome<Option<Running>> {
        let Some(saved) = self.saved(&place.udid).filter(|saved| saved.key == key) else { return Ok(None) };
        let route = match saved.host {
            Some(host) => Route::Tcp { host, port: saved.port },
            None if place.is_phone() => Route::Usb { udid: place.udid.clone(), port: saved.port },
            None => Route::Tcp { host: "127.0.0.1".into(), port: saved.port },
        };
        let link = Link { route, token: saved.token };
        match greet(&link, call) {
            Ok(greeting) => Ok(Some(Running { link, device: DeviceInfo { booted: true, ..saved.device }, greeting })),
            Err(_) => call.check().map(|()| None),
        }
    }

    fn save(&self, artifact: &Artifact, running: &Running, keeper: Option<u32>) -> Outcome<()> {
        let (host, port) = match &running.link.route {
            Route::Tcp { host, port } => ((!host.starts_with("127.")).then(|| host.clone()), *port),
            Route::Usb { port, .. } => (None, *port),
        };
        let saved = Saved { key: artifact.key.clone(), host, port, token: running.link.token.clone(), keeper, device: running.device.clone() };
        let saved = serde_json::to_vec(&saved).map_err(|error| DriverFailure::engine(error.to_string()))?;
        build::private_file(&self.file(&running.device.id, "json"), &saved)
    }

    /// Launches the runner's app itself: it finds the test daemon on its own, and needs only the path to the XCTest
    /// frameworks, which a simulator loads from this Mac.
    fn start_on_simulator(&self, place: &Place, artifact: &Artifact, call: &Call) -> Outcome<Running> {
        let udid = &place.udid;
        let device = simctl::find(udid, call)?;
        if !device.booted {
            return Err(DriverFailure::engine(format!("{}: the simulator {} is not booted", call.label(), device.name))
                .with_hint(format!("boot it: xcrun simctl boot {udid}")));
        }
        self.install_on_simulator(udid, artifact, call)?;
        let port = free_port()?;
        let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port }, token: token()? };
        let platform = tool::developer_dir().join("Platforms/iPhoneSimulator.platform/Developer");
        let platform = platform.display();
        // It is under the simulator's own data folder.
        let log = "/tmp/e2e-runner.log";
        let mut launch = simctl::simctl(&["launch", "--terminate-running-process"])?;
        launch.args([format!("--stdout={log}"), format!("--stderr={log}")]).args([udid, &artifact.bundle_id]);
        launch.env("SIMCTL_CHILD_DYLD_FRAMEWORK_PATH", format!("{platform}/Library/Frameworks:{platform}/Library/PrivateFrameworks"));
        launch.env("SIMCTL_CHILD_DYLD_LIBRARY_PATH", format!("{platform}/usr/lib"));
        for (name, value) in environment(port, &link.token, false) {
            launch.env(format!("SIMCTL_CHILD_{name}"), value);
        }
        let running = (|| {
            let started = tool::run(&mut launch, call)?;
            if !started.ok {
                return Err(DriverFailure::engine(format!("{}: the XCTest runner did not start: {}", call.label(), started.complaint())));
            }
            let greeting = wait_until_ready(&link, Duration::from_secs(60), call, || None).map_err(|failure| {
                let home = std::env::home_dir().unwrap_or_default();
                let said = std::fs::read(home.join("Library/Developer/CoreSimulator/Devices").join(udid).join("data").join(log.trim_start_matches('/')))
                    .unwrap_or_default();
                with_log(failure, &String::from_utf8_lossy(&said))
            })?;
            let running = Running { link, device, greeting };
            self.save(artifact, &running, None).map(|()| running)
        })();
        if running.is_err()
            && let Ok(mut terminate) = simctl::simctl(&["terminate", udid, &artifact.bundle_id])
        {
            // Nobody else knows its token.
            let _ = tool::run(&mut terminate, &call.cleanup(CLEANUP));
        }
        running
    }

    /// Installs the runner unless the simulator has this very build, which a file inside the installed app says.
    fn install_on_simulator(&self, udid: &str, artifact: &Artifact, call: &Call) -> Outcome<()> {
        let installed = || Ok(simctl::container(udid, &artifact.bundle_id, "app", call)?.map(|app| app.join("e2e-build")));
        if installed()?.is_some_and(|mark| std::fs::read_to_string(mark).is_ok_and(|key| key == artifact.key)) {
            return Ok(());
        }
        let output = tool::run(simctl::simctl(&["install", udid])?.arg(artifact.app()), call)?;
        if !output.ok {
            return Err(DriverFailure::engine(format!("{}: the XCTest runner could not be installed: {}", call.label(), output.complaint())));
        }
        if let Some(mark) = installed()? {
            // Without it, the next start installs the same build again.
            let _ = std::fs::write(mark, &artifact.key);
        }
        Ok(())
    }

    fn start_on_phone(&self, place: &Place, artifact: &Artifact, signing: &Signing, call: &Call) -> Outcome<Running> {
        let udid = &place.udid;
        let phone = devicectl::find(udid, call)?;
        if let Some(obstacle) = phone.obstacle() {
            return Err(obstacle);
        }
        if devicectl::is_locked(udid, call).unwrap_or(false) {
            return Err(DriverFailure::engine(format!("{} is locked", phone.name)).with_hint("unlock it, and turn Auto-Lock off").retryable());
        }
        let cabled = Usbmuxd::system().has(udid);
        let port = free_port()?;
        let route =
            if cabled { Route::Usb { udid: udid.clone(), port } } else { Route::Tcp { host: devicectl::tunnel_address(udid, call)?.to_string(), port } };
        let link = Link { route, token: token()? };
        if let Some(keeper) = self.saved(udid).and_then(|saved| saved.keeper).filter(|keeper| is_xcodebuild(*keeper, call)) {
            tool::end_group(keeper);
        }
        // The probes above answer without what they could not ask in time.
        call.check()?;
        let mut keeper = self.keep(udid, artifact, &environment(port, &link.token, !cabled))?;
        let log = || String::from_utf8_lossy(&std::fs::read(self.file(udid, "log")).unwrap_or_default()).into_owned();
        let ready = wait_until_ready(&link, Duration::from_secs(120), call, || {
            keeper.try_wait().ok().flatten().map(|_| DriverFailure::engine(format!("{}: xcodebuild could not start the XCTest runner", call.label())))
        });
        let greeting = match ready {
            Ok(greeting) => greeting,
            Err(failure) => {
                tool::end(&mut keeper);
                call.check()?;
                return Err(explain(&log(), signing).unwrap_or_else(|| with_log(failure, &log())));
            }
        };
        let running = Running { link, device: phone.info(), greeting };
        if let Err(failure) = self.save(artifact, &running, Some(keeper.id())) {
            tool::end(&mut keeper);
            return Err(failure);
        }
        // It ends with the runner, and someone has to ask how it ended.
        std::thread::spawn(move || keeper.wait());
        Ok(running)
    }

    /// Starts the `xcodebuild` that installs the runner and stays for as long as it runs. It leads a process group of its
    /// own, so it outlives this process.
    fn keep(&self, udid: &str, artifact: &Artifact, environment: &[(&str, String)]) -> Outcome<Child> {
        let failed = |error: std::io::Error| DriverFailure::engine(format!("xcodebuild could not start: {error}"));
        let plan = artifact.session_plan(udid, environment)?;
        let (log, results) = (self.file(udid, "log"), self.file(udid, "xcresult"));
        let _ = std::fs::remove_dir_all(&results);
        build::private_file(&log, b"")?;
        let output = std::fs::File::options().append(true).open(&log).map_err(failed)?;
        let mut xcodebuild = tool::xcode_tool("xcodebuild")?;
        xcodebuild.args(["test-without-building", "-xctestrun"]).arg(&plan);
        xcodebuild.args(["-destination", &format!("id={udid}"), "-destination-timeout", "20", "-only-testing:E2EMobileRunner/Runner/testServe"]);
        xcodebuild.args(["-parallel-testing-enabled", "NO", "-test-timeouts-enabled", "NO", "-collect-test-diagnostics", "never", "-resultBundlePath"]);
        xcodebuild.arg(&results).stdin(Stdio::null()).stdout(output.try_clone().map_err(failed)?).stderr(output);
        xcodebuild.process_group(0).spawn().map_err(failed)
    }
}

/// A process id is used again after its process ends, so one from a file may be anyone's.
fn is_xcodebuild(pid: u32, call: &Call) -> bool {
    let asked = tool::run(std::process::Command::new("/bin/ps").args(["-o", "comm=", "-p", &pid.to_string()]), call);
    asked.is_ok_and(|output| output.text().ends_with("xcodebuild"))
}

fn environment(port: u16, token: &str, any_interface: bool) -> Vec<(&'static str, String)> {
    let mut variables = vec![("E2E_PORT", port.to_string()), ("E2E_TOKEN", token.to_owned()), ("E2E_IDLE_SECONDS", IDLE_SECONDS.to_string())];
    if any_interface {
        variables.push(("E2E_BIND", "any".into()));
    }
    variables
}

fn with_log(failure: DriverFailure, log: &str) -> DriverFailure {
    let said = tool::tail(log, 8);
    if said.is_empty() { failure } else { DriverFailure { message: format!("{}\n{said}", failure.message), ..failure } }
}

/// Asks the runner until it answers. `ended` says when it never will.
fn wait_until_ready(link: &Link, limit: Duration, call: &Call, mut ended: impl FnMut() -> Option<DriverFailure>) -> Outcome<Greeting> {
    let greeting = call.until(limit, POLL, || match greet(link, call) {
        Ok(greeting) => Ok(Some(greeting)),
        Err(failure) if failure.code == DriverErrorCode::InvalidConfig => Err(failure),
        Err(_) => ended().map_or(Ok(None), Err),
    })?;
    greeting.ok_or_else(|| DriverFailure::engine(format!("{}: the XCTest runner did not answer within {} s", call.label(), limit.as_secs())))
}

#[cfg(test)]
mod tests {
    use super::super::signing::{Identity, Profile};
    use super::*;

    /// A Mac with no keys, and with this team in its environment.
    struct Bare(Option<&'static str>);

    impl Keys for Bare {
        fn variable(&self, name: &str) -> Option<String> {
            self.0.filter(|_| name == "E2E_IOS_TEAM_ID").map(Into::into)
        }

        fn identities(&self) -> Outcome<Vec<Identity>> {
            Ok(Vec::new())
        }

        fn profiles(&self) -> Vec<Profile> {
            Vec::new()
        }
    }

    #[test]
    fn a_phone_needs_a_team_and_a_simulator_does_not() {
        assert!(!Place::new("8A1B2C3D-0000-4000-8000-00000000000F", &Bare(None)).unwrap().is_phone());
        let refused = Place::new("00008150-001A2B3C4D5E6F70", &Bare(None)).unwrap_err();
        assert_eq!(refused.code, DriverErrorCode::InvalidConfig);
        let team = Bare(Some("ABCDE12345"));
        assert_eq!(Place::new("00008150-001A2B3C4D5E6F70", &team).unwrap().signing.unwrap().bundle_prefix, "dev.e2e.abcde12345");
        // The id is part of file names and of xcodebuild's destination.
        assert!(Place::new("../x,name=y", &team).is_err());
    }

    #[test]
    fn a_runner_listens_beyond_loopback_only_for_a_phone_in_a_tunnel() {
        let binds = |any| environment(4711, "secret", any).iter().any(|(name, value)| *name == "E2E_BIND" && value == "any");
        assert!(binds(true) && !binds(false));
    }
}
