//! The cryptography of pairing and unlock: what is signed, the pairing code and the encrypted answer.
//! Format and reasons: docs/architecture/native-messaging.md (Pairing, Unlock).

use base64::{engine::general_purpose::STANDARD, Engine as _};
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use curve25519_dalek::montgomery::MontgomeryPoint;
use ed25519_dalek::{Signature, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub const KEY_LEN: usize = 32;
pub const NONCE_LEN: usize = 32;
pub const SIGNATURE_LEN: usize = 64;
const PAIR_CONTEXT: &[u8] = b"lutrel-native-pair-v1\0";
const CODE_CONTEXT: &[u8] = b"lutrel-native-pair-code-v1\0";
const UNLOCK_CONTEXT: &[u8] = b"lutrel-native-unlock-v1\0";
const ANSWER_CONTEXT: &[u8] = b"lutrel-native-unlock-answer-v1\0";
const CODE_DIGITS: u64 = 1_000_000;

/// Base64 of exactly `N` bytes, else `None`.
pub fn decode_fixed<const N: usize>(value: Option<&Value>) -> Option<[u8; N]> {
    let bytes = STANDARD.decode(value?.as_str()?).ok()?;
    bytes.try_into().ok()
}

pub fn encode(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).expect("the OS random source");
    bytes
}

/// A small-order key would make every answer's shared secret known to anyone.
pub fn extension_key(bytes: &[u8; KEY_LEN]) -> Option<VerifyingKey> {
    VerifyingKey::from_bytes(bytes)
        .ok()
        .filter(|key| !key.is_weak())
}

pub fn commitment(extension_nonce: &[u8; NONCE_LEN]) -> [u8; 32] {
    Sha256::digest(extension_nonce).into()
}

/// What the extension signs in `pair_confirm`: the whole exchange, so the code and the key go together.
pub fn pair_transcript(
    key: &[u8; KEY_LEN],
    commitment: &[u8; 32],
    app_nonce: &[u8; NONCE_LEN],
    extension_nonce: &[u8; NONCE_LEN],
) -> Vec<u8> {
    [PAIR_CONTEXT, key, commitment, app_nonce, extension_nonce].concat()
}

/// Six digits both sides compute. The extension committed to its nonce before it saw the app's, so neither
/// side (nor anyone between them) can steer the code: a key other than the shown one matches with 1 in 10^6.
pub fn pairing_code(
    key: &[u8; KEY_LEN],
    app_nonce: &[u8; NONCE_LEN],
    extension_nonce: &[u8; NONCE_LEN],
) -> Zeroizing<String> {
    let digest = Sha256::digest([CODE_CONTEXT, key, app_nonce, extension_nonce].concat());
    let number = u64::from_be_bytes(digest[..8].try_into().expect("8 bytes")) % CODE_DIGITS;
    Zeroizing::new(format!("{number:06}"))
}

pub fn unlock_message(key: &[u8; KEY_LEN], counter: u64) -> Vec<u8> {
    [UNLOCK_CONTEXT, key, &counter.to_be_bytes()].concat()
}

pub fn verify(key: &VerifyingKey, message: &[u8], signature: &[u8; SIGNATURE_LEN]) -> bool {
    key.verify_strict(message, &Signature::from_bytes(signature))
        .is_ok()
}

fn answer_key(
    shared: &MontgomeryPoint,
    ephemeral: &MontgomeryPoint,
    recipient: &MontgomeryPoint,
    counter: u64,
) -> Option<Zeroizing<[u8; 32]>> {
    let shared = shared.as_bytes();
    if shared.iter().all(|b| *b == 0) {
        return None;
    }
    let info = [
        ANSWER_CONTEXT,
        ephemeral.as_bytes(),
        recipient.as_bytes(),
        &counter.to_be_bytes(),
    ]
    .concat();
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(None, shared)
        .expand(&info, &mut *key)
        .ok()?;
    Some(key)
}

