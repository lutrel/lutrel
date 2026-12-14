//! The browser extension's native messaging host: the browser starts it for each port and talks to it over
//! stdin / stdout; it relays pairing and unlock to the running app. Protocol: docs/architecture/native-messaging.md.

use std::io;
use std::path::PathBuf;
use std::process::ExitCode;

use lutrel_desktop::native_messaging::{channel, chrome_extension_ids, host};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    // The browser logs stderr: the error names the failure, never a message's content.
    let relay = |request: &serde_json::Value| match channel::ask_app(home.as_deref()?, request) {
        Ok(answer) => Some(answer),
        Err(e) => {
            eprintln!("lutrel-native-host: no answer from the app: {e}");
            None
        }
    };
    match host::run(
        &args,
        &chrome_extension_ids(),
        io::stdin().lock(),
        io::stdout().lock(),
        relay,
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            // stdout carries only frames; the browser logs stderr.
            eprintln!("lutrel-native-host: {e}");
            ExitCode::FAILURE
        }
    }
}
