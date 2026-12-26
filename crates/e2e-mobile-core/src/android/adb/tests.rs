use super::*;
use crate::call::CancelToken;
use std::net::TcpListener;
use std::sync::Arc;
use std::thread;

/// An ADB server that answers from a script. `answer` gets each service a connection asks for, after its `OKAY` was sent.
pub struct FakeAdb {
    pub server: Server,
    asked: Arc<Mutex<Vec<String>>>,
}

pub fn read_exact(stream: &mut TcpStream, count: usize) -> Vec<u8> {
    let mut bytes = vec![0; count];
    stream.read_exact(&mut bytes).unwrap_or_default();
    bytes
}

fn ask_of(stream: &mut TcpStream) -> Option<String> {
    let mut digits = [0; 4];
    stream.read_exact(&mut digits).ok()?;
    let length = usize::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?;
    String::from_utf8(read_exact(stream, length)).ok()
}

fn finish(mut stream: TcpStream) {
    // Winsock resets a socket dropped with unread bytes or right after a write, discarding what the server already sent.
    // On Unix a few tests set SO_LINGER=0 on the stream to force a reset on drop, so leave Unix drop untouched.
    #[cfg(windows)]
    {
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
        let _ = std::io::copy(&mut stream, &mut std::io::sink());
    }
    #[cfg(not(windows))]
    let _ = &mut stream;
}

impl FakeAdb {
    pub fn new(answer: impl Fn(&str, &mut TcpStream) + Send + std::marker::Sync + 'static) -> Self {
        Self::refusing(|_| None, answer)
    }

    /// The same, but a service that `refuse` has a reason for gets `FAIL` instead.
    pub fn refusing(
        refuse: impl Fn(&str) -> Option<&'static str> + Send + std::marker::Sync + 'static,
        answer: impl Fn(&str, &mut TcpStream) + Send + std::marker::Sync + 'static,
    ) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let server = Server { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port(), may_start: false };
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (log, script) = (asked.clone(), Arc::new((refuse, answer)));
        thread::spawn(move || {
            for stream in listener.incoming() {
                let (log, script, mut stream) = (log.clone(), script.clone(), stream.unwrap());
                thread::spawn(move || {
                    while let Some(service) = ask_of(&mut stream) {
                        log.lock().unwrap().push(service.clone());
                        if let Some(reason) = script.0(&service) {
                            let _ = write!(stream, "FAIL{:04x}{reason}", reason.len());
                            finish(stream);
                            return;
                        }
                        let _ = stream.write_all(b"OKAY");
                        if !service.starts_with("host:transport:") {
                            if service.ends_with(":features") {
                                let _ = stream.write_all(b"0011shell_v2,abb_exec");
                            } else {
                                script.1(&service, &mut stream);
                            }
                            finish(stream);
                            return;
                        }
                    }
                });
            }
        });
        Self { server, asked }
    }

    pub fn device(&self) -> Device {
        self.server.device("emulator-5554", &call(5000)).unwrap()
    }

    /// The services asked for, without the ones that only reach a device.
    pub fn services(&self) -> Vec<String> {
        self.asked.lock().unwrap().iter().filter(|service| !service.starts_with("host")).cloned().collect()
    }
}

pub fn call(ms: u64) -> Call {
    Call::new("test", Duration::from_millis(ms), CancelToken::default())
}

pub fn packet(channel: u8, data: &[u8]) -> Vec<u8> {
    [&[channel][..], &(data.len() as u32).to_le_bytes(), data].concat()
}

