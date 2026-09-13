use crate::support::util::random_key_32;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use serde::Serialize;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

pub(crate) const IDENTITY_ALGORITHM: &str = "x25519-hkdf-sha256-aes256gcm";

#[derive(Clone)]
pub(crate) struct IdentityKeypair {
    secret: StaticSecret,
    public: PublicKey,
}

impl std::fmt::Debug for IdentityKeypair {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("IdentityKeypair")
            .field("public", &self.public_identity())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicIdentity {
    pub(crate) algorithm: &'static str,
    pub(crate) public_key: String,
    pub(crate) fingerprint: String,
}

impl IdentityKeypair {
    pub(crate) fn generate() -> Self {
        let secret = StaticSecret::from(random_key_32());
        let public = PublicKey::from(&secret);
        Self { secret, public }
    }

    pub(crate) fn public_identity(&self) -> PublicIdentity {
        let public_key = self.public.to_bytes();
        PublicIdentity {
            algorithm: IDENTITY_ALGORITHM,
            public_key: URL_SAFE_NO_PAD.encode(public_key),
            fingerprint: fingerprint(&public_key),
        }
    }

    pub(crate) fn secret_key_base64(&self) -> Zeroizing<String> {
        let secret = Zeroizing::new(self.secret.to_bytes());
        Zeroizing::new(URL_SAFE_NO_PAD.encode(secret.as_ref()))
    }

    pub(crate) fn from_secret_key_base64(value: &str) -> Result<Self, String> {
        if value.len() > 64 {
            return Err("identity secret key is too large".to_string());
        }
        let bytes = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(value.as_bytes())
                .map_err(|_| "identity secret key is not valid base64url".to_string())?,
        );
        let secret_bytes = Zeroizing::new(
            <[u8; 32]>::try_from(bytes.as_slice())
                .map_err(|_| "identity secret key must be 32 bytes".to_string())?,
        );
        let secret = StaticSecret::from(*secret_bytes);
        let public = PublicKey::from(&secret);
        Ok(Self { secret, public })
    }

    pub(crate) fn derive_peer_key(
        &self,
        peer_public_key_b64: &str,
    ) -> Result<Zeroizing<[u8; 32]>, String> {
        if peer_public_key_b64.len() > 64 {
            return Err("peer public key is too large".to_string());
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(peer_public_key_b64.as_bytes())
            .map_err(|_| "peer public key is not valid base64url".to_string())?;
        let peer_bytes: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "peer public key must be 32 bytes".to_string())?;
        let peer_public = PublicKey::from(peer_bytes);
        let shared = self.secret.diffie_hellman(&peer_public);
        if !shared.was_contributory() {
            return Err("peer public key is not a contributory X25519 key".to_string());
        }
        let hkdf = Hkdf::<Sha256>::new(Some(b"secure-comms-handshake-v4"), shared.as_bytes());
        let mut output = Zeroizing::new([0u8; 32]);
        hkdf.expand(b"peer-envelope-key", output.as_mut())
            .map_err(|_| "failed to derive peer key".to_string())?;
        Ok(output)
    }
}

pub(crate) fn fingerprint_for_public_key_b64(public_key_b64: &str) -> Result<String, String> {
    if public_key_b64.len() > 64 {
        return Err("peer public key is too large".to_string());
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(public_key_b64.as_bytes())
        .map_err(|_| "peer public key is not valid base64url".to_string())?;
    let public_key: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "peer public key must be 32 bytes".to_string())?;
    Ok(fingerprint(&public_key))
}

fn fingerprint(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(public_key);
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_contributory_peer_keys() {
        let keypair = IdentityKeypair::generate();
        let zero_public_key = URL_SAFE_NO_PAD.encode([0u8; 32]);
        assert!(keypair.derive_peer_key(&zero_public_key).is_err());
    }
}
