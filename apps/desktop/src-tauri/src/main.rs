#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod biometric_keychain;
mod clipboard;
mod databases;
mod device_name;
mod native_pairing;
#[cfg(target_os = "macos")]
mod os_lock;
mod quick_access;
mod secret_keychain;
mod session_keychain;
#[cfg(target_os = "macos")]
mod touch_id;
mod updates;

use biometric_keychain::{
    biometric_available, biometric_enroll, biometric_remove, biometric_unlock,
};
use clipboard::{clipboard_change_count, clipboard_clear, clipboard_clear_after, PendingClear};
use databases::{db_close, db_delete, db_exists, db_query, Databases};
use device_name::device_name;
#[cfg(target_os = "macos")]
use lutrel_desktop::native_messaging;
use native_pairing::{
    native_pairing_cancel, native_pairing_confirm, native_pairing_revoke, native_pairings_list,
};
use quick_access::{open_url, AppShell, QuickAccess};
use secret_keychain::{secret_key_delete, secret_key_read, secret_key_write};
use session_keychain::{session_clear, session_load, session_store, Keychain, SessionGate};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::PageLoadEvent,
    AppHandle, Manager, WebviewWindow, WindowEvent,
};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

pub(crate) const MAIN_WINDOW: &str = "main";
const TRAY_OPEN: &str = "open";
const TRAY_QUIT: &str = "quit";

/// `DESKTOP_LOCK_EVENT` in apps/web/src/lib/desktop-shell.ts (test/shell-config.test.mjs fails on drift).
const LOCK_EVENT: &str = "lutrel:desktop-lock";

/** `DESKTOP_QUIT_EVENT` in apps/web/src/lib/desktop-shell.ts (test/shell-config.test.mjs fails on drift). */
const QUIT_EVENT: &str = "lutrel:desktop-quit";

/** `DESKTOP_SESSION_STORED_EVENT` in apps/web/src/lib/desktop-shell.ts (test/shell-config.test.mjs fails on drift). */
const SESSION_STORED_EVENT: &str = "lutrel:desktop-session-stored";

/** The page flushes the clipboard clear (1 s bound) and calls `app_quit`; this is for a page that never answers. */
const QUIT_GRACE: Duration = Duration::from_secs(2);

/// Set once a quit is under way, so a second Quit or Cmd+Q does not start another one.
#[derive(Default)]
struct QuitGate(AtomicBool);

impl QuitGate {
    /// True for the first caller only.
    fn begin(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum TrayAction {
    Open,
    Quit,
}

fn tray_action(id: &str) -> Option<TrayAction> {
    match id {
        TRAY_OPEN => Some(TrayAction::Open),
        TRAY_QUIT => Some(TrayAction::Quit),
        _ => None,
    }
}

pub(crate) fn dispatch_script(event: &str) -> String {
    format!("window.dispatchEvent(new Event({event:?}));")
}

fn lock_script() -> String {
    dispatch_script(LOCK_EVENT)
}

fn quit_script() -> String {
    dispatch_script(QUIT_EVENT)
}

/// Exits after the web app has cleared a copied secret still waiting in the clipboard (it calls `app_quit`),
/// or after the grace period when it does not.
fn request_quit(app: &AppHandle) {
    if !app.state::<QuitGate>().begin() {
        return;
    }
    close_quick_access(app);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.eval(quit_script());
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_GRACE);
        app.exit(0);
    });
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

fn toggle_quick_access(app: &AppHandle) {
    app.state::<QuickAccess>().toggle(&AppShell(app));
}

/// Esc, an action or focus loss in the panel: the page asks to close it.
#[tauri::command]
fn quick_access_close(app: AppHandle) {
    app.state::<QuickAccess>().close(&AppShell(&app), true);
}

/// The panel's page has rendered: the shell shows it only now, so it never flashes half drawn.
#[tauri::command]
fn quick_access_ready(app: AppHandle) {
    app.state::<QuickAccess>().ready(&AppShell(&app));
}

