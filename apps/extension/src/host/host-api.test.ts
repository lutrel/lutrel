import type { SecondFactorPrompt } from "@repo/client";
import type { DecryptedRecord } from "@repo/schema";
import { describe, expect, it, vi } from "vitest";
import type { UnlockedState, VaultStatus } from "../shared/protocol";
import { createHostApi, type HostDeps } from "./host-api";
import { loginTotp } from "./logins";
import { createPasskey } from "./passkeys";

const UNLOCKED: UnlockedState = { profileId: "p1", bundle: { accountKeyB64: "a2V5" } };

function record(recordId: string, fields: Record<string, unknown>): DecryptedRecord {
  return {
    recordId,
    vaultId: "v1",
    version: 1,
    schemaVersion: 1,
    clientUpdatedAt: "2026-09-01T10:00:00.000Z",
    created_at: null,
    firstCreatedAt: null,
    ...fields,
  } as DecryptedRecord;
}

const RECORDS = [
  record("mail", {
    type: "login",
    title: "Mail",
    username: "me",
    password: "pw1",
    websites: [{ value: "https://mail.example.com" }],
  }),
  record("bank", {
    type: "login",
    title: "Bank",
    email: "me@example.com",
    password: "pw2",
    websites: [{ value: "bank.example.org" }],
  }),
  record("work", { type: "login", title: "Work mail", username: "boss", tags: ["job"] }),
  record("note", { type: "note", title: "Mail server notes", note: "x" }),
];

/** A host whose account takes "right", with two-factor code "123456" when `twoFactor`. */
function fakeDeps({ twoFactor = false } = {}) {
  const state = {
    unlocked: null as UnlockedState | null,
    failure: {} as ReturnType<HostDeps["failure"]>,
    seq: 0,
  };
  async function login(password: string, prompt: SecondFactorPrompt) {
    if (password !== "right") {
      state.failure = { loginError: "credentials" };
      return false;
    }
    if (twoFactor) {
      let invalid = false;
      for (;;) {
        const code = await prompt({ invalid });
        if (code === null) return false;
        if (code === "123456") break;
        invalid = true;
      }
    }
    state.unlocked = UNLOCKED;
    return true;
  }
  const deps: HostDeps = {
    ready: vi.fn(async () => {}),
    settled: vi.fn(async () => {}),
    status: (): VaultStatus => ({
      unlocked: state.unlocked !== null,
      activeProfileId: "p1",
      profiles: [],
    }),
    exportUnlocked: () => state.unlocked,
    signIn: vi.fn((_email: string, password: string, prompt: SecondFactorPrompt) =>
      login(password, prompt),
    ),
    hasSecretKey: vi.fn(async (profileId: string) => profileId === "p1"),
    unlock: vi.fn((_profileId: string, password: string, prompt: SecondFactorPrompt) =>
      login(password, prompt),
    ),
    failure: () => state.failure,
    restore: vi.fn(async (unlocked: UnlockedState) => {
      state.unlocked = unlocked;
      return true;
    }),
    lock: vi.fn(async () => {
      state.unlocked = null;
    }),
    reportSeq: () => state.seq,
    records: vi.fn(async () => (state.unlocked ? RECORDS : [])),
    syncing: vi.fn(async () => false),
    clearClipboard: vi.fn(),
    canWrite: vi.fn((vaultId: string) => vaultId !== "readonly"),
    createRecord: vi.fn(async () => {}),
    updateRecord: vi.fn(async () => {}),
    biometricPrompt: vi.fn(async (profileId: string) =>
      profileId === "p1" ? { credentialId: "Y3JlZA==", prfSalt: "c2FsdA==" } : null,
    ),
    biometricUnlock: vi.fn(
      async (
        _profileId: string,
        prfOutput: Uint8Array,
        { assertion, prompt }: Parameters<HostDeps["biometricUnlock"]>[2],
      ) => {
        if (prfOutput[0] !== 7) return { opened: false };
        state.unlocked = { profileId: "p1", bundle: { accountKeyB64: "a2V5" } };
        if (!assertion) return { opened: true };
        if (twoFactor) {
          let invalid = false;
          for (;;) {
            const code = await prompt({ invalid });
            if (code === null) return { opened: true, connect: "second_factor" as const };
            if (code === "123456") break;
            invalid = true;
          }
        }
        return { opened: true, connect: "online" as const };
      },
    ),
    enrollBiometric: vi.fn(async () => true),
    removeBiometric: vi.fn(async () => {}),
    countPendingChanges: vi.fn(async () => 2),
    removeProfile: vi.fn(async () => {
      state.unlocked = null;
    }),
  };
  return { deps, state };
}

