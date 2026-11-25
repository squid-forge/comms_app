use super::*;
use serde_json::json;

#[test]
fn serializing_a_state_snapshot_stops_at_its_plaintext_budget() {
    let mut state = StateJson {
        bytes: Zeroizing::new(Vec::new()),
        limit: 8,
    };
    let error = serde_json::to_writer(&mut state, &json!({ "history": "large" }))
        .expect_err("snapshot should exceed the byte budget");
    assert!(error.is_io());
    assert!(state.bytes.len() <= state.limit);
    assert!(state.bytes.capacity() <= state.limit);
}

#[test]
fn transient_credential_failures_are_recognized_for_retry() {
    let disconnected = "Platform failure: zbus error: org.freedesktop.DBus.Error.NoReply: Remote peer disconnected";
    assert!(is_transient_credential_failure(disconnected));
    assert!(is_transient_credential_failure(
        "zbus error: org.freedesktop.DBus.Error.TimedOut: timed out"
    ));
    assert!(is_transient_credential_failure(
        "connection to the secret service was disconnected"
    ));
}

#[test]
fn definitive_credential_failures_are_not_retried() {
    assert!(!is_transient_credential_failure(
        "Platform failure: zbus error: Failed to connect to address `unix:path=/tmp/bus`: No such file or directory"
    ));
    assert!(!is_transient_credential_failure("no entry"));
    assert!(!is_transient_credential_failure("the collection is locked"));
    assert!(!is_transient_credential_failure(""));
}

#[test]
fn stored_state_keys_accept_portable_base64url_encoding() {
    let key = [42u8; 32];
    let encoded = URL_SAFE_NO_PAD.encode(key).into_bytes();
    assert_eq!(decode_stored_state_key(encoded).unwrap(), key);
}

#[test]
fn derived_state_accounts_are_well_formed() {
    assert!(is_well_formed_state_account(&state_key_account(Path::new(
        "/tmp/profile/app-state.json"
    ))));
    assert!(!is_well_formed_state_account("state-short"));
    assert!(!is_well_formed_state_account("other-account-value"));
}

#[test]
fn state_account_sidecar_pins_the_account_across_relocation() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("state-account"));
    std::fs::create_dir_all(&root).unwrap();
    let state_path = root.join("app-state.json");
    let original_account = state_key_account(&state_path);

    persist_state_account_sidecar(&state_path, &original_account).unwrap();
    assert_eq!(
        std::fs::read_to_string(state_path.with_extension("account"))
            .unwrap()
            .trim(),
        original_account
    );

    // Relocating the profile keeps the recorded account while the path
    // derivation alone would have produced a different one.
    let moved = std::env::temp_dir().join(crate::support::util::random_id("state-account-moved"));
    std::fs::create_dir_all(&moved).unwrap();
    let moved_path = moved.join("app-state.json");
    std::fs::copy(
        state_path.with_extension("account"),
        moved_path.with_extension("account"),
    )
    .unwrap();
    assert_ne!(state_key_account(&moved_path), original_account);
    assert_eq!(
        resolve_state_account(&moved_path, &state_key_account(&moved_path)).unwrap(),
        original_account
    );

    // Persisting the same account is idempotent; a different value is refused.
    persist_state_account_sidecar(&moved_path, &original_account).unwrap();
    let unrelated = state_key_account(Path::new("/tmp/unrelated-profile/app-state.json"));
    assert!(persist_state_account_sidecar(&moved_path, &unrelated).is_err());
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(moved).unwrap();
}

