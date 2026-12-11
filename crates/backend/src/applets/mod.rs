//! Applet payload boundary.
//!
//! Applets define production payload shapes and validation for features that
//! travel through the encrypted capsule. Diagnostics and test harnesses live
//! outside this module tree.

pub(crate) mod chat;
pub(crate) mod crypto;
pub(crate) mod file_transfer;
pub(crate) mod iroh_media;
pub(crate) mod pq;
pub(crate) mod qr;

#[cfg(test)]
mod contract_tests;
