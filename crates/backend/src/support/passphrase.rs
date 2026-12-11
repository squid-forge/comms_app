//! Passphrase-derived keys for optional saved-session protection.
//!
//! Best practices followed here: PBKDF2-HMAC-SHA-256 with a fresh random salt
//! per checkpoint and a 600,000-iteration work factor (OWASP 2023), AES-256-GCM
//! authenticated encryption under a fresh nonce, and bound additional data so a
//! protected payload cannot be lifted between checkpoints. The passphrase is
//! never persisted or logged; only its salt, work factor, and ciphertext are
//! stored. This layer sits inside the device-bound state encryption — losing
//! either layer does not reveal the saved identity.

use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit, Payload},
};
use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::pbkdf2::{PBKDF2_HMAC_SHA256, derive};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use zeroize::Zeroizing;

use crate::support::util::random_nonce;

/// OWASP 2023 work factor for PBKDF2-HMAC-SHA-256.
pub(crate) const PBKDF2_ITERATIONS: u32 = 600_000;
const KDF_NAME: &str = "pbkdf2-sha256";
const MIN_PASSPHRASE_CHARS: usize = 8;
const MAX_PASSPHRASE_CHARS: usize = 256;
const SALT_BYTES: usize = 16;
const MIN_ITERATIONS: u32 = 10_000;
const MAX_ITERATIONS: u32 = 5_000_000;
const KEY_BYTES: usize = 32;

/// The stored, passphrase-sealed payload: never the passphrase itself.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PassphraseEnvelope {
    kdf: String,
    iterations: u32,
    salt: String,
    nonce: String,
    ciphertext: String,
}

