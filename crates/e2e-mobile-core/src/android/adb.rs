//! The ADB server's client protocol, spoken straight over TCP. No `adb` process runs per operation: one is started at most
//! when no server runs yet on this machine.

use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use std::ffi::OsString;
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, TryLockError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_PORT: u16 = 5037;

/// How long one read or write blocks before the call's token and deadline are looked at again.
const SLICE: Duration = Duration::from_millis(20);

/// How long each try to connect may take. A server on this machine takes under a millisecond and one behind a tunnel a few
/// hundred, but a container's way to its host loses about one connection in 300: that one never comes up, and the next does at
/// once. Nothing was sent yet, so trying again repeats nothing.
const CONNECT_TRIES: [Duration; 4] = [Duration::from_secs(1), Duration::from_secs(1), Duration::from_secs(2), Duration::from_secs(4)];

/// The largest `DATA` chunk a sync session takes.
const SYNC_CHUNK: usize = 64 * 1024;

/// More than any reason or text answer is, so a stream that is not ADB's cannot ask for gigabytes.
const MOST_REASON: usize = 1 << 20;

fn closed(what: &str) -> DriverFailure {
    DriverFailure::engine(format!("{what}: ADB closed the connection")).with_hint("check that the device is still connected with `adb devices`").retryable()
}

/// A socket that keeps to a call: it stops when the call is cancelled or out of time, wherever it is in a frame.
#[derive(Debug)]
pub struct Socket {
    stream: TcpStream,
}

impl Socket {
    pub fn connect(address: SocketAddr, limit: Duration, call: &Call) -> Outcome<std::io::Result<Self>> {
        call.check()?;
        let limit = call.remaining().min(limit).max(Duration::from_millis(1));
        Ok(TcpStream::connect_timeout(&address, limit).and_then(|stream| {
            stream.set_nodelay(true)?;
            stream.set_read_timeout(Some(SLICE))?;
            stream.set_write_timeout(Some(SLICE))?;
            Ok(Self { stream })
        }))
    }

