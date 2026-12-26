//! iOS simulators, driven in process through CoreSimulator.
//!
//! Nothing is installed on the simulator and no other process runs: input goes to the port the simulator reads it from,
//! the screen is memory this process maps, and the accessibility tree comes from the bridge that Xcode itself uses.

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, OpenedSession};
use crate::types::{DeviceInfo, DeviceList, DeviceSessionConfig, DoctorCheck, Outcome};

mod ax;
mod device;
mod field;
mod hid;
mod objc;
mod pasteboard;
mod probe;
mod pulse;
mod screen;
mod session;
mod tree;
mod video;
mod worker;

#[derive(Default)]
pub struct IosSim {}

impl MobileBackend for IosSim {
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList> {
        worker::apart(call, |_| Ok(device::Simulators::connect()?.devices()?.iter().map(device::Device::info).collect::<Vec<_>>().into()))
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        let udid = device_id.to_owned();
        worker::apart(call, move |call| session::boot(&udid, call))
    }

    fn open(&self, config: &DeviceSessionConfig, claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        session::open(&config.device_id, claim.clone(), call)
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        let udid = device_id.map(str::to_owned);
        worker::apart(call, move |call| probe::run(udid.as_deref(), call))
    }
}
