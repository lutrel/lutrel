//! Signed self-update. How releases are built, signed and served: docs/ops/desktop-releases.md.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, Url};
use tauri_plugin_updater::{Updater, UpdaterBuilder, UpdaterExt};

use crate::MAIN_WINDOW;

const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// The manifest URL and the public key the builds it lists must be signed with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Feed {
    endpoint: Url,
    pubkey: String,
}

impl Feed {
    /// Fixed at build time, so nothing at runtime can point the app at another feed or key. A build
    /// without them (dev, CI) never updates; build.rs refuses one without the other.
    fn from_build_env() -> Result<Option<Self>, String> {
        Self::parse(
            option_env!("LUTREL_UPDATER_ENDPOINT"),
            option_env!("LUTREL_UPDATER_PUBKEY"),
        )
    }

    fn parse(endpoint: Option<&str>, pubkey: Option<&str>) -> Result<Option<Self>, String> {
        match (set(endpoint), set(pubkey)) {
            (None, None) => Ok(None),
            (Some(endpoint), Some(pubkey)) => Ok(Some(Self {
                endpoint: endpoint
                    .parse()
                    .map_err(|e| format!("LUTREL_UPDATER_ENDPOINT is not a URL: {e}"))?,
                pubkey: pubkey.to_owned(),
            })),
            _ => Err("LUTREL_UPDATER_ENDPOINT and LUTREL_UPDATER_PUBKEY are set together".into()),
        }
    }

    fn updater<R: Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> tauri_plugin_updater::Result<UpdaterBuilder> {
        app.updater_builder()
            .pubkey(self.pubkey.clone())
            .endpoints(vec![self.endpoint.clone()])
    }
}

/// Installs the release the feed offers when it is newer than this build. `download` checks the
/// package's signature against the build's key (and the signed version against the announced one)
/// before `install` writes anything.
async fn install_newer(updater: &Updater) -> tauri_plugin_updater::Result<Option<String>> {
    let Some(update) = updater.check().await? else {
        return Ok(None);
    };
    let package = update.download(|_, _| {}, || {}).await?;
    update.install(&package)?;
    Ok(Some(update.version))
}

fn set(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Restart {
    Now,
    AfterLock,
}

/// A hidden window is a locked vault (closing it locks), so only a visible one waits for the lock.
fn restart_now(when: Restart, window_visible: bool) -> bool {
    when == Restart::Now || !window_visible
}

#[derive(Default)]
struct Updates {
    checking: AtomicBool,
    restart_pending: AtomicBool,
}

/// Checks at startup (restarting right away into a newer build) and every few hours after
/// (restarting once the vault is locked, so an install never cuts off what the user is doing).
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let feed = match Feed::from_build_env() {
        Ok(Some(feed)) => feed,
        Ok(None) => return,
        Err(e) => {
            eprintln!("updates are off: {e}");
            return;
        }
    };
    app.manage(Updates::default());
    check(app, feed.clone(), Restart::Now);
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(CHECK_INTERVAL);
        check(&app, feed.clone(), Restart::AfterLock);
    });
}

fn check<R: Runtime>(app: &AppHandle<R>, feed: Feed, when: Restart) {
    let Some(updates) = app.try_state::<Updates>() else {
        return;
    };
    // An installed build waiting for its restart is already the newest the feed offered.
    if updates.restart_pending.load(Ordering::Acquire)
        || updates.checking.swap(true, Ordering::AcqRel)
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let installed = match feed.updater(&app).and_then(UpdaterBuilder::build) {
            Ok(updater) => install_newer(&updater).await,
            Err(e) => Err(e),
        };
        let updates = app.state::<Updates>();
        updates.checking.store(false, Ordering::Release);
        match installed {
            Ok(Some(version)) => {
                let visible = app
                    .get_webview_window(MAIN_WINDOW)
                    .and_then(|window| window.is_visible().ok())
                    .unwrap_or(false);
                if restart_now(when, visible) {
                    app.request_restart();
                } else {
                    eprintln!("installed update {version}, restarting at the next lock");
                    updates.restart_pending.store(true, Ordering::Release);
                }
            }
            Ok(None) => {}
            Err(e) => eprintln!("update check failed: {e}"),
        }
    });
}