    /// Reads what is there, waiting for the first byte. Zero is the end of the stream.
    pub fn read_some(&mut self, buffer: &mut [u8], call: &Call) -> Outcome<usize> {
        loop {
            call.check()?;
            match self.stream.read(buffer) {
                Ok(0) => {
                    call.check()?;
                    return Ok(0);
                }
                Ok(count) => return Ok(count),
                Err(error) if is_slice_over(&error) => call.check()?,
                // Not an end: whatever ran at the other side may or may not have finished.
                Err(error) if matches!(error.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {
                    call.check()?;
                    return Err(closed(call.label()));
                }
                Err(error) => return Err(DriverFailure::engine(format!("{}: reading from ADB failed: {error}", call.label()))),
            }
        }
    }

    pub fn read_exact(&mut self, buffer: &mut [u8], call: &Call) -> Outcome<()> {
        let mut filled = 0;
        while filled < buffer.len() {
            match self.read_some(&mut buffer[filled..], call)? {
                0 => return Err(closed(call.label())),
                count => filled += count,
            }
        }
        Ok(())
    }

    fn array<const N: usize>(&mut self, call: &Call) -> Outcome<[u8; N]> {
        let mut bytes = [0; N];
        self.read_exact(&mut bytes, call)?;
        Ok(bytes)
    }

    fn vec(&mut self, length: usize, call: &Call) -> Outcome<Vec<u8>> {
        let mut bytes = vec![0; length];
        self.read_exact(&mut bytes, call)?;
        Ok(bytes)
    }

    pub fn read_to_end(&mut self, call: &Call) -> Outcome<Vec<u8>> {
        let mut bytes = Vec::new();
        let mut chunk = [0; 16 * 1024];
        loop {
            match self.read_some(&mut chunk, call)? {
                0 => return Ok(bytes),
                count => bytes.extend_from_slice(&chunk[..count]),
            }
        }
    }

    pub fn write_all(&mut self, mut bytes: &[u8], call: &Call) -> Outcome<()> {
        while !bytes.is_empty() {
            call.check()?;
            match self.stream.write(bytes) {
                Ok(0) => return Err(closed(call.label())),
                Ok(count) => bytes = &bytes[count..],
                Err(error) if is_slice_over(&error) => {}
                Err(error) if matches!(error.kind(), ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {
                    return Err(closed(call.label()));
                }
                Err(error) => return Err(DriverFailure::engine(format!("{}: writing to ADB failed: {error}", call.label()))),
            }
        }
        Ok(())
    }

    /// Whether the other end is still there, without waiting.
    pub fn is_open(&self) -> bool {
        if self.stream.set_nonblocking(true).is_err() {
            return false;
        }
        let open = match self.stream.peek(&mut [0]) {
            Ok(count) => count > 0,
            Err(error) => error.kind() == ErrorKind::WouldBlock,
        };
        self.stream.set_nonblocking(false).is_ok() && open
    }

    /// One request of the smart socket: four hex digits of length, the payload, then `OKAY` or `FAIL` and a reason.
    fn request(&mut self, payload: &str, call: &Call) -> Outcome<()> {
        self.dispatch(payload, call)?
    }

    /// The same, with a request that never ran, as the inner failure, kept apart from one whose fate is unknown.
    fn dispatch(&mut self, payload: &str, call: &Call) -> Outcome<Outcome<()>> {
        if payload.len() > 0xffff {
            return Ok(Err(DriverFailure::invalid_argument(format!("{}: ADB takes a command of at most 65535 bytes, not {}", call.label(), payload.len()))));
        }
        // The server runs nothing it got a part of.
        if let Err(unsent) = self.write_all(format!("{:04x}{payload}", payload.len()).as_bytes(), call) {
            return Ok(Err(unsent));
        }
        match &self.array::<4>(call)? {
            b"OKAY" => Ok(Ok(())),
            b"FAIL" => Ok(Err(self.counted(call).map_or_else(|failure| failure, |reason| refused(&reason, call)))),
            other => Err(DriverFailure::engine(format!("{}: the ADB server answered {:?}", call.label(), String::from_utf8_lossy(other)))
                .with_hint("check that adbHost and adbPort name an ADB server, not a device")),
        }
    }

    /// Four hex digits of length, then the text.
    fn counted(&mut self, call: &Call) -> Outcome<String> {
        let digits = self.array::<4>(call)?;
        let length = std::str::from_utf8(&digits).ok().and_then(|digits| usize::from_str_radix(digits, 16).ok());
        let length = length.ok_or_else(|| DriverFailure::engine(format!("{}: the ADB server sent no length", call.label())))?;
        Ok(String::from_utf8_lossy(&self.vec(length, call)?).into_owned())
    }
}

/// Connects anew while tries are lost. Any other failure is an answer.
fn connect_persistently<T>(mut connect: impl FnMut(Duration) -> Outcome<std::io::Result<T>>) -> Outcome<std::io::Result<T>> {
    let [first, others @ ..] = CONNECT_TRIES;
    let mut last = connect(first)?;
    for limit in others {
        if !last.as_ref().is_err_and(|error| error.kind() == ErrorKind::TimedOut) {
            break;
        }
        last = connect(limit)?;
    }
    Ok(last)
}

/// Windows names a timed-out socket differently from the others.
pub(super) fn is_slice_over(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted)
}

/// Gives a `FAIL` of the ADB server the advice that fits it. The request never reached the device, so nothing changed.
fn refused(reason: &str, call: &Call) -> DriverFailure {
    let failure = DriverFailure::engine(format!("{}: ADB refused: {reason}", call.label()));
    if reason.contains("unauthorized") {
        failure.with_hint("unlock the device and accept its \"Allow USB debugging\" prompt")
    } else if reason.contains("offline") {
        failure.with_hint("the device is offline: reconnect its cable, or restart its emulator").retryable()
    } else if reason.contains("not found") {
        failure.with_hint("list the connected devices with `adb devices`")
    } else {
        failure
    }
}

/// The host, when it names one, and the port of `tcp:<port>` or `tcp:<host>:<port>`.
fn tcp_address(spec: &str) -> Option<(Option<&str>, u16)> {
    let address = spec.strip_prefix("tcp:")?;
    if let Ok(port) = address.parse() {
        return Some((None, port));
    }
    let (host, port) = address.rsplit_once(':')?;
    let host = host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(host);
    Some((Some(host).filter(|host| !host.is_empty()), port.parse().ok()?))
}

/// An ADB server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Server {
    host: String,
    port: u16,
    /// Nobody chose the address, so a server may be started there.
    may_start: bool,
}

