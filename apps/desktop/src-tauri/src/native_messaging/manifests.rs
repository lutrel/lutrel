//! The host manifests that tell Chrome and Firefox where the host is and which extensions may launch it.

use std::fs;
use std::io;
use std::path::Path;

use serde_json::{json, Value};

use super::extension_ids::FIREFOX_EXTENSION_ID;
use super::HOST_NAME;

const DESCRIPTION: &str = "Lutrel desktop app";

/// The per-user manifest directories on macOS, relative to the home directory.
pub const CHROME_DIR: &str = "Library/Application Support/Google/Chrome/NativeMessagingHosts";
pub const FIREFOX_DIR: &str = "Library/Application Support/Mozilla/NativeMessagingHosts";

pub fn manifest_file_name() -> String {
    format!("{HOST_NAME}.json")
}

pub fn chrome_manifest(host: &str, chrome_ids: &[String]) -> Value {
    let origins: Vec<String> = chrome_ids
        .iter()
        .map(|id| format!("chrome-extension://{id}/"))
        .collect();
    json!({
        "name": HOST_NAME,
        "description": DESCRIPTION,
        "path": host,
        "type": "stdio",
        "allowed_origins": origins,
    })
}

pub fn firefox_manifest(host: &str) -> Value {
    json!({
        "name": HOST_NAME,
        "description": DESCRIPTION,
        "path": host,
        "type": "stdio",
        "allowed_extensions": [FIREFOX_EXTENSION_ID],
    })
}

/// Points both browsers at `host`. Without Chrome ids the Chrome manifest is removed, so an earlier build's
/// list doesn't outlive it.
pub fn register(home: &Path, host: &Path, chrome_ids: &[String]) -> io::Result<()> {
    let host = host
        .to_str()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "the host path is not UTF-8"))?;
    write_manifest(&home.join(FIREFOX_DIR), &firefox_manifest(host))?;
    let chrome = home.join(CHROME_DIR);
    if chrome_ids.is_empty() {
        match fs::remove_file(chrome.join(manifest_file_name())) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    } else {
        write_manifest(&chrome, &chrome_manifest(host, chrome_ids))?;
    }
    Ok(())
}

fn write_manifest(dir: &Path, manifest: &Value) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    fs::write(
        dir.join(manifest_file_name()),
        serde_json::to_vec_pretty(manifest)?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "/Applications/Lutrel.app/Contents/MacOS/lutrel-native-host";
    const CHROME_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    fn read(home: &Path, dir: &str) -> Option<Value> {
        let text = fs::read_to_string(home.join(dir).join("com.lutrel.pass.json")).ok()?;
        Some(serde_json::from_str(&text).unwrap())
    }

    #[test]
    fn registers_the_host_for_firefox_and_the_configured_chrome_extensions() {
        let home = tempfile::tempdir().unwrap();
        register(home.path(), Path::new(HOST), &[CHROME_ID.into()]).unwrap();
        assert_eq!(
            read(home.path(), FIREFOX_DIR),
            Some(json!({
                "name": "com.lutrel.pass",
                "description": "Lutrel desktop app",
                "path": HOST,
                "type": "stdio",
                "allowed_extensions": ["lutrel@lutrel.com"],
            }))
        );
        assert_eq!(
            read(home.path(), CHROME_DIR),
            Some(json!({
                "name": "com.lutrel.pass",
                "description": "Lutrel desktop app",
                "path": HOST,
                "type": "stdio",
                "allowed_origins": [format!("chrome-extension://{CHROME_ID}/")],
            }))
        );
    }

    #[test]
    fn without_chrome_ids_only_firefox_is_registered() {
        let home = tempfile::tempdir().unwrap();
        register(home.path(), Path::new(HOST), &[CHROME_ID.into()]).unwrap();
        register(home.path(), Path::new(HOST), &[]).unwrap();
        assert!(read(home.path(), FIREFOX_DIR).is_some());
        assert_eq!(read(home.path(), CHROME_DIR), None);

        let fresh = tempfile::tempdir().unwrap();
        register(fresh.path(), Path::new(HOST), &[]).unwrap();
        assert!(read(fresh.path(), FIREFOX_DIR).is_some());
        assert_eq!(read(fresh.path(), CHROME_DIR), None);
    }

    #[test]
    fn a_new_start_points_the_manifests_at_the_new_host() {
        let home = tempfile::tempdir().unwrap();
        register(
            home.path(),
            Path::new("/old/lutrel-native-host"),
            &[CHROME_ID.into()],
        )
        .unwrap();
        register(home.path(), Path::new(HOST), &[CHROME_ID.into()]).unwrap();
        for dir in [FIREFOX_DIR, CHROME_DIR] {
            assert_eq!(read(home.path(), dir).unwrap()["path"], HOST);
        }
    }
}
