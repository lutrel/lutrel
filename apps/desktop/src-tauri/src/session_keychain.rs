//! The unlocked session in the macOS keychain, so a restart reopens the vault without the password
//! (docs/architecture/auth.md, Session modes; threat model: docs/security/threat-model-inputs.md).

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU8, Ordering};

pub(crate) const SERVICE: &str = "com.lutrel.pass.desktop";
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

/// An item of the app's in the login keychain, by account.
pub(crate) struct LoginItem(pub String);

impl LoginItem {
    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, &self.0).map_err(|e| e.to_string())
    }
}

impl SecretSlot for LoginItem {
    fn read(&self) -> Result<Option<String>, String> {
        match self.entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write(&self, value: &str) -> Result<(), String> {
        self.entry()?.set_password(value).map_err(|e| e.to_string())
    }

    fn delete(&self) -> Result<(), String> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

pub struct Keychain;

impl Keychain {
    fn item() -> LoginItem {
        LoginItem(ACCOUNT.into())
    }
}

impl SecretSlot for Keychain {
    fn read(&self) -> Result<Option<String>, String> {
        Self::item().read()
    }

    fn write(&self, value: &str) -> Result<(), String> {
        Self::item().write(value)
    }

    fn delete(&self) -> Result<(), String> {
        Self::item().delete()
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

/// The profile whose session is stored: the one whose vault is open (every lock drops the item).
pub fn current_profile(slot: &impl SecretSlot) -> Result<Option<String>, String> {
    Ok(read_stored(slot)?.map(|stored| stored.profile_id))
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

const GATE_OPEN: u8 = 0;
/// Closed; waits for the reload's load to start (a load already in flight must not reopen it).
const GATE_LOCKING: u8 = 1;
/// Closed; the reload's load has started and opens the gate when it finishes.
const GATE_LOADING: u8 = 2;

/// Closed from the sleep wipe until the reloaded page has loaded: the old page may still call
/// `session_store` (a late `persistSession`) between the keychain clear and the reload taking effect.
#[derive(Default)]
pub struct SessionGate(AtomicU8);

impl SessionGate {
    pub fn close(&self) {
        self.0.store(GATE_LOCKING, Ordering::SeqCst);
    }

    pub fn open(&self) {
        self.0.store(GATE_OPEN, Ordering::SeqCst);
    }

    /// A page load started: the first one after `close` is the reload's.
    pub fn load_started(&self) {
        let _ = self.0.compare_exchange(
            GATE_LOCKING,
            GATE_LOADING,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    /// A page load finished: opens only when it is the load that started after `close`.
    pub fn load_finished(&self) {
        let _ =
            self.0
                .compare_exchange(GATE_LOADING, GATE_OPEN, Ordering::SeqCst, Ordering::SeqCst);
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.0.load(Ordering::SeqCst) != GATE_OPEN
    }
}

/// What the sleep wipe does when the page cannot be reloaded, so the gate never stays closed by accident.
/// No window: nothing can call `session_store`, open. A failed reload is retried once, then the page's own
/// lock runs (it ends in a reload that opens the gate); if even that fails the gate stays closed (fail-safe).
pub fn reload_or_fall_back(
    gate: &SessionGate,
    window_present: bool,
    mut reload: impl FnMut() -> Result<(), String>,
    lock_in_page: impl FnOnce() -> Result<(), String>,
) {
    if !window_present {
        gate.open();
        return;
    }
    for _ in 0..2 {
        match reload() {
            Ok(()) => return,
            Err(e) => eprintln!("reloading before sleep failed: {e}"),
        }
    }
    if let Err(e) = lock_in_page() {
        eprintln!("locking the page before sleep failed, the session gate stays closed: {e}");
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

/// The quick access panel stored a session (its unlock, its reconnect): a locked main page restores it, so
/// the vault's auto-lock runs there (`DESKTOP_SESSION_STORED_EVENT`, apps/desktop/CLAUDE.md, Quick access).
pub(crate) fn tells_main(caller: &str) -> bool {
    caller == crate::quick_access::WINDOW
}

#[tauri::command]
pub fn session_store(
    webview: tauri::Webview,
    gate: tauri::State<'_, SessionGate>,
    profile_id: String,
    bundle: String,
) -> Result<(), String> {
    store_through(&gate, &Keychain, &profile_id, &bundle)?;
    if tells_main(webview.label()) {
        crate::session_stored(tauri::Manager::app_handle(&webview));
    }
    Ok(())
}

#[tauri::command]
pub fn session_load(profile_id: String) -> Result<Option<String>, String> {
    load(&Keychain, &profile_id)
}

/// The main page drops its session (its lock, idle or Lock, as the last step; a sign-out): the panel's page,
/// which restored the same session, goes first, so nothing in it outlives the vault in the main window.
pub(crate) fn clear_from(
    caller: &str,
    slot: &impl SecretSlot,
    profile_id: &str,
    close_panel: impl FnOnce(),
) -> Result<(), String> {
    if caller == crate::MAIN_WINDOW {
        close_panel();
    }
    clear(slot, profile_id)
}

#[tauri::command]
pub fn session_clear(webview: tauri::Webview, profile_id: String) -> Result<(), String> {
    clear_from(webview.label(), &Keychain, &profile_id, || {
        crate::close_quick_access(tauri::Manager::app_handle(&webview));
    })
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
    fn names_the_profile_whose_session_is_stored() {
        let slot = Memory::default();
        assert_eq!(current_profile(&slot).unwrap(), None);
        store(&slot, "p-alice", BUNDLE).unwrap();
        assert_eq!(current_profile(&slot).unwrap().as_deref(), Some("p-alice"));
        clear_any(&slot).unwrap();
        assert_eq!(current_profile(&slot).unwrap(), None);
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
    fn a_load_in_flight_does_not_reopen_the_gate_early() {
        let gate = SessionGate::default();
        gate.close();
        gate.load_finished();
        assert!(gate.is_closed());
        gate.load_started();
        gate.load_finished();
        assert!(!gate.is_closed());
    }

    #[test]
    fn a_finish_while_open_or_a_start_while_open_changes_nothing() {
        let gate = SessionGate::default();
        gate.load_started();
        gate.load_finished();
        assert!(!gate.is_closed());
        gate.close();
        gate.load_started();
        assert!(gate.is_closed());
    }

    #[test]
    fn a_missing_window_opens_the_gate() {
        let gate = SessionGate::default();
        gate.close();
        reload_or_fall_back(&gate, false, || panic!("no reload"), || panic!("no lock"));
        assert!(!gate.is_closed());
    }

    #[test]
    fn a_failed_reload_is_retried_once() {
        let gate = SessionGate::default();
        gate.close();
        let mut calls = 0;
        reload_or_fall_back(
            &gate,
            true,
            || {
                calls += 1;
                if calls == 1 {
                    Err("busy".into())
                } else {
                    Ok(())
                }
            },
            || panic!("no lock"),
        );
        assert_eq!(calls, 2);
        assert!(gate.is_closed());
    }

    #[test]
    fn a_reload_that_keeps_failing_locks_the_page_and_keeps_the_gate_closed() {
        let gate = SessionGate::default();
        gate.close();
        let (mut calls, mut locked) = (0, false);
        reload_or_fall_back(
            &gate,
            true,
            || {
                calls += 1;
                Err("busy".into())
            },
            || {
                locked = true;
                Ok(())
            },
        );
        assert_eq!((calls, locked), (2, true));
        assert!(gate.is_closed());
        // The page's own lock reloads; that load opens the gate.
        gate.load_started();
        gate.load_finished();
        assert!(!gate.is_closed());
    }

    #[test]
    fn only_the_panels_store_tells_the_main_page() {
        assert!(tells_main(crate::quick_access::WINDOW));
        assert!(!tells_main(crate::MAIN_WINDOW));
    }

    #[test]
    fn the_main_pages_clear_closes_the_panel_first() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        let mut closed_with = None;
        clear_from(crate::MAIN_WINDOW, &slot, "p-alice", || {
            closed_with = Some(slot.read().unwrap().is_some());
        })
        .unwrap();
        assert_eq!(
            closed_with,
            Some(true),
            "closed while the item was still there"
        );
        assert_eq!(slot.read().unwrap(), None);
    }

    #[test]
    fn the_panels_own_clear_leaves_it_open() {
        let slot = Memory::default();
        store(&slot, "p-alice", BUNDLE).unwrap();
        let mut closed = false;
        clear_from(crate::quick_access::WINDOW, &slot, "p-alice", || {
            closed = true
        })
        .unwrap();
        assert!(!closed);
        assert_eq!(slot.read().unwrap(), None);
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
