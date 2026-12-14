//! The running app's side of pairing and unlock: it holds the paired keys and answers from the open vault.
//! The host only relays. Flow and reasons: docs/architecture/native-messaging.md (Pairing, Unlock).

use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use super::host::{error, parse, with_id};
use super::protocol::{self, KEY_LEN, NONCE_LEN, SIGNATURE_LEN};

/// How long a pairing waits for the extension's nonce, then for the user's code and Touch ID.
pub const PAIR_TIMEOUT: Duration = Duration::from_secs(120);

/// Where the pairings are kept (the app's keychain item): one JSON list.
pub trait PairingSlot: Send + Sync {
    fn read(&self) -> Result<Option<String>, String>;
    fn write(&self, value: &str) -> Result<(), String>;
}

pub trait OpenVault: Send + Sync {
    /// The profile whose vault is open in the app, if one is.
    fn open_profile(&self) -> Option<String>;
    /// Its login bundle (account key + server session), only while that profile's vault is open.
    fn login_bundle(&self, profile_id: &str) -> Option<Zeroizing<String>>;
}

/// The app's pairing sheet: shown once the extension has revealed its code, closed when the pairing ends.
pub trait PairingSheet: Send + Sync {
    fn show(&self, request: &PairingRequest);
    fn close(&self, pairing: &str);
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingRequest {
    pub pairing: String,
    pub browser: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedExtension {
    /// Base64 of the extension's Ed25519 public key.
    pub key: String,
    /// The profile whose vault was open at pairing: the only one this key unlocks.
    pub profile_id: String,
    pub browser: String,
    /// Unix seconds.
    pub paired_at: u64,
    /// The highest unlock counter accepted; the next request must go above it.
    pub counter: u64,
}

/// Why `confirm` paired nothing; the sheet shows a fixed text for each.
pub const NO_PAIRING: &str = "no_pairing";
pub const CODE_MISMATCH: &str = "code_mismatch";
pub const NOT_CONFIRMED: &str = "not_confirmed";
pub const NOT_STORED: &str = "not_stored";
pub const VAULT_LOCKED: &str = "locked";

struct Pending {
    id: String,
    key: [u8; KEY_LEN],
    commitment: [u8; 32],
    app_nonce: [u8; NONCE_LEN],
    browser: String,
    profile_id: String,
    deadline: Instant,
    /// Set once the extension revealed its nonce: the sheet is open from then on.
    code: Option<Zeroizing<String>>,
    outcome: Option<bool>,
}

impl Pending {
    fn awaits_user(&self, id: &str) -> bool {
        self.id == id
            && self.code.is_some()
            && self.outcome.is_none()
            && self.deadline > Instant::now()
    }
}

pub struct NativeApp {
    pairings: Box<dyn PairingSlot>,
    vault: Box<dyn OpenVault>,
    sheet: Box<dyn PairingSheet>,
    timeout: Duration,
    /// One pairing at a time, so a second request can't slip a sheet in behind the user's.
    pending: Mutex<Option<Pending>>,
    decided: Condvar,
    /// Read-modify-write of the stored list (counters, pairings, revokes); taken after `pending`, never before.
    store: Mutex<()>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn pair_status(status: &str) -> Value {
    json!({ "type": "pair", "status": status })
}

fn unlock_status(status: &str) -> Value {
    json!({ "type": "unlock", "status": status })
}

fn browser_label(fields: &Map<String, Value>) -> String {
    match fields.get("browser").and_then(Value::as_str) {
        Some(browser @ ("chrome" | "firefox")) => browser.into(),
        _ => "unknown".into(),
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

impl NativeApp {
    pub fn new(
        pairings: Box<dyn PairingSlot>,
        vault: Box<dyn OpenVault>,
        sheet: Box<dyn PairingSheet>,
    ) -> Self {
        Self::with_timeout(pairings, vault, sheet, PAIR_TIMEOUT)
    }

    pub fn with_timeout(
        pairings: Box<dyn PairingSlot>,
        vault: Box<dyn OpenVault>,
        sheet: Box<dyn PairingSheet>,
        timeout: Duration,
    ) -> Self {
        Self {
            pairings,
            vault,
            sheet,
            timeout,
            pending: Mutex::new(None),
            decided: Condvar::new(),
            store: Mutex::new(()),
        }
    }

    /// The answer to one request the host relayed. `pair_confirm` waits for the user.
    pub fn handle(&self, request: &[u8]) -> Value {
        let (fields, id) = match parse(request) {
            Ok(parsed) => parsed,
            Err(answer) => return answer,
        };
        let answer = match fields.get("type").and_then(Value::as_str) {
            Some("pair_request") => self.pair_request(&fields),
            Some("pair_confirm") => self.pair_confirm(&fields),
            Some("unlock") => self.unlock(&fields),
            Some(_) => error("unknown_type", None),
            None => error("bad_request", None),
        };
        with_id(answer, id)
    }

    fn pair_request(&self, fields: &Map<String, Value>) -> Value {
        let key = protocol::decode_fixed::<KEY_LEN>(fields.get("key"))
            .filter(|key| protocol::extension_key(key).is_some());
        let commitment = protocol::decode_fixed::<32>(fields.get("commitment"));
        let (Some(key), Some(commitment)) = (key, commitment) else {
            return error("bad_request", None);
        };
        let Some(profile_id) = self.vault.open_profile() else {
            return pair_status("locked");
        };
        let mut pending = locked(&self.pending);
        if pending
            .as_ref()
            .is_some_and(|p| p.deadline > Instant::now())
        {
            return pair_status("busy");
        }
        let app_nonce = protocol::random::<NONCE_LEN>();
        let id = protocol::encode(&protocol::random::<16>());
        *pending = Some(Pending {
            id: id.clone(),
            key,
            commitment,
            app_nonce,
            browser: browser_label(fields),
            profile_id,
            deadline: Instant::now() + self.timeout,
            code: None,
            outcome: None,
        });
        json!({ "type": "pair_challenge", "pairing": id, "nonce": protocol::encode(&app_nonce) })
    }

    fn pair_confirm(&self, fields: &Map<String, Value>) -> Value {
        let pairing = fields.get("pairing").and_then(Value::as_str);
        let nonce = protocol::decode_fixed::<NONCE_LEN>(fields.get("nonce"));
        let signature = protocol::decode_fixed::<SIGNATURE_LEN>(fields.get("signature"));
        let (Some(pairing), Some(nonce), Some(signature)) = (pairing, nonce, signature) else {
            return error("bad_request", None);
        };
        let mut guard = locked(&self.pending);
        let Some(pending) = guard
            .as_mut()
            .filter(|p| p.id == pairing && p.code.is_none() && p.deadline > Instant::now())
        else {
            return pair_status("refused");
        };
        // Any failure from here on ends the pairing: one attempt per code.
        if !bool::from(protocol::commitment(&nonce).ct_eq(&pending.commitment)) {
            *guard = None;
            return pair_status("refused");
        }
        let key = protocol::extension_key(&pending.key).expect("checked by pair_request");
        let transcript = protocol::pair_transcript(
            &pending.key,
            &pending.commitment,
            &pending.app_nonce,
            &nonce,
        );
        if !protocol::verify(&key, &transcript, &signature) {
            *guard = None;
            return pair_status("bad_signature");
        }
        pending.code = Some(protocol::pairing_code(
            &pending.key,
            &pending.app_nonce,
            &nonce,
        ));
        let request = PairingRequest {
            pairing: pending.id.clone(),
            browser: pending.browser.clone(),
        };
        let deadline = pending.deadline;
        drop(guard);
        self.sheet.show(&request);
        let paired = self.await_outcome(&request.pairing, deadline);
        self.sheet.close(&request.pairing);
        pair_status(if paired { "ok" } else { "refused" })
    }

    fn await_outcome(&self, pairing: &str, deadline: Instant) -> bool {
        let mut guard = locked(&self.pending);
        loop {
            let Some(pending) = guard.as_ref().filter(|p| p.id == pairing) else {
                return false;
            };
            if let Some(outcome) = pending.outcome {
                *guard = None;
                return outcome;
            }
            let now = Instant::now();
            if now >= deadline {
                *guard = None;
                return false;
            }
            guard = self
                .decided
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    fn finish(&self, pending: &mut Pending, outcome: bool) {
        pending.outcome = Some(outcome);
        self.decided.notify_all();
    }

    /// The user typed `code` in the sheet. A wrong code ends the pairing before `owner` (the Touch ID
    /// prompt, given the pairing's time left) runs; a failed or cancelled prompt ends it too. Errors are the
    /// constants above.
    pub fn confirm(
        &self,
        pairing: &str,
        code: &str,
        owner: impl FnOnce(Duration) -> bool,
    ) -> Result<(), &'static str> {
        let remaining = {
            let mut guard = locked(&self.pending);
            let pending = guard
                .as_mut()
                .filter(|p| p.awaits_user(pairing))
                .ok_or(NO_PAIRING)?;
            let expected = pending.code.as_ref().expect("awaits_user");
            if !bool::from(expected.as_bytes().ct_eq(code.trim().as_bytes())) {
                self.finish(pending, false);
                return Err(CODE_MISMATCH);
            }
            pending.deadline.saturating_duration_since(Instant::now())
        };
        // Not under the lock: the prompt waits for the user, the extension's request may time out meanwhile.
        let confirmed = owner(remaining);
        let mut guard = locked(&self.pending);
        // The deadline is checked again here and the pairing stored under this same lock, which `await_outcome`
        // needs too: it either ends the pairing first (nothing stored) or sees the outcome before the deadline.
        let pending = guard
            .as_mut()
            .filter(|p| p.awaits_user(pairing))
            .ok_or(NO_PAIRING)?;
        if !confirmed {
            self.finish(pending, false);
            return Err(NOT_CONFIRMED);
        }
        // The key will unlock this profile only: it must still be the one open.
        if self.vault.open_profile().as_deref() != Some(pending.profile_id.as_str()) {
            self.finish(pending, false);
            return Err(VAULT_LOCKED);
        }
        let stored = self.add(PairedExtension {
            key: protocol::encode(&pending.key),
            profile_id: pending.profile_id.clone(),
            browser: pending.browser.clone(),
            paired_at: now_secs(),
            counter: 0,
        });
        self.finish(pending, stored.is_ok());
        stored.map_err(|_| NOT_STORED)
    }

    /// The sheet was closed without pairing.
    pub fn cancel(&self, pairing: &str) {
        let mut guard = locked(&self.pending);
        if let Some(pending) = guard.as_mut().filter(|p| p.awaits_user(pairing)) {
            self.finish(pending, false);
        }
    }

    fn unlock(&self, fields: &Map<String, Value>) -> Value {
        let key_bytes = protocol::decode_fixed::<KEY_LEN>(fields.get("key"));
        let counter = fields.get("counter").and_then(Value::as_u64);
        let (Some(key_bytes), Some(counter)) = (key_bytes, counter) else {
            return error("bad_request", None);
        };
        let store = locked(&self.store);
        let Ok(mut list) = self.load() else {
            return error("unavailable", None);
        };
        let encoded = protocol::encode(&key_bytes);
        let (Some(entry), Some(key)) = (
            list.iter_mut().find(|entry| entry.key == encoded),
            protocol::extension_key(&key_bytes),
        ) else {
            return unlock_status("not_paired");
        };
        let message = protocol::unlock_message(&key_bytes, counter);
        let signed = protocol::decode_fixed::<SIGNATURE_LEN>(fields.get("signature"))
            .is_some_and(|signature| protocol::verify(&key, &message, &signature));
        if !signed {
            return unlock_status("bad_signature");
        }
        if counter <= entry.counter {
            return unlock_status("replay");
        }
        // Spent even when the vault is locked, so the request can't be replayed once it opens.
        entry.counter = counter;
        let profile_id = entry.profile_id.clone();
        if self.save(&list).is_err() {
            return error("unavailable", None);
        }
        drop(store);
        if self.vault.open_profile().as_deref() != Some(profile_id.as_str()) {
            return unlock_status("locked");
        }
        let Some(bundle) = self.vault.login_bundle(&profile_id) else {
            return unlock_status("locked");
        };
        match protocol::seal(&key, counter, bundle.as_bytes()) {
            Some(sealed) => json!({ "type": "unlock", "status": "ok", "bundle": sealed }),
            None => error("unavailable", None),
        }
    }

    /// An unreadable list counts as empty (fail closed: nothing paired); a keychain error is an error, so a
    /// write never replaces pairings it could not read.
    fn load(&self) -> Result<Vec<PairedExtension>, String> {
        Ok(self
            .pairings
            .read()?
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default())
    }

    fn save(&self, list: &[PairedExtension]) -> Result<(), String> {
        self.pairings
            .write(&serde_json::to_string(list).map_err(|e| e.to_string())?)
    }

    /// Pairing a key again keeps its counter, so its old signed requests stay spent.
    fn add(&self, mut paired: PairedExtension) -> Result<(), String> {
        let _store = locked(&self.store);
        let mut list = self.load()?;
        if let Some(old) = list.iter().find(|entry| entry.key == paired.key) {
            paired.counter = paired.counter.max(old.counter);
        }
        list.retain(|entry| entry.key != paired.key);
        list.push(paired);
        self.save(&list)
    }

    /// The extensions paired while this profile's vault was open.
    pub fn list(&self, profile_id: &str) -> Result<Vec<PairedExtension>, String> {
        let _store = locked(&self.store);
        let mut list = self.load()?;
        list.retain(|entry| entry.profile_id == profile_id);
        Ok(list)
    }

    /// The key gets `not_paired` from then on.
    pub fn revoke(&self, profile_id: &str, key: &str) -> Result<(), String> {
        let _store = locked(&self.store);
        let mut list = self.load()?;
        list.retain(|entry| !(entry.profile_id == profile_id && entry.key == key));
        self.save(&list)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_messaging::extension::Extension;
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::Arc;
    use std::thread;

    #[derive(Default)]
    struct Memory(Mutex<Option<String>>);

    impl PairingSlot for Arc<Memory> {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(locked(&self.0).clone())
        }
        fn write(&self, value: &str) -> Result<(), String> {
            *locked(&self.0) = Some(value.into());
            Ok(())
        }
    }

    const BUNDLE: &str = r#"{"accountKeyB64":"a2V5"}"#;

    #[derive(Default)]
    struct Vault(Mutex<Option<String>>);

    impl Vault {
        fn open(&self, profile: Option<&str>) {
            *locked(&self.0) = profile.map(Into::into);
        }
    }

    impl OpenVault for Arc<Vault> {
        fn open_profile(&self) -> Option<String> {
            locked(&self.0).clone()
        }
        fn login_bundle(&self, profile_id: &str) -> Option<Zeroizing<String>> {
            (locked(&self.0).as_deref() == Some(profile_id)).then(|| Zeroizing::new(BUNDLE.into()))
        }
    }

    struct Sheet(Mutex<Sender<Option<PairingRequest>>>);

    impl PairingSheet for Sheet {
        fn show(&self, request: &PairingRequest) {
            let _ = locked(&self.0).send(Some(request.clone()));
        }
        fn close(&self, _: &str) {
            let _ = locked(&self.0).send(None);
        }
    }

    struct Setup {
        app: Arc<NativeApp>,
        slot: Arc<Memory>,
        vault: Arc<Vault>,
        sheet: Receiver<Option<PairingRequest>>,
    }

    /// Stores like `Memory`, but each write takes `delay`.
    struct Slow(Arc<Memory>, Duration);

    impl PairingSlot for Slow {
        fn read(&self) -> Result<Option<String>, String> {
            self.0.read()
        }
        fn write(&self, value: &str) -> Result<(), String> {
            thread::sleep(self.1);
            self.0.write(value)
        }
    }

    fn setup_with(timeout: Duration) -> Setup {
        setup_slow(timeout, Duration::ZERO)
    }

    fn setup_slow(timeout: Duration, write_delay: Duration) -> Setup {
        let slot = Arc::new(Memory::default());
        let vault = Arc::new(Vault::default());
        vault.open(Some("p-alice"));
        let (sender, sheet) = channel();
        let app = NativeApp::with_timeout(
            Box::new(Slow(slot.clone(), write_delay)),
            Box::new(vault.clone()),
            Box::new(Sheet(Mutex::new(sender))),
            timeout,
        );
        Setup {
            app: Arc::new(app),
            slot,
            vault,
            sheet,
        }
    }

    fn setup() -> Setup {
        setup_with(Duration::from_secs(10))
    }

    fn ask(app: &NativeApp, request: &Value) -> Value {
        app.handle(&serde_json::to_vec(request).unwrap())
    }

    /// Runs the pairing up to the open sheet; the extension's `pair_confirm` answer comes from the handle.
    fn start_pairing(
        setup: &Setup,
        extension: &Extension,
    ) -> (thread::JoinHandle<Value>, PairingRequest, Zeroizing<String>) {
        let challenge = ask(&setup.app, &extension.pair_request());
        assert_eq!(challenge["type"], "pair_challenge", "{challenge}");
        let confirm = extension.pair_confirm(&challenge);
        let app = setup.app.clone();
        let answer = thread::spawn(move || ask(&app, &confirm));
        let request = setup.sheet.recv().unwrap().expect("the sheet opens");
        (answer, request, extension.code(&challenge))
    }

    fn pair(setup: &Setup, extension: &Extension) {
        let (answer, request, code) = start_pairing(setup, extension);
        setup
            .app
            .confirm(&request.pairing, &code, |_| true)
            .unwrap();
        assert_eq!(
            answer.join().unwrap(),
            json!({ "type": "pair", "status": "ok" })
        );
        assert_eq!(setup.sheet.recv().unwrap(), None, "the sheet closes");
    }

    #[test]
    fn pairs_after_the_matching_code_and_touch_id() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        let mut request = extension.pair_request();
        request["browser"] = "firefox".into();
        let challenge = ask(&setup.app, &request);
        let confirm = extension.pair_confirm(&challenge);
        let app = setup.app.clone();
        let answer = thread::spawn(move || ask(&app, &confirm));
        let shown = setup.sheet.recv().unwrap().unwrap();
        assert_eq!(shown.browser, "firefox");
        let mut prompted = false;
        setup
            .app
            .confirm(&shown.pairing, &extension.code(&challenge), |_| {
                prompted = true;
                true
            })
            .unwrap();
        assert!(prompted);
        assert_eq!(
            answer.join().unwrap(),
            json!({ "type": "pair", "status": "ok" })
        );
        assert_eq!(setup.sheet.recv().unwrap(), None, "the sheet closes");
        let list = setup.app.list("p-alice").unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(
            (list[0].key.as_str(), list[0].browser.as_str()),
            (extension.public_key().as_str(), "firefox")
        );
        assert!(setup.app.list("p-bob").unwrap().is_empty());
    }

    #[test]
    fn a_wrong_code_pairs_nothing_and_never_prompts() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        let (answer, request, code) = start_pairing(&setup, &extension);
        let wrong = if code.as_str() == "000000" {
            "000001"
        } else {
            "000000"
        };
        assert_eq!(
            setup
                .app
                .confirm(&request.pairing, wrong, |_| panic!("no prompt")),
            Err(CODE_MISMATCH)
        );
        assert_eq!(
            answer.join().unwrap(),
            json!({ "type": "pair", "status": "refused" })
        );
        // One attempt: the right code after a wrong one finds no pairing.
        assert_eq!(
            setup.app.confirm(&request.pairing, &code, |_| true),
            Err(NO_PAIRING)
        );
        assert!(setup.app.list("p-alice").unwrap().is_empty());
    }

    #[test]
    fn a_failed_touch_id_or_a_cancelled_sheet_pairs_nothing() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        let (answer, request, code) = start_pairing(&setup, &extension);
        assert_eq!(
            setup.app.confirm(&request.pairing, &code, |_| false),
            Err(NOT_CONFIRMED)
        );
        assert_eq!(answer.join().unwrap()["status"], "refused");
        setup.sheet.recv().unwrap();

        let (answer, request, code) = start_pairing(&setup, &extension);
        setup.app.cancel(&request.pairing);
        assert_eq!(answer.join().unwrap()["status"], "refused");
        assert_eq!(
            setup.app.confirm(&request.pairing, &code, |_| true),
            Err(NO_PAIRING)
        );
        assert!(setup.app.list("p-alice").unwrap().is_empty());
        assert_eq!(locked(&setup.slot.0).as_deref(), None);
    }

    #[test]
    fn a_vault_locked_during_the_prompt_pairs_nothing() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        let (answer, request, code) = start_pairing(&setup, &extension);
        let vault = setup.vault.clone();
        assert_eq!(
            setup.app.confirm(&request.pairing, &code, move |_| {
                vault.open(None);
                true
            }),
            Err(VAULT_LOCKED)
        );
        assert_eq!(answer.join().unwrap()["status"], "refused");
        assert!(setup.app.list("p-alice").unwrap().is_empty());
    }

    #[test]
    fn a_pairing_nobody_confirms_times_out() {
        let setup = setup_with(Duration::from_millis(100));
        let extension = Extension::new([1; 32]);
        let (answer, request, code) = start_pairing(&setup, &extension);
        assert_eq!(answer.join().unwrap()["status"], "refused");
        assert_eq!(
            setup.app.confirm(&request.pairing, &code, |_| true),
            Err(NO_PAIRING)
        );
    }

    #[test]
    fn the_prompt_gets_the_time_left_and_a_late_one_pairs_nothing() {
        let timeout = Duration::from_millis(300);
        let setup = setup_with(timeout);
        let extension = Extension::new([1; 32]);
        let (answer, request, code) = start_pairing(&setup, &extension);
        let mut given = None;
        assert_eq!(
            setup.app.confirm(&request.pairing, &code, |remaining| {
                given = Some(remaining);
                thread::sleep(remaining + Duration::from_millis(50));
                true
            }),
            Err(NO_PAIRING)
        );
        assert!(given.is_some_and(|remaining| remaining > Duration::ZERO && remaining <= timeout));
        assert_eq!(answer.join().unwrap()["status"], "refused");
        assert!(setup.app.list("p-alice").unwrap().is_empty());
    }

    #[test]
    fn a_pairing_stored_as_the_deadline_passes_answers_ok() {
        // The keychain write outlasts the deadline: the extension still hears what the app holds.
        let setup = setup_slow(Duration::from_millis(300), Duration::from_millis(500));
        let extension = Extension::new([1; 32]);
        let (answer, request, code) = start_pairing(&setup, &extension);
        setup
            .app
            .confirm(&request.pairing, &code, |_| true)
            .unwrap();
        assert_eq!(answer.join().unwrap()["status"], "ok");
        assert_eq!(setup.app.list("p-alice").unwrap().len(), 1);
    }

    #[test]
    fn pairing_a_key_again_keeps_its_counter() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        pair(&setup, &extension);
        assert_eq!(ask(&setup.app, &extension.unlock(5))["status"], "ok");
        pair(&setup, &extension);
        assert_eq!(ask(&setup.app, &extension.unlock(5))["status"], "replay");
        assert_eq!(ask(&setup.app, &extension.unlock(6))["status"], "ok");
    }

    #[test]
    fn pairing_needs_an_open_vault_and_one_pairing_at_a_time() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        setup.vault.open(None);
        assert_eq!(
            ask(&setup.app, &extension.pair_request()),
            json!({ "type": "pair", "status": "locked" })
        );
        setup.vault.open(Some("p-alice"));
        assert_eq!(
            ask(&setup.app, &extension.pair_request())["type"],
            "pair_challenge"
        );
        assert_eq!(
            ask(&setup.app, &Extension::new([2; 32]).pair_request()),
            json!({ "type": "pair", "status": "busy" })
        );
    }

