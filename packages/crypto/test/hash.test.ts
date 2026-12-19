import { hkdf as nobleHkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fromString } from "@repo/util";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  deriveOpaquePassword,
  deriveRecoveryAuthKey,
  deriveSessionSecret,
  genPasswordKek,
  getPasswordKekParams,
  hashDeviceName,
  hashEmail,
  hashRecoveryAuthKey,
  hkdf,
  needsPasswordKekRekey,
  normalizePassword,
  PASSWORD_KEK_PARAM_SETS,
  retrievePRK,
  selectPasswordKekParams,
  setPasswordKekParams,
  signHmac,
  verifyHmac,
} from "../src/hash";
import { hkdfInfo } from "../src/util/constants";
import { wipe } from "../src/util/secrets-utils";

describe("hkdf", () => {
  it("returns 32 bytes", async () => {
    const key = fromString("input-key-material");
    const out = await hkdf(key, "sessionSecret");
    expect(out).toBeInstanceOf(Uint8Array);
    expect(out.length).toBe(32);
  });

  it("is deterministic for same inputs", async () => {
    const key = fromString("ikm");
    const a = await hkdf(key, "sessionAuth");
    const b = await hkdf(key, "sessionAuth");
    expect(a).toEqual(b);
  });

  it("differs across info labels", async () => {
    const key = fromString("ikm");
    const a = await hkdf(key, "sessionSecret");
    const b = await hkdf(key, "sessionAuth");
    expect(a).not.toEqual(b);
  });

  it("produces a distinct key for every hkdfInfo label", async () => {
    const key = fromString("ikm");
    const labels = Object.keys(hkdfInfo) as (keyof typeof hkdfInfo)[];
    const outputs = await Promise.all(labels.map((l) => hkdf(key, l)));
    const seen = new Set<string>();
    for (const out of outputs) {
      seen.add(Array.from(out).join(","));
    }
    expect(seen.size).toBe(labels.length);
  });

  it("differs when salt changes", async () => {
    const key = fromString("ikm");
    const salt1 = new Uint8Array(32).fill(1);
    const salt2 = new Uint8Array(32).fill(2);
    const a = await hkdf(key, "sessionAuth", salt1);
    const b = await hkdf(key, "sessionAuth", salt2);
    expect(a).not.toEqual(b);
  });

  it("differs when input key material changes", async () => {
    const a = await hkdf(fromString("ikm-a"), "sessionAuth");
    const b = await hkdf(fromString("ikm-b"), "sessionAuth");
    expect(a).not.toEqual(b);
  });
});

describe("hmac sign/verify", () => {
  it("verifies a valid signature", async () => {
    const key = new Uint8Array(32).fill(7);
    const msg = "POST\n/login.finish\n1700000000\n{}";
    const sig = await signHmac(key, msg);
    expect(await verifyHmac(key, sig, msg)).toBe(true);
  });

  it("rejects a tampered message", async () => {
    const key = new Uint8Array(32).fill(7);
    const msg = "POST\n/login.finish\n1700000000\n{}";
    const sig = await signHmac(key, msg);
    expect(await verifyHmac(key, sig, msg + "x")).toBe(false);
  });

  it("rejects a tampered signature", async () => {
    const key = new Uint8Array(32).fill(7);
    const msg = "msg";
    const sig = await signHmac(key, msg);
    sig[0] = sig[0]! ^ 0xff;
    expect(await verifyHmac(key, sig, msg)).toBe(false);
  });

  it("rejects with wrong key", async () => {
    const key1 = new Uint8Array(32).fill(1);
    const key2 = new Uint8Array(32).fill(2);
    const msg = "msg";
    const sig = await signHmac(key1, msg);
    expect(await verifyHmac(key2, sig, msg)).toBe(false);
  });
});

describe("hashEmail", () => {
  it("normalizes email before hashing (trim + lowercase)", async () => {
    const serverKey = new Uint8Array(32).fill(50);
    const a = await hashEmail(serverKey, "  Alice@Example.COM ");
    const b = await hashEmail(serverKey, "alice@example.com");
    expect(a).toEqual(b);
  });

  it("differs across server keys (keyed hash)", async () => {
    const a = await hashEmail(new Uint8Array(32).fill(60), "alice@example.com");
    const b = await hashEmail(new Uint8Array(32).fill(61), "alice@example.com");
    expect(a).not.toEqual(b);
  });

  it("differs across emails for the same server key", async () => {
    const serverKey = new Uint8Array(32).fill(70);
    const a = await hashEmail(serverKey, "alice@example.com");
    const b = await hashEmail(serverKey, "bob@example.com");
    expect(a).not.toEqual(b);
  });

  it("returns a 32-byte digest", async () => {
    const out = await hashEmail(new Uint8Array(32).fill(80), "x@y.z");
    expect(out.length).toBe(32);
  });
});

