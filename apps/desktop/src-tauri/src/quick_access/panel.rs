//! The quick access window as a non-activating `NSPanel` (PB-184): it takes the keyboard without activating
//! Lutrel, so macOS never shows or raises the main window for it. apps/desktop/CLAUDE.md, Quick access.

use objc2::runtime::{AnyClass, NSObject};
use objc2::{define_class, ffi, ClassType, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSPanel, NSResponder, NSWindow, NSWindowStyleMask};
use std::ffi::c_void;
use std::sync::OnceLock;

define_class!(
    #[unsafe(super(NSPanel, NSWindow, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "LutrelQuickAccessPanel"]
    struct QuickPanel;

    impl QuickPanel {
        /// A borderless panel refuses the key window by default; the search field needs the keyboard.
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key_window(&self) -> bool {
            true
        }

        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main_window(&self) -> bool {
            false
        }
    }
);

/// tao's window class, restored before the window goes so its own dealloc drops its ivars.
static WINDOW_CLASS: OnceLock<&'static AnyClass> = OnceLock::new();

/// `object_setClass` keeps the object's memory, and tao's ivars sit right after `NSWindow`'s: the panel class
/// may swap in only for a direct `NSWindow` subclass and only when it adds nothing to `NSWindow`'s layout.
fn swappable(window_class: &AnyClass, panel_class: &AnyClass) -> bool {
    let ns_window = NSWindow::class();
    window_class
        .superclass()
        .is_some_and(|superclass| std::ptr::eq(superclass, ns_window))
        && panel_class.instance_size() == ns_window.instance_size()
}

fn panel_style(mask: NSWindowStyleMask) -> NSWindowStyleMask {
    mask | NSWindowStyleMask::NonactivatingPanel
}

/// Turns the panel's window, built hidden, into a non-activating panel. False (and nothing changed) when the
/// swap would not be sound; the caller then shows it the activating way.
pub(super) fn make_panel(ns_window: *mut c_void) -> bool {
    if MainThreadMarker::new().is_none() || ns_window.is_null() {
        return false;
    }
    // SAFETY: tauri's `ns_window` is the live NSWindow, used on the main thread (checked above).
    let window = unsafe { &*ns_window.cast::<NSWindow>() };
    let window_class = window.class();
    let panel_class = QuickPanel::class();
    let known = *WINDOW_CLASS.get_or_init(|| window_class);
    if !std::ptr::eq(known, window_class) || !swappable(window_class, panel_class) {
        eprintln!(
            "quick access: {} cannot become a panel",
            window_class.name().to_string_lossy()
        );
        return false;
    }
    // SAFETY: same memory layout up to tao's ivars (`swappable`); `release_panel` swaps it back.
    unsafe { ffi::object_setClass(ns_window.cast(), panel_class) };
    window.setStyleMask(panel_style(window.styleMask()));
    // A panel hides when its app deactivates; the Touch ID prompt would then hide it mid-unlock.
    window.setHidesOnDeactivate(false);
    true
}

/// `make_panel` turned it into the panel: shown without `set_focus`, which would activate Lutrel.
pub(super) fn is_panel(ns_window: *mut c_void) -> bool {
    if MainThreadMarker::new().is_none() || ns_window.is_null() {
        return false;
    }
    // SAFETY: as in `make_panel`.
    let window = unsafe { &*ns_window.cast::<NSWindow>() };
    std::ptr::eq(window.class(), QuickPanel::class())
}

/// Before `destroy`: hidden first, so it is never a key window that activates, then tao's class again.
pub(super) fn release_panel(ns_window: *mut c_void) {
    if !is_panel(ns_window) {
        return;
    }
    // SAFETY: as in `make_panel`.
    let window = unsafe { &*ns_window.cast::<NSWindow>() };
    window.orderOut(None);
    if let Some(original) = WINDOW_CLASS.get() {
        // SAFETY: the class the window had before `make_panel`.
        unsafe { ffi::object_setClass(ns_window.cast(), *original) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    define_class!(
        /// tao's window: a direct NSWindow subclass with ivars of its own.
        #[unsafe(super(NSWindow, NSResponder, NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "LutrelTestTaoWindow"]
        #[ivars = (bool, bool)]
        struct FakeTaoWindow;
    );

    define_class!(
        #[unsafe(super(NSPanel, NSWindow, NSResponder, NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "LutrelTestWidePanel"]
        #[ivars = [usize; 4]]
        struct WidePanel;
    );

    #[test]
    fn a_tao_window_can_become_the_panel() {
        let panel = QuickPanel::class();
        assert!(panel
            .superclass()
            .is_some_and(|superclass| std::ptr::eq(superclass, NSPanel::class())));
        assert!(swappable(FakeTaoWindow::class(), panel));
    }

    #[test]
    fn a_swap_that_would_overlap_the_windows_ivars_is_refused() {
        assert!(!swappable(FakeTaoWindow::class(), WidePanel::class()));
        assert!(!swappable(QuickPanel::class(), QuickPanel::class()));
        assert!(!swappable(NSObject::class(), QuickPanel::class()));
    }

    #[test]
    fn the_panel_style_adds_only_non_activating() {
        assert_eq!(
            panel_style(NSWindowStyleMask::Borderless),
            NSWindowStyleMask::NonactivatingPanel
        );
        assert_eq!(
            panel_style(NSWindowStyleMask::Resizable),
            NSWindowStyleMask::Resizable | NSWindowStyleMask::NonactivatingPanel
        );
    }
}