    #[test]
    fn a_nonce_that_breaks_the_commitment_or_a_bad_signature_ends_the_pairing() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        let challenge = ask(&setup.app, &extension.pair_request());
        let mut confirm = extension.pair_confirm(&challenge);
        confirm["nonce"] = protocol::encode(&[9; 32]).into();
        assert_eq!(ask(&setup.app, &confirm)["status"], "refused");
        // Ended: the honest confirm finds nothing either.
        assert_eq!(
            ask(&setup.app, &extension.pair_confirm(&challenge))["status"],
            "refused"
        );

        let challenge = ask(&setup.app, &extension.pair_request());
        let mut confirm = extension.pair_confirm(&challenge);
        confirm["signature"] = protocol::encode(&[0; 64]).into();
        assert_eq!(ask(&setup.app, &confirm)["status"], "bad_signature");
        assert!(setup.app.list("p-alice").unwrap().is_empty());
    }

    #[test]
    fn another_key_cannot_confirm_a_pairing_it_did_not_start() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        let challenge = ask(&setup.app, &extension.pair_request());
        let intruder = Extension::new([2; 32]);
        let confirm = intruder.pair_confirm(&challenge);
        assert_eq!(ask(&setup.app, &confirm)["status"], "refused");
    }

    #[test]
    fn unlocks_a_paired_extension_with_the_open_profiles_bundle() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        pair(&setup, &extension);
        let answer = ask(&setup.app, &extension.unlock(1));
        assert_eq!(
            (answer["type"].as_str(), answer["status"].as_str()),
            (Some("unlock"), Some("ok"))
        );
        assert!(
            !answer.to_string().contains("accountKeyB64"),
            "plaintext on the wire"
        );
        assert_eq!(
            extension.open(&answer, 1).unwrap().as_slice(),
            BUNDLE.as_bytes()
        );
        assert!(Extension::new([2; 32]).open(&answer, 1).is_none());
    }

    #[test]
    fn refuses_a_replayed_or_older_counter() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        pair(&setup, &extension);
        assert_eq!(ask(&setup.app, &extension.unlock(5))["status"], "ok");
        assert_eq!(ask(&setup.app, &extension.unlock(5))["status"], "replay");
        assert_eq!(ask(&setup.app, &extension.unlock(4))["status"], "replay");
        assert_eq!(ask(&setup.app, &extension.unlock(0))["status"], "replay");
        assert_eq!(ask(&setup.app, &extension.unlock(6))["status"], "ok");
    }

    #[test]
    fn refuses_an_unsigned_or_wrongly_signed_request() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        pair(&setup, &extension);
        let mut unsigned = extension.unlock(1);
        unsigned.as_object_mut().unwrap().remove("signature");
        assert_eq!(ask(&setup.app, &unsigned)["status"], "bad_signature");
        let mut other_counter = extension.unlock(1);
        other_counter["counter"] = 2.into();
        assert_eq!(ask(&setup.app, &other_counter)["status"], "bad_signature");
        let mut forged = Extension::new([2; 32]).unlock(1);
        forged["key"] = extension.public_key().into();
        assert_eq!(ask(&setup.app, &forged)["status"], "bad_signature");
        // A refused request spends no counter.
        assert_eq!(ask(&setup.app, &extension.unlock(1))["status"], "ok");
    }

    #[test]
    fn answers_locked_unless_the_paired_profiles_vault_is_open() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        pair(&setup, &extension);
        setup.vault.open(None);
        assert_eq!(
            ask(&setup.app, &extension.unlock(1)),
            json!({ "type": "unlock", "status": "locked" })
        );
        setup.vault.open(Some("p-bob"));
        assert_eq!(ask(&setup.app, &extension.unlock(2))["status"], "locked");
        // The locked request was spent: replaying it once the vault opens gets nothing.
        setup.vault.open(Some("p-alice"));
        assert_eq!(ask(&setup.app, &extension.unlock(2))["status"], "replay");
        assert_eq!(ask(&setup.app, &extension.unlock(3))["status"], "ok");
    }

    #[test]
    fn an_unknown_or_revoked_key_is_not_paired() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        assert_eq!(
            ask(&setup.app, &extension.unlock(1)),
            json!({ "type": "unlock", "status": "not_paired" })
        );
        pair(&setup, &extension);
        let other = Extension::new([2; 32]);
        pair(&setup, &other);
        assert_eq!(setup.app.list("p-alice").unwrap().len(), 2);
        setup.app.revoke("p-bob", &extension.public_key()).unwrap();
        assert_eq!(
            setup.app.list("p-alice").unwrap().len(),
            2,
            "another profile's revoke"
        );
        setup
            .app
            .revoke("p-alice", &extension.public_key())
            .unwrap();
        assert_eq!(
            ask(&setup.app, &extension.unlock(1))["status"],
            "not_paired"
        );
        assert_eq!(ask(&setup.app, &other.unlock(1))["status"], "ok");
    }

    #[test]
    fn an_unreadable_list_pairs_nothing() {
        let setup = setup();
        let extension = Extension::new([1; 32]);
        pair(&setup, &extension);
        *locked(&setup.slot.0) = Some("not json".into());
        assert_eq!(
            ask(&setup.app, &extension.unlock(1))["status"],
            "not_paired"
        );
    }

    #[test]
    fn keeps_the_request_id_and_refuses_what_it_cannot_read() {
        let setup = setup();
        let mut request = Extension::new([1; 32]).unlock(1);
        request["id"] = 9.into();
        assert_eq!(
            ask(&setup.app, &request),
            json!({ "type": "unlock", "status": "not_paired", "id": 9 })
        );
        assert_eq!(
            ask(
                &setup.app,
                &json!({ "type": "unlock", "key": "short", "counter": 1, "id": "a" })
            ),
            json!({ "type": "error", "error": "bad_request", "id": "a" })
        );
        assert_eq!(
            ask(&setup.app, &json!({ "type": "ping" })),
            json!({ "type": "error", "error": "unknown_type" })
        );
    }
}