#[test]
fn the_device_list_keeps_devices_that_cannot_be_used() {
    let list = "emulator-5554          device product:sdk_gphone64 model:sdk_gphone64_arm64 device:emu64a transport_id:2\n\
                R58M123                unauthorized usb:1-1 transport_id:3\n\
                10.0.0.2:5555          offline\n\
                8XV7N18\tno permissions (missing udev rules?); see [http://developer.android.com/tools/device.html]\n";
    let listed = parse_devices(list);
    let read: Vec<_> = listed.iter().map(|device| (device.serial.as_str(), device.state.as_str(), device.model.as_deref(), device.is_ready())).collect();
    assert_eq!(
        read,
        [
            ("emulator-5554", "device", Some("sdk gphone64 arm64"), true),
            ("R58M123", "unauthorized", None, false),
            ("10.0.0.2:5555", "offline", None, false),
            ("8XV7N18", "no", None, false),
        ]
    );
}

#[test]
fn only_an_address_nobody_chose_may_have_a_server_started() {
    let choose = |host, port, env_host, env_port| {
        let server = Server::choose(host, port, None, env_host, env_port);
        (server.address(), server.may_start, server.is_local())
    };
    assert_eq!(choose(None, None, None, None), ("127.0.0.1:5037".into(), true, true));
    assert_eq!(choose(Some("10.1.2.3"), Some(6000), Some("other"), Some("7000")), ("10.1.2.3:6000".into(), false, false));
    assert_eq!(choose(None, None, Some("sandbox.example"), Some("7000")), ("sandbox.example:7000".into(), false, false));
    assert_eq!(choose(Some("127.0.0.1"), None, None, None), ("127.0.0.1:5037".into(), false, true));
    assert_eq!(choose(None, Some(5038), None, None), ("127.0.0.1:5038".into(), false, true));
}

#[test]
fn the_socket_of_adb_goes_before_its_other_variables_and_after_a_named_server() {
    let choose = |host, port, socket| {
        let server = Server::choose(host, port, Some(socket), Some("other"), Some("7000"));
        (server.address(), server.may_start)
    };
    assert_eq!(choose(None, None, "tcp:sandbox.example:6000"), ("sandbox.example:6000".into(), false));
    assert_eq!(choose(None, None, "tcp:[::1]:6000"), ("::1:6000".into(), false));
    assert_eq!([choose(None, None, "tcp:6000"), choose(None, None, "tcp:5037")], [("127.0.0.1:6000".into(), false), ("127.0.0.1:5037".into(), true)]);
    assert_eq!(choose(Some("10.1.2.3"), None, "tcp:6000"), ("10.1.2.3:7000".into(), false));
    assert_eq!(choose(None, Some(5038), "tcp:6000"), ("other:5038".into(), false));
    for spec in ["localfilesystem:/tmp/adb.sock", "tcp:sandbox.example"] {
        let (address, may_start) = choose(None, None, spec);
        assert!(address.starts_with(spec) && !may_start, "{address}: the usual server is not the one that was asked for");
    }
}

#[test]
fn a_server_is_claimed_by_where_it_is_and_not_by_what_named_it() {
    let qualifiers = |host, port, env_host, env_port| Server::choose(host, port, None, env_host, env_port).qualifiers();
    let usual: [String; 0] = [];
    for (host, port) in [(None, None), (Some("localhost"), None), (Some("LOCALHOST"), Some(5037)), (Some("127.0.0.1"), None), (Some("::1"), None)] {
        assert_eq!(qualifiers(host, port, None, None), usual);
        assert_eq!(qualifiers(None, None, host, port.map(|_| "5037")), usual);
    }
    // The same one, once through the environment and once by its name.
    assert_eq!(qualifiers(None, None, Some("Sandbox.example"), Some("7000")), ["sandbox.example", "7000"]);
    assert_eq!(qualifiers(Some("sandbox.example"), Some(7000), None, None), ["sandbox.example", "7000"]);
    assert_eq!(qualifiers(Some("127.0.0.1"), Some(5037), Some("sandbox.example"), Some("7000")), usual);
}

#[test]
fn the_server_pushes_device_changes_until_the_wanted_one_comes() {
    let adb = FakeAdb::new(|_, stream| {
        for list in ["", "emulator-5554\toffline\n", "emulator-5554\tdevice\n"] {
            write!(stream, "{:04x}{list}", list.len()).unwrap();
        }
    });
    let mut lists = 0;
    let found = adb.server.track_devices(&call(5000), |devices| {
        lists += 1;
        Ok(devices.iter().find(|device| device.is_ready()).map(|device| device.serial.clone()))
    });
    assert_eq!((found.unwrap().as_str(), lists), ("emulator-5554", 3));
}

