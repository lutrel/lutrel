//! The general pasteboard: the sleep wipe empties it, the page's auto-clear empties it unless something was
//! copied since (apps/desktop/CLAUDE.md, Window, tray and lock). The page copies through the web clipboard API;
//! WebKit refuses that API's write while another app is in front, so the clear runs here. The quick access
//! window closes right after its copy, so its auto-clear is timed here too (`clipboard_clear_after`).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

trait Pasteboard {
    /// Rises with every change of the contents, by any app.
    fn change_count(&self) -> isize;
    fn clear(&self);
}

/// Only while nothing was copied since `copied`, the change count right after the page's copy.
fn clear_if_unchanged(pasteboard: &impl Pasteboard, copied: isize) -> bool {
    if pasteboard.change_count() != copied {
        return false;
    }
    pasteboard.clear();
    true
}

/// The quick access panel's auto-clear: the change count right after its copy, until the timer runs or a lock
/// or quit flushes it. A newer schedule replaces it (`generation`, never reused, so a timer from before a flush
/// cannot fire on a later copy), as a newer copy does in the page.
#[derive(Default)]
pub(crate) struct PendingClear {
    slot: Mutex<Option<(u64, isize)>>,
    next: AtomicU64,
}

impl PendingClear {
    fn slot(&self) -> std::sync::MutexGuard<'_, Option<(u64, isize)>> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Returns the generation the timer passes to `fire`.
    fn schedule(&self, copied: isize) -> u64 {
        let generation = self.next.fetch_add(1, Ordering::Relaxed);
        *self.slot() = Some((generation, copied));
        generation
    }

    /// The timer: clears only when no newer schedule or flush took its place.
    fn fire(&self, generation: u64, pasteboard: &impl Pasteboard) -> bool {
        let mut slot = self.slot();
        match *slot {
            Some((current, copied)) if current == generation => {
                *slot = None;
                clear_if_unchanged(pasteboard, copied)
            }
            _ => false,
        }
    }

    /// A lock or quit: the pending clear runs now, the timer finds nothing left.
    fn flush(&self, pasteboard: &impl Pasteboard) -> bool {
        let taken = self.slot().take();
        taken.is_some_and(|(_, copied)| clear_if_unchanged(pasteboard, copied))
    }
}

#[cfg(target_os = "macos")]
mod appkit {
    use objc2::rc::Retained;
    use objc2_app_kit::NSPasteboard;

    pub(super) struct AppKitPasteboard(pub(super) Retained<NSPasteboard>);

    impl AppKitPasteboard {
        pub(super) fn general() -> Self {
            Self(NSPasteboard::generalPasteboard())
        }
    }

    impl super::Pasteboard for AppKitPasteboard {
        fn change_count(&self) -> isize {
            self.0.changeCount()
        }
        fn clear(&self) {
            self.0.clearContents();
        }
    }
}

/// Empties the general pasteboard. Lutrel cannot tell its own copy from another app's (the page copies
/// through the web clipboard API), so whatever is on it goes.
#[cfg(target_os = "macos")]
pub fn clear_clipboard() {
    Pasteboard::clear(&appkit::AppKitPasteboard::general());
}

/// Runs the quick access panel's pending auto-clear now (lock, quit).
pub fn flush_pending_clear(pending: &PendingClear) {
    #[cfg(target_os = "macos")]
    pending.flush(&appkit::AppKitPasteboard::general());
    #[cfg(not(target_os = "macos"))]
    let _ = pending;
}

#[tauri::command]
pub fn clipboard_change_count() -> isize {
    #[cfg(target_os = "macos")]
    return appkit::AppKitPasteboard::general().change_count();
    #[cfg(not(target_os = "macos"))]
    0
}

/// True when it cleared; false when the pasteboard changed since the copy and keeps what it holds.
#[tauri::command]
pub fn clipboard_clear(change_count: isize) -> bool {
    #[cfg(target_os = "macos")]
    return clear_if_unchanged(&appkit::AppKitPasteboard::general(), change_count);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = change_count;
        false
    }
}

