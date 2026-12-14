//! Quick access (PB-120): a global shortcut shows the main window as a small search panel over any app.
//! Flow: apps/desktop/CLAUDE.md, Quick access.

use std::sync::Mutex;
use tauri::{
    LogicalSize, PhysicalPosition, PhysicalSize, Position, Runtime, Size, Url, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState};

/** `QUICK_ACCESS_OPEN_EVENT` and its two siblings in apps/web/src/lib/desktop-shell.ts (the config test pins them). */
pub(crate) const OPEN_EVENT: &str = "lutrel:quick-access-open";
pub(crate) const CLOSE_EVENT: &str = "lutrel:quick-access-close";
pub(crate) const BLUR_EVENT: &str = "lutrel:quick-access-blur";

/// Within the window's `minWidth` / `minHeight` in tauri.conf.json.
const COMPACT: LogicalSize<f64> = LogicalSize {
    width: 640.0,
    height: 520.0,
};

/// Cmd+Shift+L, fixed until there is a setting for it.
pub(crate) fn shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyL)
}

/// The plugin reports both the press and the release.
pub(crate) fn toggles(pressed: &Shortcut, state: ShortcutState) -> bool {
    state == ShortcutState::Pressed && *pressed == shortcut()
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Frame {
    pub position: PhysicalPosition<i32>,
    pub size: PhysicalSize<u32>,
}

/// The window as it was before the panel opened, to put it back.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Before {
    pub visible: bool,
    pub minimized: bool,
    pub focused: bool,
    pub frame: Option<Frame>,
}

impl Before {
    fn on_screen(&self) -> bool {
        self.visible && !self.minimized
    }
}

/// What the panel does to the main window; a trait so the unit tests never open one.
pub(crate) trait QuickWindow {
    fn before(&self) -> Before;
    /// The panel's size, centred on the screen.
    fn compact(&self);
    fn set_on_top(&self, on_top: bool);
    fn present(&self);
    fn hide(&self);
    fn minimize(&self);
    fn set_frame(&self, frame: Frame);
    fn dispatch(&self, event: &str);
    /// Hands the focus back to the app the shortcut was pressed in, so a copied value pastes there.
    fn yield_focus(&self);
}

/// `Some` while the panel is open.
#[derive(Default)]
pub(crate) struct QuickAccess(Mutex<Option<Before>>);

impl QuickAccess {
    fn take(&self) -> Option<Before> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    pub fn is_open(&self) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    pub fn toggle(&self, window: &impl QuickWindow) {
        if self.is_open() {
            self.close(window, true);
        } else {
            self.open(window);
        }
    }

    /// A window on screen keeps its size: the panel covers the vault in place.
    fn open(&self, window: &impl QuickWindow) {
        let before = window.before();
        if !before.on_screen() {
            window.compact();
        }
        window.set_on_top(true);
        window.present();
        window.dispatch(OPEN_EVENT);
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(before);
    }

    /// Esc, an action, focus loss or the shortcut again; `yield_focus` is false when the window stays in front.
    pub fn close(&self, window: &impl QuickWindow, yield_focus: bool) {
        let Some(before) = self.take() else { return };
        window.dispatch(CLOSE_EVENT);
        restore(window, before, yield_focus);
    }

    /// A page load (every lock reloads) dropped the panel: only the window is left to put back.
    pub fn reset(&self, window: &impl QuickWindow) {
        if let Some(before) = self.take() {
            restore(window, before, false);
        }
    }

    /// The page closes the panel unless a Touch ID prompt took the focus.
    pub fn blur(&self, window: &impl QuickWindow) {
        if self.is_open() {
            window.dispatch(BLUR_EVENT);
        }
    }
}

fn restore(window: &impl QuickWindow, before: Before, yield_focus: bool) {
    window.set_on_top(false);
    if !before.visible {
        window.hide();
    } else if before.minimized {
        window.minimize();
    }
    if !before.on_screen() {
        if let Some(frame) = before.frame {
            window.set_frame(frame);
        }
    }
    if yield_focus && !before.focused {
        window.yield_focus();
    }
}

impl<R: Runtime> QuickWindow for WebviewWindow<R> {
    fn before(&self) -> Before {
        Before {
            visible: self.is_visible().unwrap_or(false),
            minimized: self.is_minimized().unwrap_or(false),
            focused: self.is_focused().unwrap_or(false),
            frame: self
                .outer_position()
                .ok()
                .zip(self.inner_size().ok())
                .map(|(position, size)| Frame { position, size }),
        }
    }

    fn compact(&self) {
        let _ = self.set_size(Size::Logical(COMPACT));
        let _ = self.center();
    }

    fn set_on_top(&self, on_top: bool) {
        let _ = self.set_always_on_top(on_top);
    }

    fn present(&self) {
        let _ = self.unminimize();
        let _ = self.show();
        let _ = self.set_focus();
    }

    fn hide(&self) {
        let _ = WebviewWindow::hide(self);
    }

    fn minimize(&self) {
        let _ = WebviewWindow::minimize(self);
    }

    fn set_frame(&self, frame: Frame) {
        let _ = self.set_size(Size::Physical(frame.size));
        let _ = self.set_position(Position::Physical(frame.position));
    }

    fn dispatch(&self, event: &str) {
        let _ = self.eval(crate::dispatch_script(event));
    }

    fn yield_focus(&self) {
        #[cfg(target_os = "macos")]
        let _ = tauri::Manager::app_handle(self).hide();
    }
}

/// Only http(s) leaves the app: the page holds whatever a record's website field says.
pub(crate) fn web_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host().is_some()).then_some(url)
}

