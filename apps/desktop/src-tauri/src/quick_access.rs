//! Quick access (PB-120, PB-183, PB-184, PB-185): a global shortcut opens a separate, transparent, non-activating panel
//! over any app; the main window is never touched. Flow: apps/desktop/CLAUDE.md, Quick access.

#[cfg(target_os = "macos")]
mod panel;

use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, Runtime, Url, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState};

/// The panel's window in tauri.conf.json (`create: false`) and its capability (capabilities/quick-access.json).
pub(crate) const WINDOW: &str = "quick-access";

/** `QUICK_ACCESS_BLUR_EVENT` in apps/web/src/lib/desktop-shell.ts (the config test pins it). */
pub(crate) const BLUR_EVENT: &str = "lutrel:quick-access-blur";

/// How long a page that never says it is ready (`quick_access_ready`) stays hidden before it shows as it is.
const READY_TIMEOUT: Duration = Duration::from_millis(1000);

/// Cmd+Shift+L, fixed until there is a setting for it.
pub(crate) fn shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyL)
}

/// The plugin reports both the press and the release.
pub(crate) fn toggles(pressed: &Shortcut, state: ShortcutState) -> bool {
    state == ShortcutState::Pressed && *pressed == shortcut()
}

/// Spotlight's place: centred across the screen, a fifth of the way down.
pub(crate) fn panel_position(
    screen: PhysicalPosition<i32>,
    screen_size: PhysicalSize<u32>,
    panel: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    let free = |screen: u32, panel: u32| i32::try_from(screen.saturating_sub(panel)).unwrap_or(0);
    PhysicalPosition {
        x: screen.x + free(screen_size.width, panel.width) / 2,
        y: screen.y + free(screen_size.height, panel.height) / 5,
    }
}

/// What the panel needs from the app; a trait so the unit tests never open a window.
pub(crate) trait QuickShell {
    /// The process id of the app in front when the shortcut was pressed.
    fn front_app(&self) -> Option<i32>;
    fn own_pid(&self) -> i32;
    /// Lutrel is the active app: opened from Lutrel, or something activated it meanwhile (the panel itself never
    /// does, it is non-activating).
    fn is_active(&self) -> bool;
    /// Creates the panel's window, hidden: a fresh page every time.
    fn open_panel(&self) -> Result<(), String>;
    /// Shows the panel and gives it the keyboard without activating Lutrel.
    fn show_panel(&self) -> Result<(), String>;
    /// Calls `QuickAccess::reveal(id)` after `READY_TIMEOUT`.
    fn reveal_later(&self, id: u64);
    /// Destroys the panel's window: the page holding its keys goes with it. True when there was one, whose
    /// Destroyed event (`QuickAccess::closed`) follows.
    fn close_panel(&self) -> bool;
    fn dispatch_blur(&self);
    /// Gives the focus back to that app, so a copied value pastes there.
    fn activate(&self, pid: i32);
}

/// The panel's window; at most one exists, so a Destroyed event is always the current window's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Panel {
    Closed,
    /// Built hidden, `shown` once its page is ready (`QuickAccess::ready`). `hand_back`: the app to hand the
    /// focus back to, if it was not Lutrel. `id` tells this window's reveal timer from an older window's.
    Open {
        hand_back: Option<i32>,
        shown: bool,
        id: u64,
    },
    /// `destroy` is asynchronous: the window keeps its label until its Destroyed event. A shortcut press
    /// meanwhile opens the next panel only then (`reopen`), never the dying window.
    Closing {
        reopen: Option<Option<i32>>,
    },
}

struct State {
    panel: Panel,
    opened: u64,
}

pub(crate) struct QuickAccess(Mutex<State>);

impl Default for QuickAccess {
    fn default() -> Self {
        Self(Mutex::new(State {
            panel: Panel::Closed,
            opened: 0,
        }))
    }
}

