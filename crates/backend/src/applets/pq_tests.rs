//! ML-KEM-768 encapsulation and hybrid key derivation unit tests.

use super::*;

#[test]
fn offer_keypair_round_trips_one_shared_secret() {
    let offer = PqOfferKey::generate();
    let (ciphertext, sender) =
        encapsulate_to_offer(offer.public_key()).expect("encapsulate to a fresh offer key");
    assert_eq!(ciphertext.len(), PQ_CIPHERTEXT_BYTES);
    let receiver = offer
        .decapsulate(&ciphertext)
        .expect("decapsulate with the matching offer key");
    assert_eq!(sender.as_ref(), receiver.as_ref());
}

#[test]
fn confirm_ciphertexts_do_not_decrypt_under_a_different_offer_key() {
    let first = PqOfferKey::generate();
    let second = PqOfferKey::generate();
    let (ciphertext, sender) =
        encapsulate_to_offer(first.public_key()).expect("encapsulate to the first offer key");
    let wrong = second
        .decapsulate(&ciphertext)
        .expect("ML-KEM always returns a value for decapsulation");
    assert_ne!(sender.as_ref(), wrong.as_ref());
}

#[test]
fn malformed_offer_and_confirm_tokens_are_rejected() {
    let offer = PqOfferKey::generate();
    let encoded = encode_public_key(offer.public_key());
    assert!(parse_offer_public_key(&encoded).is_ok());
    assert!(parse_offer_public_key("short").is_err());
    assert!(parse_offer_public_key(&encode_public_key(&[0u8; 16])).is_err());

    let (ciphertext, _) = encapsulate_to_offer(offer.public_key()).expect("encapsulate");
    assert!(parse_confirm_ciphertext(&encode_ciphertext(&ciphertext)).is_ok());
    assert!(parse_confirm_ciphertext(&encode_ciphertext(&[0u8; 8])).is_err());
    assert!(parse_confirm_ciphertext("!!!not-base64!!!").is_err());
}

#[test]
fn hybrid_secret_binds_both_classical_and_kem_contributions() {
    let classical = [7u8; 32];
    let kem = [9u8; 32];
    let hybrid = derive_hybrid_secret(&classical, &kem);
    assert_ne!(hybrid.as_ref(), classical.as_slice());
    assert_ne!(hybrid.as_ref(), kem.as_slice());
    assert_eq!(
        hybrid.as_ref(),
        derive_hybrid_secret(&classical, &kem).as_ref(),
        "hybrid derivation must be deterministic for both peers"
    );
    assert_ne!(
        hybrid.as_ref(),
        derive_hybrid_secret(&classical, &[8u8; 32]).as_ref(),
        "a different KEM contribution must change the hybrid secret"
    );
    assert_ne!(
        hybrid.as_ref(),
        derive_hybrid_secret(&[6u8; 32], &kem).as_ref(),
        "a different classical secret must change the hybrid secret"
    );
}

#[test]
fn offer_keys_retain_independent_public_material() {
    let first = PqOfferKey::generate();
    let second = PqOfferKey::generate();
    assert_ne!(first.public_key(), second.public_key());
}