/// Passphrases are user-chosen: keep them long enough to matter, short enough
/// to type, and never longer than the work factor protects.
pub(crate) fn validate_passphrase(passphrase: &str) -> Result<()> {
    let chars = passphrase.chars().count();
    anyhow::ensure!(
        chars >= MIN_PASSPHRASE_CHARS,
        "use a passphrase of at least {MIN_PASSPHRASE_CHARS} characters"
    );
    anyhow::ensure!(
        chars <= MAX_PASSPHRASE_CHARS,
        "use a passphrase of at most {MAX_PASSPHRASE_CHARS} characters"
    );
    Ok(())
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> Zeroizing<[u8; KEY_BYTES]> {
    let mut key = Zeroizing::new([0u8; KEY_BYTES]);
    derive(
        PBKDF2_HMAC_SHA256,
        NonZeroU32::new(iterations).expect("work factor was validated"),
        salt,
        passphrase.as_bytes(),
        &mut key[..],
    );
    key
}

/// A user passphrase: zeroized on drop and redacted in debug output so it can
/// never leak through `{:?}` logging, panic messages, or error reports.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Passphrase(Zeroizing<String>);

impl Passphrase {
    pub fn new(value: String) -> Self {
        Self(Zeroizing::new(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl std::fmt::Debug for Passphrase {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("[passphrase redacted]")
    }
}

/// Encrypt `plaintext` under a passphrase-derived key. `bound` is authenticated
/// alongside the payload so a sealed blob cannot be moved to another context.
pub(crate) fn seal(plaintext: &[u8], passphrase: &str, bound: &str) -> Result<PassphraseEnvelope> {
    validate_passphrase(passphrase)?;
    let mut salt = [0u8; SALT_BYTES];
    getrandom::fill(&mut salt).map_err(|_| anyhow::anyhow!("system randomness is unavailable"))?;
    let nonce = random_nonce();
    let key = derive_key(passphrase, &salt, PBKDF2_ITERATIONS);
    let cipher =
        Aes256Gcm::new_from_slice(&key[..]).context("passphrase-derived key is invalid")?;
    let ciphertext = cipher
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: plaintext,
                aad: bound.as_bytes(),
            },
        )
        .map_err(|_| anyhow::anyhow!("saved-session payload could not be sealed"))?;
    Ok(PassphraseEnvelope {
        kdf: KDF_NAME.to_string(),
        iterations: PBKDF2_ITERATIONS,
        salt: URL_SAFE_NO_PAD.encode(salt),
        nonce: URL_SAFE_NO_PAD.encode(nonce),
        ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
    })
}

/// Decrypt a sealed payload. Wrong passphrases and tampered payloads fail with
/// the same single message so the error never distinguishes the two.
pub(crate) fn open(
    envelope: &PassphraseEnvelope,
    passphrase: &str,
    bound: &str,
) -> Result<Zeroizing<Vec<u8>>> {
    validate_passphrase(passphrase)?;
    anyhow::ensure!(
        envelope.kdf == KDF_NAME,
        "unsupported saved-session key derivation"
    );
    anyhow::ensure!(
        (MIN_ITERATIONS..=MAX_ITERATIONS).contains(&envelope.iterations),
        "unsupported saved-session key work factor"
    );
    let salt = URL_SAFE_NO_PAD
        .decode(&envelope.salt)
        .context("saved-session salt is not valid base64url")?;
    anyhow::ensure!(
        (SALT_BYTES / 2..=64).contains(&salt.len()),
        "saved-session salt has an unexpected length"
    );
    let nonce = URL_SAFE_NO_PAD
        .decode(&envelope.nonce)
        .context("saved-session nonce is not valid base64url")?;
    let nonce: [u8; 12] = nonce
        .try_into()
        .map_err(|_| anyhow::anyhow!("saved-session nonce must be 12 bytes"))?;
    let ciphertext = URL_SAFE_NO_PAD
        .decode(&envelope.ciphertext)
        .context("saved-session ciphertext is not valid base64url")?;
    let key = derive_key(passphrase, &salt, envelope.iterations);
    let cipher =
        Aes256Gcm::new_from_slice(&key[..]).context("passphrase-derived key is invalid")?;
    let plaintext = cipher
        .decrypt(
            (&nonce).into(),
            Payload {
                msg: &ciphertext,
                aad: bound.as_bytes(),
            },
        )
        .map_err(|_| anyhow::anyhow!("the passphrase is incorrect"))?;
    Ok(Zeroizing::new(plaintext))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn pbkdf2_matches_the_standard_hmac_sha256_vectors() {
        for (iterations, expected) in [
            (
                1,
                "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
            ),
            (
                2,
                "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43",
            ),
            (
                4096,
                "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a",
            ),
        ] {
            let out = derive_key("password", b"salt", iterations);
            assert_eq!(hex(&out[..]), expected);
        }
    }

    #[test]
    fn sealed_payloads_round_trip_and_refuse_wrong_passphrases() {
        let envelope = seal(b"saved identity", "correct horse battery", "checkpoint-1").unwrap();
        assert_eq!(envelope.kdf, "pbkdf2-sha256");
        assert_eq!(envelope.iterations, PBKDF2_ITERATIONS);
        let opened = open(&envelope, "correct horse battery", "checkpoint-1").unwrap();
        assert_eq!(&opened[..], b"saved identity");
        // Wrong passphrases and tampered ciphertext fail identically.
        let wrong = open(&envelope, "incorrect horse battery", "checkpoint-1");
        assert_eq!(
            wrong.unwrap_err().to_string(),
            "the passphrase is incorrect"
        );
        let mut tampered = envelope.clone();
        tampered.ciphertext = URL_SAFE_NO_PAD.encode([0u8; 32]);
        assert_eq!(
            open(&tampered, "correct horse battery", "checkpoint-1")
                .unwrap_err()
                .to_string(),
            "the passphrase is incorrect"
        );
        // A sealed payload cannot be moved to another checkpoint context.
        assert_eq!(
            open(&envelope, "correct horse battery", "checkpoint-2")
                .unwrap_err()
                .to_string(),
            "the passphrase is incorrect"
        );
    }

    #[test]
    fn passphrase_bounds_are_enforced_both_ways() {
        assert!(validate_passphrase("short").is_err());
        assert!(validate_passphrase(&"x".repeat(MAX_PASSPHRASE_CHARS + 1)).is_err());
        assert!(validate_passphrase("long enough").is_ok());
        assert!(seal(b"payload", "short", "bound").is_err());
    }

    #[test]
    fn passphrases_are_redacted_in_debug_output() {
        let passphrase = Passphrase::new("correct horse battery".to_string());
        assert_eq!(format!("{passphrase:?}"), "[passphrase redacted]");
        assert_eq!(passphrase.as_str(), "correct horse battery");
        assert!(format!("{:?}", Some(passphrase)).contains("redacted"));
        assert!(!format!("{:?}", Some(Passphrase::new("secret".into()))).contains("secret"));
    }
}
