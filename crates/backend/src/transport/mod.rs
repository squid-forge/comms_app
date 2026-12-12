//! Peer transport: Iroh/QUIC capsule endpoint, media channel, connection policy, envelope exchange, and settings protocol.

#[cfg(target_os = "android")]
mod android_dns;
pub(crate) mod capabilities;
pub(crate) mod capsule;
pub(crate) mod client_socket;
pub(crate) mod connection_policy;
pub(crate) mod file_consent;
pub(crate) mod file_recovery;
pub(crate) mod media_channel;
pub(crate) mod payload;
pub(crate) mod peer;
mod peer_delivery;
pub(crate) mod peer_ingress;
pub(crate) mod pq_upgrade;
pub(crate) mod relationship_store;
pub(crate) mod settings_protocol;
