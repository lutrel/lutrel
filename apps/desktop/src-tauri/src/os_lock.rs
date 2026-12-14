//! Screen lock, fast user switching, display sleep and sleep lock the vault (apps/desktop/CLAUDE.md, Window, tray
//! and lock).

use std::{ptr::NonNull, rc::Rc};

use block2::RcBlock;
use objc2::{rc::Retained, Message};
use objc2_app_kit::{
    NSPasteboard, NSWorkspace, NSWorkspaceScreensDidSleepNotification,
    NSWorkspaceSessionDidResignActiveNotification, NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{
    NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSString,
};

/// Posted by loginwindow when the screen locks; no SDK constant names it.
pub const SCREEN_LOCKED: &str = "com.apple.screenIsLocked";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OsEvent {
    ScreenLocked,
    /// Fast user switching: another user's session takes the screen.
    SessionResigned,
    /// The display sleeps, with or without a screen lock.
    DisplaySlept,
    /// The Mac is about to sleep.
    WillSleep,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lock {
    /// The page runs its own lock (keys wiped, server session ended, clipboard cleared, reload).
    InPage,
    /// Reload the webview from Rust: a suspended page may run its lock only after wake.
    Reload,
}

#[derive(Debug, PartialEq, Eq)]
enum Center {
    Distributed,
    Workspace,
}

impl OsEvent {
    pub const ALL: [OsEvent; 4] = [
        OsEvent::ScreenLocked,
        OsEvent::SessionResigned,
        OsEvent::DisplaySlept,
        OsEvent::WillSleep,
    ];

    pub fn lock(self) -> Lock {
        match self {
            OsEvent::WillSleep => Lock::Reload,
            OsEvent::ScreenLocked | OsEvent::SessionResigned | OsEvent::DisplaySlept => {
                Lock::InPage
            }
        }
    }

    fn center(self) -> Center {
        match self {
            OsEvent::ScreenLocked => Center::Distributed,
            _ => Center::Workspace,
        }
    }

    fn name(self) -> Retained<NSString> {
        // SAFETY: AppKit's notification names are immutable statics, valid for the process's life.
        unsafe {
            match self {
                OsEvent::ScreenLocked => NSString::from_str(SCREEN_LOCKED),
                OsEvent::SessionResigned => NSWorkspaceSessionDidResignActiveNotification.retain(),
                OsEvent::DisplaySlept => NSWorkspaceScreensDidSleepNotification.retain(),
                OsEvent::WillSleep => NSWorkspaceWillSleepNotification.retain(),
            }
        }
    }
}

/// Empties the general pasteboard. Lutrel cannot tell its own copy from another app's (the page copies
/// through the web clipboard API), so whatever is on it goes.
pub fn clear_clipboard() {
    clear_pasteboard(&AppKitPasteboard(NSPasteboard::generalPasteboard()));
}

trait Pasteboard {
    fn clear(&self);
}

struct AppKitPasteboard(Retained<NSPasteboard>);

impl Pasteboard for AppKitPasteboard {
    fn clear(&self) {
        self.0.clearContents();
    }
}

fn clear_pasteboard(pasteboard: &impl Pasteboard) {
    pasteboard.clear();
}

/// Call on the main thread: every notification arrives on its run loop.
pub fn on_os_lock(lock: impl Fn(Lock) + 'static) {
    let lock = Rc::new(lock);
    let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
    let distributed = NSDistributedNotificationCenter::defaultCenter();
    for event in OsEvent::ALL {
        let block = {
            let lock = Rc::clone(&lock);
            RcBlock::new(move |_: NonNull<NSNotification>| lock(event.lock()))
        };
        let center: &NSNotificationCenter = match event.center() {
            Center::Distributed => &distributed,
            Center::Workspace => &workspace,
        };
        // SAFETY: the block is 'static and takes only the notification, as the API expects.
        let observer = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(&event.name()),
                None,
                None,
                &block,
            )
        };
        // Observed for the app's whole life: never removed.
        std::mem::forget(observer);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_empties_the_pasteboard() {
        struct Fake(std::cell::RefCell<Option<String>>);
        impl Pasteboard for Fake {
            fn clear(&self) {
                *self.0.borrow_mut() = None;
            }
        }
        let board = Fake(std::cell::RefCell::new(Some("secret".into())));
        clear_pasteboard(&board);
        assert_eq!(*board.0.borrow(), None);
    }

    // A private pasteboard, so the test never touches the developer's clipboard; the sleep wipe runs the same
    // AppKitPasteboard::clear on the general one (manual check: apps/desktop/CLAUDE.md, Window, tray and lock).
    #[test]
    fn the_real_nspasteboard_is_empty_after_clearing() {
        use objc2_app_kit::NSPasteboardTypeString;
        let board = AppKitPasteboard(NSPasteboard::pasteboardWithUniqueName());
        // SAFETY: AppKit's pasteboard type is an immutable static.
        let kind = unsafe { NSPasteboardTypeString };
        let secret = NSString::from_str("secret");
        assert!(board.0.setString_forType(&secret, kind));
        assert!(board.0.stringForType(kind).is_some());
        clear_pasteboard(&board);
        assert_eq!(board.0.stringForType(kind), None);
        assert!(board.0.types().map_or(true, |types| types.is_empty()));
    }

    #[test]
    fn only_sleep_reloads_from_rust() {
        let reloads: Vec<_> = OsEvent::ALL
            .into_iter()
            .filter(|event| event.lock() == Lock::Reload)
            .collect();
        assert_eq!(reloads, [OsEvent::WillSleep]);
    }

    #[test]
    fn screen_lock_user_switch_and_display_sleep_lock_in_the_page() {
        for event in [
            OsEvent::ScreenLocked,
            OsEvent::SessionResigned,
            OsEvent::DisplaySlept,
        ] {
            assert_eq!(event.lock(), Lock::InPage, "{event:?}");
        }
    }

    #[test]
    fn events_map_to_their_notifications() {
        let names: Vec<_> = OsEvent::ALL
            .into_iter()
            .map(|event| (event, event.center(), event.name().to_string()))
            .collect();
        assert_eq!(
            names,
            [
                (
                    OsEvent::ScreenLocked,
                    Center::Distributed,
                    "com.apple.screenIsLocked".into()
                ),
                (
                    OsEvent::SessionResigned,
                    Center::Workspace,
                    "NSWorkspaceSessionDidResignActiveNotification".into()
                ),
                (
                    OsEvent::DisplaySlept,
                    Center::Workspace,
                    "NSWorkspaceScreensDidSleepNotification".into()
                ),
                (
                    OsEvent::WillSleep,
                    Center::Workspace,
                    "NSWorkspaceWillSleepNotification".into()
                ),
            ]
        );
    }
}
