import type { PreferencesStore } from "@repo/client";
import { logError } from "@repo/util";

/**
 * The extension's device preferences (generator defaults & co.), in its own origin's localStorage:
 * shared by the popup and the vault host, never by the web app.
 */
export const preferences: PreferencesStore = {
  get: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      logError("Saving a preference failed", e);
    }
  },
  remove: (key) => {
    try {
      localStorage.removeItem(key);
    } catch (e) {
      logError("Removing a preference failed", e);
    }
  },
};
