//! Each profile's secret key in the macOS keychain, never in the profile files (ADR 0008 D4): the data
//! protection keychain when the app may use it, else the login keychain, which Time Machine backs up.

use crate::session_keychain::{check_profile_id, LoginItem, SecretSlot};

#[cfg(target_os = "macos")]
const SERVICE: &str = "com.lutrel.pass.desktop.secret-key";
/// Base64 of the key; the page knows its format.
const MAX_SECRET_KEY_LEN: usize = 128;

pub trait SecretKeyKeychains {
    type Protected: SecretSlot;
    type Login: SecretSlot;
    /// The profile's data protection item, or `None` when the app may not keep any.
    fn protected(&self, profile_id: &str) -> Option<Self::Protected>;
    fn login(&self, profile_id: &str) -> Self::Login;
}

/// `None` when there is no item: the page signs in without it and asks for it.
pub fn read(
    keychains: &impl SecretKeyKeychains,
    profile_id: &str,
) -> Result<Option<String>, String> {
    check_profile_id(profile_id)?;
    match keychains.protected(profile_id) {
        Some(item) => item.read(),
        None => keychains.login(profile_id).read(),
    }
}

pub fn write(
    keychains: &impl SecretKeyKeychains,
    profile_id: &str,
    secret_key: &str,
) -> Result<(), String> {
    check_profile_id(profile_id)?;
    if secret_key.is_empty() || secret_key.len() > MAX_SECRET_KEY_LEN {
        return Err("invalid secret key".into());
    }
    let Some(item) = keychains.protected(profile_id) else {
        return keychains.login(profile_id).write(secret_key);
    };
    item.write(secret_key)?;
    // A copy from an unsigned build would stay in backups; the new item holds even if this fails.
    if let Err(e) = keychains.login(profile_id).delete() {
        eprintln!("removing the login keychain's secret key failed: {e}");
    }
    Ok(())
}

/// Both keychains: an earlier build may have used the other one.
pub fn delete(keychains: &impl SecretKeyKeychains, profile_id: &str) -> Result<(), String> {
    check_profile_id(profile_id)?;
    if let Some(item) = keychains.protected(profile_id) {
        item.delete()?;
    }
    keychains.login(profile_id).delete()
}

struct MacKeychains;

fn login_item(profile_id: &str) -> LoginItem {
    LoginItem(format!("secret-key:{profile_id}"))
}

#[cfg(target_os = "macos")]
mod protected {
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework::passwords::{
        delete_generic_password_options, generic_password, set_generic_password_options,
    };

    use super::SERVICE;
    use crate::session_keychain::SecretSlot;
    use crate::touch_id::{protected_item, ERR_SEC_ITEM_NOT_FOUND};

    const LABEL: &str = "Lutrel secret key";

    /// A profile's data protection item: this device only, no biometry, so reading it never prompts.
    pub struct ProtectedItem(pub String);

    impl SecretSlot for ProtectedItem {
        fn read(&self) -> Result<Option<String>, String> {
            match generic_password(protected_item(SERVICE, &self.0)) {
                Ok(value) => String::from_utf8(value)
                    .map(Some)
                    .map_err(|e| e.to_string()),
                Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }

        // Written anew: an access-controlled item is never updated.
        fn write(&self, value: &str) -> Result<(), String> {
            let access = SecAccessControl::create_with_protection(
                Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
                0,
            )
            .map_err(|e| e.to_string())?;
            let mut options = protected_item(SERVICE, &self.0);
            options.set_access_control(access);
            options.set_label(LABEL);
            self.delete()?;
            set_generic_password_options(value.as_bytes(), options).map_err(|e| e.to_string())
        }

        fn delete(&self) -> Result<(), String> {
            match delete_generic_password_options(protected_item(SERVICE, &self.0)) {
                Ok(()) => Ok(()),
                Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
                Err(e) => Err(e.to_string()),
            }
        }
    }
}

#[cfg(target_os = "macos")]
impl SecretKeyKeychains for MacKeychains {
    type Protected = protected::ProtectedItem;
    type Login = LoginItem;

    fn protected(&self, profile_id: &str) -> Option<Self::Protected> {
        crate::touch_id::keychain_allowed(SERVICE)
            .then(|| protected::ProtectedItem(profile_id.into()))
    }

    fn login(&self, profile_id: &str) -> LoginItem {
        login_item(profile_id)
    }
}

#[cfg(not(target_os = "macos"))]
impl SecretKeyKeychains for MacKeychains {
    type Protected = LoginItem;
    type Login = LoginItem;

    fn protected(&self, _: &str) -> Option<LoginItem> {
        None
    }