#[test]
fn a_refusal_of_the_server_says_what_to_do_and_changed_nothing() {
    let refused = |reason: &'static str| {
        let adb = FakeAdb::refusing(move |service| service.starts_with("abb_exec").then_some(reason), |_, _| {});
        adb.device().cmd(&["package", "clear", "app"], &call(5000)).unwrap_err()
    };
    let offline = refused("device offline");
    assert_eq!((offline.code, offline.retryable, offline.delivered), (DriverErrorCode::EngineFailure, true, false));
    assert!(offline.message.contains("device offline"), "{}", offline.message);
    assert!(refused("device unauthorized.").hint.unwrap().contains("Allow USB debugging"));
}

#[test]
fn arguments_reach_a_service_as_they_are() {
    let echo = |_: &str, stream: &mut TcpStream| stream.write_all(b" done \n").unwrap();
    let adb = FakeAdb::new(echo);
    let device = adb.device();
    assert_eq!(device.ask(&["activity", "it's; rm -rf $HOME"], &call(5000)).unwrap(), "done");
    // Without `abb_exec` a shell reads the words.
    let old = Device { abb: false, ..device };
    old.ask(&["activity", "it's; rm -rf $HOME"], &call(5000)).unwrap();
    assert_eq!(adb.services(), ["abb_exec:activity\0it's; rm -rf $HOME", r"exec:cmd 'activity' 'it'\''s; rm -rf $HOME' 2>&1"]);
    assert_eq!(old.ask(&["a\0b"], &call(5000)).unwrap_err().code, DriverErrorCode::InvalidArgument);
}

#[test]
fn a_shell_command_is_unpacked_however_its_packets_arrive() {
    let adb = FakeAdb::new(|_, stream| {
        // `kIdCloseStdin` of AOSP's `shell_service.h`, next to 3 for `kIdExit`.
        assert_eq!(read_exact(stream, 5), [4, 0, 0, 0, 0]);
        let packets = [packet(1, b"pid=42\nou"), packet(2, b"oops"), packet(1, b"t"), packet(3, &[7])].concat();
        for piece in packets.chunks(3) {
            stream.write_all(piece).unwrap();
            stream.flush().unwrap();
        }
    });
    let device = adb.device();
    assert_eq!(device.shell("run", &call(5000)).unwrap(), Output { stdout: b"pid=42\nout".into(), stderr: b"oops".into(), code: 7 });
    let mut shell = device.start("run", &call(5000)).unwrap();
    assert_eq!(shell.line_after("pid=", &call(5000)).unwrap(), "42");
    let ended = shell.line_after("never=", &call(5000)).unwrap_err();
    assert!(ended.message.contains("oops"), "{}", ended.message);
    assert_eq!(shell.wait_end(&call(5000)).unwrap().code, 7);
}

#[test]
fn a_file_is_pushed_in_chunks_a_device_takes() {
    let data: Vec<u8> = (0..SYNC_CHUNK + 10).map(|at| at as u8).collect();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let received = sent.clone();
    let adb = FakeAdb::new(move |service, stream| {
        assert_eq!(service, "sync:");
        let mut packets = Vec::new();
        loop {
            let header = read_exact(stream, 8);
            let length = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
            if &header[..4] == b"DONE" {
                break;
            }
            packets.push((String::from_utf8(header[..4].into()).unwrap(), read_exact(stream, length)));
        }
        *received.lock().unwrap() = packets;
        stream.write_all(b"OKAY\0\0\0\0").unwrap();
    });
    adb.device().sync(&call(5000)).unwrap().push(&data, "/data/local/tmp/x.dex", 0o644, &call(5000)).unwrap().unwrap();
    let packets = sent.lock().unwrap();
    assert_eq!(packets[0], ("SEND".into(), b"/data/local/tmp/x.dex,33188".to_vec()));
    assert_eq!(packets[1..].iter().map(|(id, chunk)| (id.as_str(), chunk.len())).collect::<Vec<_>>(), [("DATA", SYNC_CHUNK), ("DATA", 10)]);
    assert_eq!(packets[1..].iter().flat_map(|(_, chunk)| chunk.clone()).collect::<Vec<_>>(), data);
}

