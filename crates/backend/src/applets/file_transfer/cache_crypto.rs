//! Authenticated encryption and atomic persistence for the transfer cache.

use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit, Payload},
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use tokio::fs;

use super::{
    ENCRYPTED_FILE_MAGIC, ENCRYPTED_MANIFEST_FILE, FileTransferError, ReceiveCacheContext,
};
use crate::support::util::{random_nonce, secure_write_file_atomic};

const RECEIVE_CACHE_AAD_DOMAIN: &[u8] = b"secure-comms.receive-cache.v3";

#[derive(Debug, Clone, Copy)]
pub(super) enum CacheObject {
    Manifest,
    Chunk(usize),
}

pub(super) async fn write_encrypted_manifest(
    transfer_dir: &Path,
    manifest: &Value,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<(), FileTransferError> {
    let plaintext = serde_json::to_vec(manifest).map_err(|error| {
        FileTransferError::Internal(format!("failed to serialize resume info: {error}"))
    })?;
    let aad = cache_object_aad(cache, transfer_id, CacheObject::Manifest);
    let encrypted = encrypt_bytes(&cache.key, &plaintext, &aad)?;
    write_secure_atomic(
        transfer_dir.join(ENCRYPTED_MANIFEST_FILE),
        encrypted,
        "encrypted resume info",
    )
    .await
}

pub(super) async fn write_secure_atomic(
    path: PathBuf,
    body: Vec<u8>,
    description: &'static str,
) -> Result<(), FileTransferError> {
    let path_display = path.display().to_string();
    tokio::task::spawn_blocking(move || secure_write_file_atomic(&path, &body))
        .await
        .map_err(|error| {
            FileTransferError::StorageUnavailable(format!("{description} writer stopped: {error}"))
        })?
        .map_err(|error| {
            FileTransferError::StorageUnavailable(format!(
                "failed to write {description} at {path_display}: {error}"
            ))
        })
}

pub(super) async fn read_encrypted_manifest(
    transfer_dir: &Path,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<Value, FileTransferError> {
    let encrypted = fs::read(transfer_dir.join(ENCRYPTED_MANIFEST_FILE))
        .await
        .map_err(|error| {
            FileTransferError::BadRequest(format!("transfer cache was not found: {error}"))
        })?;
    decrypt_manifest_bytes(&encrypted, cache, transfer_id)
}

pub(super) fn read_encrypted_manifest_blocking(
    transfer_dir: &Path,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<Value, FileTransferError> {
    let encrypted = std::fs::read(transfer_dir.join(ENCRYPTED_MANIFEST_FILE)).map_err(|error| {
        FileTransferError::BadRequest(format!("transfer cache was not found: {error}"))
    })?;
    decrypt_manifest_bytes(&encrypted, cache, transfer_id)
}

fn decrypt_manifest_bytes(
    bytes: &[u8],
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<Value, FileTransferError> {
    let aad = cache_object_aad(cache, transfer_id, CacheObject::Manifest);
    let plaintext = decrypt_bytes(&cache.key, bytes, &aad)?;
    serde_json::from_slice::<Value>(&plaintext).map_err(|error| {
        FileTransferError::Internal(format!(
            "failed to read encrypted transfer manifest: {error}"
        ))
    })
}

pub(super) fn manifest_matches_cache_scope(manifest: &Value, cache: &ReceiveCacheContext) -> bool {
    manifest.get("pairingId").and_then(Value::as_str) == Some(cache.pairing_id.as_str())
        && manifest.get("cacheGeneration").and_then(Value::as_str)
            == Some(cache.generation.as_str())
}

pub(super) fn require_manifest_cache_scope(
    manifest: &Value,
    cache: &ReceiveCacheContext,
) -> Result<(), FileTransferError> {
    if manifest_matches_cache_scope(manifest, cache) {
        Ok(())
    } else {
        Err(FileTransferError::BadRequest(
            "transfer cache belongs to a different pairing generation".to_string(),
        ))
    }
}

pub(super) fn cache_object_aad(
    cache: &ReceiveCacheContext,
    transfer_id: &str,
    object: CacheObject,
) -> Vec<u8> {
    let mut aad = Vec::with_capacity(
        RECEIVE_CACHE_AAD_DOMAIN.len()
            + cache.pairing_id.len()
            + cache.generation.len()
            + transfer_id.len()
            + 40,
    );
    aad.extend_from_slice(RECEIVE_CACHE_AAD_DOMAIN);
    append_aad_field(&mut aad, &cache.pairing_id);
    append_aad_field(&mut aad, &cache.generation);
    append_aad_field(&mut aad, transfer_id);
    match object {
        CacheObject::Manifest => aad.push(0),
        CacheObject::Chunk(index) => {
            aad.push(1);
            aad.extend_from_slice(&(index as u64).to_be_bytes());
        }
    }
    aad
}

fn append_aad_field(aad: &mut Vec<u8>, value: &str) {
    aad.extend_from_slice(&(value.len() as u64).to_be_bytes());
    aad.extend_from_slice(value.as_bytes());
}

pub(super) fn encrypt_bytes(
    key: &[u8; 32],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, FileTransferError> {
    let nonce = random_nonce();
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|error| FileTransferError::Internal(error.to_string()))?;
    let ciphertext = cipher
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| FileTransferError::Internal("failed to encrypt stored file".to_string()))?;
    let mut output =
        Vec::with_capacity(ENCRYPTED_FILE_MAGIC.len() + nonce.len() + ciphertext.len());
    output.extend_from_slice(ENCRYPTED_FILE_MAGIC);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&ciphertext);
    Ok(output)
}

pub(super) fn decrypt_bytes(
    key: &[u8; 32],
    bytes: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, FileTransferError> {
    if bytes.len() < ENCRYPTED_FILE_MAGIC.len() + 12 || !bytes.starts_with(ENCRYPTED_FILE_MAGIC) {
        return Err(FileTransferError::Internal(
            "stored encrypted chunk is malformed".to_string(),
        ));
    }
    let nonce_start = ENCRYPTED_FILE_MAGIC.len();
    let nonce_end = nonce_start + 12;
    let nonce: [u8; 12] = bytes[nonce_start..nonce_end]
        .try_into()
        .map_err(|_| FileTransferError::Internal("stored nonce is malformed".to_string()))?;
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|error| FileTransferError::Internal(error.to_string()))?;
    cipher
        .decrypt(
            (&nonce).into(),
            Payload {
                msg: &bytes[nonce_end..],
                aad,
            },
        )
        .map_err(|_| FileTransferError::Internal("failed to decrypt stored chunk".to_string()))
}
