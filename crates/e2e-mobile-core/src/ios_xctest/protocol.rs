//! What crosses between this driver and the runner, whose half is `ios-runner/Runner/Server.swift`.
//!
//! A request is a big-endian `u32` length and that much JSON, which names an `op` and carries the session's `token`. A
//! reply is `u32 json length, u32 blob length, u8 ok, u32 zero`, the JSON, and the blob: a screenshot's own bytes.
//! A client first sends `hello` with a nonce and no token, and the runner answers its HMAC under the token, so a program
//! that took a dead runner's port is not sent the token. It is no defence against one that relays to the live runner.

use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::hash::BuildHasher;

pub const REPLY_HEAD: usize = 13;
/// The runner drops a client that sends more.
const LARGEST_REQUEST: usize = 1 << 20;
const LARGEST_REPLY: usize = 256 << 20;

pub fn request_frame(request: &Value) -> Outcome<Vec<u8>> {
    let body = request.to_string().into_bytes();
    if body.len() > LARGEST_REQUEST {
        return Err(DriverFailure::invalid_argument(format!("a request of {} bytes is more than the XCTest runner takes", body.len())));
    }
    let mut frame = Vec::with_capacity(4 + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

/// What the runner answers to `hello`.
#[derive(Deserialize)]
pub struct Proof {
    pub proof: String,
}

/// A text that no `hello` had before, so an answer to an earlier one proves nothing.
pub fn nonce() -> String {
    // Each has keys of its own, which the system made at random.
    let word = || std::hash::RandomState::new().hash_one(std::time::SystemTime::now());
    format!("{:016x}{:016x}", word(), word())
}

/// What only someone who knows the token can make of a nonce.
pub fn prove(token: &str, nonce: &str) -> String {
    hmac(token.as_bytes(), format!("e2e runner {nonce}").as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// HMAC-SHA256.
fn hmac(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block = [0; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let inner = Sha256::new().chain_update(block.map(|byte| byte ^ 0x36)).chain_update(message).finalize();
    Sha256::new().chain_update(block.map(|byte| byte ^ 0x5c)).chain_update(inner).finalize().into()
}

/// The sizes a reply starts with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReplyHead {
    json: usize,
    blob: usize,
    ok: bool,
}

impl ReplyHead {
    /// `None` when the bytes start no reply, as when something else answers on the port.
    pub fn parse(bytes: &[u8; REPLY_HEAD]) -> Option<Self> {
        let word = |at: usize| u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]) as usize;
        let head = Self { json: word(0), blob: word(4), ok: bytes[8] == 1 };
        (bytes[8] <= 1 && head.body() <= LARGEST_REPLY).then_some(head)
    }

    /// The bytes that follow it.
    pub fn body(&self) -> usize {
        self.json + self.blob
    }

    pub fn reply(self, mut body: Vec<u8>) -> Reply {
        let blob = body.split_off(self.json);
        Reply { json: body, blob, ok: self.ok }
    }
}

#[derive(Debug, PartialEq)]
pub struct Reply {
    json: Vec<u8>,
    pub blob: Vec<u8>,
    ok: bool,
}

/// Why the runner refused or failed a request.
#[derive(Debug, PartialEq, Deserialize)]
pub struct Refusal {
    pub code: String,
    message: String,
    delivered: bool,
}

impl Refusal {
    pub fn is_busy(&self) -> bool {
        self.code == "BUSY"
    }

    pub fn into_failure(self, label: &str) -> DriverFailure {
        let code = match self.code.as_str() {
            "INVALID_ARGUMENT" => DriverErrorCode::InvalidArgument,
            "INVALID_CONFIG" => DriverErrorCode::InvalidConfig,
            "UNSUPPORTED_CAPABILITY" => DriverErrorCode::UnsupportedCapability,
            _ => DriverErrorCode::EngineFailure,
        };
        let failure = DriverFailure::new(code, format!("{label}: {}", self.message));
        if self.delivered { failure.delivered() } else { failure }
    }
}

impl Reply {
    /// The refusal the runner answered with, if it did.
    pub fn refusal(&self) -> Option<Refusal> {
        (!self.ok).then(|| {
            serde_json::from_slice(&self.json).unwrap_or(Refusal {
                code: "ENGINE_FAILURE".into(),
                message: "the XCTest runner failed and gave no reason".into(),
                delivered: true,
            })
        })
    }

    pub fn read<T: DeserializeOwned>(&self) -> Outcome<T> {
        serde_json::from_slice(&self.json).map_err(|error| DriverFailure::engine(format!("the XCTest runner's answer could not be read: {error}")))
    }
}

#[cfg(test)]
pub fn reply_frame(ok: bool, json: &str, blob: &[u8]) -> Vec<u8> {
    let mut frame = Vec::new();
    frame.extend_from_slice(&(json.len() as u32).to_be_bytes());
    frame.extend_from_slice(&(blob.len() as u32).to_be_bytes());
    frame.push(ok.into());
    frame.extend_from_slice(&7u32.to_be_bytes());
    frame.extend_from_slice(json.as_bytes());
    frame.extend_from_slice(blob);
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(frame: &[u8]) -> Reply {
        let (head, body) = frame.split_first_chunk().expect("a whole head");
        ReplyHead::parse(head).expect("a reply").reply(body.to_vec())
    }

    #[test]
    fn a_request_is_its_length_and_its_json() {
        let frame = request_frame(&json!({ "op": "ping" })).unwrap();
        assert_eq!(frame, b"\x00\x00\x00\x0d{\"op\":\"ping\"}");
        let refused = request_frame(&json!({ "text": "x".repeat(LARGEST_REQUEST) })).expect_err("too long for the runner");
        assert_eq!(refused.code, DriverErrorCode::InvalidArgument);
    }

    #[test]
    fn the_proof_is_the_hmac_that_cryptokit_makes() {
        let hex = |bytes: [u8; 32]| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        // RFC 4231, cases 2 and 6.
        assert_eq!(hex(hmac(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        let long = hmac(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First");
        assert_eq!(hex(long), "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
        assert_ne!(nonce(), nonce());
    }

    #[test]
    fn a_reply_splits_into_json_and_the_bytes_after_it() {
        let reply = parse(&reply_frame(true, "[1,2]", b"\xff\xd8raw"));
        assert_eq!((reply.read::<Vec<u32>>().unwrap(), reply.blob.as_slice()), (vec![1, 2], b"\xff\xd8raw".as_slice()));
        assert_eq!(reply.refusal(), None);
    }

    #[test]
    fn a_refusal_keeps_its_code_and_whether_input_went_out() {
        let refusal = |json: &str| parse(&reply_frame(false, json, b"")).refusal().unwrap().into_failure("pressButton");
        let unsupported = refusal(r#"{"code":"UNSUPPORTED_CAPABILITY","message":"no such button","delivered":false}"#);
        assert_eq!((unsupported.code, unsupported.delivered), (DriverErrorCode::UnsupportedCapability, false));
        assert_eq!(unsupported.message, "pressButton: no such button");
        assert!(refusal(r#"{"code":"ENGINE_FAILURE","message":"lost","delivered":true}"#).delivered);
        // One that cannot be read says nothing about the input, so it must not be sent again.
        assert!(refusal("not json").delivered);
    }

    #[test]
    fn bytes_from_something_else_on_the_port_are_no_reply() {
        assert_eq!(ReplyHead::parse(b"HTTP/1.1 400 "), None);
        assert_eq!(ReplyHead::parse(b"\0\0\0\x01\0\0\0\0\x02\0\0\0\0"), None);
    }
}