describe("hashDeviceName", () => {
  const serverKey = new Uint8Array(32).fill(90);

  it("is stable for the same user and name", async () => {
    expect(await hashDeviceName(serverKey, "u1", "Firefox")).toEqual(
      await hashDeviceName(serverKey, "u1", "Firefox"),
    );
  });

  it("differs across users, names and server keys", async () => {
    const base = await hashDeviceName(serverKey, "u1", "Firefox");
    expect(await hashDeviceName(serverKey, "u2", "Firefox")).not.toEqual(base);
    expect(await hashDeviceName(serverKey, "u1", "Safari")).not.toEqual(base);
    expect(await hashDeviceName(new Uint8Array(32).fill(91), "u1", "Firefox")).not.toEqual(base);
  });
});

describe("deriveOpaquePassword", () => {
  const SECRET_KEY = fromString(`L1${"ABCDEFGHJKMNPQRSTVWXYZ0123"}`);

  // Every account's OPAQUE record is registered with these: a change locks everyone out.
  it("derives the pinned value without a secret key, and with one (ADR 0008 D1)", async () => {
    expect(bytesToHex(await deriveOpaquePassword("hunter2", "alice@example.com"))).toBe(
      "8295c226d407f1b8ea19a3cc62ebd12e7f3047c4686c766d8dc11b903921a886",
    );
    expect(bytesToHex(await deriveOpaquePassword("hunter2", "alice@example.com", SECRET_KEY))).toBe(
      "fb1075fc5f12fd5cf10e5f6fba29d9cb7b6a7795b3e6f11f72c5304cfab71c21",
    );
  });

  it("mixes the key into the password's HKDF output, salted with the account", async () => {
    const salt = fromString("alice@example.com");
    const withoutKey = await deriveOpaquePassword("hunter2", "Alice@Example.com");
    const expected = nobleHkdf(
      sha256,
      new Uint8Array([...withoutKey, ...SECRET_KEY]),
      salt,
      fromString("lutrel/opaque-password/secret-key/v1"),
      32,
    );
    expect(await deriveOpaquePassword("hunter2", "Alice@Example.com", SECRET_KEY)).toEqual(
      expected,
    );
  });

  it("differs per secret key, and leaves the caller's key as it is", async () => {
    const other = fromString(`L1${"0".repeat(26)}`);
    const a = await deriveOpaquePassword("hunter2", "alice@example.com", SECRET_KEY);
    expect(await deriveOpaquePassword("hunter2", "alice@example.com", other)).not.toEqual(a);
    expect(await deriveOpaquePassword("hunter2", "alice@example.com")).not.toEqual(a);
    expect(SECRET_KEY).toEqual(fromString(`L1${"ABCDEFGHJKMNPQRSTVWXYZ0123"}`));
  });

  it("refuses a key that isn't in its canonical form", async () => {
    await expect(
      deriveOpaquePassword("hunter2", "alice@example.com", fromString("L1-ABCDE")),
    ).rejects.toThrow();
  });

  it("is 32 bytes, the same for the email in any case", async () => {
    const a = await deriveOpaquePassword("hunter2", "Alice@Example.com ");
    expect(a.length).toBe(32);
    expect(await deriveOpaquePassword("hunter2", "alice@example.com")).toEqual(a);
  });

  it("differs per account and per password", async () => {
    const a = await deriveOpaquePassword("hunter2", "alice@example.com");
    expect(await deriveOpaquePassword("hunter2", "bob@example.com")).not.toEqual(a);
    expect(await deriveOpaquePassword("hunter3", "alice@example.com")).not.toEqual(a);
  });
});

// "é" as one code point and as "e" + combining accent; "ｐ" is full-width.
const COMPOSED = "caf\u{e9}";
const DECOMPOSED = "cafe\u{301}";

