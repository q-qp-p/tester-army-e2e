//! What this machine, and one instance, need before a session can open.

use super::cli::Cli;
use super::instance::Instances;
use crate::android::doctor::check;
use crate::call::Call;
use crate::types::{DoctorCheck, DoctorStatus, DriverFailure, Outcome};

/// The commands this driver sends. The protocol has no version and Google describes it nowhere, so another engine is known by
/// what it misses.
const COMMANDS: [&str; 13] = ["ping", "dump-views", "windows", "screenshot", "layers", "back", "input", "rotate", "night", "location", "am", "dumpsys", "quit"];

fn misses(help: &str) -> Vec<&'static str> {
    let known = |command: &&str| help.lines().filter_map(|line| line.split_whitespace().next()).any(|word| word == *command);
    COMMANDS.into_iter().filter(|command| !known(command)).collect()
}

/// Nobody has to have apksim, so its lack is no more than a note unless an instance is named.
pub fn examine(device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    use DoctorStatus::*;
    let refused = |name: &str, failure: DriverFailure| check(name, Fail, failure.message, failure.hint.as_deref());
    let mut checks = vec![match Cli::find(call) {
        Ok(cli) => check("android apksim", Pass, cli.describe(), None),
        Err(failure) if device_id.is_some() => refused("android apksim", failure),
        Err(_) => check("android apksim", Pass, "not set up, which only a target on apksim:<instance> needs", None),
    }];
    let Some(device_id) = device_id else { return Ok(checks) };
    let found = super::named(device_id, call).and_then(|name| Instances::of_user()?.instance(name, call));
    let state = match found {
        Err(failure) => refused("android device", failure),
        Ok(instance) if !instance.directory.is_dir() => {
            check("android device", Pass, format!("{device_id} does not exist yet, and the first install creates it"), None)
        }
        Ok(instance) if !instance.control().answers(call)? => match instance.control().listens() {
            true => check(
                "android device",
                Fail,
                format!("the engine of {device_id} is unresponsive: it takes connections and does not answer"),
                Some("end the engine's process, and open the app again"),
            ),
            false => check("android device", Pass, format!("{device_id} is ready, and no app runs in it"), None),
        },
        Ok(instance) => match instance.control().read_text("help", call).map(|help| misses(&help)) {
            Ok(missing) if missing.is_empty() => check("android device", Pass, format!("{device_id} is ready, and an app runs in it"), None),
            Ok(missing) => check(
                "android device",
                Fail,
                format!("the engine of {device_id} does not know {}", missing.join(", ")),
                Some("this driver was made for apksim 1.1: update the Android CLI, or @e2e-dev/mobile-experimental"),
            ),
            Err(failure) => refused("android device", failure),
        },
    };
    checks.push(state.on_device());
    Ok(checks)
}

#[cfg(test)]
mod tests {
    use super::misses;

    #[test]
    fn an_engine_is_known_by_the_commands_it_has() {
        let help = include_str!("fixtures/comp-help.reply");
        assert_eq!(misses(help), Vec::<&str>::new());
        assert_eq!(misses(&help.replace("dump-views", "views")), ["dump-views"]);
    }
}
