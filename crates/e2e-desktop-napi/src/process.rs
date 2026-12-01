//! Processes: whether one runs, when it started (which tells it from a
//! later process the OS gives the same id), and whether its environment
//! carries a launch token. macOS hides the environment of its own apps and
//! of builds signed with the `restrict` flag: that answers `None`, no
//! evidence either way. Their arguments stay readable.

/// Whether a process with this id exists, this user's or another's.
pub fn alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let result = unsafe { libc::kill(pid, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// A process's BSD info; `None` when it is not running.
fn bsd_info(pid: i32) -> Option<libc::proc_bsdinfo> {
    if pid <= 0 {
        return None;
    }
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let read = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size) };
    (read == size).then_some(info)
}

/// When a process started, in microseconds since the epoch; `None` when it is not running.
pub fn started(pid: i32) -> Option<u64> {
    bsd_info(pid).map(|info| info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

/// A process's arguments (after the executable path) and its environment; the environment is `None` when macOS hides it,
/// and the whole answer `None` when the process cannot be read.
fn procargs(pid: i32) -> Option<(Vec<String>, Option<Vec<String>>)> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    if unsafe { libc::sysctl(mib.as_mut_ptr(), 3, std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0) } != 0 || size < 4 {
        return None;
    }
    let mut buffer = vec![0u8; size];
    if unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buffer.as_mut_ptr() as *mut libc::c_void, &mut size, std::ptr::null_mut(), 0) } != 0 {
        return None;
    }
    buffer.truncate(size);
    parse_procargs(&buffer)
}

/// Reads a `KERN_PROCARGS2` buffer: `argc`, the executable path, the NUL padding after it, exactly `argc` argument
/// strings (an empty argument included), then the environment up to the first empty string.
fn parse_procargs(buffer: &[u8]) -> Option<(Vec<String>, Option<Vec<String>>)> {
    let argc = i32::from_ne_bytes(buffer.get(0..4)?.try_into().ok()?).max(0) as usize;
    let mut at = 4;
    // The executable path, then its padding.
    at += buffer.get(at..)?.iter().position(|byte| *byte == 0)?;
    while buffer.get(at) == Some(&0) {
        at += 1;
    }
    let mut next = || -> Option<String> {
        let rest = buffer.get(at..).filter(|rest| !rest.is_empty())?;
        let length = rest.iter().position(|byte| *byte == 0).unwrap_or(rest.len());
        at += length + 1;
        Some(String::from_utf8_lossy(&rest[..length]).into_owned())
    };
    let mut argv = Vec::with_capacity(argc);
    for _ in 0..argc {
        argv.push(next()?);
    }
    let mut environment = Vec::new();
    while let Some(entry) = next().filter(|entry| !entry.is_empty()) {
        environment.push(entry);
    }
    // argv[0] names the program again.
    let arguments = argv.into_iter().skip(1).collect();
    // A restricted process shows its arguments alone: no variable a real environment always has.
    // The launch token is in it, or a variable a real environment always has: a helper the app started with a pared-down
    // environment that kept the token still shows it.
    let token = format!("{}=", crate::launch::TOKEN_VARIABLE);
    let shown =
        environment.iter().any(|entry| entry.starts_with("HOME=") || entry.starts_with("PATH=") || entry.starts_with("USER=") || entry.starts_with(&token));
    Some((arguments, shown.then_some(environment)))
}

/// A process's environment, `None` when it cannot be read.
fn environment(pid: i32) -> Option<Vec<String>> {
    procargs(pid)?.1
}

/// Whether one of a process's arguments is `argument`, whole.
pub fn holds_argument(pid: i32, argument: &str) -> bool {
    procargs(pid).is_some_and(|(arguments, _)| arguments.iter().any(|entry| entry == argument))
}

/// Whether a process's environment holds `marker` (`NAME=value`); `None` when it cannot be read.
pub fn carries(pid: i32, marker: &str) -> Option<bool> {
    environment(pid).map(|entries| entries.iter().any(|entry| entry == marker))
}

/// Every process the worker may signal that carries the launch `token`, in its environment or, where macOS hides that,
/// in its arguments, and every live process those started that it may signal; `None` when the processes cannot be
/// listed. A helper the app starts keeps its environment, but macOS hides that of its own tools (`/bin/sh`), and only
/// the launch itself has the argument: its parent is what shows it is the app's.
pub fn carrying(token: &str) -> Option<Vec<i32>> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return None;
    }
    let mut pids = vec![0i32; count as usize + 64];
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr() as *mut libc::c_void, (pids.len() * std::mem::size_of::<i32>()) as i32) };
    if filled <= 0 {
        return None;
    }
    pids.truncate(filled as usize);
    let own = std::process::id() as i32;
    let marker = crate::launch::token_marker(token);
    let argument = crate::launch::token_argument(token);
    let holds = |pid: i32| match carries(pid, &marker) {
        Some(carried) => carried,
        None => holds_argument(pid, &argument),
    };
    let (ruid, euid) = unsafe { (libc::getuid(), libc::geteuid()) };
    let infos: Vec<(i32, libc::proc_bsdinfo)> = pids.iter().filter_map(|&pid| bsd_info(pid).map(|info| (pid, info))).collect();
    let found: Vec<i32> = infos.iter().map(|(pid, _)| *pid).filter(|pid| *pid > 0 && *pid != own && holds(*pid)).collect();
    let parents: Vec<(i32, i32)> = infos.iter().map(|(pid, info)| (*pid, info.pbi_ppid as i32)).collect();
    let killable: Vec<i32> = infos.iter().filter(|(_, info)| signallable(ruid, euid, info.pbi_ruid, info.pbi_svuid)).map(|(pid, _)| *pid).collect();
    Some(only(with_descendants(found, &parents, own), &killable))
}

