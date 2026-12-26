//! The console of an Android emulator: lines of text on the port its serial names. It sets the sensors that no command of
//! Android itself reaches.

use super::adb::Socket;
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::time::Duration;

/// The console answers in under a millisecond. Some commands never do on an emulator that lacks the part they set.
const ANSWER: Duration = Duration::from_secs(3);

/// What a shake looks like to an app that samples at the slowest rate meant for a user interface.
const SHAKES: usize = 10;
const SHAKE_FORCE: f64 = 20.0;
const SHAKE_STEP: Duration = Duration::from_millis(80);

/// A fingerprint id that no enrollment uses.
const STRANGER: u32 = 9999;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Posture {
    Closed = 1,
    HalfOpened = 2,
    Opened = 3,
}

pub struct Console {
    socket: Socket,
    inbox: Vec<u8>,
}

/// The console port in an emulator's serial, `emulator-<port>`.
pub fn port_of(serial: &str) -> Option<u16> {
    serial.strip_prefix("emulator-")?.parse().ok()
}

impl Console {
    pub fn open(port: u16, call: &Call) -> Outcome<Self> {
        let token = std::env::home_dir().map(|home| home.join(".emulator_console_auth_token"));
        Self::open_with(port, token.as_deref(), call)
    }

    fn open_with(port: u16, token: Option<&Path>, call: &Call) -> Outcome<Self> {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let socket = Socket::connect(address, ANSWER, call)?
            .map_err(|error| DriverFailure::engine(format!("{}: no emulator console answers on port {port}: {error}", call.label())))?;
        let mut console = Self { socket, inbox: Vec::new() };
        // An empty token file turns the authentication off.
        if console.answer("connect", call)??.contains("Authentication required") {
            let token = token.and_then(|path| std::fs::read_to_string(path).ok()).unwrap_or_default();
            console.run(&format!("auth {}", token.trim()), call).map_err(|failure| match failure.code {
                DriverErrorCode::EngineFailure => DriverFailure::engine(format!("{}: the emulator console did not take the token", call.label()))
                    .with_hint("run as the user who started the emulator, whose ~/.emulator_console_auth_token holds it"),
                _ => failure,
            })?;
        }
        Ok(console)
    }

    /// Sends one line, and answers with the lines that came before its `OK`.
    pub fn run(&mut self, command: &str, call: &Call) -> Outcome<String> {
        self.ask(command, call)?
    }

    /// The inner failure is the console's own refusal, after which nothing happened. The outer one leaves that open.
    fn ask(&mut self, command: &str, call: &Call) -> Outcome<Outcome<String>> {
        self.socket.write_all(format!("{command}\r\n").as_bytes(), call)?;
        // The token is no part of a message.
        self.answer(command.split(' ').next().unwrap_or(command), call)
    }

    fn answer(&mut self, command: &str, call: &Call) -> Outcome<Outcome<String>> {
        let limited = call.capped(ANSWER);
        let mut body = String::new();
        loop {
            while let Some(end) = self.inbox.iter().position(|byte| *byte == b'\n') {
                let line = String::from_utf8_lossy(&self.inbox[..end]).trim().to_owned();
                self.inbox.drain(..=end);
                if line == "OK" || line.starts_with("OK:") {
                    return Ok(Ok(body));
                }
                if let Some(reason) = line.strip_prefix("KO") {
                    let reason = reason.trim_start_matches(':').trim();
                    return Ok(Err(DriverFailure::engine(format!("{}: the emulator console refused {command}: {reason}", call.label()))));
                }
                body.push_str(&line);
                body.push('\n');
            }
            let mut chunk = [0; 4096];
            let read = self.socket.read_some(&mut chunk, &limited).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout if call.check().is_ok() => {
                    DriverFailure::engine(format!("{}: the emulator console never answered {command}", call.label()))
                }
                _ => failure,
            })?;
            if read == 0 {
                return Err(DriverFailure::engine(format!("{}: the emulator console closed", call.label())));
            }
            self.inbox.extend_from_slice(&chunk[..read]);
        }
    }

    pub fn set_location(&mut self, latitude: f64, longitude: f64, call: &Call) -> Outcome<()> {
        self.run(&format!("geo fix {longitude} {latitude}"), call).map(drop)
    }

    pub fn touch_fingerprint(&mut self, known: bool, call: &Call) -> Outcome<()> {
        call.check()?;
        let touched = match self.ask(&format!("finger touch {}", if known { 1 } else { STRANGER }), call) {
            Ok(Err(refused)) => return Err(refused),
            Ok(Ok(_)) => Ok(()),
            Err(failure) => Err(failure.delivered()),
        };
        // Even a call that gave up must not leave the finger on the sensor.
        let lifted = self.run("finger remove", &call.cleanup(ANSWER)).map(drop).map_err(DriverFailure::delivered);
        touched.and(lifted)
    }

    /// Swings the accelerometer, and puts back what it read before.
    pub fn shake(&mut self, call: &Call) -> Outcome<()> {
        let rest = self.run("sensor get acceleration", call)?;
        let rest = rest.trim().strip_prefix("acceleration").and_then(|rest| rest.trim().strip_prefix('=')).map(|rest| rest.trim().to_owned());
        let Some((_, across)) = rest.as_deref().and_then(|rest| rest.split_once(':')) else {
            return Err(DriverFailure::engine(format!("{}: the emulator reports no accelerometer reading", call.label())));
        };
        let mut shaken = Ok(());
        for step in 0..SHAKES {
            let force = if step % 2 == 0 { SHAKE_FORCE } else { -SHAKE_FORCE };
            shaken = self.run(&format!("sensor set acceleration {force}:{across}"), call).and_then(|_| call.wait(SHAKE_STEP));
            if shaken.is_err() {
                break;
            }
        }
        // Even a call that gave up must not leave the device in mid-air.
        let settling = call.cleanup(ANSWER);
        let restored = self.run(&format!("sensor set acceleration {}", rest.as_deref().unwrap_or_default()), &settling).map(drop);
        shaken.and(restored).map_err(DriverFailure::delivered)
    }

    /// Whether the emulator has a hinge. One without it never answers a fold.
    pub fn has_hinge(&mut self, call: &Call) -> Outcome<bool> {
        let sensors = self.run("sensor status", call)?;
        Ok(sensors.lines().any(|line| line.strip_prefix("hinge-angle0:").is_some_and(|state| state.trim().starts_with("enabled"))))
    }

    pub fn set_posture(&mut self, posture: Posture, call: &Call) -> Outcome<()> {
        self.run(&format!("posture {}", posture as u8), call).map(drop)
    }

    /// The name of the virtual device that runs.
    pub fn avd(&mut self, call: &Call) -> Outcome<String> {
        Ok(self.run("avd name", call)?.trim().to_owned())
    }

    /// Ends the emulator.
    pub fn kill(&mut self, call: &Call) -> Outcome<()> {
        self.run("kill", call).map(drop)
    }
}

#[cfg(test)]
mod tests;