impl Server {
    /// The server a session names, or else the one `adb` itself would use.
    pub fn new(host: Option<&str>, port: Option<u16>) -> Self {
        let variable = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        let [socket, env_host, env_port] = ["ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"].map(variable);
        Self::choose(host, port, socket.as_deref(), env_host.as_deref(), env_port.as_deref())
    }

    /// `adb` ignores `ADB_SERVER_SOCKET` once a host or a port is named, and prefers it to the other two variables.
    fn choose(host: Option<&str>, port: Option<u16>, socket: Option<&str>, env_host: Option<&str>, env_port: Option<&str>) -> Self {
        let socket = socket.filter(|_| host.is_none() && port.is_none());
        let (named, numbered) = match socket.map(|spec| (spec, tcp_address(spec))) {
            Some((_, Some((host, port)))) => (host, Some(port)),
            // A server that cannot be reached this way fails as what it is called, and never becomes the usual one.
            Some((spec, None)) => (Some(spec), None),
            None => (host.or(env_host), port.or_else(|| env_port.and_then(|port| port.parse().ok()))),
        };
        Self {
            host: named.unwrap_or("127.0.0.1").to_owned(),
            port: numbered.unwrap_or(DEFAULT_PORT),
            may_start: named.is_none() && numbered.is_none_or(|port| port == DEFAULT_PORT),
        }
    }

    pub fn address(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }

    /// What tells this server from the usual one, so nothing for that. The names of this machine are all one.
    pub fn qualifiers(&self) -> Vec<String> {
        let host = (!self.is_local()).then(|| self.host.to_ascii_lowercase());
        let port = (self.port != DEFAULT_PORT).then(|| self.port.to_string());
        [host, port].into_iter().flatten().collect()
    }

    /// Whether the server runs on this machine, and so its emulators do.
    pub fn is_local(&self) -> bool {
        self.host.eq_ignore_ascii_case("localhost") || self.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    }

    fn unreachable(&self, call: &Call, error: &dyn std::fmt::Display) -> DriverFailure {
        let hint = if self.may_start {
            "install Android's platform-tools, then run `adb start-server`"
        } else {
            "start the ADB server there, or check adbHost, adbPort, and ADB_SERVER_SOCKET"
        };
        DriverFailure::engine(format!("{}: no ADB server answers at {}: {error}", call.label(), self.address())).with_hint(hint).retryable()
    }

    fn try_connect(&self, call: &Call) -> Outcome<std::io::Result<Socket>> {
        // Windows drops a connection to a closed port of its own instead of refusing it, so one try tells that no server runs.
        if self.may_start && cfg!(windows) {
            return self.connect_once(CONNECT_TRIES[0], call);
        }
        connect_persistently(|limit| self.connect_once(limit, call))
    }

    fn connect_once(&self, limit: Duration, call: &Call) -> Outcome<std::io::Result<Socket>> {
        let addresses = match (self.host.as_str(), self.port).to_socket_addrs() {
            Ok(addresses) => addresses,
            Err(error) => return Ok(Err(error)),
        };
        let mut last = Err(std::io::Error::new(ErrorKind::NotFound, "the host has no address"));
        for address in addresses {
            last = Socket::connect(address, limit, call)?;
            if last.is_ok() {
                break;
            }
        }
        Ok(last)
    }

    pub fn connect(&self, call: &Call) -> Outcome<Socket> {
        match self.try_connect(call)? {
            Ok(socket) => Ok(socket),
            Err(error) if self.may_start && error.kind() == ErrorKind::ConnectionRefused => self.start(call),
            Err(error) if self.may_start && cfg!(windows) && error.kind() == ErrorKind::TimedOut => self.start(call),
            Err(error) => {
                call.check()?;
                Err(self.unreachable(call, &error))
            }
        }
    }