impl QuickAccess {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(test)]
    pub fn is_open(&self) -> bool {
        matches!(self.state().panel, Panel::Open { .. })
    }

    fn hand_back(shell: &impl QuickShell) -> Option<i32> {
        let own = shell.own_pid();
        shell.front_app().filter(|pid| *pid != own)
    }

    /// Each transition is one lock section, never held across a shell call that destroys the window: its
    /// Destroyed event (`closed`) may run before `destroy` returns, on this thread or another.
    pub fn toggle(&self, shell: &impl QuickShell) {
        let hand_back = Self::hand_back(shell);
        let mut state = self.state();
        match state.panel {
            Panel::Open { .. } => {
                drop(state);
                self.close(shell, true);
            }
            Panel::Closed => {
                let id = Self::begin_open(&mut state, hand_back);
                drop(state);
                self.open(shell, id);
            }
            Panel::Closing { reopen } => {
                let reopen = match reopen {
                    None => Some(hand_back),
                    Some(_) => None,
                };
                state.panel = Panel::Closing { reopen };
            }
        }
    }

    fn begin_open(state: &mut State, hand_back: Option<i32>) -> u64 {
        state.opened += 1;
        state.panel = Panel::Open {
            hand_back,
            shown: false,
            id: state.opened,
        };
        state.opened
    }

    fn open(&self, shell: &impl QuickShell, id: u64) {
        match shell.open_panel() {
            Ok(()) => shell.reveal_later(id),
            Err(e) => {
                eprintln!("opening quick access failed: {e}");
                self.destroy(shell, self.state());
            }
        }
    }

    /// The page has rendered (the unlock, or the search with its logins): shown only now, so it appears once,
    /// fully drawn, never a blank or half-loaded window.
    pub fn ready(&self, shell: &impl QuickShell) {
        self.show(shell, None);
    }

    /// `READY_TIMEOUT` after the open of panel `id`: a page that never got ready (a crash) still shows.
    pub fn reveal(&self, shell: &impl QuickShell, id: u64) {
        self.show(shell, Some(id));
    }

    fn show(&self, shell: &impl QuickShell, timer: Option<u64>) {
        {
            let mut state = self.state();
            let Panel::Open {
                hand_back,
                shown: false,
                id,
            } = state.panel
            else {
                return;
            };
            if timer.is_some_and(|timer| timer != id) {
                return;
            }
            state.panel = Panel::Open {
                hand_back,
                shown: true,
                id,
            };
        }
        if let Err(e) = shell.show_panel() {
            eprintln!("showing quick access failed: {e}");
            self.close(shell, false);
        }
    }

    /// `Closing` is written before the window goes, so a Destroyed event during `close_panel` finds it.
    fn destroy(&self, shell: &impl QuickShell, mut state: MutexGuard<'_, State>) {
        state.panel = Panel::Closing { reopen: None };
        drop(state);
        if !shell.close_panel() {
            // No window, so no Destroyed event follows.
            self.gone(shell, false);
        }
    }

    /// Esc, an action, focus loss, the shortcut again, a lock or the main window opening. `hand_back` is false
    /// when Lutrel stays in front; while Lutrel is not active the app in front still is (or a click took the focus
    /// elsewhere), so nothing is activated. A panel still closing does not reopen after it.
    pub fn close(&self, shell: &impl QuickShell, hand_back: bool) {
        let mut state = self.state();
        let previous = match state.panel {
            Panel::Open {
                hand_back: previous,
                ..
            } => previous,
            Panel::Closing { .. } => {
                state.panel = Panel::Closing { reopen: None };
                return;
            }
            Panel::Closed => return,
        };
        let active = shell.is_active();
        self.destroy(shell, state);
        if let (true, true, Some(pid)) = (hand_back, active, previous) {
            shell.activate(pid);
        }
    }

    /// The window's Destroyed event (after `close`, or macOS closed it): a shortcut press while it was closing
    /// opens the next panel now.
    pub fn closed(&self, shell: &impl QuickShell) {
        self.gone(shell, true);
    }

    /// `destroyed`: the window's own event, which also ends an open panel; else only a closing one ends.
    fn gone(&self, shell: &impl QuickShell, destroyed: bool) {
        let mut state = self.state();
        let reopen = match state.panel {
            Panel::Closing { reopen } => reopen,
            Panel::Open { .. } if destroyed => None,
            _ => return,
        };
        state.panel = Panel::Closed;
        if let Some(hand_back) = reopen {
            let id = Self::begin_open(&mut state, hand_back);
            drop(state);
            self.open(shell, id);
        }
    }

    /// The page closes the panel unless a Touch ID prompt took the focus. A hidden panel's focus events come
    /// from its creation, not from the user.
    pub fn blur(&self, shell: &impl QuickShell) {
        if matches!(self.state().panel, Panel::Open { shown: true, .. }) {
            shell.dispatch_blur();
        }
    }
}