/// Encrypts to the paired key's X25519 form (an ephemeral key, HKDF-SHA256, XChaCha20-Poly1305), bound to
/// the request's counter, so only the paired extension reads it and only as the answer to that request.
pub fn seal(key: &VerifyingKey, counter: u64, plaintext: &[u8]) -> Option<Value> {
    let recipient = key.to_montgomery();
    let secret = Zeroizing::new(random::<32>());
    // dalek takes the secret by value and multiplies in its own stack frames: those copies can't be wiped.
    let ephemeral = MontgomeryPoint::mul_base_clamped(*secret);
    let shared = Zeroizing::new(recipient.mul_clamped(*secret));
    let answer_key = answer_key(&shared, &ephemeral, &recipient, counter)?;
    let nonce = random::<24>();
    let ciphertext = XChaCha20Poly1305::new((&*answer_key).into())
        .encrypt(XNonce::from_slice(&nonce), plaintext)
        .ok()?;
    Some(json!({
        "epk": encode(ephemeral.as_bytes()),
        "nonce": encode(&nonce),
        "ciphertext": encode(&ciphertext),
    }))
}

/// The extension's side of `seal`, for the tests.
pub fn open(key: &SigningKey, counter: u64, sealed: &Value) -> Option<Zeroizing<Vec<u8>>> {
    let ephemeral = MontgomeryPoint(decode_fixed::<32>(sealed.get("epk"))?);
    let nonce = decode_fixed::<24>(sealed.get("nonce"))?;
    let ciphertext = STANDARD.decode(sealed.get("ciphertext")?.as_str()?).ok()?;
    let recipient = key.verifying_key().to_montgomery();
    let scalar = Zeroizing::new(key.to_scalar());
    let shared = Zeroizing::new(&ephemeral * &*scalar);
    let answer_key = answer_key(&shared, &ephemeral, &recipient, counter)?;
    XChaCha20Poly1305::new((&*answer_key).into())
        .decrypt(XNonce::from_slice(&nonce), ciphertext.as_slice())
        .ok()
        .map(Zeroizing::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;

    fn extension() -> SigningKey {
        SigningKey::from_bytes(&[7; 32])
    }

    #[test]
    fn only_the_paired_key_opens_an_answer_and_only_for_its_counter() {
        let key = extension();
        let sealed = seal(&key.verifying_key(), 5, b"bundle").unwrap();
        assert_eq!(open(&key, 5, &sealed).unwrap().as_slice(), b"bundle");
        assert!(open(&key, 6, &sealed).is_none());
        assert!(open(&SigningKey::from_bytes(&[8; 32]), 5, &sealed).is_none());
    }

    #[test]
    fn two_answers_to_the_same_request_differ() {
        let key = extension().verifying_key();
        assert_ne!(seal(&key, 1, b"bundle"), seal(&key, 1, b"bundle"));
    }

    #[test]
    fn the_code_has_six_digits_and_changes_with_every_input() {
        let key = extension().verifying_key().to_bytes();
        let code = pairing_code(&key, &[1; 32], &[2; 32]);
        assert_eq!(code.len(), 6);
        assert!(code.bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(code, pairing_code(&key, &[1; 32], &[2; 32]));
        assert_ne!(code, pairing_code(&key, &[3; 32], &[2; 32]));
        assert_ne!(code, pairing_code(&key, &[1; 32], &[3; 32]));
        assert_ne!(code, pairing_code(&[9; 32], &[1; 32], &[2; 32]));
    }

    #[test]
    fn signatures_cover_the_key_and_the_counter() {
        let signing = extension();
        let key = signing.verifying_key();
        let bytes = key.to_bytes();
        let signature = signing.sign(&unlock_message(&bytes, 3)).to_bytes();
        assert!(verify(&key, &unlock_message(&bytes, 3), &signature));
        assert!(!verify(&key, &unlock_message(&bytes, 4), &signature));
    }

    #[test]
    fn refuses_a_small_order_key() {
        let mut identity = [0; 32];
        identity[0] = 1;
        assert!(extension_key(&identity).is_none());
        assert!(extension_key(&extension().verifying_key().to_bytes()).is_some());
    }
}