/// The quick access panel copied just now: empties the pasteboard after `seconds` unless something newer was
/// copied meanwhile. The change count is read here, right after the page's write.
#[tauri::command]
pub fn clipboard_clear_after(app: tauri::AppHandle, seconds: u32) -> Result<(), String> {
    use tauri::Manager;
    if seconds == 0 {
        return Err("no delay".into());
    }
    let copied = clipboard_change_count();
    let generation = app.state::<PendingClear>().schedule(copied);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(u64::from(seconds)));
        let handle = app.clone();
        // AppKit's pasteboard, like the commands, on the main thread.
        let _ = app.run_on_main_thread(move || {
            #[cfg(target_os = "macos")]
            handle
                .state::<PendingClear>()
                .fire(generation, &appkit::AppKitPasteboard::general());
            #[cfg(not(target_os = "macos"))]
            let _ = (handle, generation);
        });
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct Fake {
        text: RefCell<Option<String>>,
        changes: Cell<isize>,
    }

    impl Fake {
        fn copy(&self, text: &str) -> isize {
            *self.text.borrow_mut() = Some(text.into());
            self.changes.set(self.changes.get() + 1);
            self.changes.get()
        }
    }

    impl Pasteboard for Fake {
        fn change_count(&self) -> isize {
            self.changes.get()
        }
        fn clear(&self) {
            *self.text.borrow_mut() = None;
            self.changes.set(self.changes.get() + 1);
        }
    }

    fn board() -> Fake {
        Fake {
            text: RefCell::new(None),
            changes: Cell::new(0),
        }
    }

    #[test]
    fn clears_the_copy_nothing_replaced() {
        let board = board();
        let copied = board.copy("secret");
        assert!(clear_if_unchanged(&board, copied));
        assert_eq!(*board.text.borrow(), None);
    }

    #[test]
    fn keeps_what_another_app_copied_since() {
        let board = board();
        let copied = board.copy("secret");
        board.copy("another app's text");
        assert!(!clear_if_unchanged(&board, copied));
        assert_eq!(board.text.borrow().as_deref(), Some("another app's text"));
    }

    #[test]
    fn the_panels_clear_runs_when_its_timer_fires() {
        let board = board();
        let pending = PendingClear::default();
        let generation = pending.schedule(board.copy("secret"));
        assert!(pending.fire(generation, &board));
        assert_eq!(*board.text.borrow(), None);
        assert!(!pending.fire(generation, &board), "fires once");
    }

    #[test]
    fn the_panels_clear_keeps_a_newer_copy() {
        let board = board();
        let pending = PendingClear::default();
        let generation = pending.schedule(board.copy("secret"));
        board.copy("another app's text");
        assert!(!pending.fire(generation, &board));
        assert_eq!(board.text.borrow().as_deref(), Some("another app's text"));
    }

    #[test]
    fn a_newer_panel_copy_replaces_the_pending_clear() {
        let board = board();
        let pending = PendingClear::default();
        let first = pending.schedule(board.copy("first"));
        let second = pending.schedule(board.copy("second"));
        assert!(!pending.fire(first, &board));
        assert_eq!(board.text.borrow().as_deref(), Some("second"));
        assert!(pending.fire(second, &board));
        assert_eq!(*board.text.borrow(), None);
    }

    #[test]
    fn a_lock_or_quit_flushes_the_panels_clear_and_the_timer_finds_nothing() {
        let board = board();
        let pending = PendingClear::default();
        assert!(!pending.flush(&board));
        let generation = pending.schedule(board.copy("secret"));
        assert!(pending.flush(&board));
        assert_eq!(*board.text.borrow(), None);
        board.copy("later");
        assert!(!pending.fire(generation, &board));
        assert_eq!(board.text.borrow().as_deref(), Some("later"));
    }

    #[test]
    fn a_timer_from_before_a_flush_leaves_a_later_copy() {
        let board = board();
        let pending = PendingClear::default();
        let first = pending.schedule(board.copy("first"));
        assert!(pending.flush(&board));
        let second = pending.schedule(board.copy("second"));
        assert!(!pending.fire(first, &board));
        assert_eq!(board.text.borrow().as_deref(), Some("second"));
        assert!(pending.fire(second, &board));
    }

    #[test]
    fn a_timer_from_before_its_own_fire_leaves_a_later_copy() {
        let board = board();
        let pending = PendingClear::default();
        let first = pending.schedule(board.copy("first"));
        assert!(pending.fire(first, &board));
        pending.schedule(board.copy("second"));
        assert!(!pending.fire(first, &board));
        assert_eq!(board.text.borrow().as_deref(), Some("second"));
    }

    // The app uses AppKit only on the main thread; tests run on parallel threads, and two pasteboards read at once
    // crashed in `stringForType` (SIGSEGV, PB-204). The guard keeps the real-pasteboard tests one at a time.
    #[cfg(target_os = "macos")]
    static APPKIT: Mutex<()> = Mutex::new(());

    // A private pasteboard, so the tests never touch the developer's clipboard; the commands and the sleep wipe
    // run the same AppKitPasteboard on the general one (manual check: apps/desktop/CLAUDE.md, Window, tray and lock).
    #[cfg(target_os = "macos")]
    fn private_board(text: &str) -> (std::sync::MutexGuard<'static, ()>, appkit::AppKitPasteboard) {
        let guard = APPKIT.lock().unwrap_or_else(|e| e.into_inner());
        let board =
            appkit::AppKitPasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
        write_text(&board, text);
        (guard, board)
    }

    /// A copy as an app makes it; returns the change count after it.
    #[cfg(target_os = "macos")]
    fn write_text(board: &appkit::AppKitPasteboard, text: &str) -> isize {
        board.0.clearContents();
        // SAFETY: AppKit's pasteboard type is an immutable static.
        let kind = unsafe { objc2_app_kit::NSPasteboardTypeString };
        let text = objc2_foundation::NSString::from_str(text);
        assert!(board.0.setString_forType(&text, kind));
        board.change_count()
    }

    #[cfg(target_os = "macos")]
    fn holds_text(board: &appkit::AppKitPasteboard) -> bool {
        // SAFETY: as above.
        let kind = unsafe { objc2_app_kit::NSPasteboardTypeString };
        board.0.stringForType(kind).is_some()
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_real_nspasteboard_is_empty_after_clearing() {
        let (_one_at_a_time, board) = private_board("secret");
        assert!(holds_text(&board));
        board.clear();
        assert!(!holds_text(&board));
        assert!(board.0.types().map_or(true, |types| types.is_empty()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_real_nspasteboard_keeps_a_newer_copy() {
        let (_one_at_a_time, board) = private_board("secret");
        let copied = board.change_count();
        let newer = write_text(&board, "newer");
        assert_ne!(newer, copied);
        assert!(!clear_if_unchanged(&board, copied));
        assert!(holds_text(&board));
        assert!(clear_if_unchanged(&board, newer));
        assert!(!holds_text(&board));
    }
}
