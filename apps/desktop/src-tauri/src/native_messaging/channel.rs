//! The channel from the host to the running app: a Unix socket in a directory only the user can open, and the
//! app answers only peers of its own user. Why a socket: docs/architecture/native-messaging.md (Channel).

use std::fs;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde_json::Value;

use super::app::{NativeApp, PAIR_TIMEOUT};
use super::host::{read_message, write_message, HostError};

/// The app's bundle id (`identifier` in tauri.conf.json, pinned by test/shell-config.test.mjs).
pub const APP_IDENTIFIER: &str = "com.lutrel.pass.desktop";
const SOCKET_DIR: &str = "nmh";
const SOCKET_FILE: &str = "app.sock";
/// macOS `sun_path` holds 104 bytes, the terminating NUL included.
const MAX_SOCKET_PATH: usize = 103;
/// A `pair_confirm` waits for the user; every other request is answered at once.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(PAIR_TIMEOUT.as_secs() + 10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

pub fn socket_path(home: &Path) -> PathBuf {
    home.join("Library/Application Support")
        .join(APP_IDENTIFIER)
        .join(SOCKET_DIR)
        .join(SOCKET_FILE)
}

fn user() -> u32 {
    // SAFETY: no arguments, cannot fail.
    unsafe { libc::geteuid() }
}

fn denied(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, why)
}

/// Binds the app's socket: its directory the user's own and 0700, the socket 0600, a stale one replaced. A
/// socket another running app answers on is left to it: this one then runs without the channel.
pub fn listen(home: &Path) -> io::Result<UnixListener> {
    let path = socket_path(home);
    if path.as_os_str().len() > MAX_SOCKET_PATH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("socket path {} is too long", path.display()),
        ));
    }
    let dir = path.parent().expect("a file in a directory");
    fs::create_dir_all(dir)?;
    let meta = fs::symlink_metadata(dir)?;
    if !meta.is_dir() || meta.uid() != user() {
        return Err(denied("the socket directory is not the user's own"));
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    if UnixStream::connect(&path).is_ok() {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "another Lutrel instance holds the native messaging socket",
        ));
    }
    match fs::remove_file(&path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

fn peer_user(stream: &UnixStream) -> Option<u32> {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: the descriptor of a connected socket and two out-parameters.
    let found = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } == 0;
    found.then_some(uid)
}

/// Each connection on its own thread, since a pairing waits for the user. Another user's peer is dropped
/// before anything is read.
pub fn serve(listener: UnixListener, app: Arc<NativeApp>) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        if peer_user(&stream) != Some(user()) {
            continue;
        }
        let app = app.clone();
        thread::spawn(move || {
            if let Err(e) = answer(stream, &app) {
                eprintln!("native messaging connection ended: {e}");
            }
        });
    }
}

fn answer(mut stream: UnixStream, app: &NativeApp) -> Result<(), HostError> {
    while let Some(request) = read_message(&mut stream)? {
        write_message(&mut stream, &app.handle(&request))?;
    }
    Ok(())
}

/// The host's side: one request to the running app and its answer; an error when no app of this user listens.
pub fn ask_app(home: &Path, request: &Value) -> Result<Value, HostError> {
    let path = socket_path(home);
    let meta = fs::symlink_metadata(&path)?;
    if !meta.file_type().is_socket() || meta.uid() != user() {
        return Err(denied("the app's socket is not the user's own").into());
    }
    let mut stream = UnixStream::connect(&path)?;
    stream.set_read_timeout(Some(ANSWER_TIMEOUT))?;
    stream.set_write_timeout(Some(WRITE_TIMEOUT))?;
    write_message(&mut stream, request)?;
    let body =
        read_message(&mut stream)?.ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
    Ok(serde_json::from_slice(&body).map_err(io::Error::from)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_messaging::app::{OpenVault, PairingRequest, PairingSheet, PairingSlot};
    use serde_json::json;
    use zeroize::Zeroizing;

    struct Nothing;

    impl PairingSlot for Nothing {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn write(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    impl OpenVault for Nothing {
        fn open_profile(&self) -> Option<String> {
            None
        }
        fn login_bundle(&self, _: &str) -> Option<Zeroizing<String>> {
            None
        }
    }

    impl PairingSheet for Nothing {
        fn show(&self, _: &PairingRequest) {}
        fn close(&self, _: &str) {}
    }

    /// macOS temp dirs are too deep for a socket path.
    fn short_home() -> tempfile::TempDir {
        tempfile::Builder::new().tempdir_in("/tmp").unwrap()
    }

    fn start(home: &Path) {
        let listener = listen(home).unwrap();
        let app = Arc::new(NativeApp::new(
            Box::new(Nothing),
            Box::new(Nothing),
            Box::new(Nothing),
        ));
        thread::spawn(move || serve(listener, app));
    }

    #[test]
    fn only_the_user_can_reach_the_socket() {
        let home = short_home();
        let _listener = listen(home.path()).unwrap();
        let path = socket_path(home.path());
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(path.parent().unwrap()), 0o700);
        assert_eq!(mode(&path), 0o600);
        assert!(fs::metadata(&path).unwrap().file_type().is_socket());
    }

    #[test]
    fn relays_a_request_to_the_app_and_back() {
        let home = short_home();
        start(home.path());
        let answer = ask_app(
            home.path(),
            &json!({ "type": "unlock", "key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "counter": 1, "id": 4 }),
        )
        .unwrap();
        assert_eq!(
            answer,
            json!({ "type": "unlock", "status": "not_paired", "id": 4 })
        );
    }

    #[test]
    fn a_restarted_app_replaces_the_stale_socket() {
        let home = short_home();
        drop(listen(home.path()).unwrap());
        start(home.path());
        assert!(ask_app(home.path(), &json!({ "type": "unlock" })).is_ok());
    }

    #[test]
    fn a_second_app_leaves_a_live_socket_alone() {
        let home = short_home();
        start(home.path());
        let second = listen(home.path());
        assert_eq!(second.unwrap_err().kind(), io::ErrorKind::AddrInUse);
        assert!(ask_app(home.path(), &json!({ "type": "unlock" })).is_ok());
    }

    #[test]
    fn no_app_is_an_error() {
        let home = short_home();
        assert!(ask_app(home.path(), &json!({ "type": "unlock" })).is_err());
        // A plain file where the socket belongs is not the app.
        let path = socket_path(home.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"").unwrap();
        assert!(ask_app(home.path(), &json!({ "type": "unlock" })).is_err());
    }

    #[test]
    fn refuses_a_socket_path_macos_cannot_bind() {
        let long = Path::new("/tmp").join("h".repeat(60));
        assert!(listen(&long).is_err());
        assert!(!long.exists());
    }
}