pub(crate) struct AppShell<'a, R: Runtime>(pub &'a AppHandle<R>);

impl<R: Runtime> AppShell<'_, R> {
    fn build(&self) -> Result<tauri::WebviewWindow<R>, String> {
        let app = self.0;
        let config = app
            .config()
            .app
            .windows
            .iter()
            .find(|window| window.label == WINDOW)
            .ok_or("no quick access window in tauri.conf.json")?;
        let window = WebviewWindowBuilder::from_config(app, config)
            .and_then(|builder| builder.build())
            .map_err(|e| e.to_string())?;
        // The screen the pointer is on, as Spotlight does.
        let monitor = app
            .cursor_position()
            .ok()
            .and_then(|at| app.monitor_from_point(at.x, at.y).ok().flatten())
            .or_else(|| app.primary_monitor().ok().flatten());
        if let (Some(monitor), Ok(size)) = (monitor, window.outer_size()) {
            let at = panel_position(*monitor.position(), *monitor.size(), size);
            let _ = window.set_position(at);
        }
        Ok(window)
    }
}

impl<R: Runtime> QuickShell for AppShell<'_, R> {
    fn front_app(&self) -> Option<i32> {
        #[cfg(target_os = "macos")]
        return objc2_app_kit::NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map(|app| app.processIdentifier());
        #[cfg(not(target_os = "macos"))]
        None
    }

    fn own_pid(&self) -> i32 {
        i32::try_from(std::process::id()).unwrap_or(-1)
    }

    fn is_active(&self) -> bool {
        #[cfg(target_os = "macos")]
        return objc2_app_kit::NSRunningApplication::currentApplication().isActive();
        #[cfg(not(target_os = "macos"))]
        false
    }

    fn open_panel(&self) -> Result<(), String> {
        if self.0.get_webview_window(WINDOW).is_some() {
            return Err("the last panel is still closing".into());
        }
        let window = self.build()?;
        #[cfg(target_os = "macos")]
        panel::make_panel(window.ns_window().map_err(|e| e.to_string())?);
        #[cfg(not(target_os = "macos"))]
        drop(window);
        Ok(())
    }

    fn show_panel(&self) -> Result<(), String> {
        let window = self
            .0
            .get_webview_window(WINDOW)
            .ok_or("the panel is gone")?;
        #[cfg(target_os = "macos")]
        let non_activating = window.ns_window().is_ok_and(panel::is_panel);
        #[cfg(not(target_os = "macos"))]
        let non_activating = false;
        window.show().map_err(|e| e.to_string())?;
        // `set_focus` activates Lutrel, and macOS then shows and raises the main window too.
        if non_activating {
            #[cfg(target_os = "macos")]
            return window
                .with_webview(|webview| panel::focus_webview(webview.ns_window(), webview.inner()))
                .map_err(|e| e.to_string());
        }
        window.set_focus().map_err(|e| e.to_string())
    }

    fn reveal_later(&self, id: u64) {
        let app = self.0.clone();
        std::thread::spawn(move || {
            std::thread::sleep(READY_TIMEOUT);
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                handle.state::<QuickAccess>().reveal(&AppShell(&handle), id);
            });
        });
    }

    fn close_panel(&self) -> bool {
        let Some(window) = self.0.get_webview_window(WINDOW) else {
            return false;
        };
        #[cfg(target_os = "macos")]
        if let Ok(ns_window) = window.ns_window() {
            panel::release_panel(ns_window);
        }
        match window.destroy() {
            Ok(()) => true,
            Err(e) => {
                eprintln!("closing quick access failed: {e}");
                false
            }
        }
    }

    fn dispatch_blur(&self) {
        if let Some(window) = self.0.get_webview_window(WINDOW) {
            let _ = window.eval(crate::dispatch_script(BLUR_EVENT));
        }
    }

    fn activate(&self, pid: i32) {
        #[cfg(target_os = "macos")]
        if let Some(app) =
            objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        {
            app.activateWithOptions(objc2_app_kit::NSApplicationActivationOptions::empty());
        }
        #[cfg(not(target_os = "macos"))]
        let _ = pid;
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
    use std::cell::{Cell, RefCell};
    use std::str::FromStr;

    const OWN: i32 = 100;
    const SAFARI: i32 = 200;

    struct FakeShell {
        front: Option<i32>,
        active: Cell<bool>,
        fails: bool,
        show_fails: bool,
        window: Cell<bool>,
        calls: RefCell<Vec<String>>,
    }

    impl FakeShell {
        fn new(front: Option<i32>) -> Self {
            Self {
                front,
                active: Cell::new(true),
                fails: false,
                show_fails: false,
                window: Cell::new(false),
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

    impl QuickShell for FakeShell {
        fn front_app(&self) -> Option<i32> {
            self.front
        }
        fn own_pid(&self) -> i32 {
            OWN
        }
        fn is_active(&self) -> bool {
            self.active.get()
        }
        fn open_panel(&self) -> Result<(), String> {
            self.log("open_panel");
            if self.fails {
                return Err("no window".into());
            }
            self.window.set(true);
            Ok(())
        }
        fn show_panel(&self) -> Result<(), String> {
            self.log("show_panel");
            if self.show_fails {
                return Err("no window".into());
            }
            Ok(())
        }
        fn reveal_later(&self, id: u64) {
            self.log(format!("reveal_later {id}"));
        }
        fn close_panel(&self) -> bool {
            self.log("close_panel");
            self.window.take()
        }
        fn dispatch_blur(&self) {
            self.log(BLUR_EVENT);
        }
        fn activate(&self, pid: i32) {
            self.log(format!("activate {pid}"));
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
    fn the_shortcut_opens_the_panel_and_closes_it_back_to_the_app_it_came_from() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));

        quick.toggle(&shell);
        assert!(quick.is_open());
        assert_eq!(shell.calls(), ["open_panel", "reveal_later 1"]);

        quick.toggle(&shell);
        assert!(!quick.is_open());
        assert_eq!(shell.calls(), ["close_panel", "activate 200"]);
    }

    #[test]
    fn opened_from_lutrel_it_hands_nothing_back() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(OWN));
        quick.toggle(&shell);
        shell.calls();
        quick.close(&shell, true);
        assert_eq!(shell.calls(), ["close_panel"]);
    }

    #[test]
    fn a_click_in_another_app_keeps_the_focus_there() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));
        quick.toggle(&shell);
        shell.calls();
        shell.active.set(false);
        quick.close(&shell, true);
        assert_eq!(shell.calls(), ["close_panel"]);
    }

    #[test]
    fn a_lock_or_the_main_window_closes_it_without_handing_back() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));
        quick.toggle(&shell);
        shell.calls();
        quick.close(&shell, false);
        assert_eq!(shell.calls(), ["close_panel"]);
    }

    #[test]
    fn a_panel_that_fails_to_open_leaves_nothing_open() {
        let quick = QuickAccess::default();
        let shell = FakeShell {
            fails: true,
            ..FakeShell::new(Some(SAFARI))
        };
        quick.toggle(&shell);
        assert!(!quick.is_open());
        assert_eq!(shell.calls(), ["open_panel", "close_panel"]);
    }

    #[test]
    fn the_panel_shows_once_its_page_is_ready_and_only_once() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));
        quick.toggle(&shell);
        assert!(
            !shell.calls().contains(&"show_panel".to_string()),
            "built hidden"
        );

        quick.ready(&shell);
        assert_eq!(shell.calls(), ["show_panel"]);
        quick.ready(&shell);
        quick.reveal(&shell, 1);
        assert!(shell.calls().is_empty());
        assert!(quick.is_open());
    }

    #[test]
    fn a_page_that_never_gets_ready_shows_after_the_timeout() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));
        quick.toggle(&shell);
        shell.calls();
        quick.reveal(&shell, 1);
        assert_eq!(shell.calls(), ["show_panel"]);
        quick.ready(&shell);
        assert!(shell.calls().is_empty());
    }

    #[test]
    fn an_older_panels_timer_never_shows_the_next_one() {
        let shell = FakeShell::new(Some(SAFARI));
        let quick = closing(&shell);
        quick.reveal(&shell, 1);
        quick.toggle(&shell);
        quick.closed(&shell);
        shell.calls();

        quick.reveal(&shell, 1);
        assert!(shell.calls().is_empty());
        quick.reveal(&shell, 2);
        assert_eq!(shell.calls(), ["show_panel"]);
    }

    #[test]
    fn ready_while_closing_or_closed_shows_nothing() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));
        quick.ready(&shell);
        assert!(shell.calls().is_empty());

        let quick = closing(&shell);
        quick.ready(&shell);
        quick.reveal(&shell, 1);
        assert!(shell.calls().is_empty());
    }

    #[test]
    fn a_panel_that_fails_to_show_is_closed() {
        let quick = QuickAccess::default();
        let shell = FakeShell {
            show_fails: true,
            ..FakeShell::new(Some(SAFARI))
        };
        quick.toggle(&shell);
        shell.calls();
        quick.ready(&shell);
        assert_eq!(shell.calls(), ["show_panel", "close_panel"]);
        assert!(!quick.is_open());
    }

    #[test]
    fn focus_loss_asks_the_page_only_while_open() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(None);

        quick.blur(&shell);
        assert!(shell.calls().is_empty());

        quick.toggle(&shell);
        shell.calls();
        quick.blur(&shell);
        assert!(
            shell.calls().is_empty(),
            "the hidden panel's creation, not the user"
        );

        quick.ready(&shell);
        shell.calls();
        quick.blur(&shell);
        assert_eq!(shell.calls(), [BLUR_EVENT]);
        assert!(quick.is_open());
    }

    #[test]
    fn closing_twice_or_when_closed_does_nothing() {
        let quick = QuickAccess::default();
        let shell = FakeShell::new(Some(SAFARI));

        quick.close(&shell, true);
        assert!(shell.calls().is_empty());

        quick.toggle(&shell);
        quick.closed(&shell);
        shell.calls();
        quick.close(&shell, true);
        assert!(shell.calls().is_empty());
        assert!(!quick.is_open());
    }

    /// Open, then closed by the shortcut: the window is going, its Destroyed event still to come.
    fn closing(shell: &FakeShell) -> QuickAccess {
        let quick = QuickAccess::default();
        quick.toggle(shell);
        quick.toggle(shell);
        shell.calls();
        quick
    }

    #[test]
    fn a_press_while_the_last_window_closes_opens_the_next_once_it_is_gone() {
        let shell = FakeShell::new(Some(SAFARI));
        let quick = closing(&shell);

        quick.toggle(&shell);
        assert!(shell.calls().is_empty(), "never the dying window");
        assert!(!quick.is_open());

        quick.closed(&shell);
        assert_eq!(shell.calls(), ["open_panel", "reveal_later 2"]);
        assert!(quick.is_open());
        quick.close(&shell, true);
        assert_eq!(shell.calls(), ["close_panel", "activate 200"]);
    }

    #[test]
    fn the_old_windows_destroyed_event_alone_leaves_it_closed() {
        let shell = FakeShell::new(Some(SAFARI));
        let quick = closing(&shell);
        quick.closed(&shell);
        assert!(shell.calls().is_empty());
        assert!(!quick.is_open());
        quick.toggle(&shell);
        assert_eq!(shell.calls(), ["open_panel", "reveal_later 2"]);
    }

    #[test]
    fn a_second_press_or_a_lock_while_closing_cancels_the_reopen() {
        let shell = FakeShell::new(Some(SAFARI));
        let quick = closing(&shell);
        quick.toggle(&shell);
        quick.toggle(&shell);
        quick.closed(&shell);
        assert!(shell.calls().is_empty());

        let quick = closing(&shell);
        quick.toggle(&shell);
        quick.close(&shell, false);
        quick.closed(&shell);
        assert!(shell.calls().is_empty());
        assert!(!quick.is_open());
    }

    /// Fires the window's Destroyed event (`closed`) during one shell call, as another thread or a synchronous
    /// destroy would.
    struct DestroyedDuring<'a> {
        shell: &'a FakeShell,
        quick: &'a QuickAccess,
        during: &'static str,
    }

    impl DestroyedDuring<'_> {
        fn fire(&self, call: &str) {
            if call == self.during {
                self.quick.closed(self.shell);
            }
        }
    }

    impl QuickShell for DestroyedDuring<'_> {
        fn front_app(&self) -> Option<i32> {
            let front = self.shell.front_app();
            self.fire("front_app");
            front
        }
        fn own_pid(&self) -> i32 {
            self.shell.own_pid()
        }
        fn is_active(&self) -> bool {
            self.shell.is_active()
        }
        fn open_panel(&self) -> Result<(), String> {
            self.shell.open_panel()
        }
        fn show_panel(&self) -> Result<(), String> {
            self.shell.show_panel()
        }
        fn reveal_later(&self, id: u64) {
            self.shell.reveal_later(id);
        }
        fn close_panel(&self) -> bool {
            let had = self.shell.close_panel();
            self.fire("close_panel");
            had
        }
        fn dispatch_blur(&self) {
            self.shell.dispatch_blur();
        }
        fn activate(&self, pid: i32) {
            self.shell.activate(pid);
        }
    }

    #[test]
    fn a_destroyed_event_during_the_close_never_leaves_it_closing() {
        let close: [fn(&QuickAccess, &DestroyedDuring); 3] = [
            |quick, shell| quick.toggle(shell),
            |quick, shell| quick.close(shell, true),
            |quick, shell| quick.close(shell, false),
        ];
        for close in close {
            let quick = QuickAccess::default();
            let shell = FakeShell::new(Some(SAFARI));
            quick.toggle(&shell);
            shell.calls();

            close(
                &quick,
                &DestroyedDuring {
                    shell: &shell,
                    quick: &quick,
                    during: "close_panel",
                },
            );
            shell.calls();
            quick.toggle(&shell);
            assert_eq!(shell.calls(), ["open_panel", "reveal_later 2"]);
            assert!(quick.is_open());
        }
    }

    #[test]
    fn a_press_racing_the_destroyed_event_opens_the_next_panel() {
        let shell = FakeShell::new(Some(SAFARI));
        let quick = closing(&shell);
        quick.toggle(&DestroyedDuring {
            shell: &shell,
            quick: &quick,
            during: "front_app",
        });
        assert_eq!(shell.calls(), ["open_panel", "reveal_later 2"]);
        assert!(quick.is_open());
    }

    #[test]
    fn the_panel_sits_centred_near_the_top_of_its_screen() {
        let panel = PhysicalSize {
            width: 1360,
            height: 880,
        };
        let screen = PhysicalSize {
            width: 3024,
            height: 1964,
        };
        assert_eq!(
            panel_position(PhysicalPosition { x: 0, y: 0 }, screen, panel),
            PhysicalPosition { x: 832, y: 216 }
        );
        // A second screen left of the main one.
        assert_eq!(
            panel_position(PhysicalPosition { x: -1920, y: 0 }, screen, panel),
            PhysicalPosition { x: -1088, y: 216 }
        );
        // Larger than the screen: its corner.
        assert_eq!(
            panel_position(PhysicalPosition { x: 10, y: 20 }, panel, screen),
            PhysicalPosition { x: 10, y: 20 }
        );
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