describe("normalizePassword (NFKC)", () => {
  it("turns any way of typing the same text into one form", () => {
    expect(normalizePassword(DECOMPOSED)).toBe(COMPOSED);
    expect(normalizePassword("\u{ff50}w")).toBe("pw");
  });

  it("derives the same OPAQUE password for both", async () => {
    const a = await deriveOpaquePassword(COMPOSED, "alice@example.com");
    expect(await deriveOpaquePassword(DECOMPOSED, "alice@example.com")).toEqual(a);
  });
});

describe("deriveSessionSecret", () => {
  it("matches the server's derivation from the key's base64 text, at any length", async () => {
    for (const length of [32, 31, 30, 1]) {
      const key = crypto.getRandomValues(new Uint8Array(length));
      expect(await deriveSessionSecret(key)).toEqual(
        await hkdf(fromString(btoa(String.fromCharCode(...key))), "sessionSecret"),
      );
    }
  });
});

describe("recovery auth key", () => {
  const recoveryKey = new Uint8Array(32).fill(7);

  it("is deterministic and 32 bytes", async () => {
    const a = await deriveRecoveryAuthKey(recoveryKey);
    const b = await deriveRecoveryAuthKey(recoveryKey);
    expect(a.length).toBe(32);
    expect(a).toEqual(b);
  });

  it("is independent of the recovery KEK derivation", async () => {
    const auth = await deriveRecoveryAuthKey(recoveryKey);
    const kek = await hkdf(recoveryKey, "recoveryRootKey");
    expect(auth).not.toEqual(kek);
  });

  it("hashes to the SHA-256 verifier", async () => {
    const auth = await deriveRecoveryAuthKey(recoveryKey);
    const verifier = await hashRecoveryAuthKey(auth);
    const expected = sha256(auth);
    expect(verifier).toEqual(expected);
    expect(verifier).not.toEqual(auth);
  });
});

describe("genPasswordKek / retrievePRK", () => {
  // Fast params for tests — real prod params validated by the smoke test below.
  const FAST_PARAMS = { t: 1, m: 8, p: 1 } as const;
  // Argon2id with prod params (t:3, m:128MiB, p:4) takes a few seconds.
  const ARGON_TIMEOUT_MS = 60_000;

  it(
    "uses prod defaults (t:3, m:128MiB, p:4) when no params given",
    async () => {
      const { passwordKek, passwordKekParams, passwordKekSaltData } = await genPasswordKek(
        "correct horse battery staple",
      );
      expect(passwordKek.length).toBe(32);
      expect(passwordKekSaltData.length).toBe(32);
      expect(passwordKekParams).toEqual({ t: 3, m: 128 * 1024, p: 4 });
    },
    ARGON_TIMEOUT_MS,
  );

  it("derives a 32-byte KEK from a password and a random salt", async () => {
    const { passwordKek, passwordKekParams, passwordKekSaltData } = await genPasswordKek(
      "correct horse battery staple",
      FAST_PARAMS,
    );
    expect(passwordKek.length).toBe(32);
    expect(passwordKekSaltData.length).toBe(32);
    expect(passwordKekParams).toEqual(FAST_PARAMS);
  });

  it("retrievePRK matches genPasswordKek with the same salt + params", async () => {
    const password = "correct horse battery staple";
    const { passwordKek, passwordKekParams, passwordKekSaltData } = await genPasswordKek(
      password,
      FAST_PARAMS,
    );
    const prk = await retrievePRK(password, passwordKekSaltData, passwordKekParams);
    expect(prk).toEqual(passwordKek);
  });

  it("retrievePRK differs for a wrong password", async () => {
    const password = "right";
    const { passwordKek, passwordKekParams, passwordKekSaltData } = await genPasswordKek(
      password,
      FAST_PARAMS,
    );
    const prk = await retrievePRK("wrong", passwordKekSaltData, passwordKekParams);
    expect(prk).not.toEqual(passwordKek);
  });

  it("retrievePRK differs for a wrong salt", async () => {
    const password = "p";
    const { passwordKek, passwordKekParams } = await genPasswordKek(password, FAST_PARAMS);
    const prk = await retrievePRK(password, new Uint8Array(32).fill(0), passwordKekParams);
    expect(prk).not.toEqual(passwordKek);
  });

  it("genPasswordKek derives from the NFKC form", async () => {
    const { passwordKek, passwordKekSaltData } = await genPasswordKek(DECOMPOSED, FAST_PARAMS);
    expect(await retrievePRK(COMPOSED, passwordKekSaltData, FAST_PARAMS)).toEqual(passwordKek);
  });

  it("genPasswordKek picks a fresh random salt each call", async () => {
    const a = await genPasswordKek("p", FAST_PARAMS);
    const b = await genPasswordKek("p", FAST_PARAMS);
    expect(a.passwordKekSaltData).not.toEqual(b.passwordKekSaltData);
    expect(a.passwordKek).not.toEqual(b.passwordKek);
  });
});

