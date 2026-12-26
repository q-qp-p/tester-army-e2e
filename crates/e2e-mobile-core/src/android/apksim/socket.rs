//! The control socket of a running engine: a line out, then `OK <bytes>` and as many bytes, or `ERR <reason>`.
//!
//! The engine serves one connection at a time, and an idle one keeps everybody else waiting. So each command has its own.

use crate::android::adb::is_slice_over;
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use std::io::{Error, ErrorKind, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long one read or write blocks before the call's token and deadline are looked at again.
const SLICE: Duration = Duration::from_millis(20);

/// How long an engine has to say that it is there.
const PING: Duration = Duration::from_millis(500);

/// How long an engine whose queue is full is left alone. Linux says that the queue is full, and macOS refuses the connection, as
/// it does when nobody listens.
const QUEUE_FULL: Duration = Duration::from_millis(10);

const NO_APP_YET: &str = "no app process in this instance";

const MOST_HEADER: usize = 32;
const MOST_REASON: usize = 8 * 1024;
const MOST_PAYLOAD: usize = 64 << 20;

pub struct Control {
    path: PathBuf,
}

/// Why a command has no answer.
enum Lost {
    /// It never went out whole, so nothing ran.
    Unsent(DriverFailure),
    /// It may have run.
    Unanswered(DriverFailure),
    /// The engine said no. The reason can quote the command.
    Refused(String),
}

fn not_running(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: no app runs in the apksim instance", call.label())).with_hint("open the app first")
}

fn ended(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: the app ended before it answered", call.label()))
}

impl Control {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    fn connect(&self, call: &Call) -> Outcome<UnixStream> {
        let mut again = true;
        loop {
            call.check()?;
            let error = match dial(&self.path) {
                Ok(stream) => match connected(&stream, call)? {
                    Ok(()) => return Ok(stream),
                    Err(error) => error,
                },
                Err(error) => error,
            };
            match error {
                error if is_slice_over(&error) => call.wait(QUEUE_FULL)?,
                error if error.kind() == ErrorKind::ConnectionRefused && again => {
                    again = false;
                    call.wait(QUEUE_FULL)?;
                }
                error if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => return Err(not_running(call)),
                error if error.kind() == ErrorKind::InvalidInput => {
                    return Err(DriverFailure::invalid_config(format!("{}: the path of the apksim instance is too long for a socket", call.label()))
                        .with_hint("give the instance a shorter name, or set DROIDSIM_ROOT to a shorter path"));
                }
                error => return Err(DriverFailure::engine(format!("{}: could not reach the apksim instance: {error}", call.label()))),
            }
        }
    }

    fn exchange(&self, command: &str, call: &Call) -> Result<Vec<u8>, Lost> {
        if command.contains(['\r', '\n', '\0']) {
            return Err(Lost::Unsent(DriverFailure::invalid_argument(format!("{}: a control character is in the way of the command", call.label()))));
        }
        let mut stream = self.connect(call).map_err(Lost::Unsent)?;
        // The engine runs a line once its end is there.
        write_all(&mut stream, format!("{command}\n").as_bytes(), call).map_err(Lost::Unsent)?;
        let lost = Lost::Unanswered;
        let strange = || lost(DriverFailure::engine(format!("{}: the apksim engine sent no answer this driver knows", call.label())));
        let mut bytes = Vec::with_capacity(4096);
        let end = loop {
            if let Some(end) = bytes.iter().position(|byte| *byte == b'\n') {
                break end;
            }
            let most = if bytes.starts_with(b"ERR ") { MOST_REASON } else { MOST_HEADER };
            if bytes.len() > most {
                return Err(strange());
            }
            if read_some(&mut stream, &mut bytes, call).map_err(lost)? == 0 {
                return Err(lost(ended(call)));
            }
        };
        let mut payload = bytes.split_off(end + 1);
        let header = String::from_utf8_lossy(&bytes[..end]).into_owned();
        if let Some(reason) = header.strip_prefix("ERR") {
            return Err(Lost::Refused(reason.trim().to_owned()));
        }
        let length = header.strip_prefix("OK ").filter(|_| end <= MOST_HEADER).and_then(|length| length.parse::<usize>().ok());
        let length = length.filter(|length| *length <= MOST_PAYLOAD).ok_or_else(strange)?;
        payload.reserve_exact(length.saturating_sub(payload.len()));
        while payload.len() < length {
            if read_some(&mut stream, &mut payload, call).map_err(lost)? == 0 {
                return Err(lost(ended(call)));
            }
        }
        payload.truncate(length);
        Ok(payload)
    }

    /// A command that changes nothing.
    pub fn read(&self, command: &str, call: &Call) -> Outcome<Vec<u8>> {
        self.exchange(command, call).map_err(|lost| match lost {
            Lost::Unsent(failure) | Lost::Unanswered(failure) => failure,
            Lost::Refused(reason) => DriverFailure::engine(format!("{}: the apksim engine refused `{command}`: {reason}", call.label())),
        })
    }

    pub fn read_text(&self, command: &str, call: &Call) -> Outcome<String> {
        self.read(command, call).map(|answer| String::from_utf8_lossy(&answer).into_owned())
    }

    /// A command that changes the app or the engine, and carries nothing of the user's.
    pub fn act(&self, command: &str, call: &Call) -> Outcome<String> {
        let refused = |reason: String| DriverFailure::engine(format!("{}: the apksim engine refused `{command}`: {reason}", call.label())).delivered();
        let answer = self.change(command, call, refused)?;
        if failed(&answer) { Err(DriverFailure::engine(format!("{}: the app did not take `{command}`", call.label())).delivered()) } else { Ok(answer) }
    }

    /// A command that carries what the user typed or a link, which no failure repeats: `refused` says what is wrong instead of
    /// the engine. It answers `OK` when a field refuses a text, and says so in the last word.
    pub fn deliver(&self, command: &str, refused: impl Fn() -> DriverFailure, call: &Call) -> Outcome<String> {
        let answer = self.change(command, call, |_| refused().delivered())?;
        if failed(&answer) { Err(refused().delivered()) } else { Ok(answer) }
    }

    fn change(&self, command: &str, call: &Call, refused: impl FnOnce(String) -> DriverFailure) -> Outcome<String> {
        let answer = self.exchange(command, call).map_err(|lost| match lost {
            Lost::Unsent(failure) => failure,
            Lost::Unanswered(failure) => failure.delivered(),
            // The engine answers before the app in it is there.
            Lost::Refused(reason) if reason.contains(NO_APP_YET) => not_running(call),
            Lost::Refused(reason) => refused(reason),
        })?;
        Ok(String::from_utf8_lossy(&answer).into_owned())
    }

    /// Whether an engine is there. One that hangs is not.
    pub fn answers(&self, call: &Call) -> Outcome<bool> {
        let limited = call.capped(PING);
        let pong = self.exchange("ping", &limited).is_ok_and(|answer| answer.trim_ascii() == b"pong");
        call.check()?;
        Ok(pong)
    }

    /// Whether something listens, though it may be too busy to answer. This waits for nothing.
    pub fn listens(&self) -> bool {
        dial(&self.path).map_or_else(|error| is_slice_over(&error), |_| true)
    }
}

/// Asks for a connection and does not wait for it. `UnixStream::connect` sleeps on Linux while the queue is full, which is for
/// good when the engine takes no connection any more.
fn dial(path: &Path) -> std::io::Result<UnixStream> {
    let name = path.as_os_str().as_bytes();
    // SAFETY: an address is plain data, for which zeros are a value.
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if name.len() >= address.sun_path.len() || name.contains(&0) {
        return Err(ErrorKind::InvalidInput.into());
    }
    address.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (to, from) in address.sun_path.iter_mut().zip(name) {
        *to = *from as libc::c_char;
    }
    let stream = socket()?;
    stream.set_nonblocking(true)?;
    // SAFETY: the address is as long as it says, and its path ends with a zero.
    let asked = unsafe { libc::connect(stream.as_raw_fd(), (&raw const address).cast(), size_of_val(&address) as libc::socklen_t) };
    let error = Error::last_os_error();
    if asked == 0 || error.raw_os_error() == Some(libc::EINPROGRESS) { Ok(stream) } else { Err(error) }
}

/// A socket that no child process inherits.
fn socket() -> std::io::Result<UnixStream> {
    #[cfg(target_os = "linux")]
    const KIND: libc::c_int = libc::SOCK_STREAM | libc::SOCK_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    const KIND: libc::c_int = libc::SOCK_STREAM;
    // SAFETY: takes no memory of this process.
    let number = unsafe { libc::socket(libc::AF_UNIX, KIND, 0) };
    if number == -1 {
        return Err(Error::last_os_error());
    }
    // SAFETY: the socket was just made, so nothing else owns it.
    let stream = unsafe { UnixStream::from_raw_fd(number) };
    #[cfg(target_os = "macos")]
    {
        let on: libc::c_int = 1;
        // SAFETY: the socket is open, and the option is as long as it says. An engine that hangs up is an error here, no signal.
        let set = unsafe {
            libc::fcntl(number, libc::F_SETFD, libc::FD_CLOEXEC) != -1
                && libc::setsockopt(number, libc::SOL_SOCKET, libc::SO_NOSIGPIPE, (&raw const on).cast(), size_of_val(&on) as libc::socklen_t) != -1
        };
        if !set {
            return Err(Error::last_os_error());
        }
    }
    Ok(stream)
}

/// Waits until the connection is there, and gives each read and write on it a limit.
fn connected(stream: &UnixStream, call: &Call) -> Outcome<std::io::Result<()>> {
    let mut asked = libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLOUT, revents: 0 };
    loop {
        // SAFETY: `asked` is the one entry it is said to be.
        match unsafe { libc::poll(&raw mut asked, 1, SLICE.as_millis() as libc::c_int) } {
            0 => call.check()?,
            -1 => match Error::last_os_error() {
                error if is_slice_over(&error) => call.check()?,
                error => return Ok(Err(error)),
            },
            _ => break,
        }
    }
    let ready = || {
        stream.take_error()?.map_or(Ok(()), Err)?;
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(SLICE))?;
        stream.set_write_timeout(Some(SLICE))
    };
    Ok(ready())
}

