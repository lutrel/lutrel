//! The app's half of the extension's pairing and unlock (logic in `native_messaging::app`, flow in
//! docs/architecture/native-messaging.md): the socket, the pairings in the keychain, the open vault read from
//! the session keychain, the pairing sheet in the page and the commands it calls.

use std::path::Path;
use std::sync::Arc;

use lutrel_desktop::native_messaging::app::{
    NativeApp, OpenVault, PairedExtension, PairingRequest, PairingSheet, PairingSlot,
};
use lutrel_desktop::native_messaging::channel;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use crate::session_keychain::{self, check_profile_id, Keychain, SessionGate, SERVICE};

/// The paired extensions' public keys and counters: in the keychain, so a process that can only write the
/// user's files can't add a key of its own.
const ACCOUNT: &str = "native-messaging-pairings";

/// `NATIVE_PAIRING_EVENT` / `NATIVE_PAIRING_END_EVENT` in apps/web/src/lib/desktop-shell.ts (drift fails
/// test/shell-config.test.mjs).
const PAIRING_EVENT: &str = "lutrel:native-pairing";
const PAIRING_END_EVENT: &str = "lutrel:native-pairing-end";

struct PairingsKeychain;

impl PairingsKeychain {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, ACCOUNT).map_err(|e| e.to_string())
    }
}

impl PairingSlot for PairingsKeychain {
    fn read(&self) -> Result<Option<String>, String> {
        match Self::entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write(&self, value: &str) -> Result<(), String> {
        Self::entry()?
            .set_password(value)
            .map_err(|e| e.to_string())
    }
}

/// Open = the session keychain holds the profile's bundle: every lock drops it, and the sleep wipe's
/// closed gate counts as locked.
struct Vault(AppHandle);

impl Vault {
    fn locking(&self) -> bool {
        self.0.state::<SessionGate>().is_closed()
    }
}

impl OpenVault for Vault {
    fn open_profile(&self) -> Option<String> {
        if self.locking() {
            return None;
        }
        session_keychain::current_profile(&Keychain).ok().flatten()
    }

    fn login_bundle(&self, profile_id: &str) -> Option<Zeroizing<String>> {
        if self.locking() {
            return None;
        }
        session_keychain::load(&Keychain, profile_id)
            .ok()
            .flatten()
            .map(Zeroizing::new)
    }
}

fn event_script(event: &str, detail: &Value) -> String {
    format!("window.dispatchEvent(new CustomEvent({event:?}, {{ detail: {detail} }}));")
}

struct Sheet(AppHandle);

impl Sheet {
    fn dispatch(&self, event: &str, detail: &Value) {
        if let Some(window) = self.0.get_webview_window(crate::MAIN_WINDOW) {
            let _ = window.eval(event_script(event, detail));
        }
    }
}

impl PairingSheet for Sheet {
    fn show(&self, request: &PairingRequest) {
        crate::show_main(&self.0);
        self.dispatch(PAIRING_EVENT, &json!(request));
    }

    fn close(&self, pairing: &str) {
        self.dispatch(PAIRING_END_EVENT, &json!({ "pairing": pairing }));
    }
}

/// Opens the socket the host relays to; without it the extension hears `locked`.
pub fn start(app: &AppHandle, home: &Path) {
    let native = Arc::new(NativeApp::new(
        Box::new(PairingsKeychain),
        Box::new(Vault(app.clone())),
        Box::new(Sheet(app.clone())),
    ));
    app.manage(native.clone());
    match channel::listen(home) {
        Ok(listener) => {
            std::thread::spawn(move || channel::serve(listener, native));
        }
        Err(e) => eprintln!("the native messaging channel did not open: {e}"),
    }
}

fn owner_confirmed(remaining: std::time::Duration) -> bool {
    #[cfg(target_os = "macos")]
    return crate::touch_id::confirm_owner(remaining);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = remaining;
        false
    }
}

/// The code the user typed in the sheet, then Touch ID. Errors are `native_messaging::app`'s constants.
// Async: a command without it runs on the main thread, which the Touch ID prompt must not block.
#[tauri::command]
pub async fn native_pairing_confirm(
    native: State<'_, Arc<NativeApp>>,
    pairing: String,
    code: String,
) -> Result<(), String> {
    native
        .confirm(&pairing, &code, owner_confirmed)
        .map_err(String::from)
}

#[tauri::command]
pub fn native_pairing_cancel(native: State<'_, Arc<NativeApp>>, pairing: String) {
    native.cancel(&pairing);
}

#[tauri::command]
pub fn native_pairings_list(
    native: State<'_, Arc<NativeApp>>,
    profile_id: String,
) -> Result<Vec<PairedExtension>, String> {
    check_profile_id(&profile_id)?;
    native.list(&profile_id)
}

#[tauri::command]
pub fn native_pairing_revoke(
    native: State<'_, Arc<NativeApp>>,
    profile_id: String,
    key: String,
) -> Result<(), String> {
    check_profile_id(&profile_id)?;
    native.revoke(&profile_id, &key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_events_carry_their_detail_as_json() {
        assert_eq!(
            event_script(
                PAIRING_EVENT,
                &json!({ "pairing": "a\"b", "browser": "chrome" })
            ),
            r#"window.dispatchEvent(new CustomEvent("lutrel:native-pairing", { detail: {"browser":"chrome","pairing":"a\"b"} }));"#
        );
    }
}