/// The panel's page and the keys it holds go; Lutrel stays in front.
fn close_panel(app: &AppHandle) {
    app.state::<QuickAccess>().close(&AppShell(app), false);
}

/// Lock (also the main page's own, `session_clear`), sleep and quit: the panel goes first, and its pending
/// auto-clear runs now.
pub(crate) fn close_quick_access(app: &AppHandle) {
    close_panel(app);
    clipboard::flush_pending_clear(&app.state::<PendingClear>());
}

/// The panel unlocked or reconnected: the main page restores that session when it is locked (or offline).
pub(crate) fn session_stored(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.eval(dispatch_script(SESSION_STORED_EVENT));
    }
}

/// Tray Open, the Dock, a pairing request: a copy from the panel keeps its timer.
fn show_main(app: &AppHandle) {
    close_panel(app);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// The keychain item goes first, for a page that never runs the lock; the web lock wipes the keys and
/// then clears it again as its last step before the reload, so that clear is the authoritative one.
fn lock_vault(app: &AppHandle) {
    close_quick_access(app);
    if let Err(e) = session_keychain::clear_any(&Keychain) {
        eprintln!("clearing the keychain session failed: {e}");
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.eval(lock_script());
    }
}

/// Before the Mac sleeps: the reload ends the page that holds the keys at once, where the page's own lock
/// may run only after wake. The reloaded page finds no keychain session and shows the unlock screen.
/// The session gate stays closed until that page has loaded (`on_page_load`).
#[cfg(target_os = "macos")]
fn wipe_before_sleep(app: &AppHandle) {
    close_quick_access(app);
    if let Err(e) = session_keychain::wipe_and_close(&app.state::<SessionGate>(), &Keychain) {
        eprintln!("clearing the keychain session failed: {e}");
    }
    // The page's pending auto-clear dies with the reload, so a copied secret would outlive it.
    clipboard::clear_clipboard();
    let window = app.get_webview_window(MAIN_WINDOW);
    session_keychain::reload_or_fall_back(
        &app.state::<SessionGate>(),
        window.is_some(),
        || {
            window
                .as_ref()
                .map_or(Ok(()), |w| w.reload().map_err(|e| e.to_string()))
        },
        || {
            window
                .as_ref()
                .map_or(Ok(()), |w| w.eval(lock_script()).map_err(|e| e.to_string()))
        },
    );
}

fn hide_and_lock(window: &WebviewWindow) {
    let _ = window.hide();
    lock_vault(window.app_handle());
}

/// Every start rewrites the manifests, so they point at the host of the copy of the app that runs.
#[cfg(target_os = "macos")]
fn register_native_host(home: &std::path::Path) {
    let host = match std::env::current_exe() {
        Ok(exe) => exe.with_file_name(native_messaging::HOST_BINARY),
        Err(e) => {
            eprintln!("native messaging host not registered: {e}");
            return;
        }
    };
    // `cargo tauri dev` builds only the app.
    if !host.is_file() {
        eprintln!(
            "native messaging host not registered: no {}",
            host.display()
        );
        return;
    }
    let chrome_ids = native_messaging::chrome_extension_ids();
    if let Err(e) = native_messaging::manifests::register(home, &host, &chrome_ids) {
        eprintln!("registering the native messaging host failed: {e}");
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if quick_access::toggles(shortcut, event.state()) {
                        toggle_quick_access(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            session_store,
            session_load,
            session_clear,
            secret_key_read,
            secret_key_write,
            secret_key_delete,
            biometric_available,
            biometric_enroll,
            biometric_unlock,
            biometric_remove,
            db_query,
            db_exists,
            db_close,
            db_delete,
            app_quit,
            quick_access_close,
            quick_access_ready,
            open_url,
            clipboard_change_count,
            clipboard_clear,
            clipboard_clear_after,
            device_name,
            native_pairing_confirm,
            native_pairing_cancel,
            native_pairings_list,
            native_pairing_revoke
        ])
        .on_page_load(|webview, payload| {
            // The gate waits for the main page's reload; the panel's page never stored the session it guards.
            let main = webview.label() == MAIN_WINDOW;
            if payload.event() == PageLoadEvent::Finished && main {
                if let Some(gate) = webview.try_state::<SessionGate>() {
                    gate.load_finished();
                }
            }
            if payload.event() == PageLoadEvent::Started {
                if main {
                    if let Some(gate) = webview.try_state::<SessionGate>() {
                        gate.load_started();
                    }
                    updates::restart_if_pending(webview.app_handle());
                }
                // A reload or navigation ends the page that held the connections (every lock reloads).
                if let Some(databases) = webview.try_state::<Databases>() {
                    databases.reset(webview.label());
                }
            }
        })
        .setup(|app| {
            app.manage(QuitGate::default());
            app.manage(SessionGate::default());
            app.manage(QuickAccess::default());
            app.manage(PendingClear::default());
            // Another app may hold the shortcut already: the app runs on without quick access.
            if let Err(e) = app.global_shortcut().register(quick_access::shortcut()) {
                eprintln!("registering the quick access shortcut failed: {e}");
            }
            app.manage(Databases::new(app.path().app_data_dir()?.join("databases")));
            let open = MenuItem::with_id(app, TRAY_OPEN, "Open Lutrel", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, TRAY_QUIT, "Quit Lutrel", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main")
                .tooltip("Lutrel")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match tray_action(event.id().as_ref()) {
                    Some(TrayAction::Open) => show_main(app),
                    Some(TrayAction::Quit) => request_quit(app),
                    None => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                os_lock::on_os_lock(move |lock| match lock {
                    os_lock::Lock::InPage => lock_vault(&handle),
                    os_lock::Lock::Reload => wipe_before_sleep(&handle),
                });
                let home = app.path().home_dir()?;
                register_native_host(&home);
                native_pairing::start(app.handle(), &home);
            }
            updates::start(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == quick_access::WINDOW {
                let app = window.app_handle();
                match event {
                    WindowEvent::Focused(false) => {
                        app.state::<QuickAccess>().blur(&AppShell(app));
                    }
                    // The connections go before a reopen (`closed`) builds the next panel under the same label.
                    WindowEvent::Destroyed => {
                        app.state::<Databases>().reset(quick_access::WINDOW);
                        app.state::<QuickAccess>().closed(&AppShell(app));
                    }
                    _ => {}
                }
                return;
            }
            if window.label() != MAIN_WINDOW {
                return;
            }
            let Some(webview) = window.app_handle().get_webview_window(MAIN_WINDOW) else {
                return;
            };
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    hide_and_lock(&webview);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Lutrel desktop app");

    app.run(|_app, _event| {
        // Cmd+Q: wait for the web app's clipboard clear. `code` is set when we exit ourselves.
        if let tauri::RunEvent::ExitRequested {
            api, code: None, ..
        } = &_event
        {
            api.prevent_exit();
            request_quit(_app);
        }
        // Clicking the Dock icon while the window is hidden.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            show_main(_app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_menu_ids_map_to_actions() {
        assert_eq!(tray_action(TRAY_OPEN), Some(TrayAction::Open));
        assert_eq!(tray_action(TRAY_QUIT), Some(TrayAction::Quit));
        assert_eq!(tray_action("other"), None);
    }

    #[test]
    fn quit_script_dispatches_the_quit_event() {
        assert_eq!(
            quit_script(),
            r#"window.dispatchEvent(new Event("lutrel:desktop-quit"));"#
        );
    }

    #[test]
    fn only_the_first_quit_request_starts_a_quit() {
        let gate = QuitGate::default();
        assert!(gate.begin());
        assert!(!gate.begin());
    }

    #[test]
    fn the_session_stored_event_is_dispatched_by_name() {
        assert_eq!(
            dispatch_script(SESSION_STORED_EVENT),
            r#"window.dispatchEvent(new Event("lutrel:desktop-session-stored"));"#
        );
    }

    #[test]
    fn lock_script_dispatches_the_lock_event() {
        assert_eq!(
            lock_script(),
            r#"window.dispatchEvent(new Event("lutrel:desktop-lock"));"#
        );
    }
}