describe("createHostApi", () => {
  it.each([["typed key"], [null], [undefined]])(
    "hands the sign-in the secret key %s",
    async (secretKey) => {
      const { deps } = fakeDeps();
      await createHostApi(deps)({
        type: "signIn",
        email: "a@example.com",
        password: "right",
        secretKey,
      });
      expect(vi.mocked(deps.signIn).mock.calls[0]?.[3]).toBe(secretKey);
    },
  );

  it("says whether a profile stores a secret key", async () => {
    const { deps } = fakeDeps();
    const reply = await createHostApi(deps)({ type: "secretKeyStored", profileId: "p1" });
    expect(reply.secretKeyStored).toBe(true);
  });

  it("signs in and hands back the state to keep", async () => {
    const { deps } = fakeDeps();
    const reply = await createHostApi(deps)({
      type: "signIn",
      email: "a@example.com",
      password: "right",
    });

    expect(reply).toEqual({
      status: { unlocked: true, activeProfileId: "p1", profiles: [] },
      unlocked: UNLOCKED,
      seq: 0,
    });
    expect(deps.ready).toHaveBeenCalled();
  });

  it("unlocks a profile on the device with its password", async () => {
    const { deps } = fakeDeps();
    const reply = await createHostApi(deps)({ type: "unlock", profileId: "p1", password: "right" });

    expect(deps.unlock).toHaveBeenCalledWith("p1", "right", expect.any(Function));
    expect(reply.unlocked).toEqual(UNLOCKED);
  });

  it("reports the client's error for a wrong password, keeping nothing", async () => {
    const { deps } = fakeDeps();
    const reply = await createHostApi(deps)({ type: "unlock", profileId: "p1", password: "x" });

    expect(reply).toMatchObject({ unlocked: null, error: "credentials" });
  });

  it("asks for a code when the account has two-factor on and none was sent", async () => {
    const { deps } = fakeDeps({ twoFactor: true });
    const reply = await createHostApi(deps)({
      type: "signIn",
      email: "a@example.com",
      password: "right",
    });

    expect(reply).toMatchObject({ unlocked: null, error: "second_factor_required" });
  });

  it("passes the code sent, once", async () => {
    const { deps } = fakeDeps({ twoFactor: true });
    const handle = createHostApi(deps);

    const wrong = await handle({
      type: "signIn",
      email: "a@example.com",
      password: "right",
      secondFactorCode: "000000",
    });
    expect(wrong).toMatchObject({ unlocked: null, error: "second_factor_invalid" });

    const right = await handle({
      type: "signIn",
      email: "a@example.com",
      password: "right",
      secondFactorCode: "123456",
    });
    expect(right).toMatchObject({ unlocked: UNLOCKED });
    expect(right).not.toHaveProperty("error");
  });

  it("locks an open vault before signing in to another account", async () => {
    const { deps, state } = fakeDeps();
    state.unlocked = UNLOCKED;
    await createHostApi(deps)({ type: "signIn", email: "b@example.com", password: "right" });
    expect(deps.lock).toHaveBeenCalledBefore(vi.mocked(deps.signIn));
  });

  it("gives a generic failure when the sign-in throws", async () => {
    const { deps } = fakeDeps();
    vi.mocked(deps.signIn).mockRejectedValueOnce(new Error("boom"));
    const reply = await createHostApi(deps)({ type: "signIn", email: "a", password: "right" });
    expect(reply).toMatchObject({ unlocked: null, error: "failed" });
  });

  it("restores a kept state into a fresh (locked) host only", async () => {
    const { deps, state } = fakeDeps();
    const handle = createHostApi(deps);

    expect((await handle({ type: "restore", unlocked: UNLOCKED })).unlocked).toEqual(UNLOCKED);
    state.unlocked = { ...UNLOCKED, profileId: "p2" };
    await handle({ type: "restore", unlocked: UNLOCKED });
    expect(deps.restore).toHaveBeenCalledTimes(1);
  });

  it("answers a failed restore as locked", async () => {
    const { deps } = fakeDeps();
    vi.mocked(deps.restore).mockRejectedValueOnce(new Error("keys don't open"));
    expect(
      (await createHostApi(deps)({ type: "restore", unlocked: UNLOCKED })).unlocked,
    ).toBeNull();
  });

  it("tells which host reports the reply's state covers, read after React settled", async () => {
    const { deps, state } = fakeDeps();
    vi.mocked(deps.settled).mockImplementation(async () => {
      state.seq = 3;
    });
    expect((await createHostApi(deps)({ type: "status" })).seq).toBe(3);
  });

  it("locks", async () => {
    const { deps, state } = fakeDeps();
    state.unlocked = UNLOCKED;
    const reply = await createHostApi(deps)({ type: "lock" });
    expect(reply).toMatchObject({ status: { unlocked: false }, unlocked: null });
  });
});

