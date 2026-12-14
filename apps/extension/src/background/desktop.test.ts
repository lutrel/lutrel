import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import {
  NATIVE_ANSWER_CONTEXT,
  NATIVE_PAIR_CONTEXT,
  nativePairingCode,
  nativeUnlockMessage,
} from "@repo/crypto";
import { fromBase64, toBase64 } from "@repo/util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDesktop,
  type Desktop,
  type NativePort,
  PAIRING_TIMEOUT_MS,
  type StoredPairing,
} from "./desktop";

const BUNDLE = {
  accountKeyB64: "YWNjb3VudA==",
  server: { sessionId: "s1", authKeyB64: "YQ==", authSaltB64: "cw==" },
};
const text = (value: string) => new TextEncoder().encode(value);

type Message = Record<string, unknown>;

function counterBytes(counter: number) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(counter));
  return bytes;
}

/** The app's `protocol::seal`: the bundle encrypted to the key's X25519 form, for that counter. */
function seal(key: Uint8Array, counter: number, plaintext: Uint8Array) {
  const recipient = ed25519.utils.toMontgomery(key);
  const secret = randomBytes(32);
  const epk = x25519.getPublicKey(secret);
  const shared = x25519.getSharedSecret(secret, recipient);
  const info = concatBytes(text(NATIVE_ANSWER_CONTEXT), epk, recipient, counterBytes(counter));
  const answerKey = hkdf(sha256, shared, undefined, info, 32);
  const nonce = randomBytes(24);
  return {
    epk: toBase64(epk),
    nonce: toBase64(nonce),
    ciphertext: toBase64(xchacha20poly1305(answerKey, nonce).encrypt(plaintext)),
  };
}

/**
 * The host and the app behind it, as docs/architecture/native-messaging.md says they answer: it
 * checks the commitment, the signatures and the counter, and holds the confirm until `decide`.
 */
function fakeApp() {
  const app = {
    installed: true,
    protocol: 2,
    vault: "open" as "open" | "locked" | "busy",
    /** Paired keys (base64) and their last counter. */
    paired: new Map<string, number>(),
    bundle: JSON.stringify(BUNDLE),
    tamper: false,
    /** The code the app expects, as the user would type it. */
    code: undefined as string | undefined,
    sent: [] as Message[],
    open: 0,
    decide: (_status: string) => {},
  };
  function connect(): NativePort {
    if (!app.installed) {
      const closed: NativePort = {
        postMessage: () => {},
        onMessage: () => {},
        onDisconnect: (listener) => queueMicrotask(listener),
        disconnect: () => {},
      };
      return closed;
    }
    const listeners: ((message: unknown) => void)[] = [];
    const disconnects: (() => void)[] = [];
    let connected = true;
    app.open += 1;
    let pairing: { key: string; commitment: string; nonce: Uint8Array } | undefined;
    const answer = (request: Message, message: Message) =>
      queueMicrotask(() => {
        if (connected) for (const listener of listeners) listener({ ...message, id: request.id });
      });
    return {
      onMessage: (listener) => listeners.push(listener),
      onDisconnect: (listener) => disconnects.push(listener),
      disconnect: () => {
        if (connected) app.open -= 1;
        connected = false;
      },
      postMessage: (raw) => {
        const request = raw as Message;
        app.sent.push(request);
        switch (request.type) {
          case "ping":
            return answer(request, { type: "pong", protocol: app.protocol });
          case "pair_request": {
            if (app.vault !== "open") return answer(request, { type: "pair", status: app.vault });
            const nonce = randomBytes(32);
            pairing = {
              key: request.key as string,
              commitment: request.commitment as string,
              nonce,
            };
            return answer(request, {
              type: "pair_challenge",
              pairing: "p-1",
              nonce: toBase64(nonce),
            });
          }
          case "pair_confirm": {
            if (!pairing || request.pairing !== "p-1") return answer(request, { type: "error" });
            const key = fromBase64(pairing.key);
            const extensionNonce = fromBase64(request.nonce as string);
            const commitment = fromBase64(pairing.commitment);
            const transcript = concatBytes(
              text(NATIVE_PAIR_CONTEXT),
              key,
              commitment,
              pairing.nonce,
              extensionNonce,
            );
            const valid =
              toBase64(sha256(extensionNonce)) === pairing.commitment &&
              ed25519.verify(fromBase64(request.signature as string), transcript, key);
            if (!valid) return answer(request, { type: "pair", status: "bad_signature" });
            app.code = nativePairingCode(key, pairing.nonce, extensionNonce);
            const keyB64 = pairing.key;
            app.decide = (status) => {
              if (status === "ok") app.paired.set(keyB64, 0);
              answer(request, { type: "pair", status });
            };
            return;
          }
          case "unlock": {
            const key = request.key as string;
            const counter = request.counter as number;
            if (!app.paired.has(key))
              return answer(request, { type: "unlock", status: "not_paired" });
            const signed = ed25519.verify(
              fromBase64(request.signature as string),
              nativeUnlockMessage(fromBase64(key), counter),
              fromBase64(key),
            );
            if (!signed) return answer(request, { type: "unlock", status: "bad_signature" });
            if (counter <= (app.paired.get(key) ?? 0))
              return answer(request, { type: "unlock", status: "replay" });
            app.paired.set(key, counter);
            if (app.vault !== "open") return answer(request, { type: "unlock", status: "locked" });
            const bundle = seal(fromBase64(key), counter, text(app.bundle));
            if (app.tamper) bundle.ciphertext = toBase64(randomBytes(64));
            return answer(request, { type: "unlock", status: "ok", bundle });
          }
          default:
            return answer(request, { type: "error", error: "unknown_type" });
        }
      },
    };
  }
  return { app, connect };
}

