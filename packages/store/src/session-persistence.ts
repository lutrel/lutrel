import type { LoginBundle } from "./session-persistence.types";

export type { LoginBundle };

/** Secure storage a web build can be handed for the login bundle, one JSON text per profile. */
export type LoginBundleStorage = {
  save(profileId: string, bundle: string): Promise<void>;
  load(profileId: string): Promise<string | null>;
  clear(profileId: string): Promise<void>;
};

let storage: LoginBundleStorage | null = null;
let writes: Promise<unknown> = Promise.resolve();

/** Saves and clears run in call order, so a clear is never overtaken by a save started before it. */
function inOrder(write: (storage: LoginBundleStorage) => Promise<void>): Promise<void> {
  const target = storage;
  if (!target) return Promise.resolve();
  const next = writes.then(() => write(target));
  writes = next.catch(() => undefined);
  return next;
}

/**
 * Web default: no persistent login. Browser storage (localStorage, IndexedDB) would expose the
 * account key and `authKey` to XSS and to anyone reading the profile folder, so the session stays in
 * memory. Only the desktop app hands over its OS keychain (`apps/web/src/lib/desktop-shell.ts`).
 * Metro resolves `./session-persistence.native` on iOS/Android.
 */
export function setLoginBundleStorage(next: LoginBundleStorage | null) {
  storage = next;
}

export function isPersistentLoginAvailable(): boolean {
  return storage !== null;
}

export async function persistLoginBundle(profileId: string, bundle: LoginBundle): Promise<void> {
  const raw = JSON.stringify(bundle);
  await inOrder((s) => s.save(profileId, raw));
}

/** The profile's bundle, or null when none is stored, it can't be read, or it is malformed (then dropped). */
export async function loadLoginBundle(profileId: string): Promise<LoginBundle | null> {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = await storage.load(profileId);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const bundle = parseBundle(raw);
  if (!bundle) await clearLoginBundle(profileId).catch(() => undefined);
  return bundle;
}

function parseBundle(raw: string): LoginBundle | null {
  try {
    const bundle = JSON.parse(raw) as Partial<LoginBundle> | null;
    return typeof bundle?.accountKeyB64 === "string" ? (bundle as LoginBundle) : null;
  } catch {
    return null;
  }
}

export async function hasLoginBundle(profileId: string): Promise<boolean> {
  return (await loadLoginBundle(profileId)) !== null;
}

export async function clearLoginBundle(profileId: string): Promise<void> {
  await inOrder((s) => s.clear(profileId));
}
