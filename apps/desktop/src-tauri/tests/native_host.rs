//! The built host binary, driven as a browser drives it: arguments, framed stdin, framed stdout.

use std::io::Write;
use std::process::{Command, Output, Stdio};

use serde_json::{json, Value};

const HOST: &str = env!("CARGO_BIN_EXE_lutrel-native-host");

fn frame(body: &str) -> Vec<u8> {
    [&(body.len() as u32).to_ne_bytes()[..], body.as_bytes()].concat()
}

fn launch(args: &[&str], input: &[u8]) -> Output {
    let mut child = Command::new(HOST)
        .args(args)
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
        &["/Library/Mozilla/com.lutrel.pass.json", "lutrel@lutrel.com"],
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
            json!({ "type": "pong", "protocol": 1, "id": 1 }),
            json!({ "type": "pong", "protocol": 1, "id": 2 }),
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
