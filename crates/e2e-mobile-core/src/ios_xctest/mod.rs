//! iPhones and iPads, and simulators on request, driven through a persistent XCTest runner.
//!
//! The runner, `ios-runner/`, is a small server inside an XCTest bundle. It carries out one request at a time and decides
//! nothing. This module builds, signs, starts, and finds it: a simulator's is on loopback, and a phone's is behind
//! `usbmuxd` or in CoreDevice's tunnel.

mod build;
mod client;
mod devicectl;
mod doctor;
mod launch;
mod protocol;
mod session;
mod signing;
mod simctl;
mod tool;
mod tree;
mod usbmuxd;

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, OpenedSession};
use crate::types::*;
use std::sync::Arc;
pub(crate) use tool::{developer_dir, run};

#[derive(Default)]
pub struct IosXctest {
    launcher: launch::Launcher,
}

impl MobileBackend for IosXctest {
    /// Phones alone: `ios_sim` lists the simulators, which this backend drives when a session names it.
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList> {
        Ok(devicectl::list(call)?.iter().map(devicectl::Phone::info).collect::<Vec<_>>().into())
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        let phone = devicectl::find(device_id, call)?;
        if let Some(obstacle) = phone.obstacle() {
            return Err(obstacle);
        }
        // Its first build takes minutes, and the runner outlives this call for the sessions to come.
        self.launcher.open(&launch::Place::new(device_id, &signing::ThisMac(call))?, call)?;
        Ok(phone.info())
    }

    fn open(&self, config: &DeviceSessionConfig, _claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        let place = launch::Place::new(&config.device_id, &signing::ThisMac(call))?;
        let launch::Running { link, device, greeting } = self.launcher.open(&place, call)?;
        let host: Arc<dyn session::Host> =
            if place.is_phone() { Arc::new(devicectl::Devicectl { udid: place.udid.clone() }) } else { Arc::new(simctl::Simctl { udid: place.udid.clone() }) };
        let launcher = self.launcher.clone();
        let start = move |call: &Call| Ok(launcher.open(&place, call)?.link);
        let session = session::Session::new(link, greeting.scale, host, start);
        Ok(OpenedSession { device, unit: CoordinateUnit::Pt, scale: greeting.scale, session: Box::new(session) })
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        doctor::check(device_id, call)
    }
}

#[cfg(test)]
mod tests;