/// The processes of `tree` this worker may signal. The walk goes through every process, so a helper of this user
/// that another user's process started is still found; only the kill leaves out the processes of another user (one
/// `sudo` started), since a kill of one fails with EPERM and the quit would wait for a process that never exits.
fn only(mut tree: Vec<i32>, killable: &[i32]) -> Vec<i32> {
    tree.retain(|pid| killable.contains(pid));
    tree
}

/// Whether a process of this real and effective uid may signal one of `target`'s real and saved uid, as macOS
/// decides it: root may signal any process, another uid one whose real or saved uid is its real or effective uid.
fn signallable(ruid: libc::uid_t, euid: libc::uid_t, target_ruid: libc::uid_t, target_svuid: libc::uid_t) -> bool {
    euid == 0 || [ruid, euid].iter().any(|uid| *uid == target_ruid || *uid == target_svuid)
}

/// `found` with every process whose parent is in it, transitively, from `(pid, parent)` pairs; never `own`.
fn with_descendants(mut found: Vec<i32>, parents: &[(i32, i32)], own: i32) -> Vec<i32> {
    loop {
        let before = found.len();
        for &(pid, parent) in parents {
            if pid > 0 && pid != own && found.contains(&parent) && !found.contains(&pid) {
                found.push(pid);
            }
        }
        if found.len() == before {
            return found;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::parse_procargs;

    #[test]
    fn walks_through_another_users_process_but_kills_only_this_users() {
        // 10 carries the token and started 11 as root through `sudo`; 11 started 12, which runs as the user again.
        let parents = [(11, 10), (12, 11)];
        let tree = super::with_descendants(vec![10], &parents, 99);
        assert_eq!(super::only(tree, &[10, 12]), vec![10, 12]);
    }

    #[test]
    fn signals_only_a_process_macos_lets_this_user_signal() {
        // The worker's own uid, and a setuid tool it started (real uid the user's, saved uid root).
        assert!(super::signallable(501, 501, 501, 501));
        assert!(super::signallable(501, 501, 501, 0));
        // A child running wholly as root (one `sudo` started), or as another user.
        assert!(!super::signallable(501, 501, 0, 0));
        assert!(!super::signallable(501, 501, 502, 502));
        // A worker running as root signals any process.
        assert!(super::signallable(0, 0, 502, 502));
        assert!(super::signallable(501, 0, 0, 0));
    }

    #[test]
    fn takes_every_process_a_carrier_started_and_nothing_else() {
        // 10 carries the token; 11 is its child, 12 its grandchild; 20 is another's; 1 is launchd, the parent of all.
        let parents = [(11, 10), (12, 11), (20, 1), (10, 1), (5, 20)];
        let mut all = super::with_descendants(vec![10], &parents, 99);
        all.sort_unstable();
        assert_eq!(all, vec![10, 11, 12]);
        // The worker itself is never one, even started by the app.
        assert_eq!(super::with_descendants(vec![10], &[(99, 10)], 99), vec![10]);
    }

    /// A `KERN_PROCARGS2` buffer as the kernel lays it out.
    fn buffer(path: &str, argv: &[&str], environment: &[&str]) -> Vec<u8> {
        let mut out = (argv.len() as i32).to_ne_bytes().to_vec();
        out.extend_from_slice(path.as_bytes());
        out.extend_from_slice(&[0, 0, 0, 0]);
        for entry in argv.iter().chain(environment) {
            out.extend_from_slice(entry.as_bytes());
            out.push(0);
        }
        out.extend_from_slice(&[0, 0]);
        out
    }

    #[test]
    fn keeps_an_empty_argument_and_the_environment_after_it() {
        let parsed = parse_procargs(&buffer("/bin/app", &["/bin/app", "-Greeting", "", "x"], &["E2E_DESKTOP_LAUNCH=tok", "HOME=/u"]));
        let (arguments, environment) = parsed.unwrap();
        assert_eq!(arguments, ["-Greeting", "", "x"]);
        assert_eq!(environment.unwrap(), ["E2E_DESKTOP_LAUNCH=tok", "HOME=/u"]);
    }

    #[test]
    fn reads_a_hidden_environment_as_none_and_keeps_the_arguments() {
        let (arguments, environment) = parse_procargs(&buffer("/System/App", &["/System/App", "-E2EDesktopLaunch=tok"], &[])).unwrap();
        assert_eq!(arguments, ["-E2EDesktopLaunch=tok"]);
        assert!(environment.is_none());
    }

    #[test]
    fn reads_an_environment_that_holds_only_the_launch_token() {
        let (_, environment) = parse_procargs(&buffer("/bin/helper", &["/bin/helper"], &["E2E_DESKTOP_LAUNCH=tok"])).unwrap();
        assert_eq!(environment.unwrap(), ["E2E_DESKTOP_LAUNCH=tok"]);
    }

    #[test]
    fn refuses_a_buffer_cut_short() {
        assert!(parse_procargs(&[1, 0]).is_none());
        let mut cut = buffer("/bin/app", &["/bin/app", "a", "b"], &[]);
        cut.truncate(14);
        assert!(parse_procargs(&cut).is_none());
    }
}
