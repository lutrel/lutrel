import { createPrfCredential, getPrfOutput, wipe } from "@repo/crypto";
import { fromBase64, toBase64 } from "@repo/util";
import { ENTRY } from "../shared/entry";
import type { PopupReply } from "../shared/protocol";
import { RELEASE_ORIGINS } from "../shared/web-verify";
import type { Send } from "./Popup";
import { checkWebApp } from "./web-check";

/** What the popout window (Firefox) prompts for. */
export type BiometricAction = { kind: "unlock"; profileId: string } | { kind: "enroll" };

/** The web app's host as rpId, plus the host permissions to ask for. Null without a web app. */
export function relyingParty(): { rpId: string; origin: string; origins: string[] } | null {
  const origin = import.meta.env.VITE_WEB_ORIGIN;
  if (!origin) return null;
  return {
    rpId: new URL(origin).hostname,
    origin,
    origins: [origin, ...RELEASE_ORIGINS].map((o) => `${o}/*`),
  };
}

/** Firefox closes the popup when the prompt opens (bug 2026687): there it runs in a window of its own. */
export function promptsInWindow(): boolean {
  return import.meta.env.VITE_BROWSER === "firefox";
}

const HASH = "#biometric:";

export function biometricActionOf(hash: string): BiometricAction | null {
  if (!hash.startsWith(HASH)) return null;
  const [kind, profileId] = hash.slice(HASH.length).split(":");
  if (kind === "enroll") return { kind };
  if (kind === "unlock" && profileId) return { kind, profileId: decodeURIComponent(profileId) };
  return null;
}

function hashOf(action: BiometricAction): string {
  return action.kind === "enroll"
    ? `${HASH}enroll`
    : `${HASH}unlock:${encodeURIComponent(action.profileId)}`;
}

/** Opens the popup page as a small window for `action` and closes this popup. */
export async function openPromptWindow(action: BiometricAction): Promise<void> {
  await chrome.windows.create({
    url: chrome.runtime.getURL(ENTRY.popup) + hashOf(action),
    type: "popup",
    width: 380,
    height: 280,
  });
  window.close();
}

/** The PRF output as the message carries it; the browser's buffer is wiped (strings can't be). */
function takeBase64(prfOutput: ArrayBuffer): string {
  const bytes = new Uint8Array(prfOutput);
  try {
    return toBase64(bytes);
  } finally {
    wipe(bytes);
  }
}

/** Asks for the permissions first, from the click (Firefox grants none at install in MV3). Throws without them or on a release mismatch. */
async function requireRelyingParty() {
  const party = relyingParty();
  if (!party) throw new Error("This build has no biometric unlock");
  if (!(await chrome.permissions.request({ origins: party.origins })))
    throw new Error("The host permissions were refused");
  // After the permission, which needs the click's user activation; an unreachable check doesn't block.
  if ((await checkWebApp())?.status === "mismatch")
    throw new Error("The web app does not match its release");
  return party;
}

/**
 * The prompt in this page (never the offscreen document or the event page: no focus there); the
 * host unwraps the account key with the PRF output and, when it started a device login, finishes
 * it with the signed assertion (`secondFactorCode` for an account with two-factor). Call it from
 * the click.
 */
export async function unlockWithBiometric(
  send: Send,
  profileId: string,
  secondFactorCode?: string,
): Promise<PopupReply | undefined> {
  const { rpId } = await requireRelyingParty();
  const prompt = (await send({ type: "biometricPrompt", profileId }))?.biometricPrompt;
  if (!prompt) throw new Error("No biometric enrollment for this profile");
  const { credentialId, prfSalt, challenge } = prompt;
  const { prfOutput, assertion } = await getPrfOutput(
    { credentialId, prfSalt },
    { rpId, ...(challenge && { challenge: fromBase64(challenge) }) },
  );
  return await send({
    type: "biometricUnlock",
    profileId,
    prfOutput: takeBase64(prfOutput),
    ...(assertion && { assertion }),
    ...(secondFactorCode && { secondFactorCode }),
  });
}

/**
 * A new credential for the open vault; the host wraps its account key with the PRF output and
 * registers the public key for the device login (linked profiles).
 */
export async function enrollWithBiometric(
  send: Send,
  userName: string,
): Promise<PopupReply | undefined> {
  const { rpId } = await requireRelyingParty();
  const { credentialId, prfSalt, prfOutput, devicePublicKey } = await createPrfCredential({
    rpName: "Lutrel",
    userName,
    rpId,
  });
  return await send({
    type: "enrollBiometric",
    credentialId,
    prfSalt,
    prfOutput: takeBase64(prfOutput),
    ...devicePublicKey,
  });
}
