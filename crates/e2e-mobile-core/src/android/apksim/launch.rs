//! Starting and ending the app of an instance, and what is installed there.

use super::cli::{self, Cli};
use super::secrets::Secrets;
use super::session::ApksimSession;
use super::{instance, libs, tree};
use crate::call::Call;
use crate::types::*;
use std::time::Duration;

const POLL: Duration = Duration::from_millis(8);

/// The options of `am start` that the CLI takes too, each with a name and a value after it.
const EXTRAS: [&str; 5] = ["-e", "--es", "--ez", "--ei", "--ef"];

fn check_extras(arguments: &[String], call: &Call) -> Outcome<()> {
    if arguments.chunks(3).all(|extra| extra.len() == 3 && EXTRAS.contains(&extra[0].as_str())) {
        return Ok(());
    }
    Err(DriverFailure::unsupported(format!("{}: apksim takes no launch arguments but extras", call.label()))
        .with_hint("write each as `--es`, `--ez`, `--ei`, or `--ef`, then its name, then its value"))
}

/// The app whose activity is in front, from `dumpsys activity activities`.
fn resumed(activities: &str) -> Option<&str> {
    let line = activities.lines().find_map(|line| line.trim().strip_prefix("mResumedActivity: ActivityRecord{"))?;
    line.split_whitespace().find_map(|word| word.split_once('/')).map(|(package, _)| package).filter(|package| instance::is_package(package))
}

/// Whether the activity in front has nothing left to do for its start.
fn is_idle(activities: &str) -> bool {
    activities.lines().any(|line| line.contains("idle=true") && line.contains("topResumed=true"))
}

impl ApksimSession {
    /// The app in front, or `None` when none runs.
    pub(super) fn front(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let activities = match self.control.read_text("dumpsys activity activities", call) {
            Err(failure) if failure.code == DriverErrorCode::AppNotOpen => return Ok(None),
            activities => activities?,
        };
        Ok(resumed(&activities).map(|package| self.about(package)))
    }

    fn about(&self, package: &str) -> ForegroundAppInfo {
        ForegroundAppInfo { bundle_id: package.to_owned(), name: self.app_names.get(package).cloned().flatten(), pid: None }
    }