describe("wipe", () => {
  it("zeroes the buffer in place", () => {
    const buf = new Uint8Array([1, 2, 3, 4]);
    wipe(buf);
    expect(Array.from(buf)).toEqual([0, 0, 0, 0]);
  });
});

describe("setPasswordKekParams / getPasswordKekParams", () => {
  const PROD = { t: 3, m: 128 * 1024, p: 4 };
  afterAll(() => setPasswordKekParams(PROD));

  it("getPasswordKekParams returns the prod default until the setter is called", () => {
    setPasswordKekParams(PROD);
    expect(getPasswordKekParams()).toEqual(PROD);
  });

  it("setPasswordKekParams swaps the active default used by genPasswordKek", async () => {
    const fast = { t: 1, m: 8, p: 1 };
    setPasswordKekParams(fast);
    expect(getPasswordKekParams()).toEqual(fast);
    const { passwordKekParams } = await genPasswordKek("p");
    expect(passwordKekParams).toEqual(fast);
  });
});

describe("Argon2 param sets", () => {
  const [strong, floor] = PASSWORD_KEK_PARAM_SETS;

  it("picks the strongest set that fits the budget", () => {
    const perUnit = (ms: number, set = strong!) => ms / (set.m * set.t);
    expect(selectPasswordKekParams(perUnit(900))).toEqual(strong);
    expect(selectPasswordKekParams(perUnit(1100))).toEqual(floor);
  });

  it("never goes below the floor on a slow device", () => {
    expect(selectPasswordKekParams(1)).toEqual(floor);
  });

  it("rekeys only stored params below the floor", () => {
    setPasswordKekParams(strong!);
    expect(needsPasswordKekRekey(strong!)).toBe(false);
    expect(needsPasswordKekRekey(floor!)).toBe(false);
    expect(needsPasswordKekRekey({ ...floor!, m: floor!.m / 2 })).toBe(true);
    expect(needsPasswordKekRekey({ ...floor!, t: floor!.t - 1 })).toBe(true);
  });

  it("never rekeys to weaker params than the stored ones", () => {
    const fast = { t: 1, m: 8, p: 1 };
    setPasswordKekParams(fast);
    expect(needsPasswordKekRekey(fast)).toBe(false);
    setPasswordKekParams(strong!);
  });
});

describe("calibratePasswordKekParams", () => {
  async function freshHash() {
    vi.resetModules();
    return await import("../src/hash");
  }

  function deriveTaking(ms: number[]) {
    let call = 0;
    return vi.fn(async () => {
      vi.advanceTimersByTime(ms[call++] ?? 0);
    });
  }

  it("sets the fitting set, counting the faster of two runs", async () => {
    vi.useFakeTimers();
    try {
      const hash = await freshHash();
      // 16 MiB × 1 in 30 ms → 128 MiB × 3 in ~720 ms; the slow first run is a worker start.
      const derive = deriveTaking([400, 30]);
      const chosen = await hash.calibratePasswordKekParams(derive);
      expect(derive).toHaveBeenCalledTimes(2);
      expect(chosen).toEqual(hash.PASSWORD_KEK_PARAM_SETS[0]);
      expect(hash.getPasswordKekParams()).toEqual(chosen);

      const slow = await freshHash();
      // 60 ms → 128 MiB × 3 in ~1.4 s: too slow, the floor.
      expect(await slow.calibratePasswordKekParams(deriveTaking([60, 60]))).toEqual(
        slow.PASSWORD_KEK_PARAM_SETS.at(-1),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves pinned params alone", async () => {
    const hash = await freshHash();
    const fast = { t: 1, m: 8, p: 1 };
    hash.setPasswordKekParams(fast);
    const derive = vi.fn(async () => {});
    expect(await hash.calibratePasswordKekParams(derive)).toEqual(fast);
    expect(derive).not.toHaveBeenCalled();
  });
});
