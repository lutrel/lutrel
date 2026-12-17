import {
  nativePairingCode,
  nativePairingCommitment,
  nativePublicKey,
  newNativePairingKey,
  newNativePairingNonce,
  openNativeUnlockAnswer,
  signNativePairing,
  signNativeUnlock,
  wipe,
} from "@repo/crypto";
import type { LoginBundle } from "@repo/store";
import { fromBase64, toBase64 } from "@repo/util";
import type { DesktopPairingOutcome, DesktopStatus, DesktopUnlockError } from "../shared/protocol";

/** The desktop app's native messaging host (docs/architecture/native-messaging.md). */
export const NATIVE_HOST = "com.lutrel.pass";
/** The message format the extension speaks: pairing and unlock. */
export const NATIVE_PROTOCOL = 2;
export const PING_TIMEOUT_MS = 3_000;
export const REQUEST_TIMEOUT_MS = 15_000;
/** The app keeps a pairing 2 minutes; its answer may take as long, plus the relay. */
export const PAIRING_TIMEOUT_MS = 2 * 60_000 + 15_000;

/** One `runtime.connectNative` port; the host process lives as long as it. */
export type NativePort = {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  /** Also when the host is missing: the browser closes the port at once. */
  onDisconnect(listener: () => void): void;
  disconnect(): void;
};

/** The pairing as stored: the Ed25519 secret key (base64) and the last unlock counter used. */
export type StoredPairing = { secretKey: string; counter: number };

export type DesktopApi = {
  /** Throws when the browser can't (no `nativeMessaging` permission). */
  connect(): NativePort;
  /** The extension's own storage, never readable by content scripts (IndexedDB of its origin). */
  pairing: {
    get(): Promise<unknown>;
    set(pairing: StoredPairing): Promise<void>;
    remove(): Promise<void>;
  };
};

type Answer = Record<string, unknown>;

/** The app's `pair` answers that refuse a pairing for now, and what the popup tells. */
const PAIR_REFUSALS = new Map<unknown, DesktopPairingOutcome>([
  ["locked", "locked"],
  ["busy", "busy"],
]);

/** Why the app answered a `pair_request` without a challenge. */
function refusalOf(answer: Answer): DesktopPairingOutcome {
  const refusal = answer.type === "pair" ? PAIR_REFUSALS.get(answer.status) : undefined;
  return refusal ?? "unavailable";
}

class PortClosed extends Error {}

function isRecord(value: unknown): value is Answer {
  return typeof value === "object" && value !== null;
}

function isStoredPairing(value: unknown): value is StoredPairing {
  return (
    isRecord(value) &&
    typeof value.secretKey === "string" &&
    Number.isSafeInteger(value.counter) &&
    (value.counter as number) >= 0
  );
}

function isLoginBundle(value: unknown): value is LoginBundle {
  if (!isRecord(value) || typeof value.accountKeyB64 !== "string") return false;
  const { server } = value;
  return (
    server === undefined ||
    (isRecord(server) &&
      typeof server.sessionId === "string" &&
      typeof server.authKeyB64 === "string" &&
      typeof server.authSaltB64 === "string")
  );
}

/** Base64 of exactly `length` bytes, else undefined. */
function bytesOf(value: unknown, length?: number): Uint8Array | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const bytes = fromBase64(value);
    return length === undefined || bytes.length === length ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Requests on one port, matched to their answers by `id`; a closed port fails every waiting one. */
function openChannel(port: NativePort) {
  let nextId = 1;
  let closed = false;
  const waiting = new Map<
    number,
    { resolve: (answer: Answer) => void; reject: (e: Error) => void }
  >();
  function fail() {
    closed = true;
    for (const { reject } of waiting.values()) reject(new PortClosed());
    waiting.clear();
  }
  port.onMessage((message) => {
    if (!isRecord(message) || typeof message.id !== "number") return;
    const pending = waiting.get(message.id);
    waiting.delete(message.id);
    pending?.resolve(message);
  });
  port.onDisconnect(fail);
  return {
    request(message: Answer, timeoutMs: number): Promise<Answer> {
      if (closed) return Promise.reject(new PortClosed());
      const id = nextId++;
      return new Promise<Answer>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new PortClosed());
        }, timeoutMs);
        waiting.set(id, {
          resolve: (answer) => {
            clearTimeout(timer);
            resolve(answer);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        port.postMessage({ ...message, id });
      });
    },
    close() {
      fail();
      port.disconnect();
    },
  };
}

type Channel = ReturnType<typeof openChannel>;

export type DesktopUnlockResult = { bundle: LoginBundle } | { error: DesktopUnlockError };

export type Desktop = ReturnType<typeof createDesktop>;

/**
 * The extension's side of pairing with the desktop app and unlocking through it, over the app's
 * native messaging host (docs/architecture/native-messaging.md, apps/extension/CLAUDE.md). The key
 * is kept only once the app confirmed the pairing; the login bundle goes to the caller only.
 */
