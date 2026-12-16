//! The browser extension's native messaging host: docs/architecture/native-messaging.md.

pub mod app;
pub mod channel;
pub mod extension;
pub mod extension_ids;
pub mod host;
pub mod manifests;
pub mod protocol;

/// The name the extension connects to (`runtime.connectNative`) and the manifests' file name.
pub const HOST_NAME: &str = "com.lutrel.pass";

/// The host's executable, next to the app's in `Lutrel.app/Contents/MacOS` (every `src/bin` target is bundled).
pub const HOST_BINARY: &str = "lutrel-native-host";

/// The Chrome extensions this build lets connect. Fixed at build time, so nothing at runtime can add one;
/// build.rs refuses a malformed list.
pub fn chrome_extension_ids() -> Vec<String> {
    extension_ids::parse_chrome_ids(option_env!("LUTREL_CHROME_EXTENSION_IDS"))
        .expect("build.rs checks LUTREL_CHROME_EXTENSION_IDS")
}