    /// Starts the server. Sessions that find it missing at the same time start it once.
    fn start(&self, call: &Call) -> Outcome<Socket> {
        static STARTING: Mutex<()> = Mutex::new(());
        let _turn = loop {
            match STARTING.try_lock() {
                Ok(turn) => break turn,
                Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                Err(TryLockError::WouldBlock) => call.wait(SLICE)?,
            }
        };
        if let Ok(socket) = self.try_connect(call)? {
            return Ok(socket);
        }
        let adb = adb_binary();
        let mut child = quiet(&adb).arg("start-server").spawn().map_err(|error| {
            DriverFailure::engine(format!("{}: could not run {}: {error}", call.label(), adb.to_string_lossy()))
                .with_hint("install Android's platform-tools and set ANDROID_HOME to the SDK that has them")
        })?;
        loop {
            match child.try_wait() {
                Ok(None) => {
                    if let Err(failure) = call.wait(SLICE) {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(failure);
                    }
                }
                Ok(Some(status)) if status.success() => break,
                Ok(Some(status)) => return Err(self.unreachable(call, &format!("`adb start-server` ended with {status}"))),
                Err(error) => return Err(self.unreachable(call, &error)),
            }
        }
        self.try_connect(call)?.map_err(|error| self.unreachable(call, &error))
    }

    fn query(&self, query: &str, call: &Call) -> Outcome<String> {
        let mut socket = self.connect(call)?;
        socket.request(query, call)?;
        socket.counted(call)
    }

    /// The protocol version of the server, in hex.
    pub fn version(&self, call: &Call) -> Outcome<String> {
        self.query("host:version", call)
    }

    pub fn devices(&self, call: &Call) -> Outcome<Vec<Listed>> {
        Ok(parse_devices(&self.query("host:devices-l", call)?))
    }

    /// Hands every change of the device list to `seen`, the present one first, until it answers. The server pushes them, so
    /// nothing polls.
    pub fn track_devices<T>(&self, call: &Call, mut seen: impl FnMut(&[Listed]) -> Outcome<Option<T>>) -> Outcome<T> {
        let mut socket = self.connect(call)?;
        socket.request("host:track-devices", call)?;
        loop {
            if let Some(found) = seen(&parse_devices(&socket.counted(call)?))? {
                return Ok(found);
            }
        }
    }

    pub fn device(&self, serial: &str, call: &Call) -> Outcome<Device> {
        let features = self.query(&format!("host-serial:{serial}:features"), call)?;
        Ok(Device { server: self.clone(), serial: serial.to_owned(), abb: features.split(',').any(|feature| feature.trim() == "abb_exec") })
    }
}

/// A process with nothing attached to it, so it neither holds a stream of this one nor writes on its terminal.
pub fn quiet(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// The Android SDKs this machine may have, the ones its environment names first.
pub fn sdk_roots() -> Vec<PathBuf> {
    let named = ["ANDROID_HOME", "ANDROID_SDK_ROOT"].into_iter().filter_map(std::env::var_os).filter(|root| !root.is_empty()).map(PathBuf::from);
    let usual = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|local| PathBuf::from(local).join("Android").join("Sdk"))
    } else {
        let sdk = if cfg!(target_os = "macos") { "Library/Android/sdk" } else { "Android/Sdk" };
        std::env::home_dir().map(|home| home.join(sdk))
    };
    named.chain(usual).collect()
}

/// A tool of the SDK, or its bare name for `PATH` to find.
pub fn sdk_tool(directory: &str, name: &str) -> OsString {
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let found = sdk_roots().into_iter().map(|root| root.join(directory).join(&file)).find(|path| path.is_file());
    found.map_or_else(|| file.into(), PathBuf::into_os_string)
}

pub fn adb_binary() -> OsString {
    sdk_tool("platform-tools", "adb")
}

/// One line of the device list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Listed {
    pub serial: String,
    /// `device` when it can be used; otherwise `offline`, `unauthorized`, and so on.
    pub state: String,
    pub model: Option<String>,
}

impl Listed {
    pub fn is_ready(&self) -> bool {
        self.state == "device"
    }
}

fn parse_devices(list: &str) -> Vec<Listed> {
    list.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let serial = words.next()?.to_owned();
            // `no permissions (...)` is a state of several words, and `host:track-devices` ends a line after the state.
            let state = words.next()?.to_owned();
            let model = words.find_map(|word| word.strip_prefix("model:")).map(|model| model.replace('_', " "));
            Some(Listed { serial, state, model })
        })
        .collect()
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Output {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub code: u8,
}

