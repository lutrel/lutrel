//! The built host binary, driven as a browser drives it: arguments, framed stdin, framed stdout; with the
//! app's side of the channel running in the test, in a temp home.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use lutrel_desktop::native_messaging::app::{
    NativeApp, OpenVault, PairingRequest, PairingSheet, PairingSlot,
};
use lutrel_desktop::native_messaging::channel;
use lutrel_desktop::native_messaging::extension::Extension;
use serde_json::{json, Value};
use tempfile::TempDir;
use zeroize::Zeroizing;

const HOST: &str = env!("CARGO_BIN_EXE_lutrel-native-host");
const FIREFOX: [&str; 2] = ["/Library/Mozilla/com.lutrel.pass.json", "lutrel@lutrel.com"];
const PROFILE: &str = "p-alice";
const BUNDLE: &str = r#"{"accountKeyB64":"QUFBQUFBQUE="}"#;

struct Pairings(Mutex<Option<String>>);

impl PairingSlot for Pairings {
    fn read(&self) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn write(&self, value: &str) -> Result<(), String> {
        *self.0.lock().unwrap() = Some(value.into());
        Ok(())
    }
}

struct Vault;

impl OpenVault for Vault {
    fn open_profile(&self) -> Option<String> {
        Some(PROFILE.into())
    }
    fn login_bundle(&self, profile_id: &str) -> Option<Zeroizing<String>> {
        (profile_id == PROFILE).then(|| Zeroizing::new(BUNDLE.into()))
    }
}

struct NoSheet;

impl PairingSheet for NoSheet {
    fn show(&self, _: &PairingRequest) {}
    fn close(&self, _: &str) {}
}

/// macOS temp dirs are too deep for a socket path.
fn home() -> TempDir {
    tempfile::Builder::new().tempdir_in("/tmp").unwrap()
}

/// The running app, with `paired` paired for the open profile.
fn start_app(home: &Path, paired: &Extension) {
    let list = json!([{
        "key": paired.public_key(),
        "profileId": PROFILE,
        "browser": "firefox",
        "pairedAt": 0,
        "counter": 0,
    }]);
    let app = NativeApp::new(
        Box::new(Pairings(Mutex::new(Some(list.to_string())))),
        Box::new(Vault),
        Box::new(NoSheet),
    );
    let listener = channel::listen(home).unwrap();
    thread::spawn(move || channel::serve(listener, Arc::new(app)));
}

fn frame(body: &str) -> Vec<u8> {
    [&(body.len() as u32).to_ne_bytes()[..], body.as_bytes()].concat()
}

fn framed(message: &Value) -> Vec<u8> {
    frame(&message.to_string())
}

fn launch(args: &[&str], input: &[u8]) -> Output {
    launch_in(&home(), args, input)
}

fn launch_in(home: &TempDir, args: &[&str], input: &[u8]) -> Output {
    let mut child = Command::new(HOST)
        .args(args)
        .env("HOME", home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // A refused caller exits before reading, which can close the pipe under this write.
    let _ = child.stdin.take().unwrap().write_all(input);
    child.wait_with_output().unwrap()
}

fn messages(mut stdout: &[u8]) -> Vec<Value> {
    let mut found = Vec::new();
    while stdout.len() >= 4 {
        let len = u32::from_ne_bytes(stdout[..4].try_into().unwrap()) as usize;
        found.push(serde_json::from_slice(&stdout[4..4 + len]).unwrap());
        stdout = &stdout[4 + len..];
    }
    assert!(stdout.is_empty(), "a partial frame on stdout");
    found
}

#[test]
fn answers_a_ping_from_the_firefox_extension() {
    let output = launch(
        &FIREFOX,
        &[
            frame(r#"{"type":"ping","id":1}"#),
            frame(r#"{"type":"ping","id":2}"#),
        ]
        .concat(),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        messages(&output.stdout),
        [
            json!({ "type": "pong", "protocol": 2, "id": 1 }),
            json!({ "type": "pong", "protocol": 2, "id": 2 }),
        ]
    );
}

#[test]
fn refuses_other_extensions_without_answering() {
    let ping = frame(r#"{"type":"ping"}"#);
    for args in [
        &["/Library/Mozilla/com.lutrel.pass.json", "other@example.com"][..],
        &["chrome-extension://pppppppppppppppppppppppppppppppp/"][..],
        &[][..],
    ] {
        let output = launch(args, &ping);
        assert!(!output.status.success(), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn a_paired_extension_unlocks_through_the_running_app() {
    let home = home();
    let extension = Extension::new([1; 32]);
    start_app(home.path(), &extension);
    let output = launch_in(&home, &FIREFOX, &framed(&extension.unlock(1)));
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let answers = messages(&output.stdout);
    assert_eq!(
        (answers[0]["type"].as_str(), answers[0]["status"].as_str()),
        (Some("unlock"), Some("ok"))
    );
    // Nothing on stdout is readable without the paired key.
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(!stdout.contains("accountKeyB64") && !stdout.contains("YWNjb3VudCBrZXk"));
    assert_eq!(
        extension.open(&answers[0], 1).unwrap().as_slice(),
        BUNDLE.as_bytes()
    );
    assert!(Extension::new([2; 32]).open(&answers[0], 1).is_none());
}

#[test]
fn a_host_started_without_the_paired_key_gets_nothing() {
    let home = home();
    let paired = Extension::new([1; 32]);
    start_app(home.path(), &paired);
    let recorded = paired.unlock(1);
    let mut unsigned = paired.unlock(2);
    unsigned.as_object_mut().unwrap().remove("signature");
    let mut forged = Extension::new([2; 32]).unlock(3);
    forged["key"] = paired.public_key().into();
    let input = [
        framed(&Extension::new([2; 32]).unlock(1)),
        framed(&unsigned),
        framed(&forged),
        framed(&recorded),
        framed(&recorded),
    ]
    .concat();
    let output = launch_in(&home, &FIREFOX, &input);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let answers = messages(&output.stdout);
    let statuses: Vec<_> = answers
        .iter()
        .map(|answer| answer["status"].as_str().unwrap())
        .collect();
    assert_eq!(
        statuses,
        [
            "not_paired",
            "bad_signature",
            "bad_signature",
            "ok",
            "replay"
        ]
    );
    assert!(answers
        .iter()
        .filter(|answer| answer["status"] != "ok")
        .all(|answer| answer.get("bundle").is_none()));
}

#[test]
fn without_a_running_app_the_extension_hears_locked() {
    let extension = Extension::new([1; 32]);
    let input = [
        framed(&extension.unlock(1)),
        framed(&extension.pair_request()),
    ]
    .concat();
    let output = launch(&FIREFOX, &input);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        messages(&output.stdout),
        [
            json!({ "type": "unlock", "status": "locked" }),
            json!({ "type": "pair", "status": "locked" }),
        ]
    );
}