describe("remove from this device", () => {
  it("counts what hasn't synced, and leaves the count out when it can't", async () => {
    const { deps } = fakeDeps();
    const handle = createHostApi(deps);
    expect((await handle({ type: "pendingChanges", profileId: "p1" })).pendingChanges).toBe(2);

    vi.mocked(deps.countPendingChanges).mockRejectedValueOnce(new Error("no database"));
    const reply = await handle({ type: "pendingChanges", profileId: "p1" });
    expect(reply).not.toHaveProperty("pendingChanges");
  });

  it("removes the open profile and answers locked", async () => {
    const { deps, state } = fakeDeps();
    state.unlocked = UNLOCKED;
    const reply = await createHostApi(deps)({ type: "removeProfile", profileId: "p1" });

    expect(deps.removeProfile).toHaveBeenCalledWith("p1");
    expect(reply).toMatchObject({ removed: true, unlocked: null });
  });

  it("says when the removal failed", async () => {
    const { deps } = fakeDeps();
    vi.mocked(deps.removeProfile).mockRejectedValueOnce(new Error("busy"));
    const reply = await createHostApi(deps)({ type: "removeProfile", profileId: "p1" });
    expect(reply.removed).toBe(false);
  });
});

describe("logins", () => {
  const unlocked = () => {
    const fake = fakeDeps();
    fake.state.unlocked = UNLOCKED;
    return fake;
  };

  it("lists the logins A–Z without passwords, and those for the current page", async () => {
    const reply = await createHostApi(unlocked().deps)({
      type: "logins",
      query: "",
      pageUrl: "https://mail.example.com/inbox",
    });

    expect(reply.logins).toEqual({
      suggested: [
        {
          recordId: "mail",
          title: "Mail",
          username: "me",
          host: "mail.example.com",
          fitsPage: true,
          sameOrigin: true,
        },
      ],
      results: [
        {
          recordId: "bank",
          title: "Bank",
          username: "me@example.com",
          host: "bank.example.org",
          fitsPage: false,
          sameOrigin: false,
        },
        {
          recordId: "mail",
          title: "Mail",
          username: "me",
          host: "mail.example.com",
          fitsPage: true,
          sameOrigin: true,
        },
        {
          recordId: "work",
          title: "Work mail",
          username: "boss",
          fitsPage: false,
          sameOrigin: false,
        },
      ],
    });
    expect(JSON.stringify(reply)).not.toContain("pw1");
  });

  it("searches logins only, title matches before username and tag matches", async () => {
    const handle = createHostApi(unlocked().deps);
    const ids = async (query: string) =>
      (await handle({ type: "logins", query })).logins?.results.map((item) => item.recordId);

    expect(await ids("mail")).toEqual(["mail", "work"]);
    expect(await ids("boss")).toEqual(["work"]);
    expect(await ids("job")).toEqual(["work"]);
    expect(await ids("nothing")).toEqual([]);
  });

  it("says a sync is running on a never-synced profile, and not once it synced", async () => {
    const { deps } = unlocked();
    const handle = createHostApi(deps);
    vi.mocked(deps.syncing).mockResolvedValue(true);
    vi.mocked(deps.records).mockResolvedValueOnce([]);
    expect((await handle({ type: "logins", query: "" })).logins).toEqual({
      suggested: [],
      results: [],
      syncing: true,
    });

    vi.mocked(deps.syncing).mockResolvedValue(false);
    const synced = (await handle({ type: "logins", query: "" })).logins;
    expect(synced?.syncing).toBeUndefined();
    expect(synced?.results).toHaveLength(3);
  });

  it("lists nothing while locked", async () => {
    const reply = await createHostApi(fakeDeps().deps)({ type: "logins", query: "" });
    expect(reply.logins).toEqual({ suggested: [], results: [] });
    expect(reply.status.unlocked).toBe(false);
  });

  it("hands out one login's username and password", async () => {
    const handle = createHostApi(unlocked().deps);
    expect(
      (await handle({ type: "credentials", recordId: "bank", purpose: "fill" })).credentials,
    ).toEqual({
      username: "me@example.com",
      password: "pw2",
    });
    expect(
      await handle({ type: "credentials", recordId: "note", purpose: "fill" }),
    ).not.toHaveProperty("credentials");
    expect(
      await handle({ type: "credentials", recordId: "gone", purpose: "fill" }),
    ).not.toHaveProperty("credentials");
  });

  describe("TOTP", () => {
    const SECRET = "JBSWY3DPEHPK3PXP";
    const withTotp = [
      record("otp", { type: "login", title: "Git", username: "me", totp: SECRET }),
      record("uri", {
        type: "login",
        title: "Odd",
        totp: `otpauth://totp/x?secret=${SECRET}&digits=8`,
      }),
      ...RECORDS,
    ];
    const handle = () => {
      const { deps } = unlocked();
      vi.mocked(deps.records).mockResolvedValue(withTotp);
      return createHostApi(deps);
    };

    it("marks the logins that have a code, never sending the secret", async () => {
      const reply = await handle()({ type: "logins", query: "" });
      const flagged = reply.logins?.results.filter((item) => item.hasTotp).map((i) => i.recordId);
      expect(flagged).toEqual(["otp", "uri"]);
      expect(JSON.stringify(reply)).not.toContain(SECRET);
    });

    it("hands out one login's current code, not its secret", async () => {
      const reply = await handle()({ type: "totp", recordId: "otp", purpose: "copy" });
      expect(reply.totp?.code).toMatch(/^\d{6}$/);
      expect(reply.totp?.expiresIn).toBeGreaterThan(0);
      expect(reply.totp?.expiresIn).toBeLessThanOrEqual(30);
      expect(JSON.stringify(reply)).not.toContain(SECRET);
    });

    it.each([
      ["a login without a secret", "mail"],
      ["a secret whose codes it can't make", "uri"],
      ["a note", "note"],
      ["a record that's gone", "gone"],
    ])("gives no code for %s", async (_, recordId) => {
      const reply = await handle()({ type: "totp", recordId, purpose: "fill" });
      expect(reply).not.toHaveProperty("totp");
    });

    it("counts the seconds the code has left in its 30 s step", async () => {
      expect((await loginTotp(withTotp, "otp", 61_000))?.expiresIn).toBe(29);
      expect((await loginTotp(withTotp, "otp", 89_999))?.expiresIn).toBe(1);
    });
  });

  it("answers an armed clipboard clear with the status alone", async () => {
    const reply = await createHostApi(unlocked().deps)({ type: "armClipboardClear" });
    expect(Object.keys(reply).sort()).toEqual(["seq", "status", "unlocked"]);
  });

  it("clears the clipboard", async () => {
    const { deps } = fakeDeps();
    await createHostApi(deps)({ type: "clearClipboard" });
    expect(deps.clearClipboard).toHaveBeenCalled();
  });
});