impl Output {
    /// Both streams as text, which is how a command reports what went wrong.
    pub fn text(&self) -> String {
        let text = [&self.stdout, &self.stderr].map(|bytes| String::from_utf8_lossy(bytes).trim().to_owned());
        text.join("\n").trim().to_owned()
    }
}

/// A device an ADB server reaches.
#[derive(Clone, Debug)]
pub struct Device {
    server: Server,
    serial: String,
    /// adbd runs a system service's command itself, with no shell and no process. Android 11 and later.
    abb: bool,
}

impl Device {
    pub fn serial(&self) -> &str {
        &self.serial
    }

    pub fn server(&self) -> &Server {
        &self.server
    }

    /// Opens a service of the device, and answers with its stream.
    pub fn open(&self, service: &str, call: &Call) -> Outcome<Socket> {
        let mut socket = self.reach(call)?;
        socket.request(service, call)?;
        Ok(socket)
    }

    fn reach(&self, call: &Call) -> Outcome<Socket> {
        let mut socket = self.server.connect(call)?;
        socket.request(&format!("host:transport:{}", self.serial), call)?;
        Ok(socket)
    }

    /// Runs a shell command, and answers with its output and its exit code.
    pub fn shell(&self, command: &str, call: &Call) -> Outcome<Output> {
        self.start(command, call)?.wait(call)
    }

    /// Runs a shell command that changes something, so a failure once it was sent is a delivered one.
    pub fn shell_change(&self, command: &str, call: &Call) -> Outcome<Output> {
        let mut socket = self.reach(call)?;
        socket.dispatch(&format!("shell,v2,raw:{command}"), call).map_err(DriverFailure::delivered)??;
        let ran = socket.write_all(&Shell::CLOSE_STDIN, call).and_then(|()| Shell::new(socket).wait(call));
        ran.map_err(DriverFailure::delivered)
    }

    /// Starts a shell command that runs until it is done or signalled.
    pub fn start(&self, command: &str, call: &Call) -> Outcome<Shell> {
        let mut socket = self.open(&format!("shell,v2,raw:{command}"), call)?;
        socket.write_all(&Shell::CLOSE_STDIN, call)?;
        Ok(Shell::new(socket))
    }

    /// Runs a system service's command that reads something, as `cmd` does, and answers with its text. The exit code is not
    /// to be had this way: adbd reports the same one for a success and a failure.
    pub fn ask(&self, arguments: &[&str], call: &Call) -> Outcome<String> {
        let mut socket = self.open(&self.cmd_service(arguments, call)?, call)?;
        let answer = socket.read_to_end(call)?;
        Ok(String::from_utf8_lossy(&answer).trim().to_owned())
    }

    /// Runs one that changes something, so a failure once it was sent is a delivered one.
    pub fn cmd(&self, arguments: &[&str], call: &Call) -> Outcome<String> {
        let service = self.cmd_service(arguments, call)?;
        let mut socket = self.reach(call)?;
        socket.dispatch(&service, call).map_err(DriverFailure::delivered)??;
        let answer = socket.read_to_end(call).map_err(DriverFailure::delivered)?;
        Ok(String::from_utf8_lossy(&answer).trim().to_owned())
    }

    fn cmd_service(&self, arguments: &[&str], call: &Call) -> Outcome<String> {
        if arguments.iter().any(|argument| argument.contains('\0')) {
            return Err(DriverFailure::invalid_argument(format!("{}: an argument holds a NUL character", call.label())));
        }
        Ok(if self.abb {
            format!("abb_exec:{}", arguments.join("\0"))
        } else {
            format!("exec:cmd {} 2>&1", arguments.iter().map(|argument| quote(argument)).collect::<Vec<_>>().join(" "))
        })
    }

