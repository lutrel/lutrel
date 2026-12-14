//! The general pasteboard: the sleep wipe empties it, the page's auto-clear empties it unless something was
//! copied since (apps/desktop/CLAUDE.md, Window, tray and lock). The page copies through the web clipboard API;
//! WebKit refuses that API's write while another app is in front, so the clear runs here.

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

    // A private pasteboard, so the tests never touch the developer's clipboard; the commands and the sleep wipe
    // run the same AppKitPasteboard on the general one (manual check: apps/desktop/CLAUDE.md, Window, tray and lock).
    #[cfg(target_os = "macos")]
    fn private_board(text: &str) -> appkit::AppKitPasteboard {
        let board =
            appkit::AppKitPasteboard(objc2_app_kit::NSPasteboard::pasteboardWithUniqueName());
        write_text(&board, text);
        board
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
        let board = private_board("secret");
        assert!(holds_text(&board));
        board.clear();
        assert!(!holds_text(&board));
        assert!(board.0.types().map_or(true, |types| types.is_empty()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_real_nspasteboard_keeps_a_newer_copy() {
        let board = private_board("secret");
        let copied = board.change_count();
        let newer = write_text(&board, "newer");
        assert_ne!(newer, copied);
        assert!(!clear_if_unchanged(&board, copied));
        assert!(holds_text(&board));
        assert!(clear_if_unchanged(&board, newer));
        assert!(!holds_text(&board));
    }
}
