//! The Mac's computer name (System Settings, General, About, Name): the page names this device after it in the
//! account's session list, so two Macs differ (apps/desktop/CLAUDE.md, Device name).

#[cfg(target_os = "macos")]
fn computer_name() -> Option<String> {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    use std::ffi::c_void;

    #[link(name = "SystemConfiguration", kind = "framework")]
    extern "C" {
        fn SCDynamicStoreCopyComputerName(store: *const c_void, encoding: *mut u32) -> CFStringRef;
    }
    // SAFETY: a null store asks the default one; a null encoding is allowed. The result follows the create rule.
    let name = unsafe { SCDynamicStoreCopyComputerName(std::ptr::null(), std::ptr::null_mut()) };
    if name.is_null() {
        return None;
    }
    // SAFETY: non-null and owned by us (create rule).
    let name = unsafe { CFString::wrap_under_create_rule(name) }.to_string();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(not(target_os = "macos"))]
fn computer_name() -> Option<String> {
    None
}

/// `None` when macOS has no name: the page then says "Mac".
#[tauri::command]
pub fn device_name() -> Option<String> {
    computer_name()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn reads_the_computer_name() {
        let name = computer_name().expect("every Mac has a computer name");
        assert_eq!(name, name.trim());
        assert!(!name.is_empty());
    }
}