/// For a page that starts loading: every lock reloads the page, so the vault is locked by then.
pub fn restart_if_pending<R: Runtime>(app: &AppHandle<R>) {
    if app
        .try_state::<Updates>()
        .is_some_and(|updates| updates.restart_pending.swap(false, Ordering::AcqRel))
    {
        app.request_restart();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::fs;
    use std::io::{Cursor, Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    const INSTALLED: &[u8] = b"installed build";
    const NEWER: &[u8] = b"newer build";

    const NOT_FOUND: &[u8] =
        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    /// Serves fixed bodies by path on a local port, one request per connection.
    fn serve(routes: Vec<(String, Vec<u8>)>) -> Url {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base: Url = format!("http://{}/", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut request = Vec::new();
                let mut buffer = [0; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => request.extend_from_slice(&buffer[..n]),
                    }
                }
                let request = String::from_utf8_lossy(&request);
                let path = request.split_whitespace().nth(1).unwrap_or_default();
                let response = match routes.iter().find(|(route, _)| route == path) {
                    Some((_, body)) => [
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .into_bytes(),
                        body.clone(),
                    ]
                    .concat(),
                    None => NOT_FOUND.to_vec(),
                };
                let _ = stream.write_all(&response);
            }
        });
        base
    }

    /// A throwaway key pair, like `cargo tauri signer generate` makes: no real key in the tests.
    struct Signer(minisign::KeyPair);

    impl Signer {
        fn new() -> Self {
            Self(minisign::KeyPair::generate_unencrypted_keypair().unwrap())
        }

        fn pubkey(&self) -> String {
            STANDARD.encode(self.0.pk.to_box().unwrap().into_string())
        }

        /// The trusted comment `cargo tauri build` writes, which carries the signed version.
        fn sign(&self, package: &[u8], version: &str) -> String {
            let comment = format!("timestamp:0\tfile:Lutrel.app.tar.gz\tversion:{version}");
            self.sign_with_comment(package, &comment)
        }

        fn sign_with_comment(&self, package: &[u8], comment: &str) -> String {
            let (pk, sk) = (&self.0.pk, &self.0.sk);
            let signature = minisign::sign(Some(pk), sk, Cursor::new(package), Some(comment), None);
            STANDARD.encode(signature.unwrap().into_string())
        }
    }

    /// An updater package as the bundler makes it: `Lutrel.app/...` in a tar.gz.
    fn package(binary: &[u8]) -> Vec<u8> {
        let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        ));
        let mut header = tar::Header::new_gnu();
        header.set_size(binary.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        archive
            .append_data(&mut header, "Lutrel.app/Contents/MacOS/Lutrel", binary)
            .unwrap();
        archive.into_inner().unwrap().finish().unwrap()
    }

    fn manifest(version: &str, url: &Url, signature: &str) -> Vec<u8> {
        serde_json::json!({
            "version": version,
            "pub_date": "2026-12-04T00:00:00Z",
            "platforms": {
                tauri_plugin_updater::target().unwrap(): { "url": url, "signature": signature }
            }
        })
        .to_string()
        .into_bytes()
    }

    /// The installed app, its executable holding `INSTALLED`.
    struct InstalledApp {
        _dir: tempfile::TempDir,
        executable: PathBuf,
    }

    impl InstalledApp {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let executable = dir.path().join("Lutrel.app/Contents/MacOS/Lutrel");
            fs::create_dir_all(executable.parent().unwrap()).unwrap();
            fs::write(&executable, INSTALLED).unwrap();
            Self {
                _dir: dir,
                executable,
            }
        }

        fn binary(&self) -> Vec<u8> {
            fs::read(&self.executable).unwrap()
        }
    }

    /// The app at version 1.0.0 with the updater configured as in tauri.conf.json.
    fn app() -> tauri::App<MockRuntime> {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut context = mock_context(noop_assets());
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), conf["plugins"]["updater"].clone());
        context.package_info_mut().version = "1.0.0".parse().unwrap();
        mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    /// Serves `package` and a manifest announcing it as `version`, then runs one check with `key`.
    fn update(
        key: &Signer,
        installed: &InstalledApp,
        package: Vec<u8>,
        version: &str,
        signature: &str,
    ) -> tauri_plugin_updater::Result<Option<String>> {
        let package_base = serve(vec![("/Lutrel.app.tar.gz".into(), package)]);
        let package_url = package_base.join("Lutrel.app.tar.gz").unwrap();
        let manifest = manifest(version, &package_url, signature);
        let feed_base = serve(vec![("/latest.json".into(), manifest)]);
        let feed = Feed::parse(
            Some(feed_base.join("latest.json").unwrap().as_str()),
            Some(&key.pubkey()),
        )
        .unwrap()
        .unwrap();
        let app = app();
        let updater = feed
            .updater(app.handle())?
            .executable_path(&installed.executable)
            .build()?;
        tauri::async_runtime::block_on(install_newer(&updater))
    }

    #[test]
    fn installs_a_newer_build_signed_with_the_build_key() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let package = package(NEWER);
        let signature = key.sign(&package, "1.1.0");
        let result = update(&key, &installed, package, "1.1.0", &signature);
        assert_eq!(result.unwrap().as_deref(), Some("1.1.0"));
        assert_eq!(installed.binary(), NEWER);
    }

    #[test]
    fn refuses_a_tampered_package() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let signature = key.sign(&package(NEWER), "1.1.0");
        let tampered = package(b"tampered build");
        let result = update(&key, &installed, tampered, "1.1.0", &signature);
        assert!(result.is_err());
        assert_eq!(installed.binary(), INSTALLED);
    }

    #[test]
    fn refuses_a_build_signed_with_another_key() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let package = package(NEWER);
        let signature = Signer::new().sign(&package, "1.1.0");
        let result = update(&key, &installed, package, "1.1.0", &signature);
        assert!(result.is_err());
        assert_eq!(installed.binary(), INSTALLED);
    }

    #[test]
    fn refuses_an_unsigned_build() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let result = update(&key, &installed, package(NEWER), "1.1.0", "");
        assert!(result.is_err());
        assert_eq!(installed.binary(), INSTALLED);
    }

    #[test]
    fn refuses_an_older_signed_build_announced_as_newer() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let package = package(NEWER);
        let signature = key.sign(&package, "0.9.0");
        let result = update(&key, &installed, package, "2.0.0", &signature);
        assert!(result.is_err());
        assert_eq!(installed.binary(), INSTALLED);
    }

    #[test]
    fn refuses_a_signature_that_names_no_version() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let package = package(NEWER);
        let signature = key.sign_with_comment(&package, "timestamp:0\tfile:Lutrel.app.tar.gz");
        let result = update(&key, &installed, package, "1.1.0", &signature);
        assert!(result.is_err());
        assert_eq!(installed.binary(), INSTALLED);
    }

    #[test]
    fn leaves_the_app_when_the_feed_offers_nothing_newer() {
        let key = Signer::new();
        let installed = InstalledApp::new();
        let package = package(NEWER);
        let signature = key.sign(&package, "1.0.0");
        let result = update(&key, &installed, package, "1.0.0", &signature);
        assert_eq!(result.unwrap(), None);
        assert_eq!(installed.binary(), INSTALLED);
    }

    #[test]
    fn the_feed_needs_both_the_endpoint_and_the_key() {
        assert_eq!(Feed::parse(None, None), Ok(None));
        assert_eq!(Feed::parse(Some(" "), Some("")), Ok(None));
        assert!(Feed::parse(Some("https://example.com/latest.json"), None).is_err());
        assert!(Feed::parse(None, Some("key")).is_err());
        assert!(Feed::parse(Some("not a url"), Some("key")).is_err());
        assert_eq!(
            Feed::parse(Some("https://example.com/latest.json"), Some("key")),
            Ok(Some(Feed {
                endpoint: "https://example.com/latest.json".parse().unwrap(),
                pubkey: "key".into(),
            }))
        );
    }

    #[test]
    fn a_visible_window_restarts_only_from_the_startup_check() {
        assert!(restart_now(Restart::Now, true));
        assert!(restart_now(Restart::Now, false));
        assert!(restart_now(Restart::AfterLock, false));
        assert!(!restart_now(Restart::AfterLock, true));
    }
}