#[test]
fn a_file_is_measured_and_pulled_and_a_missing_one_says_so() {
    let adb = FakeAdb::new(|_, stream| {
        loop {
            let header = read_exact(stream, 8);
            if header.iter().all(|byte| *byte == 0) {
                return;
            }
            let path = read_exact(stream, u32::from_le_bytes(header[4..].try_into().unwrap()) as usize);
            let answer = match (&header[..4], &path[..]) {
                (b"STAT", b"/there") => [&b"STAT"[..], &0o100_644u32.to_le_bytes(), &5u32.to_le_bytes(), &[0; 4]].concat(),
                (b"STAT", _) => [&b"STAT"[..], &[0; 12]].concat(),
                (_, b"/there") => [&b"DATA\x03\0\0\0abc"[..], b"DATA\x02\0\0\0de", b"DONE\0\0\0\0"].concat(),
                _ => b"FAIL\x07\0\0\0no file".to_vec(),
            };
            stream.write_all(&answer).unwrap();
        }
    });
    let to = std::env::temp_dir().join(format!("e2e-adb-pull-{}", std::process::id()));
    let mut files = adb.device().sync(&call(5000)).unwrap();
    assert_eq!(files.size("/there", &call(5000)).unwrap(), Some(5));
    assert_eq!(files.size("/gone", &call(5000)).unwrap(), None);
    files.pull("/there", &to, &call(5000)).unwrap();
    assert_eq!(std::fs::read(&to).unwrap(), b"abcde");
    assert!(files.pull("/gone", &to, &call(5000)).unwrap_err().message.contains("no file"));
    std::fs::remove_file(&to).unwrap();
}

#[test]
fn an_install_that_ends_before_it_read_the_file_says_why() {
    let adb = FakeAdb::new(|_, stream| {
        read_exact(stream, 10);
        stream.write_all(b"Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]").unwrap();
        // Leaves the rest unread for a moment, as a command that gave up does.
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let _ = std::io::copy(stream, &mut std::io::sink());
    });
    let size = 1 << 20;
    let answer = adb.device().cmd_with_file(&["package", "install", "-S", "1048576"], std::io::repeat(1), size, &call(5000)).unwrap();
    assert_eq!(answer, "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]");
    let short = adb.device().cmd_with_file(&["package", "install"], &b"abc"[..], 10, &call(5000)).unwrap_err();
    assert!(short.message.contains("got shorter"), "{}", short.message);
}

/// Takes a request and never answers it, until the driver goes away.
fn hang(_: &str, stream: &mut TcpStream) {
    let _ = std::io::copy(stream, &mut std::io::sink());
}

#[test]
fn a_device_that_never_answers_holds_no_call_past_its_end() {
    let adb = FakeAdb::new(hang);
    let device = adb.device();
    let late = device.ask(&["wifi", "status"], &call(60)).unwrap_err();
    assert_eq!((late.code, late.delivered), (DriverErrorCode::Timeout, false));
    let changed = device.cmd(&["wifi", "set-wifi-enabled", "enabled"], &call(60)).unwrap_err();
    assert_eq!((changed.code, changed.delivered), (DriverErrorCode::Timeout, true));

    let token = CancelToken::default();
    let cancelled = Call::new("test", Duration::from_secs(60), token.clone());
    thread::scope(|scope| {
        let asking = scope.spawn(|| device.shell("sleep 100", &cancelled));
        token.cancel();
        assert_eq!(asking.join().unwrap().unwrap_err().code, DriverErrorCode::Cancelled);
    });
}