fn failed(answer: &str) -> bool {
    answer.split_whitespace().next_back() == Some("FAILED")
}

fn write_all(stream: &mut UnixStream, mut bytes: &[u8], call: &Call) -> Outcome<()> {
    while !bytes.is_empty() {
        call.check()?;
        match stream.write(bytes) {
            Ok(0) => return Err(ended(call)),
            Ok(count) => bytes = &bytes[count..],
            Err(error) if is_slice_over(&error) => {}
            Err(error) if matches!(error.kind(), ErrorKind::BrokenPipe | ErrorKind::ConnectionReset) => return Err(ended(call)),
            Err(error) => return Err(DriverFailure::engine(format!("{}: writing to the apksim engine failed: {error}", call.label()))),
        }
    }
    Ok(())
}

/// Appends what is there, waiting for the first byte. Zero is the end of the stream.
fn read_some(stream: &mut UnixStream, bytes: &mut Vec<u8>, call: &Call) -> Outcome<usize> {
    let mut chunk = [0; 64 * 1024];
    loop {
        call.check()?;
        match stream.read(&mut chunk) {
            Ok(count) => {
                bytes.extend_from_slice(&chunk[..count]);
                return Ok(count);
            }
            Err(error) if is_slice_over(&error) => {}
            Err(error) if error.kind() == ErrorKind::ConnectionReset => return Ok(0),
            Err(error) => return Err(DriverFailure::engine(format!("{}: reading from the apksim engine failed: {error}", call.label()))),
        }
    }
}
