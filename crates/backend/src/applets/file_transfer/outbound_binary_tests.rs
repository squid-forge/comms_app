use super::*;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

#[tokio::test]
async fn binary_staging_rejects_bad_lengths_and_recovers_verified_peer_chunks() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("binary-spool"));
    let cache = ReceiveCacheContext {
        key: Zeroizing::new([7; 32]),
        pairing_id: "pair-test".to_string(),
        generation: "generation-test".to_string(),
    };
    let bytes = vec![42; MAX_FILE_CHUNK_BYTES + 10];
    let metadata = OutboundSpoolMetadata {
        transfer_id: "file-binary".to_string(),
        client_transfer_id: "client-binary".to_string(),
        owner_session_id: "session-test".to_string(),
        pairing_id: cache.pairing_id.clone(),
        file_name: "test.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        caption: "caption".to_string(),
        content_sha256: Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
        size: bytes.len() as u64,
        total_chunks: 2,
    };
    create_outbound_spool(Some(&root), &cache, &metadata, false)
        .await
        .unwrap();
    let mut first = FileChunkInput {
        transfer_id: metadata.transfer_id.clone(),
        file_name: metadata.file_name.clone(),
        mime_type: metadata.mime_type.clone(),
        caption: metadata.caption.clone(),
        content_sha256: metadata.content_sha256.clone(),
        total_chunks: 2,
        index: 0,
        data_base64: String::new(),
    };
    for invalid in [&[][..], &bytes[..10], &bytes[..bytes.len() - 1]] {
        assert!(
            stage_outbound_binary_batch(Some(&root), &cache, &first, invalid)
                .await
                .is_err()
        );
    }
    assert_eq!(
        list_outbound_spools(Some(&root), &cache)[0].staged_chunks,
        0
    );
    let staged =
        stage_outbound_binary_batch(Some(&root), &cache, &first, &bytes[..MAX_FILE_CHUNK_BYTES])
            .await
            .unwrap();
    assert_eq!(staged.staged_chunks, 1);
    assert!(!staged.content_verified);
    assert!(
        outbound_spool_batch(Some(&root), &cache, &metadata.transfer_id)
            .await
            .is_err()
    );

    // Reloading the manifest retains the prefix for source reselection.
    assert_eq!(
        list_outbound_spools(Some(&root), &cache)[0].staged_chunks,
        1
    );
    first.index = 1;
    assert!(
        stage_outbound_binary_batch(Some(&root), &cache, &first, &[0; 10])
            .await
            .is_err()
    );
    let staged =
        stage_outbound_binary_batch(Some(&root), &cache, &first, &bytes[MAX_FILE_CHUNK_BYTES..])
            .await
            .unwrap();
    assert!(staged.content_verified);
    let (_, peer) = outbound_spool_batch(Some(&root), &cache, &metadata.transfer_id)
        .await
        .unwrap();
    let recovered: Vec<u8> = peer
        .chunks
        .iter()
        .flat_map(|chunk| URL_SAFE_NO_PAD.decode(&chunk.data_base64).unwrap())
        .collect();
    assert_eq!(recovered, bytes);
    // Retrying a lost upload response is idempotent.
    assert_eq!(
        stage_outbound_binary_batch(Some(&root), &cache, &first, &bytes[MAX_FILE_CHUNK_BYTES..])
            .await
            .unwrap()
            .staged_chunks,
        2
    );
    first.index = usize::MAX;
    assert!(
        stage_outbound_binary_batch(Some(&root), &cache, &first, &[42; 10])
            .await
            .is_err()
    );
    first.index = 0;
    first.caption = "changed".to_string();
    assert!(
        stage_outbound_binary_batch(Some(&root), &cache, &first, &bytes)
            .await
            .is_err()
    );
    first.caption = metadata.caption;
    let mut other_pairing = cache.clone();
    other_pairing.pairing_id = "other-pair".to_string();
    assert!(
        stage_outbound_binary_batch(Some(&root), &other_pairing, &first, &bytes)
            .await
            .is_err()
    );
    let oversized = vec![42; MAX_FILE_BATCH_CHUNKS * MAX_FILE_CHUNK_BYTES + 1];
    assert!(
        stage_outbound_binary_batch(Some(&root), &cache, &first, &oversized)
            .await
            .is_err()
    );
    fs::remove_dir_all(root).await.unwrap();
}
