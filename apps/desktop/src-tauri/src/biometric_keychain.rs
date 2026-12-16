//! Touch ID unlock: per profile, a random secret in a keychain item only Touch ID opens; the web app wraps
//! the account key with it, as with a WebAuthn PRF output (docs/architecture/auth.md, Desktop Touch ID unlock;
//! threat model: docs/security/threat-model-inputs.md). The macOS side is `src/touch_id.rs`.

use base64::{engine::general_purpose::STANDARD, Engine as _};

use crate::session_keychain::check_profile_id;

pub const SECRET_LEN: usize = 32;

pub enum Stored {
    Secret(Vec<u8>),
    /// No item, or one the OS invalidated (the enrolled fingerprints changed).
    Gone,
}

pub trait TouchIdStore {
    /// Touch ID can be used and the app may keep items it guards.
    fn available(&self) -> bool;
    fn write(&self, profile_id: &str, secret: &[u8]) -> Result<(), String>;
    /// Prompts for Touch ID; a cancelled or failed prompt is an error, never `Gone`.
    fn read(&self, profile_id: &str) -> Result<Stored, String>;
    fn delete(&self, profile_id: &str) -> Result<(), String>;
}

/// Replaces the profile's item: an access-controlled item is written anew, never updated.
pub fn enroll(store: &impl TouchIdStore, profile_id: &str, secret: &str) -> Result<(), String> {
    check_profile_id(profile_id)?;
    let secret = STANDARD
        .decode(secret)
        .ok()
        .filter(|secret| secret.len() == SECRET_LEN)
        .ok_or("invalid secret")?;
    if !store.available() {
        return Err("Touch ID is not available".into());
    }
    store.delete(profile_id)?;
    store.write(profile_id, &secret)
}

/// `None` when the item is gone (also dropped then): the caller falls back to the password.
pub fn unlock(store: &impl TouchIdStore, profile_id: &str) -> Result<Option<String>, String> {
    check_profile_id(profile_id)?;
    match store.read(profile_id)? {
        Stored::Secret(secret) if secret.len() == SECRET_LEN => Ok(Some(STANDARD.encode(secret))),
        _ => store.delete(profile_id).map(|()| None),
    }
}

pub fn remove(store: &impl TouchIdStore, profile_id: &str) -> Result<(), String> {
    check_profile_id(profile_id)?;
    store.delete(profile_id)
}

#[cfg(target_os = "macos")]
use crate::touch_id::TouchId;

#[cfg(not(target_os = "macos"))]
struct TouchId;

