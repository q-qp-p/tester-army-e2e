//! The driver of `@e2e-dev/mobile-experimental`, with no Node in it: the wire types the
//! engine reads (`types`), the sessions and the trait every backend implements
//! (`driver`), the budget and cancellation of one call (`call`), and what
//! the backends share (`settle`, `frames`, `typing`, `ios_tree`). `e2e-mobile-napi` exposes it.
//!
//! Each backend owns its module: `ios_sim` drives simulators in process,
//! `ios_xctest` drives an iPhone or iPad through an XCTest runner, and
//! `android` drives emulators and phones over ADB.
//!
//! Only what the binding uses is public, so the compiler tells when nothing uses the rest.

mod android;
mod call;
mod driver;
#[cfg(target_os = "macos")]
mod facing;
#[cfg(unix)]
mod frames;
#[cfg(target_os = "macos")]
mod ios_sim;
#[cfg(target_os = "macos")]
mod ios_tree;
#[cfg(target_os = "macos")]
mod ios_xctest;
mod settle;
pub mod types;
mod typing;

pub use driver::{Owner, SessionManager, Ticket};
