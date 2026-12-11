//! Post-quantum key encapsulation for peer envelope keys.
//!
//! The classical pairing secret mixes the out-of-band invite keys with an
//! X25519 static-static agreement. X25519 is vulnerable to Shor's algorithm,
//! so a recorded-and-later-broken adversary could recover the envelope key.
//! This module adds a hybrid ML-KEM-768 (FIPS 203) contribution: after
//! pairing, one side encapsulates a fresh shared secret to the peer's
//! one-use offer key and both sides mix it into the envelope key. Breaking
//! the envelope key then requires breaking both X25519 *and* ML-KEM-768.
//!
//! The encapsulation is one-directional and rides the already-authenticated
//! capsule exchange, so no link format changes and no extra trust anchors are
//! introduced. Offer keys are ephemeral: the seed is dropped as soon as the
//! exchange completes or is superseded.

use hkdf::Hkdf;
use ml_kem::{
    Decapsulate, DecapsulationKey, Encapsulate, EncapsulationKey, Kem, KeyExport, MlKem768,
    TryKeyInit,
};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::support::util::{b64, unb64};

/// ML-KEM-768 encapsulation (public) key size in bytes.
pub(crate) const PQ_PUBLIC_KEY_BYTES: usize = 1184;
/// ML-KEM-768 ciphertext size in bytes.
pub(crate) const PQ_CIPHERTEXT_BYTES: usize = 1088;
/// ML-KEM-768 shared secret size in bytes.
pub(crate) const PQ_SHARED_SECRET_BYTES: usize = 32;
/// Seed size that regenerates one ML-KEM-768 decapsulation key.
pub(crate) const PQ_SEED_BYTES: usize = 64;
/// Maximum length of a base64url-encoded offer or confirm token on the wire.
pub(crate) const PQ_MAX_TOKEN_CHARS: usize = 4 * (PQ_PUBLIC_KEY_BYTES / 3 + 2);

/// An ephemeral ML-KEM-768 keypair retained only for the duration of one
/// pairing upgrade exchange.
pub(crate) struct PqOfferKey {
    seed: Zeroizing<[u8; PQ_SEED_BYTES]>,
    public_key: [u8; PQ_PUBLIC_KEY_BYTES],
}

impl std::fmt::Debug for PqOfferKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PqOfferKey")
            .field("public_key", &b64(&self.public_key))
            .finish_non_exhaustive()
    }
}

impl PqOfferKey {
    /// Generate a fresh one-use offer keypair from the system RNG.
    pub(crate) fn generate() -> Self {
        let (decapsulation, encapsulation) = MlKem768::generate_keypair();
        let seed = decapsulation
            .to_seed()
            .expect("generated ML-KEM keys retain their seed");
        let mut seed_bytes = [0u8; PQ_SEED_BYTES];
        seed_bytes.copy_from_slice(seed.as_ref());
        let public_key = public_key_bytes(&encapsulation);
        Self {
            seed: Zeroizing::new(seed_bytes),
            public_key,
        }
    }

    /// The wire form of this offer's public key.
    pub(crate) fn public_key(&self) -> &[u8; PQ_PUBLIC_KEY_BYTES] {
        &self.public_key
    }

    /// Recover the shared secret behind a peer's confirm ciphertext.
    pub(crate) fn decapsulate(
        &self,
        ciphertext: &[u8],
    ) -> Option<Zeroizing<[u8; PQ_SHARED_SECRET_BYTES]>> {
        let seed: ml_kem::Seed = (*self.seed).into();
        let decapsulation = DecapsulationKey::<MlKem768>::from_seed(seed);
        let shared = decapsulation.decapsulate_slice(ciphertext).ok()?;
        Some(Zeroizing::new(shared_secret_bytes(&shared)))
    }
}

/// Encapsulate a fresh shared secret to the peer's offer public key. The
/// ciphertext is delivered in a confirm message; the shared secret stays with
/// the encapsulator.
pub(crate) fn encapsulate_to_offer(
    public_key: &[u8],
) -> Option<(Vec<u8>, Zeroizing<[u8; PQ_SHARED_SECRET_BYTES]>)> {
    let encapsulation = EncapsulationKey::<MlKem768>::new_from_slice(public_key).ok()?;
    let (ciphertext, shared) = encapsulation.encapsulate();
    Some((
        ciphertext.to_vec(),
        Zeroizing::new(shared_secret_bytes(&shared)),
    ))
}

/// Validate a base64url offer public key before it is used or retransmitted.
pub(crate) fn parse_offer_public_key(value: &str) -> Result<(), String> {
    let bytes = unb64(value)?;
    if bytes.len() != PQ_PUBLIC_KEY_BYTES {
        return Err("peer post-quantum offer key has an invalid size".to_string());
    }
    if EncapsulationKey::<MlKem768>::new_from_slice(&bytes).is_err() {
        return Err("peer post-quantum offer key is invalid".to_string());
    }
    Ok(())
}

/// Validate a base64url confirm ciphertext before decapsulation.
pub(crate) fn parse_confirm_ciphertext(value: &str) -> Result<Vec<u8>, String> {
    let bytes = unb64(value)?;
    if bytes.len() != PQ_CIPHERTEXT_BYTES {
        return Err("peer post-quantum confirm has an invalid size".to_string());
    }
    Ok(bytes)
}

/// Schema fixture for the peer contract drift gate.
#[cfg(test)]
pub(crate) fn contract_offer_payload() -> serde_json::Value {
    serde_json::json!({
        "kind": crate::transport::pq_upgrade::PQ_OFFER_KIND,
        "offerId": "offer-contract",
        "kemPublicKey": encode_public_key(&[0u8; PQ_PUBLIC_KEY_BYTES]),
    })
}

pub(crate) fn encode_public_key(public_key: &[u8]) -> String {
    b64(public_key)
}

pub(crate) fn encode_ciphertext(ciphertext: &[u8]) -> String {
    b64(ciphertext)
}

/// Derive the hybrid envelope secret from the classical pairing secret and
/// the ML-KEM shared secret. Both inputs are 256-bit values; the domain
/// separation string keeps this derivation distinct from the classical
/// pairing and identity bindings.
pub(crate) fn derive_hybrid_secret(
    classical_secret: &[u8; 32],
    kem_shared: &[u8; PQ_SHARED_SECRET_BYTES],
) -> Zeroizing<[u8; 32]> {
    let hkdf = Hkdf::<Sha256>::new(Some(classical_secret), kem_shared);
    let mut output = Zeroizing::new([0u8; 32]);
    hkdf.expand(b"comms-app-pq-hybrid-v1", output.as_mut())
        .expect("hybrid envelope key derivation accepts 32-byte outputs");
    output
}

fn public_key_bytes(encapsulation: &EncapsulationKey<MlKem768>) -> [u8; PQ_PUBLIC_KEY_BYTES] {
    let key = encapsulation.to_bytes();
    let mut public_key = [0u8; PQ_PUBLIC_KEY_BYTES];
    public_key.copy_from_slice(key.as_ref());
    public_key
}

fn shared_secret_bytes(shared: &impl AsRef<[u8]>) -> [u8; PQ_SHARED_SECRET_BYTES] {
    let mut secret = [0u8; PQ_SHARED_SECRET_BYTES];
    secret.copy_from_slice(shared.as_ref());
    secret
}

#[cfg(test)]
#[path = "pq_tests.rs"]
mod tests;
