//! AEAD envelope, pairing derivation, and freshness-window unit tests.
//!
//! Kept in a sibling file (referenced via `#[path]` from `crypto.rs`) so the
//! cryptographic core reads as production code only.

use super::*;
use time::format_description::well_known::Rfc3339;

#[test]
fn relationship_id_is_symmetric_stable_and_secret_bound() {
    let shared_secret = [7u8; 32];
    let first =
        derive_relationship_id(&shared_secret, "device-public-a", "device-public-b").unwrap();
    let reversed =
        derive_relationship_id(&shared_secret, "device-public-b", "device-public-a").unwrap();
    let different_secret =
        derive_relationship_id(&[8u8; 32], "device-public-a", "device-public-b").unwrap();

    assert_eq!(first, reversed);
    assert_eq!(
        first, "rel_1qEwL2dBzpTfOuYmyZ4lLKFq1oX8L8Gh82RMrlaalTA",
        "changing this value requires a versioned relationship migration",
    );
    assert!(first.starts_with("rel_"));
    assert_ne!(first, different_secret);
}

fn roundtrip_envelope_with_inner_time(sent_at: &str, inner_sent_at: &str) -> Result<Value, String> {
    let secret = [7u8; 32];
    let plaintext = format!(
        r#"{{"messageId":"m1","sentAt":{},"payload":{{"kind":"chat","body":"hi"}}}}"#,
        serde_json::Value::String(inner_sent_at.to_string())
    );
    let aad = envelope_aad(
        "pair-test",
        "env-test",
        "peer-a",
        "Alice",
        sent_at,
        ENVELOPE_VERSION_CLASSICAL,
    );
    let cipher = Aes256Gcm::new_from_slice(&secret).expect("key");
    let ciphertext = cipher
        .encrypt(
            (&[1u8; 12]).into(),
            Payload {
                msg: plaintext.as_bytes(),
                aad: aad.as_ref(),
            },
        )
        .expect("encrypt");
    let envelope = json!({
        "version": 2,
        "pairingId": "pair-test",
        "envelopeId": "env-test",
        "kind": "secure",
        "fromPeerId": "peer-a",
        "fromDisplayName": "Alice",
        "sentAt": sent_at,
        "body": {
            "nonce": b64(&[1u8; 12]),
            "ciphertext": b64(ciphertext.as_slice()),
        }
    });
    decrypt_payload(&secret, &envelope)
}

fn roundtrip_envelope(sent_at: &str) -> Result<Value, String> {
    roundtrip_envelope_with_inner_time(sent_at, sent_at)
}

#[test]
fn freshness_rejects_far_future_or_far_past_envelopes() {
    let now = OffsetDateTime::now_utc();
    let recent = now.format(&Rfc3339).unwrap();
    let far_past = (now - Duration::seconds(ENVELOPE_FRESHNESS_WINDOW_SECONDS + 60))
        .format(&Rfc3339)
        .unwrap();
    let far_future = (now + Duration::seconds(ENVELOPE_FRESHNESS_WINDOW_SECONDS + 60))
        .format(&Rfc3339)
        .unwrap();

    assert!(roundtrip_envelope(&recent).is_ok());
    assert!(roundtrip_envelope(&far_past).is_err());
    assert!(roundtrip_envelope(&far_future).is_err());
}

#[test]
fn sent_at_must_be_valid_and_match_the_encrypted_timestamp() {
    assert!(roundtrip_envelope("not-a-timestamp").is_err());

    let now = OffsetDateTime::now_utc().format(&Rfc3339).unwrap();
    let other = (OffsetDateTime::now_utc() + Duration::seconds(1))
        .format(&Rfc3339)
        .unwrap();
    assert!(roundtrip_envelope_with_inner_time(&now, &other).is_err());
}

#[test]
fn authenticated_envelopes_reject_wrong_keys_tampering_and_bad_nonces() {
    let secret = [21u8; 32];
    let envelope = encrypt_payload(
        "pair-test",
        &secret,
        "peer-a",
        "Alice",
        json!({ "kind": "chat", "body": "authenticated" }),
    )
    .unwrap();

    assert!(decrypt_payload(&[22u8; 32], &envelope).is_err());

    let mut tampered = envelope.clone();
    let encoded = tampered["body"]["ciphertext"].as_str().unwrap();
    let mut ciphertext = unb64(encoded).unwrap();
    ciphertext[0] ^= 0x01;
    tampered["body"]["ciphertext"] = json!(b64(&ciphertext));
    assert!(decrypt_payload(&secret, &tampered).is_err());

    let mut truncated_nonce = envelope;
    truncated_nonce["body"]["nonce"] = json!(b64(&[1u8; 11]));
    assert!(decrypt_payload(&secret, &truncated_nonce).is_err());
}

#[test]
fn invite_pairing_is_symmetric_regardless_of_argument_order() {
    let a = derive_invite_pairing("alpha-invite", "omega-invite").unwrap();
    let b = derive_invite_pairing("omega-invite", "alpha-invite").unwrap();
    assert_eq!(
        a.pairing_id, "mkXRpO_24vV883hUEHgstT6w65eR174Ve_77k5N5xas",
        "changing this value requires a negotiated pairing migration",
    );
    assert_eq!(
        b64(a.secret()),
        "oTFw_mcZHfA6RkMvZ_Wn2-u9zS5b1Gjlq2uDNJHGnSQ",
        "changing this value requires a negotiated pairing migration",
    );
    assert_eq!(a.pairing_id, b.pairing_id);
    assert_eq!(a.secret(), b.secret());
}

#[test]
fn identity_bound_pairing_is_symmetric_regardless_of_argument_order() {
    let invite = derive_invite_pairing("alpha-invite", "omega-invite").unwrap();
    let shared = [9u8; 32];
    let a =
        bind_identity_pairing(invite.clone(), &shared, "aaa-local-key", "zzz-peer-key").unwrap();
    let b = bind_identity_pairing(invite, &shared, "zzz-peer-key", "aaa-local-key").unwrap();
    assert_eq!(a.pairing_id, b.pairing_id);
    assert_eq!(a.secret(), b.secret());
}