export function createDesktop(api: DesktopApi) {
  /** The pairing waiting for the user in the app: its port stays open until the app answers. */
  let pairing: { code: string; channel: Channel } | null = null;
  let outcome: DesktopPairingOutcome | undefined;

  function connect(): Channel | null {
    try {
      return openChannel(api.connect());
    } catch {
      return null;
    }
  }

  async function stored(): Promise<StoredPairing | null> {
    const value = await api.pairing.get().catch(() => undefined);
    return isStoredPairing(value) && bytesOf(value.secretKey, 32) ? value : null;
  }

  async function available(): Promise<boolean> {
    const channel = connect();
    if (!channel) return false;
    try {
      const answer = await channel.request({ type: "ping" }, PING_TIMEOUT_MS);
      return answer.type === "pong" && answer.protocol === NATIVE_PROTOCOL;
    } catch {
      return false;
    } finally {
      channel.close();
    }
  }

  async function status(): Promise<DesktopStatus> {
    const told = outcome;
    outcome = undefined;
    return {
      available: pairing !== null || (await available()),
      paired: (await stored()) !== null,
      ...(pairing && { code: pairing.code }),
      ...(told && { outcome: told }),
    };
  }

  /** Waits for the app's word on the pairing; keeps the key only on `ok`. */
  async function settle(
    current: { code: string; channel: Channel },
    confirmed: Promise<Answer>,
    secretKey: Uint8Array,
  ) {
    let result: DesktopPairingOutcome;
    try {
      const answer = await confirmed;
      if (answer.type === "pair" && answer.status === "ok") {
        await api.pairing.set({ secretKey: toBase64(secretKey), counter: 0 });
        result = "paired";
      } else result = answer.type === "pair" && answer.status === "refused" ? "refused" : "failed";
    } catch (e) {
      result = e instanceof PortClosed ? "timeout" : "failed";
    } finally {
      wipe(secretKey);
    }
    // Cancelled or replaced meanwhile: that ended it already.
    if (pairing !== current) return;
    pairing = null;
    outcome = result;
    current.channel.close();
  }

  /**
   * Starts a pairing: `pair_request`, then `pair_confirm` once the app's challenge came, and the code
   * to show. The app answers the confirm when the user typed the code and passed Touch ID.
   */
  async function pair(): Promise<DesktopStatus> {
    if (!pairing) {
      outcome = await begin();
    }
    return await status();
  }

  async function begin(): Promise<DesktopPairingOutcome | undefined> {
    const channel = connect();
    if (!channel) return "unavailable";
    const secretKey = newNativePairingKey();
    const nonce = newNativePairingNonce();
    const key = nativePublicKey(secretKey);
    let challenge: Answer;
    try {
      challenge = await channel.request(
        {
          type: "pair_request",
          key: toBase64(key),
          commitment: toBase64(nativePairingCommitment(nonce)),
        },
        REQUEST_TIMEOUT_MS,
      );
    } catch {
      wipe(secretKey);
      channel.close();
      return "unavailable";
    }
    const appNonce = bytesOf(challenge.nonce, 32);
    if (challenge.type !== "pair_challenge" || typeof challenge.pairing !== "string" || !appNonce) {
      wipe(secretKey);
      channel.close();
      return refusalOf(challenge);
    }
    const confirmed = channel.request(
      {
        type: "pair_confirm",
        pairing: challenge.pairing,
        nonce: toBase64(nonce),
        signature: toBase64(signNativePairing(secretKey, appNonce, nonce)),
      },
      PAIRING_TIMEOUT_MS,
    );
    const current = { code: nativePairingCode(key, appNonce, nonce), channel };
    pairing = current;
    void settle(current, confirmed, secretKey);
    return undefined;
  }

  /** Ends a waiting pairing: its port closes, nothing is kept. */
  function cancelPairing() {
    const current = pairing;
    pairing = null;
    current?.channel.close();
  }

  /**
   * A signed `unlock` with the next counter, stored before it is sent so it is never used twice.
   * `ok`: the bundle the app sealed to the key; `not_paired`: the app forgot the key, so does this.
   */
  async function unlock(): Promise<DesktopUnlockResult> {
    const current = await stored();
    if (!current) return { error: "not_paired" };
    const counter = current.counter + 1;
    await api.pairing.set({ ...current, counter });
    const channel = connect();
    if (!channel) return { error: "unavailable" };
    const secretKey = fromBase64(current.secretKey);
    try {
      let answer: Answer;
      try {
        answer = await channel.request(
          {
            type: "unlock",
            key: toBase64(nativePublicKey(secretKey)),
            counter,
            signature: toBase64(signNativeUnlock(secretKey, counter)),
          },
          REQUEST_TIMEOUT_MS,
        );
      } catch {
        return { error: "unavailable" };
      }
      if (answer.type !== "unlock") return { error: "unavailable" };
      if (answer.status === "locked") return { error: "locked" };
      if (answer.status === "not_paired") {
        await forget();
        return { error: "not_paired" };
      }
      if (answer.status !== "ok") return { error: "failed" };
      const bundle = openBundle(secretKey, counter, answer.bundle);
      return bundle ? { bundle } : { error: "failed" };
    } finally {
      wipe(secretKey);
      channel.close();
    }
  }

  async function forget() {
    cancelPairing();
    outcome = undefined;
    await api.pairing.remove();
  }

  return { status, pair, cancelPairing, unlock, forget };
}

/** The sealed login bundle, opened and checked; undefined for anything else. Never logged. */
function openBundle(
  secretKey: Uint8Array,
  counter: number,
  sealed: unknown,
): LoginBundle | undefined {
  if (!isRecord(sealed)) return undefined;
  const epk = bytesOf(sealed.epk, 32);
  const nonce = bytesOf(sealed.nonce, 24);
  const ciphertext = bytesOf(sealed.ciphertext);
  if (!epk || !nonce || !ciphertext) return undefined;
  let plaintext: Uint8Array;
  try {
    plaintext = openNativeUnlockAnswer(secretKey, counter, { epk, nonce, ciphertext });
  } catch {
    return undefined;
  }
  try {
    const bundle: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    return isLoginBundle(bundle) ? bundle : undefined;
  } catch {
    // A parse error quotes its input: it stays unlogged.
    return undefined;
  } finally {
    wipe(plaintext);
  }
}
