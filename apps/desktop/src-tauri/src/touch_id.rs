//! The macOS side of `biometric_keychain`: data protection keychain items with
//! `kSecAccessControlBiometryCurrentSet`, and LocalAuthentication for whether Touch ID can be used.

use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use core_foundation::base::{CFType, TCFType};
use core_foundation::string::{CFString, CFStringRef};
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2_foundation::NSString;
use security_framework::access_control::{ProtectionMode, SecAccessControl};
use security_framework::passwords::{
    delete_generic_password_options, generic_password, set_generic_password_options,
    AccessControlOptions, PasswordOptions,
};

use crate::biometric_keychain::{Stored, TouchIdStore};

const SERVICE: &str = "com.lutrel.pass.desktop.touch-id";
/// macOS shows it as "Lutrel is trying to <PROMPT>."
const PROMPT: &str = "unlock your vault";
const LABEL: &str = "Lutrel Touch ID unlock";
// OSStatus codes (SecBase.h).
pub(crate) const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
/// Never a profile id: those are UUIDs (`check_profile_id`).
const PROBE_ACCOUNT: &str = "probe";
/// `LAPolicyDeviceOwnerAuthenticationWithBiometrics`: Touch ID only, no password fallback.
const LA_POLICY_BIOMETRICS: isize = 1;
/// "Lutrel is trying to <PAIR_PROMPT>."
const PAIR_PROMPT: &str = "pair a browser extension";

#[link(name = "LocalAuthentication", kind = "framework")]
extern "C" {}

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecUseOperationPrompt: CFStringRef;
}

pub struct TouchId;

/// An item in the data protection keychain.
pub(crate) fn protected_item(service: &str, account: &str) -> PasswordOptions {
    let mut options = PasswordOptions::new_generic_password(service, account);
    options.use_protected_keychain();
    options
}

fn item(profile_id: &str) -> PasswordOptions {
    protected_item(SERVICE, profile_id)
}

fn with_query(mut options: PasswordOptions, key: CFStringRef, value: CFType) -> PasswordOptions {
    // `PasswordOptions` has no setter for the prompt or the UI keys; the field is the only way in.
    #[allow(deprecated)]
    options
        .query
        .push((unsafe { CFString::wrap_under_get_rule(key) }, value));
    options
}

fn la_context() -> Option<Retained<AnyObject>> {
    let class = AnyClass::get(c"LAContext")?;
    unsafe { msg_send![class, new] }
}

fn touch_id_usable() -> bool {
    let Some(context) = la_context() else {
        return false;
    };
    unsafe {
        msg_send![&*context, canEvaluatePolicy: LA_POLICY_BIOMETRICS, error: std::ptr::null_mut::<*mut AnyObject>()]
    }
}

/// A Touch ID prompt of its own, no keychain item behind it (pairing a browser extension): true only for a
/// match within `timeout` (the pairing's time left). Blocks until then, so never on the main thread.
pub fn confirm_owner(timeout: Duration) -> bool {
    let Some(context) = la_context() else {
        return false;
    };
    let (sender, receiver) = mpsc::channel();
    let reply = RcBlock::new(move |matched: Bool, _error: *mut AnyObject| {
        let _ = sender.send(matched.as_bool());
    });
    let reason = NSString::from_str(PAIR_PROMPT);
    unsafe {
        let _: () = msg_send![&*context, evaluatePolicy: LA_POLICY_BIOMETRICS, localizedReason: &*reason, reply: &*reply];
    }
    // `context` lives until the answer: releasing it would cancel the prompt.
    receiver.recv_timeout(timeout).unwrap_or(false)
}

/// Only an app signed with an application identifier its provisioning profile allows may use the data
/// protection keychain (apps/desktop/CLAUDE.md, Touch ID). A write, since an unsigned build's read of a missing
/// item can fail with codes other than a missing entitlement; the item has no access control, so no prompt.
pub(crate) fn keychain_allowed(service: &str) -> bool {
    let probe = || protected_item(service, PROBE_ACCOUNT);
    set_generic_password_options(b"probe", probe()).is_ok()
        && delete_generic_password_options(probe()).is_ok()
}

impl TouchIdStore for TouchId {
    fn available(&self) -> bool {
        touch_id_usable() && keychain_allowed(SERVICE)
    }

    fn write(&self, profile_id: &str, secret: &[u8]) -> Result<(), String> {
        let access = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleWhenPasscodeSetThisDeviceOnly),
            AccessControlOptions::BIOMETRY_CURRENT_SET.bits(),
        )
        .map_err(|e| e.to_string())?;
        let mut options = item(profile_id);
        options.set_access_control(access);
        options.set_label(LABEL);
        set_generic_password_options(secret, options).map_err(|e| e.to_string())
    }

    fn read(&self, profile_id: &str) -> Result<Stored, String> {
        let prompt = CFString::new(PROMPT).into_CFType();
        let options = with_query(item(profile_id), unsafe { kSecUseOperationPrompt }, prompt);
        match generic_password(options) {
            Ok(secret) => Ok(Stored::Secret(secret)),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(Stored::Gone),
            Err(e) => Err(e.to_string()),
        }
    }

    fn delete(&self, profile_id: &str) -> Result<(), String> {
        match delete_generic_password_options(item(profile_id)) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}