    /// Runs a command that reads a file from its input, such as an install that streams its APK.
    pub fn cmd_with_file(&self, arguments: &[&str], mut file: impl Read, size: u64, call: &Call) -> Outcome<String> {
        let mut socket = self.open(&self.cmd_service(arguments, call)?, call)?;
        let mut chunk = vec![0; SYNC_CHUNK];
        let mut left = size;
        while left > 0 {
            call.check()?;
            let want = chunk.len().min(usize::try_from(left).unwrap_or(usize::MAX));
            let count = file.read(&mut chunk[..want]).map_err(|error| DriverFailure::engine(format!("{}: could not read the file: {error}", call.label())))?;
            if count == 0 {
                return Err(DriverFailure::engine(format!("{}: the file got shorter while it was read", call.label())));
            }
            if let Err(failure) = socket.write_all(&chunk[..count], call) {
                // The command ended before it read everything, and says why.
                call.check()?;
                let reason = String::from_utf8_lossy(&socket.read_to_end(call).unwrap_or_default()).trim().to_owned();
                // It cannot have used a file it did not get to the end of.
                let unknown = left == count as u64;
                return match reason.is_empty() {
                    true => Err(if unknown { failure.delivered() } else { failure }),
                    false => Ok(reason),
                };
            }
            left -= count as u64;
        }
        let answer = socket.read_to_end(call).map_err(DriverFailure::delivered)?;
        Ok(String::from_utf8_lossy(&answer).trim().to_owned())
    }

    pub fn sync(&self, call: &Call) -> Outcome<Sync> {
        Ok(Sync { socket: self.open("sync:", call)? })
    }
}

/// Makes one word of a shell command out of any text.
pub fn quote(word: &str) -> String {
    format!("'{}'", word.replace('\'', r"'\''"))
}

/// A running shell command. Its stream is packets: a channel, a little-endian length, and data.
pub struct Shell {
    socket: Socket,
    output: Output,
    /// The part of a packet that arrived.
    pending: Vec<u8>,
    ended: bool,
}

impl Shell {
    const STDOUT: u8 = 1;
    const STDERR: u8 = 2;
    const EXIT: u8 = 3;
    /// A packet of no bytes on the channel that ends the command's input.
    const CLOSE_STDIN: [u8; 5] = [4, 0, 0, 0, 0];

    fn new(socket: Socket) -> Self {
        Self { socket, output: Output::default(), pending: Vec::new(), ended: false }
    }

    /// Takes in what arrived, waiting for something. True once the command ended.
    fn advance(&mut self, call: &Call) -> Outcome<bool> {
        if self.ended {
            return Ok(true);
        }
        let mut chunk = [0; 16 * 1024];
        let count = self.socket.read_some(&mut chunk, call)?;
        if count == 0 {
            return Err(closed(call.label()));
        }
        self.pending.extend_from_slice(&chunk[..count]);
        Ok(self.unpack())
    }

    fn unpack(&mut self) -> bool {
        let mut at = 0;
        while let Some((header, rest)) = self.pending[at..].split_first_chunk::<5>() {
            let length = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
            let Some(data) = rest.get(..length) else { break };
            match header[0] {
                Self::STDOUT => self.output.stdout.extend_from_slice(data),
                Self::STDERR => self.output.stderr.extend_from_slice(data),
                Self::EXIT => {
                    self.output.code = data.first().copied().unwrap_or(u8::MAX);
                    self.ended = true;
                }
                _ => {}
            }
            at += 5 + length;
        }
        self.pending.drain(..at);
        self.ended
    }

    /// Waits for a line with `marker` in it, and answers with what follows the marker. A command that ends before it prints
    /// one fails with what it said.
    pub fn line_after(&mut self, marker: &str, call: &Call) -> Outcome<String> {
        loop {
            let text = String::from_utf8_lossy(&self.output.stdout);
            let line = text.split_inclusive('\n').filter(|line| line.ends_with('\n')).find_map(|line| line.split_once(marker));
            if let Some((_, rest)) = line {
                return Ok(rest.trim().to_owned());
            }
            if self.ended {
                return Err(DriverFailure::engine(format!("{}: the command on the device ended: {}", call.label(), self.output.text())));
            }
            self.advance(call)?;
        }
    }

    /// Whether the command was seen to end, which a lost connection does not tell.
    pub fn has_exited(&self) -> bool {
        self.ended
    }

    /// Whether the command ended, without waiting for it.
    pub fn has_ended(&mut self) -> bool {
        if self.ended || self.socket.stream.set_nonblocking(true).is_err() {
            return true;
        }
        let mut chunk = [0; 4096];
        let read = self.socket.stream.read(&mut chunk);
        if self.socket.stream.set_nonblocking(false).is_err() {
            return true;
        }
        match read {
            Ok(0) => true,
            Ok(count) => {
                self.pending.extend_from_slice(&chunk[..count]);
                self.unpack()
            }
            Err(error) => error.kind() != ErrorKind::WouldBlock,
        }
    }