    fn login(&self, profile_id: &str) -> LoginItem {
        login_item(profile_id)
    }
}

// Sync commands, on the main thread one at a time: two probes of one item would fail each other.
#[tauri::command]
pub fn secret_key_read(profile_id: String) -> Result<Option<String>, String> {
    read(&MacKeychains, &profile_id)
}

#[tauri::command]
pub fn secret_key_write(profile_id: String, secret_key: String) -> Result<(), String> {
    write(&MacKeychains, &profile_id, &secret_key)
}

#[tauri::command]
pub fn secret_key_delete(profile_id: String) -> Result<(), String> {
    delete(&MacKeychains, &profile_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::rc::Rc;

    type Items = Rc<RefCell<HashMap<String, String>>>;

    struct Item(Items, String);

    impl SecretSlot for Item {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(self.0.borrow().get(&self.1).cloned())
        }
        fn write(&self, value: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(self.1.clone(), value.into());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            self.0.borrow_mut().remove(&self.1);
            Ok(())
        }
    }

    #[derive(Default)]
    struct Memory {
        protected: Items,
        login: Items,
        probe_passes: Cell<bool>,
    }

    impl SecretKeyKeychains for Memory {
        type Protected = Item;
        type Login = Item;

        fn protected(&self, profile_id: &str) -> Option<Item> {
            self.probe_passes
                .get()
                .then(|| Item(self.protected.clone(), profile_id.into()))
        }
        fn login(&self, profile_id: &str) -> Item {
            Item(self.login.clone(), profile_id.into())
        }
    }

    fn keychains(probe_passes: bool) -> Memory {
        let memory = Memory::default();
        memory.probe_passes.set(probe_passes);
        memory
    }

    #[test]
    fn a_passing_probe_keeps_the_key_in_the_data_protection_keychain_only() {
        let memory = keychains(true);
        write(&memory, "p-alice", "a2V5").unwrap();
        assert_eq!(read(&memory, "p-alice").unwrap().as_deref(), Some("a2V5"));
        assert_eq!(memory.protected.borrow().len(), 1);
        assert!(memory.login.borrow().is_empty());
    }

    #[test]
    fn a_failing_probe_keeps_the_key_in_the_login_keychain() {
        let memory = keychains(false);
        write(&memory, "p-alice", "a2V5").unwrap();
        assert_eq!(read(&memory, "p-alice").unwrap().as_deref(), Some("a2V5"));
        assert!(memory.protected.borrow().is_empty());
        assert_eq!(memory.login.borrow().len(), 1);
    }

    #[test]
    fn a_protected_write_removes_the_login_keychains_copy() {
        let memory = keychains(false);
        write(&memory, "p-alice", "b2xk").unwrap();
        memory.probe_passes.set(true);
        write(&memory, "p-alice", "bmV3").unwrap();
        assert!(memory.login.borrow().is_empty());
    }

    #[test]
    fn each_profile_has_its_own_item_and_a_missing_one_reads_as_none() {
        for probe_passes in [true, false] {
            let memory = keychains(probe_passes);
            assert_eq!(read(&memory, "p-alice").unwrap(), None);
            write(&memory, "p-alice", "YQ==").unwrap();
            write(&memory, "p-bob", "Yg==").unwrap();
            assert_eq!(read(&memory, "p-alice").unwrap().as_deref(), Some("YQ=="));
            assert_eq!(read(&memory, "p-bob").unwrap().as_deref(), Some("Yg=="));
        }
    }

    #[test]
    fn delete_drops_the_profiles_key_from_both_keychains() {
        let memory = keychains(false);
        write(&memory, "p-alice", "YQ==").unwrap();
        write(&memory, "p-bob", "Yg==").unwrap();
        memory.probe_passes.set(true);
        memory.protected("p-alice").unwrap().write("YQ==").unwrap();
        delete(&memory, "p-alice").unwrap();
        delete(&memory, "p-alice").unwrap();
        assert!(memory.protected.borrow().is_empty());
        assert_eq!(memory.login.borrow().keys().collect::<Vec<_>>(), ["p-bob"]);
    }

    #[test]
    fn refuses_a_malformed_profile_id_or_key() {
        let memory = keychains(true);
        for id in ["", "../p", "p alice"] {
            assert!(write(&memory, id, "YQ==").is_err(), "{id:?}");
            assert!(read(&memory, id).is_err(), "{id:?}");
            assert!(delete(&memory, id).is_err(), "{id:?}");
        }
        assert!(write(&memory, "p-alice", "").is_err());
        let long = "a".repeat(MAX_SECRET_KEY_LEN + 1);
        assert!(write(&memory, "p-alice", &long).is_err());
        assert!(memory.protected.borrow().is_empty());
    }
}