#[cfg(not(target_os = "macos"))]
impl TouchIdStore for TouchId {
    fn available(&self) -> bool {
        false
    }
    fn write(&self, _: &str, _: &[u8]) -> Result<(), String> {
        Err("Touch ID is not available".into())
    }
    fn read(&self, _: &str) -> Result<Stored, String> {
        Ok(Stored::Gone)
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

#[tauri::command]
pub fn biometric_available() -> bool {
    TouchId.available()
}

// Async: a command without it runs on the main thread, which the Touch ID prompt must not block.
#[tauri::command]
pub async fn biometric_enroll(profile_id: String, secret: String) -> Result<(), String> {
    enroll(&TouchId, &profile_id, &secret)
}

#[tauri::command]
pub async fn biometric_unlock(profile_id: String) -> Result<Option<String>, String> {
    unlock(&TouchId, &profile_id)
}

#[tauri::command]
pub fn biometric_remove(profile_id: String) -> Result<(), String> {
    remove(&TouchId, &profile_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    /// The keychain as the OS behaves: a changed fingerprint set or a cancelled prompt.
    struct Memory {
        items: RefCell<HashMap<String, Vec<u8>>>,
        available: Cell<bool>,
        fingerprints_changed: Cell<bool>,
        cancel: Cell<bool>,
        prompts: Cell<usize>,
    }

    impl Default for Memory {
        fn default() -> Self {
            Self {
                items: RefCell::default(),
                available: Cell::new(true),
                fingerprints_changed: Cell::new(false),
                cancel: Cell::new(false),
                prompts: Cell::new(0),
            }
        }
    }

    impl TouchIdStore for Memory {
        fn available(&self) -> bool {
            self.available.get()
        }
        fn write(&self, profile_id: &str, secret: &[u8]) -> Result<(), String> {
            self.items
                .borrow_mut()
                .insert(profile_id.into(), secret.to_vec());
            Ok(())
        }
        fn read(&self, profile_id: &str) -> Result<Stored, String> {
            self.prompts.set(self.prompts.get() + 1);
            if self.cancel.get() {
                return Err("User canceled the operation.".into());
            }
            match self.items.borrow().get(profile_id) {
                Some(_) if self.fingerprints_changed.get() => Ok(Stored::Gone),
                Some(secret) => Ok(Stored::Secret(secret.clone())),
                None => Ok(Stored::Gone),
            }
        }
        fn delete(&self, profile_id: &str) -> Result<(), String> {
            self.items.borrow_mut().remove(profile_id);
            Ok(())
        }
    }

    fn secret(byte: u8) -> String {
        STANDARD.encode([byte; SECRET_LEN])
    }

    #[test]
    fn unlock_hands_back_the_enrolled_secret() {
        let store = Memory::default();
        enroll(&store, "p-alice", &secret(1)).unwrap();
        assert_eq!(unlock(&store, "p-alice").unwrap(), Some(secret(1)));
        assert_eq!(store.prompts.get(), 1);
    }

    #[test]
    fn each_profile_has_its_own_item() {
        let store = Memory::default();
        enroll(&store, "p-alice", &secret(1)).unwrap();
        enroll(&store, "p-bob", &secret(2)).unwrap();
        assert_eq!(unlock(&store, "p-alice").unwrap(), Some(secret(1)));
        assert_eq!(unlock(&store, "p-bob").unwrap(), Some(secret(2)));
        assert_eq!(unlock(&store, "p-carol").unwrap(), None);
    }

    #[test]
    fn a_new_enrollment_replaces_the_profiles_item() {
        let store = Memory::default();
        enroll(&store, "p-alice", &secret(1)).unwrap();
        enroll(&store, "p-alice", &secret(2)).unwrap();
        assert_eq!(unlock(&store, "p-alice").unwrap(), Some(secret(2)));
    }

    #[test]
    fn changed_fingerprints_drop_the_item_and_unlock_falls_back_to_the_password() {
        let store = Memory::default();
        enroll(&store, "p-alice", &secret(1)).unwrap();
        store.fingerprints_changed.set(true);
        assert_eq!(unlock(&store, "p-alice").unwrap(), None);
        assert!(store.items.borrow().is_empty());
    }

    #[test]
    fn a_cancelled_prompt_fails_and_keeps_the_item() {
        let store = Memory::default();
        enroll(&store, "p-alice", &secret(1)).unwrap();
        store.cancel.set(true);
        assert!(unlock(&store, "p-alice").is_err());
        store.cancel.set(false);
        assert_eq!(unlock(&store, "p-alice").unwrap(), Some(secret(1)));
    }

    #[test]
    fn enroll_needs_touch_id() {
        let store = Memory::default();
        store.available.set(false);
        assert!(enroll(&store, "p-alice", &secret(1)).is_err());
        assert!(store.items.borrow().is_empty());
    }

    #[test]
    fn enroll_takes_only_a_32_byte_base64_secret() {
        let store = Memory::default();
        let short = STANDARD.encode([1u8; SECRET_LEN - 1]);
        let long = STANDARD.encode([1u8; SECRET_LEN + 1]);
        for bad in ["", "not base64!", short.as_str(), long.as_str()] {
            assert!(enroll(&store, "p-alice", bad).is_err(), "{bad:?}");
        }
        assert!(store.items.borrow().is_empty());
    }

    #[test]
    fn remove_drops_only_the_profiles_item() {
        let store = Memory::default();
        enroll(&store, "p-alice", &secret(1)).unwrap();
        enroll(&store, "p-bob", &secret(2)).unwrap();
        remove(&store, "p-alice").unwrap();
        remove(&store, "p-alice").unwrap();
        assert_eq!(unlock(&store, "p-alice").unwrap(), None);
        assert_eq!(unlock(&store, "p-bob").unwrap(), Some(secret(2)));
    }

    #[test]
    fn refuses_an_invalid_profile_id() {
        let store = Memory::default();
        for id in ["", "../p", "p alice", &"p".repeat(129)] {
            assert!(enroll(&store, id, &secret(1)).is_err(), "{id:?}");
            assert!(unlock(&store, id).is_err(), "{id:?}");
            assert!(remove(&store, id).is_err(), "{id:?}");
        }
        assert!(store.items.borrow().is_empty());
        assert_eq!(store.prompts.get(), 0);
    }
}