/// Cmd+O in the panel: the record's website in the default browser.
#[tauri::command]
pub(crate) fn open_url(url: String) -> Result<(), String> {
    let url = web_url(&url).ok_or("not an http(s) URL")?;
    std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .spawn()
        .map(drop)
        .map_err(|e| format!("opening the URL failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::str::FromStr;

    const FRAME: Frame = Frame {
        position: PhysicalPosition { x: 40, y: 60 },
        size: PhysicalSize {
            width: 2400,
            height: 1600,
        },
    };

    struct FakeWindow {
        before: Before,
        calls: RefCell<Vec<String>>,
    }

    impl FakeWindow {
        fn new(visible: bool, minimized: bool, focused: bool) -> Self {
            Self {
                before: Before {
                    visible,
                    minimized,
                    focused,
                    frame: Some(FRAME),
                },
                calls: RefCell::default(),
            }
        }

        fn calls(&self) -> Vec<String> {
            self.calls.take()
        }

        fn log(&self, call: impl Into<String>) {
            self.calls.borrow_mut().push(call.into());
        }
    }

    impl QuickWindow for FakeWindow {
        fn before(&self) -> Before {
            self.before
        }
        fn compact(&self) {
            self.log("compact");
        }
        fn set_on_top(&self, on_top: bool) {
            self.log(format!("on_top {on_top}"));
        }
        fn present(&self) {
            self.log("present");
        }
        fn hide(&self) {
            self.log("hide");
        }
        fn minimize(&self) {
            self.log("minimize");
        }
        fn set_frame(&self, frame: Frame) {
            assert_eq!(frame, FRAME);
            self.log("set_frame");
        }
        fn dispatch(&self, event: &str) {
            self.log(event);
        }
        fn yield_focus(&self) {
            self.log("yield_focus");
        }
    }

    #[test]
    fn the_shortcut_is_cmd_shift_l() {
        let parsed = Shortcut::from_str("super+shift+KeyL").unwrap();
        assert_eq!(shortcut(), parsed);
        assert!(shortcut().matches(Modifiers::SUPER | Modifiers::SHIFT, Code::KeyL));
        assert!(!shortcut().matches(Modifiers::SUPER, Code::KeyL));
    }

    #[test]
    fn only_a_press_of_the_shortcut_toggles() {
        assert!(toggles(&shortcut(), ShortcutState::Pressed));
        assert!(!toggles(&shortcut(), ShortcutState::Released));
        let other = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyK);
        assert!(!toggles(&other, ShortcutState::Pressed));
    }

    #[test]
    fn a_hidden_window_opens_small_on_top_and_hides_again() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(false, false, false);

        quick.toggle(&window);
        assert!(quick.is_open());
        assert_eq!(
            window.calls(),
            ["compact", "on_top true", "present", OPEN_EVENT]
        );

        quick.toggle(&window);
        assert!(!quick.is_open());
        assert_eq!(
            window.calls(),
            [
                CLOSE_EVENT,
                "on_top false",
                "hide",
                "set_frame",
                "yield_focus"
            ]
        );
    }

    #[test]
    fn a_window_on_screen_keeps_its_frame_and_the_focus_when_it_had_it() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(true, false, true);

        quick.toggle(&window);
        assert_eq!(window.calls(), ["on_top true", "present", OPEN_EVENT]);

        quick.close(&window, true);
        assert_eq!(window.calls(), [CLOSE_EVENT, "on_top false"]);
    }

    #[test]
    fn a_window_behind_another_app_gives_the_focus_back() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(true, false, false);

        quick.toggle(&window);
        window.calls();
        quick.close(&window, true);
        assert_eq!(window.calls(), [CLOSE_EVENT, "on_top false", "yield_focus"]);
    }

    #[test]
    fn a_minimized_window_goes_back_to_the_dock() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(true, true, false);

        quick.toggle(&window);
        assert_eq!(
            window.calls(),
            ["compact", "on_top true", "present", OPEN_EVENT]
        );
        quick.close(&window, false);
        assert_eq!(
            window.calls(),
            [CLOSE_EVENT, "on_top false", "minimize", "set_frame"]
        );
    }

    #[test]
    fn focus_loss_asks_the_page_only_while_open() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(false, false, false);

        quick.blur(&window);
        assert!(window.calls().is_empty());

        quick.toggle(&window);
        window.calls();
        quick.blur(&window);
        assert_eq!(window.calls(), [BLUR_EVENT]);
        assert!(quick.is_open());
    }

    #[test]
    fn closing_twice_or_when_closed_does_nothing() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(false, false, false);

        quick.close(&window, true);
        quick.reset(&window);
        assert!(window.calls().is_empty());

        quick.toggle(&window);
        quick.close(&window, true);
        window.calls();
        quick.close(&window, true);
        assert!(window.calls().is_empty());
    }

    #[test]
    fn a_page_load_puts_the_window_back_without_an_event() {
        let quick = QuickAccess::default();
        let window = FakeWindow::new(false, false, false);

        quick.toggle(&window);
        window.calls();
        quick.reset(&window);
        assert!(!quick.is_open());
        assert_eq!(window.calls(), ["on_top false", "hide", "set_frame"]);
    }

    #[test]
    fn only_http_urls_open() {
        assert_eq!(
            web_url(" https://github.com/login ").map(String::from),
            Some("https://github.com/login".to_string())
        );
        assert!(web_url("http://localhost:3000").is_some());
        for refused in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ssh://host",
            "-a Terminal",
            "github.com",
            "https://",
            "",
        ] {
            assert!(web_url(refused).is_none(), "{refused}");
        }
    }
}
