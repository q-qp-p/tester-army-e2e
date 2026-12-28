//! The server on the device: how it is started, and how it is spoken to.

use super::adb::{Device, Shell, Socket};
use super::artifacts;
use super::protocol::{self, Arguments, Hello, Operation, Reader, Refusal, Reply, Tree};
use super::tree::{fold_roles, hide_faded_drawings};
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use std::fmt::Write as _;
use std::time::{Duration, Instant};

/// How long the server may take to start. It is up in about a second, but a device that just booted on a busy machine needs
/// more than ten. It is less than the minute a run gives an engine to start, so that the reason is what the run shows.
const START: Duration = Duration::from_secs(45);

/// Android has one place for a UiAutomation client, and frees it a moment after the last one is gone.
const PLACE_FREES: Duration = Duration::from_secs(2);
const PLACE_RETRY: Duration = Duration::from_millis(50);

/// What Android says when the place is taken.
const PLACE_TAKEN: &str = "already registered";

/// What the server prints once it listens.
const READY: &str = "e2e-ready";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Hosting {
    /// Pushes the DEX and runs it as the shell user, with nothing installed.
    AppProcess,
    /// Installs the APK and runs it as an instrumentation, for a device that refuses the other way. The APK stays installed,
    /// so a slow start or a lost connection is no reason for it.
    Instrumentation,
}

/// Why the server did not start.
struct Unstarted {
    failure: DriverFailure,
    /// The device turned down this way to start it, so the other one is worth a try. A lost connection, or a server that came up
    /// and then failed, says nothing of the way.
    refused: bool,
}

impl From<DriverFailure> for Unstarted {
    fn from(failure: DriverFailure) -> Self {
        Self { failure, refused: false }
    }
}

impl Operation {
    /// Whether it changes the device or the app, so that it must not be sent twice.
    fn changes(self) -> bool {
        use Operation::*;
        match self {
            Hello | Tree | Shot | Settle | ReadClipboard | LockState | ReadLocale | Foreground | App | Apps | Permissions | Keyboard | NewestApp | Bind
            | HasCrashed => false,
            Touch | Drag | Hover | Key | Type | Focus | SetText | Paste | WriteClipboard | WriteLocale => true,
        }
    }
}

struct Link {
    socket: Socket,
    /// The command that hosts the server. It is kept open, since its output is the only place a crash shows.
    _host: Shell,
    /// The part of the replies that arrived and was not used.
    inbox: Vec<u8>,
    /// The request whose call gave up on its reply. The server is at it still, and takes no other before it is done.
    unanswered: Option<u32>,
}

/// Speaks to the server, and starts it again when it is gone.
pub struct Agent {
    device: Device,
    hosting: Hosting,
    link: Option<Link>,
    requests: u32,
}

impl Agent {
    pub fn start(device: Device, call: &Call) -> Outcome<(Self, Hello)> {
        let mut agent = Self { device, hosting: Hosting::AppProcess, link: None, requests: 0 };
        let hello = match agent.launch(call) {
            Ok(hello) => hello,
            Err(Unstarted { failure, refused: false }) => return Err(taken(failure)),
            Err(Unstarted { failure: refused, .. }) => {
                agent.hosting = Hosting::Instrumentation;
                agent.launch(call).map_err(|Unstarted { failure, .. }| {
                    if failure.code != DriverErrorCode::EngineFailure || failure.message.contains(PLACE_TAKEN) {
                        return taken(failure);
                    }
                    DriverFailure::engine(format!(
                        "{}: the automation server did not start on {}. Under app_process: {}. As an instrumentation: {}",
                        call.label(),
                        agent.device.serial(),
                        refused.message,
                        failure.message
                    ))
                    .with_hint("some vendors block it until \"USB debugging (Security settings)\" and \"Install via USB\" are on in the developer options")
                })?
            }
        };
        Ok((agent, hello))
    }

    /// Starts the server in the current way, waiting for the UiAutomation place if another client just left it.
    fn launch(&mut self, call: &Call) -> Result<Hello, Unstarted> {
        let deadline = Instant::now() + PLACE_FREES;
        loop {
            let limited = call.capped(START);
            let launched = self.launch_once(&limited).and_then(|()| {
                let answer = self.send(Operation::Hello, &Arguments::default(), &limited)?.map_err(|(_, failure)| failure)?;
                Ok(Reader::new(&answer).hello()?)
            });
            match launched {
                Err(Unstarted { failure, .. }) if failure.message.contains(PLACE_TAKEN) && Instant::now() < deadline => call.wait(PLACE_RETRY)?,
                Err(Unstarted { failure, refused }) => {
                    self.link = None;
                    call.check()?;
                    let refused = refused && !failure.message.contains(PLACE_TAKEN);
                    return Err(Unstarted { failure: did_not_start(failure), refused });
                }
                Ok(hello) => return Ok(hello),
            }
        }
    }

