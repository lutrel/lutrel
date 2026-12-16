//! The extension's side of pairing and unlock, as the tests drive it: the reference the extension's own
//! implementation (PB-100) follows. Messages: docs/architecture/native-messaging.md.

use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::protocol::{self, NONCE_LEN};

pub struct Extension {
    key: SigningKey,
    nonce: [u8; NONCE_LEN],
}

impl Extension {
    pub fn new(seed: [u8; 32]) -> Self {
        Self {
            key: SigningKey::from_bytes(&seed),
            nonce: protocol::random(),
        }
    }

    pub fn public_key(&self) -> String {
        protocol::encode(self.key.verifying_key().as_bytes())
    }

    /// Commits to the nonce it reveals only after the app's challenge.
    pub fn pair_request(&self) -> Value {
        json!({
            "type": "pair_request",
            "key": self.public_key(),
            "commitment": protocol::encode(&protocol::commitment(&self.nonce)),
        })
    }

    /// Answers the app's `pair_challenge`.
    pub fn pair_confirm(&self, challenge: &Value) -> Value {
        let app_nonce = Self::app_nonce(challenge);
        let key = self.key.verifying_key().to_bytes();
        let transcript = protocol::pair_transcript(
            &key,
            &protocol::commitment(&self.nonce),
            &app_nonce,
            &self.nonce,
        );
        json!({
            "type": "pair_confirm",
            "pairing": challenge["pairing"],
            "nonce": protocol::encode(&self.nonce),
            "signature": protocol::encode(&self.key.sign(&transcript).to_bytes()),
        })
    }

    /// The code the extension shows once it sent `pair_confirm`.
    pub fn code(&self, challenge: &Value) -> Zeroizing<String> {
        let key = self.key.verifying_key().to_bytes();
        protocol::pairing_code(&key, &Self::app_nonce(challenge), &self.nonce)
    }

    pub fn unlock(&self, counter: u64) -> Value {
        let key = self.key.verifying_key().to_bytes();
        let signature = self.key.sign(&protocol::unlock_message(&key, counter));
        json!({
            "type": "unlock",
            "key": self.public_key(),
            "counter": counter,
            "signature": protocol::encode(&signature.to_bytes()),
        })
    }

    /// The login bundle of an `ok` answer to the unlock with `counter`.
    pub fn open(&self, answer: &Value, counter: u64) -> Option<Zeroizing<Vec<u8>>> {
        protocol::open(&self.key, counter, answer.get("bundle")?)
    }

    fn app_nonce(challenge: &Value) -> [u8; NONCE_LEN] {
        protocol::decode_fixed(challenge.get("nonce")).expect("a pair_challenge")
    }
}
