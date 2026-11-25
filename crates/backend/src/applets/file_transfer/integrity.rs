use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{CachedChunks, FileTransferError, MAX_FILE_CHUNK_BYTES, read_chunk};

const SHA256_HEX_CHARS: usize = 64;
const SHA256_DIGEST_BYTES: usize = 32;

pub(super) fn decoded_base64url_len(value: &str) -> Result<usize, FileTransferError> {
    let bytes = value.as_bytes();
    if !bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(invalid_base64());
    }
    let remainder = bytes.len() % 4;
    if remainder == 1 {
        return Err(invalid_base64());
    }
    if let Some(last) = bytes.last().and_then(|byte| base64url_sextet(*byte)) {
        let unused_bits_are_zero = match remainder {
            2 => last & 0b1111 == 0,
            3 => last & 0b11 == 0,
            _ => true,
        };
        if !unused_bits_are_zero {
            return Err(invalid_base64());
        }
    }
    let tail = match remainder {
        2 => 1,
        3 => 2,
        _ => 0,
    };
    let decoded = (bytes.len() / 4).saturating_mul(3).saturating_add(tail);
    if decoded > MAX_FILE_CHUNK_BYTES {
        return Err(FileTransferError::BadRequest(
            "decoded file chunk is too large".to_string(),
        ));
    }
    Ok(decoded)
}

fn invalid_base64() -> FileTransferError {
    FileTransferError::BadRequest("invalid chunk base64".to_string())
}

fn base64url_sextet(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

pub(super) async fn verify_chunks_sha256(
    source: CachedChunks<'_>,
    expected: &str,
) -> Result<(), FileTransferError> {
    let mut digest = Sha256::new();
    for index in 0..source.total {
        digest.update(read_chunk(source, index).await?);
    }
    verify_sha256_digest(&digest.finalize(), expected)
}

pub(super) fn verify_sha256(bytes: &[u8], expected: &str) -> Result<(), FileTransferError> {
    verify_sha256_digest(&Sha256::digest(bytes), expected)
}

pub(super) fn verify_sha256_digest(actual: &[u8], expected: &str) -> Result<(), FileTransferError> {
    // Compare the decoded digests in constant time. The attacker controls both
    // the plaintext and the declared digest, so this is not a secret-timing
    // surface today; it keeps this path consistent with the constant-time token
    // comparisons used elsewhere and avoids a fragile pattern.
    let Some(expected_bytes) = decode_sha256_hex(expected) else {
        return Err(FileTransferError::BadRequest(
            "completed file failed SHA-256 content verification".to_string(),
        ));
    };
    let actual_bytes: [u8; SHA256_DIGEST_BYTES] =
        actual.try_into().unwrap_or([0u8; SHA256_DIGEST_BYTES]);
    if bool::from(actual_bytes.ct_eq(&expected_bytes)) {
        Ok(())
    } else {
        Err(FileTransferError::BadRequest(
            "completed file failed SHA-256 content verification".to_string(),
        ))
    }
}

fn decode_sha256_hex(value: &str) -> Option<[u8; SHA256_DIGEST_BYTES]> {
    let bytes = value.as_bytes();
    if bytes.len() != SHA256_HEX_CHARS {
        return None;
    }
    let mut out = [0u8; SHA256_DIGEST_BYTES];
    for (index, byte) in bytes.iter().enumerate() {
        let nibble = match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            b'A'..=b'F' => byte - b'A' + 10,
            _ => return None,
        };
        if index % 2 == 0 {
            out[index / 2] = nibble << 4;
        } else {
            out[index / 2] |= nibble;
        }
    }
    Some(out)
}

pub(super) fn manifest_content_sha256(manifest: &Value) -> Result<&str, FileTransferError> {
    manifest
        .get("contentSha256")
        .and_then(Value::as_str)
        .filter(|value| valid_content_sha256(value))
        .ok_or_else(|| {
            FileTransferError::BadRequest(
                "transfer cache has no valid content commitment".to_string(),
            )
        })
}

pub(crate) fn valid_content_sha256(value: &str) -> bool {
    value.len() == SHA256_HEX_CHARS
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}