    fn launch_once(&mut self, call: &Call) -> Result<(), Unstarted> {
        let refused = |failure| Unstarted { failure, refused: true };
        self.link = None;
        let socket = socket_name();
        let command = match self.hosting {
            Hosting::AppProcess => {
                let dex = artifacts::dex_path();
                self.device.sync(call)?.push(artifacts::DEX, &dex, 0o644, call)?.map_err(refused)?;
                // Servers of other versions stay behind when the driver is updated.
                format!(
                    "for old in /data/local/tmp/e2e-android-*.dex; do [ \"$old\" = {dex} ] || rm -f \"$old\"; done; CLASSPATH={dex} exec app_process / {} {socket} 2>&1",
                    artifacts::MAIN_CLASS
                )
            }
            Hosting::Instrumentation => {
                self.install(call)?;
                format!("am instrument -w -r --no-hidden-api-checks -e socket {socket} {} 2>&1", artifacts::INSTRUMENTATION)
            }
        };
        let mut host = self.device.start(&command, call)?;
        host.line_after(READY, call).map_err(|failure| Unstarted { failure, refused: host.has_exited() })?;
        let socket = self.device.open(&format!("localabstract:{socket}"), call)?;
        self.link = Some(Link { socket, _host: host, inbox: Vec::new(), unanswered: None });
        Ok(())
    }

    fn install(&self, call: &Call) -> Outcome<()> {
        let listed = self.device.ask(&["package", "list", "packages", "--show-versioncode", artifacts::PACKAGE], call)?;
        let mut versions =
            listed.lines().filter_map(|line| line.trim().strip_prefix("package:")?.strip_prefix(artifacts::PACKAGE)?.strip_prefix(" versionCode:"));
        match versions.next() {
            Some(version) if version.trim() == artifacts::version_code().to_string() => return Ok(()),
            // Another version may be newer or signed with another key, and neither can be replaced in place.
            Some(_) => drop(self.device.cmd(&["package", "uninstall", artifacts::PACKAGE], call)?),
            None => {}
        }
        let size = artifacts::APK.len().to_string();
        let answer = self.device.cmd_with_file(&["package", "install", "-r", "-t", "-S", &size], artifacts::APK, artifacts::APK.len() as u64, call)?;
        if answer.contains("Success") { Ok(()) } else { Err(super::adb::said(call, "the server's APK was not installed", &answer)) }
    }

    /// Runs one operation, and answers with its bytes.
    pub fn request(&mut self, operation: Operation, arguments: &Arguments, call: &Call) -> Outcome<Vec<u8>> {
        self.attempt(operation, arguments, call)?.map_err(|(_, failure)| failure)
    }

    /// Runs one operation, and keeps a refusal of the device apart from a failure to reach it.
    pub fn attempt(&mut self, operation: Operation, arguments: &Arguments, call: &Call) -> Outcome<Result<Vec<u8>, (Refusal, DriverFailure)>> {
        self.catch_up(call)?;
        if !self.link.as_ref().is_some_and(|link| link.socket.is_open()) {
            self.launch(call).map_err(|unstarted| taken(unstarted.failure))?;
        }
        match self.send(operation, arguments, call) {
            // The end of the server shows only now. What changes nothing can be asked again.
            Err(_) if self.link.is_none() && !operation.changes() && call.check().is_ok() => {
                self.launch(call).map_err(|unstarted| taken(unstarted.failure))?;
                self.send(operation, arguments, call)
            }
            outcome => outcome,
        }
    }