#[test]
fn a_connection_that_is_lost_is_made_anew_and_one_that_is_refused_is_not() {
    let tries = |outcomes: &[Option<ErrorKind>]| {
        let mut limits = Vec::new();
        let last = connect_persistently(|limit| {
            limits.push(limit.as_secs());
            Ok(outcomes[limits.len() - 1].map_or(Ok(()), |kind| Err(kind.into())))
        });
        (limits, last.unwrap().map_err(|error| error.kind()))
    };
    let lost = Some(ErrorKind::TimedOut);
    assert_eq!(tries(&[lost, lost, None]), (vec![1, 1, 2], Ok(())));
    assert_eq!(tries(&[Some(ErrorKind::ConnectionRefused)]), (vec![1], Err(ErrorKind::ConnectionRefused)));
    assert_eq!(tries(&[lost; 4]), (vec![1, 1, 2, 4], Err(ErrorKind::TimedOut)));
}

#[test]
fn a_port_with_something_else_on_it_is_no_adb_server() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let server = Server { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port(), may_start: false };
    thread::spawn(move || {
        let mut stream = listener.accept().unwrap().0;
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        finish(stream);
    });
    assert!(server.version(&call(5000)).unwrap_err().hint.unwrap().contains("adbPort"));
}

/// Makes the socket end with a reset instead of an end once it is dropped.
#[cfg(unix)]
pub fn reset(stream: &TcpStream) {
    use std::os::fd::AsRawFd;
    let linger = libc::linger { l_onoff: 1, l_linger: 0 };
    let size = size_of::<libc::linger>() as libc::socklen_t;
    // SAFETY: the option takes a `linger` of that size, which lives through the call.
    let set = unsafe { libc::setsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_LINGER, (&raw const linger).cast(), size) };
    assert_eq!(set, 0);
}

/// A server that takes a command and resets the connection, before or after its `OKAY`.
#[cfg(unix)]
fn resetting(acknowledges: bool) -> Device {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let server = Server { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port(), may_start: false };
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            ask_of(&mut stream);
            let _ = stream.write_all(b"OKAY");
            ask_of(&mut stream);
            if acknowledges {
                let _ = stream.write_all(b"OKAYSucc");
            }
            reset(&stream);
        }
    });
    Device { server, serial: "emulator-5554".into(), abb: true }
}

#[cfg(unix)]
#[test]
fn a_connection_that_is_reset_is_no_answer_and_a_change_may_have_happened() {
    for acknowledges in [false, true] {
        let device = resetting(acknowledges);
        let change = device.cmd(&["package", "clear", "dev.app"], &call(5000)).unwrap_err();
        assert_eq!((change.code, change.delivered, change.retryable), (DriverErrorCode::EngineFailure, true, false), "acknowledged: {acknowledges}");
        let shell = device.shell_change("svc wifi enable", &call(5000)).unwrap_err();
        assert!(shell.delivered);
        let read = device.ask(&["wifi", "status"], &call(5000)).unwrap_err();
        assert_eq!((read.delivered, read.retryable), (false, true), "acknowledged: {acknowledges}");
    }
}

/// A file that the engine cancels while it is read for the second time.
struct Cancelled(CancelToken, usize);

impl Read for Cancelled {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        assert!(!self.0.is_cancelled(), "a cancelled call sends no more");
        self.1 += 1;
        if self.1 == 2 {
            self.0.cancel();
        }
        Ok(buffer.len())
    }
}

#[test]
fn a_cancel_ends_a_file_whose_every_chunk_is_taken() {
    let adb = FakeAdb::new(hang);
    let token = CancelToken::default();
    let cancelled = Call::new("installApp", Duration::from_secs(60), token.clone());
    let failure = adb.device().cmd_with_file(&["package", "install"], Cancelled(token, 0), 1 << 30, &cancelled).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, false), "a part of an APK installs nothing");
}
