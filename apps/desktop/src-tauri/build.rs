#[path = "src/native_messaging/extension_ids.rs"]
#[allow(dead_code, reason = "build.rs only checks the Chrome list")]
mod extension_ids;

fn main() {
    // An app command is callable from the web content only when a capability grants it (capabilities/main.json,
    // capabilities/quick-access.json).
    let commands = &[
        "session_store",
        "session_load",
        "session_clear",
        "secret_key_read",
        "secret_key_write",
        "secret_key_delete",
        "biometric_available",
        "biometric_enroll",
        "biometric_unlock",
        "biometric_remove",
        "db_query",
        "db_exists",
        "db_close",
        "db_delete",
        "app_quit",
        "quick_access_close",
        "quick_access_ready",
        "open_url",
        "clipboard_change_count",
        "clipboard_clear",
        "clipboard_clear_after",
        "device_name",
        "native_pairing_confirm",
        "native_pairing_cancel",
        "native_pairings_list",
        "native_pairing_revoke",
    ];
    // Read by src/updates.rs with option_env!: a build with only one of them could never update.
    let updater_env = ["LUTREL_UPDATER_ENDPOINT", "LUTREL_UPDATER_PUBKEY"];
    let set = updater_env.map(|name| {
        println!("cargo:rerun-if-env-changed={name}");
        std::env::var(name).is_ok_and(|value| !value.trim().is_empty())
    });
    assert!(set[0] == set[1], "set both {updater_env:?} or neither");
    // Read by src/native_messaging/mod.rs with option_env!: a malformed id would lock that extension out.
    println!("cargo:rerun-if-env-changed=LUTREL_CHROME_EXTENSION_IDS");
    println!("cargo:rerun-if-changed=src/native_messaging/extension_ids.rs");
    let chrome_ids = std::env::var("LUTREL_CHROME_EXTENSION_IDS").ok();
    if let Err(e) = extension_ids::parse_chrome_ids(chrome_ids.as_deref()) {
        panic!("LUTREL_CHROME_EXTENSION_IDS: {e}");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(commands)),
    )
    .expect("tauri build");
}