    /// Waits until the server is done with what an earlier call left it with. A request sent before that would be carried out
    /// whenever the server gets to it, which can be after its own call ended.
    fn catch_up(&mut self, call: &Call) -> Outcome<()> {
        let Some(link) = &mut self.link else { return Ok(()) };
        let Some(id) = link.unanswered else { return Ok(()) };
        match link.receive(id, call) {
            Ok(_) => link.unanswered = None,
            // It ended with that request, and is started again for this one.
            Err(failure) if failure.code == DriverErrorCode::EngineFailure => self.link = None,
            Err(failure) if failure.code == DriverErrorCode::Timeout => {
                return Err(DriverFailure::new(failure.code, format!("{} ran out of time waiting for the device to finish an earlier call", call.label())));
            }
            Err(failure) => return Err(failure),
        }
        Ok(())
    }

    fn send(&mut self, operation: Operation, arguments: &Arguments, call: &Call) -> Outcome<Result<Vec<u8>, (Refusal, DriverFailure)>> {
        call.check()?;
        self.requests = self.requests.wrapping_add(1);
        let id = self.requests;
        let link = self.link.as_mut().ok_or_else(|| DriverFailure::engine(format!("{}: the server on the device is gone", call.label())))?;
        if let Err(failure) = link.socket.write_all(&protocol::request(id, operation, arguments), call) {
            // Part of a request may be on its way, and nothing can follow it.
            self.link = None;
            return Err(failure);
        }
        let reply = match link.receive(id, call) {
            Ok(reply) => reply,
            Err(failure) => {
                if failure.code == DriverErrorCode::EngineFailure {
                    self.link = None;
                } else {
                    link.unanswered = Some(id);
                }
                return Err(if operation.changes() { failure.delivered() } else { failure });
            }
        };
        Ok(reply.outcome.map_err(|(refusal, message)| {
            let failure = DriverFailure::new(refusal.code(), format!("{}: {message}", call.label()));
            (refusal, if reply.delivered { failure.delivered() } else { failure })
        }))
    }

    /// `for_snapshot` asks as well whether a window forbids captures, which takes a capture to tell.
    pub fn tree(&mut self, max_depth: Option<u32>, max_children: Option<u32>, for_snapshot: bool, call: &Call) -> Outcome<Tree> {
        let limit = |limit: Option<u32>| limit.map_or(-1, |limit| i32::try_from(limit).unwrap_or(i32::MAX));
        let arguments = Arguments::default().int(limit(max_depth)).int(limit(max_children)).flag(for_snapshot);
        let answer = self.request(Operation::Tree, &arguments, call)?;
        Reader::new(&answer).tree().map(fold_roles).map(hide_faded_drawings)
    }

    pub fn key(&mut self, code: i32, meta: i32, call: &Call) -> Outcome<()> {
        self.request(Operation::Key, &Arguments::default().int(code).int(meta), call).map(drop)
    }
}

impl Link {
    /// Waits for the reply to one request.
    fn receive(&mut self, id: u32, call: &Call) -> Outcome<Reply> {
        let mut chunk = vec![0; 64 * 1024];
        loop {
            while let Some((reply, length)) = protocol::reply(&self.inbox)? {
                self.inbox.drain(..length);
                if reply.id == id {
                    return Ok(reply);
                }
            }
            match self.socket.read_some(&mut chunk, call)? {
                0 => {
                    return Err(DriverFailure::engine(format!("{}: the server on the device ended", call.label()))
                        .with_hint("the device may have restarted, or another automation tool took its UiAutomation connection")
                        .retryable());
                }
                count => self.inbox.extend_from_slice(&chunk[..count]),
            }
        }
    }
}

/// Of a start whose call still has time. One that was slow may work the next time, and nothing of the request went out.
fn did_not_start(failure: DriverFailure) -> DriverFailure {
    let retryable = failure.retryable || failure.code == DriverErrorCode::Timeout;
    DriverFailure { code: DriverErrorCode::EngineFailure, delivered: false, retryable, ..failure }
}

fn taken(failure: DriverFailure) -> DriverFailure {
    if !failure.message.contains(PLACE_TAKEN) {
        return failure;
    }
    DriverFailure::engine("another automation tool is connected to the device, and Android allows one at a time")
        .with_hint("stop the other tool: uiautomator, Appium, Espresso, or another e2e run on this device")
        .retryable()
}

/// A name no other session has. It cannot be guessed either, though the server turns away everyone but adbd anyway.
fn socket_name() -> String {
    use std::hash::{BuildHasher, RandomState};
    let mut name = String::from("e2e-android-");
    // The seed of a hash map is random and differs each time.
    let _ = write!(name, "{:016x}", RandomState::new().hash_one(std::process::id()));
    name
}

#[cfg(test)]
pub mod tests;