const MAIL_ORIGIN = "https://mail.example.com";

describe("save and update a captured login", () => {
  async function unlocked() {
    const fake = fakeDeps();
    const handle = createHostApi(fake.deps);
    await handle({ type: "unlock", profileId: "p1", password: "right" });
    return { ...fake, handle };
  }
  const login = (fields: Partial<{ origin: string; username: string; password: string }> = {}) => ({
    origin: MAIL_ORIGIN,
    username: "me",
    password: "new-pw",
    ...fields,
  });

  it("offers nothing while locked", async () => {
    const { deps } = fakeDeps();
    const reply = await createHostApi(deps)({ type: "saveOffer", login: login() });
    expect(reply.saveOffer).toBeUndefined();
    expect(deps.records).not.toHaveBeenCalled();
  });

  it("offers the update of the login saved for exactly that origin and username", async () => {
    const { handle } = await unlocked();
    expect((await handle({ type: "saveOffer", login: login() })).saveOffer).toEqual({
      kind: "update",
      recordId: "mail",
      title: "Mail",
    });
  });

  it("offers nothing for a login the vault holds as captured", async () => {
    const { handle } = await unlocked();
    const reply = await handle({ type: "saveOffer", login: login({ password: "pw1" }) });
    expect(reply.saveOffer).toBeUndefined();
  });

  it("offers a new login for another username, a covering domain's page or another port", async () => {
    const { handle } = await unlocked();
    for (const other of [
      login({ username: "you" }),
      login({ origin: "https://a.mail.example.com" }),
      login({ origin: "https://mail.example.com:8443" }),
      login({ origin: "http://mail.example.com" }),
    ])
      expect((await handle({ type: "saveOffer", login: other })).saveOffer).toEqual({
        kind: "save",
      });
  });

  it("offers nothing when the only match is in a vault the user can't write", async () => {
    const { deps, handle } = await unlocked();
    vi.mocked(deps.canWrite).mockReturnValue(false);
    expect((await handle({ type: "saveOffer", login: login() })).saveOffer).toBeUndefined();
  });

  it("creates a new login for the origin, titled by its host", async () => {
    const { deps, handle } = await unlocked();
    const reply = await handle({ type: "saveLogin", login: login({ username: "you" }) });

    expect(reply.saved).toBe(true);
    expect(deps.createRecord).toHaveBeenCalledWith({
      type: "login",
      title: "mail.example.com",
      websites: [{ value: MAIL_ORIGIN }],
      username: "you",
      password: "new-pw",
    });
    expect(deps.updateRecord).not.toHaveBeenCalled();
  });

  it("updates only the password of the login offered", async () => {
    const { deps, handle } = await unlocked();
    const reply = await handle({ type: "saveLogin", login: login(), recordId: "mail" });

    expect(reply.saved).toBe(true);
    const [record, data] = vi.mocked(deps.updateRecord).mock.calls[0]!;
    expect(record.recordId).toBe("mail");
    expect(data).toEqual({
      type: "login",
      title: "Mail",
      username: "me",
      password: "new-pw",
      websites: [{ value: "https://mail.example.com" }],
    });
  });

  it("saves nothing other than what was offered", async () => {
    const { deps, handle } = await unlocked();
    // An update of a login that isn't the match, and a new login where an update is offered.
    expect((await handle({ type: "saveLogin", login: login(), recordId: "bank" })).saved).toBe(
      false,
    );
    expect((await handle({ type: "saveLogin", login: login() })).saved).toBe(false);
    expect(
      (await handle({ type: "saveLogin", login: login({ username: "you" }), recordId: "mail" }))
        .saved,
    ).toBe(false);
    expect(deps.createRecord).not.toHaveBeenCalled();
    expect(deps.updateRecord).not.toHaveBeenCalled();
  });

  it("saves nothing while locked", async () => {
    const { deps } = fakeDeps();
    const reply = await createHostApi(deps)({
      type: "saveLogin",
      login: login({ username: "you" }),
    });
    expect(reply.saved).toBe(false);
    expect(deps.createRecord).not.toHaveBeenCalled();
  });

  it("says a write that failed didn't save", async () => {
    const { deps, handle } = await unlocked();
    vi.mocked(deps.createRecord).mockRejectedValue(new Error("disk full"));
    const reply = await handle({ type: "saveLogin", login: login({ username: "you" }) });
    expect(reply.saved).toBe(false);
  });

  describe("a login captured without a username (a change-password form)", () => {
    const noName = (fields: Partial<{ origin: string; password: string }> = {}) =>
      login({ username: "", ...fields });
    const mailLogin = (recordId: string, fields: Record<string, unknown>) =>
      record(recordId, {
        type: "login",
        password: "old",
        websites: [{ value: "https://mail.example.com" }],
        ...fields,
      });
    const SECOND = mailLogin("mail2", { title: "Alt mail", username: "you" });

    it("offers the update of the one writable login of the origin, whatever its username", async () => {
      const { handle } = await unlocked();
      expect((await handle({ type: "saveOffer", login: noName() })).saveOffer).toEqual({
        kind: "update",
        recordId: "mail",
        title: "Mail",
      });
    });

    it("asks which one when several writable logins match the origin, read-only ones left out", async () => {
      const { deps, handle } = await unlocked();
      const readOnly = mailLogin("shared", { title: "Shared", vaultId: "readonly" });
      vi.mocked(deps.records).mockResolvedValue([...RECORDS, SECOND, readOnly]);
      expect((await handle({ type: "saveOffer", login: noName() })).saveOffer).toEqual({
        kind: "choose",
        logins: [
          { recordId: "mail2", title: "Alt mail", username: "you" },
          { recordId: "mail", title: "Mail", username: "me" },
        ],
      });
    });

    it("offers the one writable login when the others are read-only", async () => {
      const { deps, handle } = await unlocked();
      const readOnly = mailLogin("shared", { title: "Shared", vaultId: "readonly" });
      vi.mocked(deps.records).mockResolvedValue([...RECORDS, readOnly]);
      expect((await handle({ type: "saveOffer", login: noName() })).saveOffer).toMatchObject({
        kind: "update",
        recordId: "mail",
      });
    });

    it("offers nothing when a login of the origin holds that password already", async () => {
      const { deps, handle } = await unlocked();
      vi.mocked(deps.records).mockResolvedValue([...RECORDS, SECOND]);
      const reply = await handle({ type: "saveOffer", login: noName({ password: "pw1" }) });
      expect(reply.saveOffer).toBeUndefined();
    });

    it("offers a new login where none matches the origin", async () => {
      const { handle } = await unlocked();
      const other = noName({ origin: "https://other.example.com" });
      expect((await handle({ type: "saveOffer", login: other })).saveOffer).toEqual({
        kind: "save",
      });
    });

    it("updates the login picked among those offered, and nothing else", async () => {
      const { deps, handle } = await unlocked();
      vi.mocked(deps.records).mockResolvedValue([...RECORDS, SECOND]);
      for (const recordId of [undefined, "bank"])
        expect((await handle({ type: "saveLogin", login: noName(), recordId })).saved).toBe(false);
      expect(deps.updateRecord).not.toHaveBeenCalled();
      expect(deps.createRecord).not.toHaveBeenCalled();

      const reply = await handle({ type: "saveLogin", login: noName(), recordId: "mail2" });
      expect(reply.saved).toBe(true);
      const [updated, data] = vi.mocked(deps.updateRecord).mock.calls[0]!;
      expect(updated.recordId).toBe("mail2");
      expect(data).toMatchObject({ username: "you", password: "new-pw" });
    });
  });

  describe("biometric unlock", () => {
    const PRF = "BwcH"; // bytes 7, 7, 7

    it("hands out the prompt's inputs while locked, nothing that opens the vault", async () => {
      const { deps } = fakeDeps();
      const reply = await createHostApi(deps)({ type: "biometricPrompt", profileId: "p1" });
      expect(reply.biometricPrompt).toEqual({ credentialId: "Y3JlZA==", prfSalt: "c2FsdA==" });
      expect(reply.unlocked).toBeNull();

      const none = await createHostApi(deps)({ type: "biometricPrompt", profileId: "p2" });
      expect(none).not.toHaveProperty("biometricPrompt");
    });

    it("unlocks with the PRF output as bytes and hands back the state to keep", async () => {
      const { deps } = fakeDeps();
      const reply = await createHostApi(deps)({
        type: "biometricUnlock",
        profileId: "p1",
        prfOutput: PRF,
      });

      expect(deps.biometricUnlock).toHaveBeenCalledWith("p1", new Uint8Array([7, 7, 7]), {
        prompt: expect.any(Function),
      });
      expect(reply.unlocked).toEqual({ profileId: "p1", bundle: { accountKeyB64: "a2V5" } });
      expect(reply).not.toHaveProperty("error");
    });

    const ASSERTION = { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==" };

    it("hands the device login's assertion to the host with the unlock", async () => {
      const { deps } = fakeDeps();
      const reply = await createHostApi(deps)({
        type: "biometricUnlock",
        profileId: "p1",
        prfOutput: PRF,
        assertion: ASSERTION,
      });

      expect(deps.biometricUnlock).toHaveBeenCalledWith("p1", new Uint8Array([7, 7, 7]), {
        assertion: ASSERTION,
        prompt: expect.any(Function),
      });
      expect(reply.unlocked).not.toBeNull();
      expect(reply).not.toHaveProperty("error");
    });

    it("cancels a device login that asks for a code without one or with a wrong one, as a password unlock", async () => {
      const { deps } = fakeDeps({ twoFactor: true });
      const api = createHostApi(deps);
      const unlock = (secondFactorCode?: string) =>
        api({
          type: "biometricUnlock",
          profileId: "p1",
          prfOutput: PRF,
          assertion: ASSERTION,
          ...(secondFactorCode && { secondFactorCode }),
        });

      expect(await unlock()).toMatchObject({ unlocked: null, error: "second_factor_required" });
      expect(await unlock("000000")).toMatchObject({
        unlocked: null,
        error: "second_factor_invalid",
      });
      const reply = await unlock("123456");
      expect(reply.unlocked).not.toBeNull();
      expect(reply).not.toHaveProperty("error");
    });

    it("says failed for a PRF output that doesn't open it, not a stale password error", async () => {
      const { deps, state } = fakeDeps();
      state.failure = { loginError: "credentials" };
      const reply = await createHostApi(deps)({
        type: "biometricUnlock",
        profileId: "p1",
        prfOutput: "AQ==",
      });
      expect(reply).toMatchObject({ unlocked: null, error: "failed" });
    });

    it("enrolls only an open vault, with the PRF output as bytes", async () => {
      const { deps } = fakeDeps();
      const api = createHostApi(deps);
      const enrollment = {
        type: "enrollBiometric",
        credentialId: "Y3JlZA==",
        prfSalt: "c2FsdA==",
        prfOutput: PRF,
      } as const;

      expect(await api(enrollment)).toMatchObject({ error: "failed" });
      expect(deps.enrollBiometric).not.toHaveBeenCalled();

      await api({ type: "unlock", profileId: "p1", password: "right" });
      expect(await api(enrollment)).not.toHaveProperty("error");
      expect(deps.enrollBiometric).toHaveBeenCalledWith({
        credentialId: "Y3JlZA==",
        prfSalt: "c2FsdA==",
        prfOutput: new Uint8Array([7, 7, 7]),
      });

      await api({ ...enrollment, publicKey: "a2V5", algorithm: -7 });
      expect(deps.enrollBiometric).toHaveBeenLastCalledWith({
        credentialId: "Y3JlZA==",
        prfSalt: "c2FsdA==",
        prfOutput: new Uint8Array([7, 7, 7]),
        devicePublicKey: { publicKey: "a2V5", algorithm: -7 },
      });
    });

    it("removes the enrollment of the open vault", async () => {
      const { deps } = fakeDeps();
      const api = createHostApi(deps);
      await api({ type: "removeBiometric" });
      expect(deps.removeBiometric).not.toHaveBeenCalled();

      await api({ type: "unlock", profileId: "p1", password: "right" });
      await api({ type: "removeBiometric" });
      expect(deps.removeBiometric).toHaveBeenCalled();
    });
  });
});

describe("passkeys", () => {
  const REQUEST = {
    rpName: "Example",
    userId: "AQ",
    userName: "alice",
    userDisplayName: "Alice",
    challenge: "AgICAg",
    algorithms: [-7],
    residentKey: "required",
    excludeCredentials: ["q0VTn8kq3vL0Yb2dE5xwRg"],
    credProps: false,
  };
  const HELD = record("pk", {
    type: "passkey",
    title: "Example",
    rpId: "example.com",
    credentialId: "q0VTn8kq3vL0Yb2dE5xwRg",
  });

  async function opened(records: DecryptedRecord[] = RECORDS) {
    const { deps } = fakeDeps();
    deps.records = vi.fn(async () => records);
    const handle = createHostApi(deps);
    await handle({ type: "restore", unlocked: UNLOCKED });
    return { deps, handle };
  }

  it("creates the passkey, saves its record and hands back only the page's response", async () => {
    const { deps, handle } = await opened();
    const reply = await handle({
      type: "createPasskey",
      request: REQUEST,
      rpId: "example.com",
      origin: "https://example.com",
    });

    expect(reply.passkey).toMatchObject({ algorithm: -7, transports: ["internal"] });
    expect(deps.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "passkey",
        rpId: "example.com",
        credentialId: reply.passkey?.credentialId,
        userHandle: "AQ",
        userName: "alice",
      }),
    );
    const saved = vi.mocked(deps.createRecord).mock.calls[0]?.[0] as { privateKey: string };
    expect(JSON.stringify(reply)).not.toContain(saved.privateKey);
  });

  it("refuses to create one when the vault holds an excluded credential for the rpId", async () => {
    const { deps, handle } = await opened([...RECORDS, HELD]);
    const offer = await handle({
      type: "passkeyOffer",
      rpId: "example.com",
      excludeCredentials: REQUEST.excludeCredentials,
    });
    expect(offer.passkeyExists).toBe(true);

    const reply = await handle({
      type: "createPasskey",
      request: REQUEST,
      rpId: "example.com",
      origin: "https://example.com",
    });
    expect(reply).toMatchObject({ passkeyExists: true });
    expect(reply.passkey).toBeUndefined();
    expect(deps.createRecord).not.toHaveBeenCalled();
  });

  it("offers another rpId's passkey anew", async () => {
    const { handle } = await opened([...RECORDS, HELD]);
    const offer = await handle({
      type: "passkeyOffer",
      rpId: "other.example.com",
      excludeCredentials: REQUEST.excludeCredentials,
    });
    expect(offer.passkeyExists).toBeUndefined();
  });

  it("creates nothing while locked, and nothing the vault couldn't save", async () => {
    const { deps } = fakeDeps();
    const locked = await createHostApi(deps)({
      type: "createPasskey",
      request: REQUEST,
      rpId: "example.com",
      origin: "https://example.com",
    });
    expect(locked.passkey).toBeUndefined();
    expect(deps.createRecord).not.toHaveBeenCalled();

    const { deps: failing, handle } = await opened();
    vi.mocked(failing.createRecord).mockRejectedValueOnce(new Error("quota"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reply = await handle({
      type: "createPasskey",
      request: REQUEST,
      rpId: "example.com",
      origin: "https://example.com",
    });
    expect(reply.passkey).toBeUndefined();
  });
});

describe("passkey sign-in", () => {
  const GET = { challenge: "CQkJCQ", allowCredentials: [] };

  async function withPasskey(vaultId = "v1") {
    const made = await createPasskey({
      request: {
        rpName: "Example",
        userId: "AQ",
        userName: "alice",
        userDisplayName: "Alice",
        challenge: "AgICAg",
        algorithms: [-7],
        residentKey: "required",
        excludeCredentials: [],
        credProps: false,
      },
      rpId: "example.com",
      origin: "https://example.com",
    });
    const held = record("pk", { ...made.record, signCount: 2 });
    const other = record("pk2", { ...made.record, credentialId: "AAECAwQFBgcICQoLDA0ODw" });
    const { deps } = fakeDeps();
    deps.records = vi.fn(async () => [...RECORDS, { ...held, vaultId }, other]);
    const handle = createHostApi(deps);
    await handle({ type: "restore", unlocked: UNLOCKED });
    return { deps, handle, credentialId: made.credential.credentialId };
  }

  const sign = (credentialId: string, allowCredentials: string[] = []) => ({
    type: "signPasskey" as const,
    request: { ...GET, allowCredentials },
    rpId: "example.com",
    origin: "https://example.com",
    credentialId,
  });

  it("lists the rpId's passkeys, limited by allowCredentials, without keys", async () => {
    const { handle, credentialId } = await withPasskey();
    const all = await handle({
      type: "passkeyAccounts",
      rpId: "example.com",
      allowCredentials: [],
    });
    expect(all.passkeyAccounts?.map((account) => account.credentialId)).toEqual([
      credentialId,
      "AAECAwQFBgcICQoLDA0ODw",
    ]);
    expect(JSON.stringify(all)).not.toContain("privateKey");

    const allowed = await handle({
      type: "passkeyAccounts",
      rpId: "example.com",
      allowCredentials: [credentialId],
    });
    expect(allowed.passkeyAccounts).toEqual([
      { credentialId, title: "Example", userName: "alice", displayName: "Alice" },
    ]);
    const other = await handle({
      type: "passkeyAccounts",
      rpId: "other.com",
      allowCredentials: [],
    });
    expect(other.passkeyAccounts).toEqual([]);
  });

  it("saves the raised sign count and the last use before handing back the assertion", async () => {
    const { deps, handle, credentialId } = await withPasskey();
    const reply = await handle(sign(credentialId));

    expect(reply.assertion?.credentialId).toBe(credentialId);
    expect(deps.updateRecord).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: "pk" }),
      expect.objectContaining({ type: "passkey", signCount: 3, lastUsedAt: expect.any(String) }),
    );
    const saved = vi.mocked(deps.updateRecord).mock.calls[0]?.[1] as { privateKey: string };
    expect(JSON.stringify(reply)).not.toContain(saved.privateKey);
  });

  it("signs nothing outside allowCredentials, for another rpId or while locked", async () => {
    const { deps, handle, credentialId } = await withPasskey();
    expect(
      (await handle(sign(credentialId, ["AAECAwQFBgcICQoLDA0ODw"]))).assertion,
    ).toBeUndefined();
    expect((await handle({ ...sign(credentialId), rpId: "other.com" })).assertion).toBeUndefined();
    expect(deps.updateRecord).not.toHaveBeenCalled();

    const { deps: lockedDeps } = fakeDeps();
    const locked = await createHostApi(lockedDeps)(sign(credentialId));
    expect(locked.assertion).toBeUndefined();
    expect(
      (
        await createHostApi(lockedDeps)({
          type: "passkeyAccounts",
          rpId: "example.com",
          allowCredentials: [],
        })
      ).passkeyAccounts,
    ).toBeUndefined();
  });

  it("hands back no assertion when the count couldn't be saved, and signs a read-only one as is", async () => {
    const { deps, handle, credentialId } = await withPasskey();
    vi.mocked(deps.updateRecord).mockRejectedValueOnce(new Error("quota"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handle(sign(credentialId))).assertion).toBeUndefined();

    const readOnly = await withPasskey("readonly");
    expect((await readOnly.handle(sign(readOnly.credentialId))).assertion).toBeDefined();
    expect(readOnly.deps.updateRecord).not.toHaveBeenCalled();
  });
});