#[test]
fn missing_sidecar_falls_back_to_the_path_account() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("state-account-legacy"));
    std::fs::create_dir_all(&root).unwrap();
    let state_path = root.join("app-state.json");
    assert_eq!(
        resolve_state_account(&state_path, &state_key_account(&state_path)).unwrap(),
        state_key_account(&state_path)
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn malformed_sidecar_fails_closed() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("state-account-bad"));
    std::fs::create_dir_all(&root).unwrap();
    let state_path = root.join("app-state.json");
    std::fs::write(state_path.with_extension("account"), b"not-an-account\n").unwrap();
    assert!(resolve_state_account(&state_path, "state-fallback").is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn linked_sidecar_is_rejected() {
    use std::os::unix::fs::symlink;

    let root = std::env::temp_dir().join(crate::support::util::random_id("state-account-link"));
    std::fs::create_dir_all(&root).unwrap();
    let state_path = root.join("app-state.json");
    let target = root.join("elsewhere");
    std::fs::write(&target, b"state-abc\n").unwrap();
    symlink(&target, state_path.with_extension("account")).unwrap();
    assert!(resolve_state_account(&state_path, "state-fallback").is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn credential_store_failure_never_falls_back_to_ephemeral_state() {
    let path = PathBuf::from("missing-credential-store-state.json");
    let error = StateStore::from_key_result(
        path.clone(),
        state_key_account(&path),
        false,
        Err(anyhow::anyhow!("credential store unavailable")),
    )
    .err()
    .expect("opening persistent state must fail closed");

    assert!(
        error
            .to_string()
            .contains("persistent state cannot be secured")
    );
}

#[tokio::test]
async fn encrypted_state_round_trip_hides_and_authenticates_plaintext() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("state-store-test"));
    let path = root.join("app-state.json");
    tokio::fs::create_dir_all(&root).await.unwrap();
    let store = StateStore::with_key(path.clone(), [7u8; 32]);
    let value = json!({
        "identitySecretKey": "must-not-appear",
        "capsuleSecretKey": "also-secret",
    });

    store.save(&value).await.unwrap();
    let persisted = tokio::fs::read_to_string(&path).await.unwrap();
    assert!(!persisted.contains("must-not-appear"));
    assert_eq!(store.load::<Value>().await.unwrap(), Some(value));

    let mut tampered: EncryptedStateFile = serde_json::from_str(&persisted).unwrap();
    tampered.ciphertext.push('A');
    tokio::fs::write(&path, serde_json::to_vec(&tampered).unwrap())
        .await
        .unwrap();
    let error = store.load::<Value>().await.unwrap_err().to_string();
    assert!(error.contains("automatic reset is refused"));
    tokio::fs::remove_dir_all(root).await.unwrap();
}

#[tokio::test]
async fn environment_key_profiles_reject_legacy_replay_across_restart() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("state-store-test"));
    let path = root.join("app-state.json");
    tokio::fs::create_dir_all(&root).await.unwrap();
    let mut store = StateStore::with_key(path.clone(), [8u8; 32]);
    let legacy = json!({
        "identitySecretKey": "legacy-identity",
        "capsuleSecretKey": "legacy-capsule",
    });
    let legacy_bytes = serde_json::to_vec(&legacy).unwrap();
    tokio::fs::write(&path, &legacy_bytes).await.unwrap();

    store
        .migration
        .authorize_digest_for_test(migration::sha256_hex(&legacy_bytes));
    let error = store.load::<Value>().await.unwrap_err().to_string();
    assert!(error.contains("COMMS_APP_STATE_KEY"));

    drop(store);
    let restarted_store = StateStore::with_key(path.clone(), [8u8; 32]);
    let replay_error = restarted_store
        .load::<Value>()
        .await
        .unwrap_err()
        .to_string();
    assert!(replay_error.contains("COMMS_APP_STATE_KEY"));
    assert_eq!(tokio::fs::read(&path).await.unwrap(), legacy_bytes);
    tokio::fs::remove_dir_all(root).await.unwrap();
}

#[test]
fn credential_retry_rebuilds_the_store_and_preserves_the_recovered_key() {
    let mut rebuilds = Vec::new();
    let key = retry_transient_credential_failure(4, Duration::ZERO, |rebuild| {
        rebuilds.push(rebuild);
        if rebuilds.len() < 3 {
            anyhow::bail!("secret service disconnected");
        }
        Ok([42_u8; 32])
    })
    .unwrap();
    assert_eq!(rebuilds, [false, true, true]);
    assert_eq!(key, [42_u8; 32]);
}

#[test]
fn credential_retry_is_bounded_and_stops_on_definitive_failure() {
    for (message, expected_attempts) in [
        ("secret service timed out", 4),
        ("the collection is locked", 1),
        ("stored state key is malformed", 1),
    ] {
        let mut attempts = 0;
        let result: Result<()> = retry_transient_credential_failure(4, Duration::ZERO, |_| {
            attempts += 1;
            anyhow::bail!(message);
        });
        assert_eq!(attempts, expected_attempts);
        assert_eq!(result.unwrap_err().to_string(), message);
    }
}

#[tokio::test]
async fn interrupted_legacy_windows_replacement_does_not_create_a_new_profile() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("state-backup-test"));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let path = root.join("app-state.json");
    let backup = root.join(".app-state.json.backup");
    let store = StateStore::with_key(path.clone(), [9u8; 32]);
    assert!(store.load::<Value>().await.unwrap().is_none());
    let expected = json!({ "identity": "retained-identity" });
    store.save(&expected).await.unwrap();
    tokio::fs::rename(&path, &backup).await.unwrap();
    let retained = tokio::fs::read(&backup).await.unwrap();
    let error = store.load::<Value>().await.unwrap_err().to_string();
    assert!(error.contains("replacement was interrupted"));
    assert!(!path.exists());
    assert_eq!(tokio::fs::read(&backup).await.unwrap(), retained);
    tokio::fs::rename(&backup, &path).await.unwrap();
    assert_eq!(store.load::<Value>().await.unwrap(), Some(expected));
    tokio::fs::remove_dir_all(root).await.unwrap();
}