    fn wait(mut self, call: &Call) -> Outcome<Output> {
        self.wait_end(call)?;
        Ok(self.output)
    }

    /// Waits for the end, and can be asked again when the call runs out first.
    pub fn wait_end(&mut self, call: &Call) -> Outcome<&Output> {
        while !self.advance(call)? {}
        Ok(&self.output)
    }
}

/// A file transfer session, good for any number of files.
pub struct Sync {
    socket: Socket,
}

impl Sync {
    fn packet(id: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut packet = Vec::with_capacity(8 + payload.len());
        packet.extend_from_slice(id);
        packet.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        packet.extend_from_slice(payload);
        packet
    }

    fn header(&mut self, call: &Call) -> Outcome<([u8; 4], u32)> {
        let [a, b, c, d, length @ ..] = self.socket.array::<8>(call)?;
        Ok(([a, b, c, d], u32::from_le_bytes(length)))
    }

    /// What the device says against a transfer, as long as it says something.
    fn refusal(&mut self, id: [u8; 4], length: u32, call: &Call) -> Outcome<DriverFailure> {
        if &id != b"FAIL" || length as usize > MOST_REASON {
            return Err(DriverFailure::engine(format!("{}: the file transfer lost its place", call.label())));
        }
        let reason = self.socket.vec(length as usize, call)?;
        Ok(DriverFailure::engine(format!("{}: {}", call.label(), String::from_utf8_lossy(&reason))))
    }

    /// The size of a file, or `None` when it is not there. Files past 4 GB wrap.
    pub fn size(&mut self, path: &str, call: &Call) -> Outcome<Option<u32>> {
        self.socket.write_all(&Self::packet(b"STAT", path.as_bytes()), call)?;
        let [_, _, _, _, mode @ .., s0, s1, s2, s3, _, _, _, _] = self.socket.array::<16>(call)?;
        Ok((mode != [0; 4]).then(|| u32::from_le_bytes([s0, s1, s2, s3])))
    }

    /// Copies a file to the device, whose refusal is the inner failure, kept apart from a transfer that got lost.
    pub fn push(&mut self, data: &[u8], path: &str, mode: u32, call: &Call) -> Outcome<Outcome<()>> {
        const REGULAR_FILE: u32 = 0o100_000;
        let mut frames = Self::packet(b"SEND", format!("{path},{}", REGULAR_FILE | mode).as_bytes());
        for chunk in data.chunks(SYNC_CHUNK) {
            frames.extend_from_slice(&Self::packet(b"DATA", chunk));
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs() as u32);
        frames.extend_from_slice(b"DONE");
        frames.extend_from_slice(&now.to_le_bytes());
        self.socket.write_all(&frames, call)?;
        match self.header(call)? {
            (id, _) if &id == b"OKAY" => Ok(Ok(())),
            (id, length) => self.refusal(id, length, call).map(Err),
        }
    }

    /// Copies a file of the device to this machine.
    pub fn pull(&mut self, path: &str, to: &Path, call: &Call) -> Outcome<()> {
        let unwritable = |error: std::io::Error| DriverFailure::engine(format!("{}: could not write {}: {error}", call.label(), to.display()));
        let mut file = File::create(to).map_err(unwritable)?;
        self.socket.write_all(&Self::packet(b"RECV", path.as_bytes()), call)?;
        loop {
            match self.header(call)? {
                (id, length) if &id == b"DATA" && length as usize <= SYNC_CHUNK => {
                    let data = self.socket.vec(length as usize, call)?;
                    file.write_all(&data).map_err(unwritable)?;
                }
                (id, _) if &id == b"DONE" => return file.flush().map_err(unwritable),
                (id, length) => return Err(self.refusal(id, length, call)?),
            }
        }
    }
}

/// A failure of the device's own command, with what it said.
pub fn said(call: &Call, what: &str, text: &str) -> DriverFailure {
    let text = if text.is_empty() { "it gave no reason" } else { text };
    DriverFailure::new(DriverErrorCode::EngineFailure, format!("{}: {what}: {text}", call.label()))
}

#[cfg(test)]
pub mod tests;