    pub(super) fn launch_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        if !params.environment.is_empty() {
            return Err(DriverFailure::unsupported(format!("{}: Android starts an app with no environment of its own; pass launch arguments", call.label())));
        }
        check_extras(&params.arguments, call)?;
        let front = self.front(call)?.map(|front| front.bundle_id);
        let package = params
            .bundle_id
            .clone()
            .or_else(|| front.clone().filter(|_| params.url.is_some()))
            .ok_or_else(|| DriverFailure::invalid_argument(format!("{}: no app runs in the apksim instance, so name the one to open", call.label())))?;
        let directory = self.instance.require_app(&package, call)?;
        if !params.relaunch && front.as_ref() == Some(&package) {
            match &params.url {
                Some(url) => self.send_link(&package, url, &params.arguments, call)?,
                None if params.arguments.is_empty() => {}
                None => {
                    return Err(DriverFailure::unsupported(format!("{}: a running app takes no launch arguments", call.label()))
                        .with_hint("relaunch the app to start it with them"));
                }
            }
            return Ok(self.about(&package));
        }
        let cli = Cli::find(call)?;
        libs::unpack(&directory, call).map_err(|error| {
            let broken = |error| DriverFailure::engine(format!("{}: could not unpack the native libraries of {package}: {error}", call.label()));
            error.downcast::<DriverFailure>().unwrap_or_else(broken)
        })?;
        let ended = self.stop(call)?;
        self.start(&cli, &package, params, call).map_err(|failure| if ended { failure.delivered() } else { failure })?;
        Ok(self.about(&package))
    }

    /// Starts the app in an engine of this session's own. One that does not come up is ended again.
    fn start(&mut self, cli: &Cli, package: &str, params: &AppOpenParams, call: &Call) -> Outcome<()> {
        self.last_report = self.instance.last_report();
        // The app opens on the link alone, not on its first screen and then on the link.
        let (options, extras): (&[&str], &[String]) = if params.url.is_some() { (&["--no-activity"], &[]) } else { (&[], &params.arguments) };
        self.engine = Some(cli.start(package, options, extras, &self.instance, call)?);
        self.wait_until_up(package, params, call).map_err(|failure| {
            self.engine = None;
            failure.delivered()
        })
    }

    fn wait_until_up(&mut self, package: &str, params: &AppOpenParams, call: &Call) -> Outcome<()> {
        let (mut answers, mut has_settings, mut link) = (false, false, params.url.as_deref());
        loop {
            if self.engine.as_ref().is_none_or(|engine| engine.has_ended()) {
                return Err(self.crashed(package, call));
            }
            answers = answers || self.control.answers(call)?;
            // An engine that just came up refuses most of what it is asked, until the app in it is there.
            let is_up = answers && self.is_up(package, call).unwrap_or(false);
            if answers && !has_settings {
                match self.restore_settings(call) {
                    Err(failure) if is_up => return Err(failure),
                    restored => has_settings = restored.is_ok(),
                }
                if has_settings {
                    // A turn starts the activity anew.
                    continue;
                }
            }
            match link {
                Some(url) if has_settings => match self.send_link(package, url, &params.arguments, call) {
                    Err(failure) if failure.code == DriverErrorCode::AppNotOpen && !failure.delivered => {}
                    sent => {
                        sent?;
                        link = None;
                        continue;
                    }
                },
                None if has_settings && is_up => return Ok(()),
                _ => {}
            }
            call.wait(POLL).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout => DriverFailure::new(failure.code, format!("{}: {package} did not show its first screen in time", call.label())),
                _ => failure,
            })?;
        }
    }

    fn is_up(&self, package: &str, call: &Call) -> Outcome<bool> {
        let windows = tree::listed(&self.control.read("windows", call)?, call)?;
        Ok(windows.iter().any(|window| window.is_up(package)) && is_idle(&self.control.read_text("dumpsys activity activities", call)?))
    }

    fn crashed(&self, package: &str, call: &Call) -> DriverFailure {
        if self.instance.last_report() == self.last_report {
            return DriverFailure::engine(format!("{}: apksim ended before {package} came up, and left no crash report", call.label()))
                .with_hint(format!("see what it says with `ANDROID_CLI_APKSIM=1 android apksim -- run {package} --instance {}`", self.instance.name));
        }
        let reason = self.instance.crash_reason().unwrap_or_else(|| "the report gives no reason".to_owned());
        DriverFailure::engine(format!("{}: {package} crashed as it started: {reason}", call.label()))
            .with_hint(format!("the report is {}; an app that runs on an emulator can still crash in apksim", self.instance.crash_report().display()))
    }

    fn send_link(&mut self, package: &str, url: &str, extras: &[String], call: &Call) -> Outcome<()> {
        // With no package named, a link the app does not take opens in the browser of this machine.
        let mut words = vec!["start", "-W", "-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", url, "-p", package];
        words.extend(extras.iter().map(String::as_str));
        let command = format!("am {}", serde_json::Value::from(words));
        let refused =
            || DriverFailure::engine(format!("{}: {package} has no screen that takes the link", call.label())).with_hint("check the app's intent filters");
        self.control.deliver(&command, refused, call).map(drop)
    }

    /// Ends the app that runs, whoever started it. True when one did. A call that is over by now leaves it running.
    pub(super) fn stop(&mut self, call: &Call) -> Outcome<bool> {
        call.check()?;
        let own = self.engine.take().map(|engine| engine.stop(&self.instance, call)).is_some();
        let other = self.control.listens();
        if other {
            cli::quit(&self.instance, call)?;
        }
        self.secrets = Secrets::default();
        self.frames = None;
        Ok(own || other)
    }

    pub(super) fn stop_app(&mut self, package: &str, call: &Call) -> Outcome<()> {
        let front = self.front(call)?;
        // One with no activity in front is about to end, or hangs.
        if front.is_none_or(|front| front.bundle_id == package) {
            self.stop(call)?;
        }
        Ok(())
    }

    pub(super) fn install(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        if !params.path.to_ascii_lowercase().ends_with(".apk") {
            return Err(DriverFailure::invalid_argument(format!("{}: {} is no APK, which is all that apksim installs", call.label(), params.path)));
        }
        std::fs::File::open(&params.path)
            .map_err(|error| DriverFailure::invalid_argument(format!("{}: could not read {}: {error}", call.label(), params.path)))?;
        let cli = Cli::find(call)?;
        // The installer waits for a running app, and does not say so.
        let stopped = self.stop(call)?;
        let old = params.bundle_id.as_deref().filter(|package| params.reinstall && self.instance.app(package).is_some());
        let changed = stopped || old.is_some();
        old.map_or(Ok(()), |package| cli.uninstall(package, &self.instance, call)).map_err(|failure| if stopped { failure.delivered() } else { failure })?;
        let package = cli.install(&params.path, &self.instance, call).map_err(|failure| if changed { failure.delivered() } else { failure })?;
        if params.reinstall && old.is_none() {
            self.wipe(&package, call).map_err(DriverFailure::delivered)?;
        }
        let apps = self.installed_apps(call).map_err(DriverFailure::delivered)?;
        Ok(apps.into_iter().find(|app| app.bundle_id == package).unwrap_or(InstalledAppInfo { bundle_id: package, name: None, version: None, system: false }))
    }

    pub(super) fn remove_app(&mut self, package: &str, call: &Call) -> Outcome<bool> {
        if self.instance.app(package).is_none() {
            return Ok(false);
        }
        let cli = Cli::find(call)?;
        let stopped = self.stop(call)?;
        cli.uninstall(package, &self.instance, call).map(|()| true).map_err(|failure| if stopped { failure.delivered() } else { failure })
    }

    pub(super) fn installed_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        // The CLI creates the instance it is asked about.
        if !self.instance.directory.is_dir() {
            return Ok(Vec::new());
        }
        let apps = Cli::find(call)?.list(&self.instance, call)?;
        self.app_names = apps.iter().map(|app| (app.bundle_id.clone(), app.name.clone())).collect();
        Ok(apps)
    }

    /// A call that ended while its app was stopped or installed deletes nothing.
    fn wipe(&self, package: &str, call: &Call) -> Outcome<()> {
        call.check()?;
        self.instance.clear_data(package).map_err(|error| DriverFailure::engine(format!("{}: could not clear the data of {package}: {error}", call.label())))
    }

    pub(super) fn clear_data(&mut self, package: &str, call: &Call) -> Outcome<()> {
        self.instance.require_app(package, call)?;
        self.stop_app(package, call)?;
        self.wipe(package, call).map_err(DriverFailure::delivered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launch_takes_whole_extras_and_nothing_else() {
        let call = Call::new("openApp", Duration::from_secs(5), crate::call::CancelToken::default());
        let check = |words: &[&str]| check_extras(&words.iter().map(|word| (*word).to_owned()).collect::<Vec<_>>(), &call).map_err(|failure| failure.code);
        assert_eq!(check(&["--es", "mode", "--fresh", "--ez", "on", "true"]), Ok(()));
        for words in [&["--fresh"][..], &["--es", "mode"], &["--es", "mode", "a", "--instance", "other", "b"]] {
            assert_eq!(check(words), Err(DriverErrorCode::UnsupportedCapability), "{words:?}");
        }
    }

    #[test]
    fn an_app_is_up_once_its_window_is_drawn_and_its_activity_idles() {
        let call = Call::new("openApp", Duration::from_secs(5), crate::call::CancelToken::default());
        let activities = include_str!("fixtures/comp-dumpsys_activity_activities.reply");
        assert_eq!(resumed(activities), Some("dev.e2e.examples.compose"));
        assert!(is_idle(activities) && !is_idle(&activities.replace("idle=true", "idle=false")));
        let (_, windows) = include_str!("fixtures/comp-windows.reply").split_once('\n').unwrap();
        let is_up = |answer: &str, package| tree::listed(answer.as_bytes(), &call).unwrap().iter().any(|window| window.is_up(package));
        assert!(is_up(windows, "dev.e2e.examples.compose") && !is_up(windows, "dev.e2e.examples"));
        assert!(!is_up(&windows.replace("\"drawsFinished\": 1", "\"drawsFinished\": 0"), "dev.e2e.examples.compose"));
    }
}
