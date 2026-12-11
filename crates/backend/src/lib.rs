// Local Rust runtime for Secure Comms Alpha.
//
// This binary owns the trusted state boundary: browser sessions terminate at the
// loopback HTTP/WebSocket API, while peer data leaves only as encrypted capsule
// envelopes over Iroh/QUIC.

#![warn(unreachable_pub)]

mod applets;
mod domain;
mod server;
mod support;
mod transport;
mod web;

pub use server::{
    embedded::{
        EmbeddedBackend, EmbeddedBackendController, EmbeddedBackendInfo, EmbeddedBackendPhase,
        EmbeddedBackendStatus, EmbeddedProfile, saved_session_unlock_error, spawn_embedded_backend,
    },
    runtime::run_from_env,
};
pub use support::passphrase::Passphrase;
