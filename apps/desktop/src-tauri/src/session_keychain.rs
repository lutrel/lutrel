//! The unlocked session in the macOS keychain, so a restart reopens the vault without the password
//! (docs/architecture/auth.md, Session modes; threat model: docs/security/threat-model-inputs.md).

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

const SERVICE: &str = "com.lutrel.pass.desktop";
/// One item for every profile: only one is unlocked at a time, and an OS lock drops it without
/// asking the web app which one it is.
const ACCOUNT: &str = "session";
const MAX_PROFILE_ID_LEN: usize = 128;
const MAX_BUNDLE_LEN: usize = 4096;

pub trait SecretSlot {
    fn read(&self) -> Result<Option<String>, String>;
    fn write(&self, value: &str) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

pub struct Keychain;

impl Keychain {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, ACCOUNT).map_err(|e| e.to_string())
    }
}

impl SecretSlot for Keychain {
    fn read(&self) -> Result<Option<String>, String> {
        match Self::entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write(&self, value: &str) -> Result<(), String> {
        Self::entry()?.set_password(value).map_err(|e| e.to_string())
    }

    fn delete(&self) -> Result<(), String> {
        match Self::entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Stored {
    profile_id: String,
    bundle: String,
}

pub(crate) fn check_profile_id(profile_id: &str) -> Result<(), String> {
    let valid = !profile_id.is_empty()
        && profile_id.len() <= MAX_PROFILE_ID_LEN
        && profile_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if valid {
        Ok(())
    } else {
        Err("invalid profile id".into())
    }
}

fn read_stored(slot: &impl SecretSlot) -> Result<Option<Stored>, String> {
    let Some(raw) = slot.read()? else {
        return Ok(None);
    };
    match serde_json::from_str(&raw) {
        Ok(stored) => Ok(Some(stored)),
        // Unreadable (an older layout): gone, the next unlock writes a fresh one.
        Err(_) => slot.delete().map(|()| None),
    }
}

/// Replaces whatever is stored: unlocking a profile locks the one before it.
pub fn store(slot: &impl SecretSlot, profile_id: &str, bundle: &str) -> Result<(), String> {
    check_profile_id(profile_id)?;
    if bundle.is_empty() || bundle.len() > MAX_BUNDLE_LEN {
        return Err("invalid session bundle".into());
    }
    let stored = Stored {
        profile_id: profile_id.into(),
        bundle: bundle.into(),
    };
    slot.write(&serde_json::to_string(&stored).map_err(|e| e.to_string())?)
}

/// `None` when nothing is stored or it is another profile's session.
pub fn load(slot: &impl SecretSlot, profile_id: &str) -> Result<Option<String>, String> {
    check_profile_id(profile_id)?;
    Ok(read_stored(slot)?
        .filter(|stored| stored.profile_id == profile_id)
        .map(|stored| stored.bundle))
}

/// Leaves another profile's session alone.
pub fn clear(slot: &impl SecretSlot, profile_id: &str) -> Result<(), String> {
    check_profile_id(profile_id)?;
    match read_stored(slot)? {
        Some(stored) if stored.profile_id == profile_id => slot.delete(),
        _ => Ok(()),
    }
}

pub fn clear_any(slot: &impl SecretSlot) -> Result<(), String> {
    slot.delete()
}

/// Closed from the sleep wipe until the reloaded page has loaded: the old page may still call
/// `session_store` (a late `persistSession`) between the keychain clear and the reload taking effect.
#[derive(Default)]
pub struct SessionGate(AtomicBool);

impl SessionGate {
    pub fn close(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn open(&self) {
        self.0.store(false, Ordering::SeqCst);
    }

    fn is_closed(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Closes the gate before it clears, so no store lands between the two.
pub fn wipe_and_close(gate: &SessionGate, slot: &impl SecretSlot) -> Result<(), String> {
    gate.close();
    clear_any(slot)
}

pub fn store_through(
    gate: &SessionGate,
    slot: &impl SecretSlot,
    profile_id: &str,
    bundle: &str,
) -> Result<(), String> {
    if gate.is_closed() {
        return Err("the vault is locking".into());
    }
    store(slot, profile_id, bundle)
}

#[tauri::command]
pub fn session_store(
    gate: tauri::State<'_, SessionGate>,
    profile_id: String,
    bundle: String,
) -> Result<(), String> {
    store_through(&gate, &Keychain, &profile_id, &bundle)
}

#[tauri::command]
pub fn session_load(profile_id: String) -> Result<Option<String>, String> {
    load(&Keychain, &profile_id)
}

#[tauri::command]
pub fn session_clear(profile_id: String) -> Result<(), String> {
    clear(&Keychain, &profile_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Memory(RefCell<Option<String>>);

    impl SecretSlot for Memory {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(self.0.borrow().clone())
        }
        fn write(&self, value: &str) -> Result<(), String> {
            *self.0.borrow_mut() = Some(value.into());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.0.borrow_mut() = None;
            Ok(())
        }
    }

    const BUNDLE: &str = r#"{"accountKeyB64":"a2V5"}"#;

    #[test]
    fn loads_the_stored_session_of_its_profile() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        assert_eq!(load(&slot, "p-alice").unwrap().as_deref(), Some(BUNDLE));
    }

    #[test]
    fn loads_nothing_when_nothing_is_stored() {
        assert_eq!(load(&Memory::default(), "p-alice").unwrap(), None);
    }

    #[test]
    fn never_hands_a_profile_another_ones_session() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        assert_eq!(load(&slot, "p-bob").unwrap(), None);
    }

    #[test]
    fn a_new_session_replaces_the_stored_one() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        store(&slot, "p-bob", BUNDLE).unwrap();
        assert_eq!(load(&slot, "p-alice").unwrap(), None);
        assert_eq!(load(&slot, "p-bob").unwrap().as_deref(), Some(BUNDLE));
    }

    #[test]
    fn clear_drops_the_profiles_session_only() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        clear(&slot, "p-bob").unwrap();
        assert_eq!(load(&slot, "p-alice").unwrap().as_deref(), Some(BUNDLE));
        clear(&slot, "p-alice").unwrap();
        assert_eq!(slot.read().unwrap(), None);
        clear(&slot, "p-alice").unwrap();
    }

    #[test]
    fn clear_any_drops_whatever_is_stored() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        clear_any(&slot).unwrap();
        assert_eq!(slot.read().unwrap(), None);
    }

    #[test]
    fn a_late_store_after_the_sleep_wipe_leaves_the_item_empty() {
        let slot = Memory::default();
        let gate = SessionGate::default();
        store_through(&gate, &slot, "p-alice", BUNDLE).unwrap();
        wipe_and_close(&gate, &slot).unwrap();
        assert!(store_through(&gate, &slot, "p-alice", BUNDLE).is_err());
        assert_eq!(slot.read().unwrap(), None);
        gate.open();
        store_through(&gate, &slot, "p-alice", BUNDLE).unwrap();
        assert_eq!(load(&slot, "p-alice").unwrap().as_deref(), Some(BUNDLE));
    }

    #[test]
    fn drops_an_unreadable_item() {
        let slot = Memory::default();
        slot.write("not json").unwrap();
        assert_eq!(load(&slot, "p-alice").unwrap(), None);
        assert_eq!(slot.read().unwrap(), None);
    }

    #[test]
    fn refuses_a_malformed_profile_id() {
        let slot = Memory::default();
        let long = "p".repeat(MAX_PROFILE_ID_LEN + 1);
        for id in ["", "../x", "a b", long.as_str()] {
            assert!(store(&slot, id, BUNDLE).is_err(), "{id:?}");
            assert!(load(&slot, id).is_err(), "{id:?}");
            assert!(clear(&slot, id).is_err(), "{id:?}");
        }
        assert_eq!(slot.read().unwrap(), None);
    }

    #[test]
    fn refuses_an_empty_or_oversized_bundle() {
        let slot = Memory::default();
        assert!(store(&slot, "p-alice", "").is_err());
        assert!(store(&slot, "p-alice", &"x".repeat(MAX_BUNDLE_LEN + 1)).is_err());
        assert_eq!(slot.read().unwrap(), None);
    }
}
