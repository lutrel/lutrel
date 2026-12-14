//! The browser extension's native messaging host: the browser starts it for each port and talks to it over
//! stdin / stdout. Protocol: docs/architecture/native-messaging.md.

use std::io;
use std::process::ExitCode;

use lutrel_desktop::native_messaging::{chrome_extension_ids, host};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    match host::run(
        &args,
        &chrome_extension_ids(),
        io::stdin().lock(),
        io::stdout().lock(),
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            // stdout carries only frames; the browser logs stderr.
            eprintln!("lutrel-native-host: {e}");
            ExitCode::FAILURE
        }
    }
}