let app: ReturnType<typeof fakeApp>["app"];
let stored: StoredPairing | undefined;
let desktop: Desktop;

beforeEach(() => {
  const fake = fakeApp();
  app = fake.app;
  stored = undefined;
  desktop = createDesktop({
    connect: fake.connect,
    pairing: {
      get: async () => stored && structuredClone(stored),
      set: async (pairing) => {
        stored = structuredClone(pairing);
      },
      remove: async () => {
        stored = undefined;
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function paired() {
  const pairing = await desktop.pair();
  app.decide("ok");
  await flush();
  return pairing;
}

describe("desktop link", () => {
  it("is available only when the app's host answers the ping in its protocol", async () => {
    expect(await desktop.status()).toEqual({ available: true, paired: false });
    expect(app.open).toBe(0);

    app.protocol = 1;
    expect((await desktop.status()).available).toBe(false);

    app.installed = false;
    expect((await desktop.status()).available).toBe(false);

    const throwing = createDesktop({
      connect: () => {
        throw new Error("no nativeMessaging permission");
      },
      pairing: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    });
    expect((await throwing.status()).available).toBe(false);
  });

  it("shows the app's code while it waits and keeps the key only once the app confirms", async () => {
    const pairing = await desktop.pair();

    expect(pairing).toEqual({ available: true, paired: false, code: app.code });
    expect(pairing.code).toMatch(/^\d{6}$/);
    expect(stored).toBeUndefined();
    expect(await desktop.status()).toEqual({ available: true, paired: false, code: app.code });

    app.decide("ok");
    await flush();

    expect(stored?.counter).toBe(0);
    expect(
      app.paired.has(toBase64(ed25519.getPublicKey(fromBase64(stored?.secretKey ?? "")))),
    ).toBe(true);
    expect(await desktop.status()).toEqual({ available: true, paired: true, outcome: "paired" });
    // Told once.
    expect(await desktop.status()).toEqual({ available: true, paired: true });
    expect(app.open).toBe(0);
  });

  it("keeps nothing when the user refuses, cancels or lets the pairing time out", async () => {
    await desktop.pair();
    app.decide("refused");
    await flush();
    expect(stored).toBeUndefined();
    expect((await desktop.status()).outcome).toBe("refused");

    await desktop.pair();
    desktop.cancelPairing();
    app.decide("ok");
    await flush();
    expect(stored).toBeUndefined();
    expect(app.open).toBe(0);
    expect(await desktop.status()).toEqual({ available: true, paired: false });

    vi.useFakeTimers();
    await desktop.pair();
    await vi.advanceTimersByTimeAsync(PAIRING_TIMEOUT_MS);
    app.decide("ok");
    await flush();
    expect(stored).toBeUndefined();
    expect(app.open).toBe(0);
    expect((await desktop.status()).outcome).toBe("timeout");
  });

  it("says why the app can't pair: no open vault, or another pairing", async () => {
    app.vault = "locked";
    expect(await desktop.pair()).toEqual({ available: true, paired: false, outcome: "locked" });
    app.vault = "busy";
    expect((await desktop.pair()).outcome).toBe("busy");
    app.installed = false;
    expect((await desktop.pair()).outcome).toBe("unavailable");
    expect(stored).toBeUndefined();
  });

  it("unlocks with the bundle the app sealed to the paired key, a new counter each time", async () => {
    await paired();

    expect(await desktop.unlock()).toEqual({ bundle: BUNDLE });
    expect(stored?.counter).toBe(1);
    expect(await desktop.unlock()).toEqual({ bundle: BUNDLE });
    expect(stored?.counter).toBe(2);
    expect(app.sent.filter((m) => m.type === "unlock").map((m) => m.counter)).toEqual([1, 2]);
    expect(app.open).toBe(0);
  });

  it("keeps the pairing while the app is locked, and drops it once the app forgot the key", async () => {
    await paired();
    app.vault = "locked";
    expect(await desktop.unlock()).toEqual({ error: "locked" });
    expect(stored).toBeDefined();

    app.vault = "open";
    app.paired.clear();
    expect(await desktop.unlock()).toEqual({ error: "not_paired" });
    expect(stored).toBeUndefined();
    expect(await desktop.unlock()).toEqual({ error: "not_paired" });
  });

  it("refuses an answer that doesn't open, without logging it", async () => {
    const errors = vi.spyOn(console, "error");
    await paired();
    app.tamper = true;
    expect(await desktop.unlock()).toEqual({ error: "failed" });

    app.tamper = false;
    app.bundle = "not json";
    expect(await desktop.unlock()).toEqual({ error: "failed" });
    app.bundle = JSON.stringify({ server: {} });
    expect(await desktop.unlock()).toEqual({ error: "failed" });
    expect(errors).not.toHaveBeenCalled();
  });

  it("says the app is unavailable when the host is gone", async () => {
    await paired();
    app.installed = false;
    expect(await desktop.unlock()).toEqual({ error: "unavailable" });
  });

  it("forgets the pairing on request", async () => {
    await paired();
    await desktop.forget();
    expect(stored).toBeUndefined();
    expect((await desktop.status()).paired).toBe(false);
  });
});
