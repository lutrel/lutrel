import {
  createVault,
  deriveRecoveryAuthKey,
  deviceLoginChallenge,
  encapsulateDeviceLogin,
  genKey,
  SESSION_SIGNED_OUT,
  SUBSCRIPTION_SIGNATURE_PATH,
} from "@repo/crypto";
import { accountEventsTable, db, usersTable, vaultMembersTable, vaultsTable } from "@repo/db";
import { ACCOUNT_DISABLED } from "@repo/schema";
import { fromBase64, toBase64 } from "@repo/util";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_FAILED, EXIT_OK, jsonLog, runAdmin } from "../../src/admin/cli";
import { redis } from "../../src/redis";
import { setSession } from "../../src/util/redis-utils";
import { truncateAll } from "../setup/db-helpers";
import { fakeAuthenticator } from "../setup/fake-authenticator";
import { clientStartRegistration } from "../setup/opaque-client";
import { signRequest } from "../setup/signed-request";
import { buildTestContext } from "../setup/test-context";
import { callSigned, createCaller, loginAndGetAuthKey, register } from "./_helpers";

// The admin CLI (apps/server/scripts/admin.ts) through `runAdmin`: what it prints, logs and changes.

const password = "correct horse battery staple";

type Run = { code: number; out: string[]; err: string[]; logs: Record<string, unknown>[] };
const runs: Run[] = [];

async function admin(...argv: string[]): Promise<Run> {
  const run: Run = { code: -1, out: [], err: [], logs: [] };
  run.code = await runAdmin(
    argv,
    { out: (line) => run.out.push(line), err: (line) => run.err.push(line) },
    jsonLog((line) => run.logs.push(JSON.parse(line) as Record<string, unknown>)),
  );
  runs.push(run);
  return run;
}

async function signUp(email: string) {
  const { recoveryKey, accountKey } = await register(email, password);
  const session = await loginAndGetAuthKey(email, password);
  const [user] = await db
    .select({ userId: usersTable.userId })
    .from(usersTable)
    .innerJoin(vaultsTable, eq(vaultsTable.ownerId, usersTable.userId))
    .where(eq(vaultsTable.vaultId, session.vaultKeys[0]!.vaultId));
  return { ...session, email, userId: user!.userId, recoveryKey, accountKey };
}

async function heartbeat(session: { sessionId: string; authKey: Uint8Array }) {
  const caller = await callSigned(
    session.sessionId,
    session.authKey,
    "query",
    "user.heartbeat",
    undefined,
  );
  return await caller.user.heartbeat();
}

async function eventTypes(userId: string) {
  const rows = await db
    .select({ type: accountEventsTable.type })
    .from(accountEventsTable)
    .where(eq(accountEventsTable.userId, userId));
  return rows.map((row) => row.type);
}

async function startRecovery(email: string, recoveryKey: Uint8Array) {
  const started = await clientStartRegistration("a new password", email);
  return await createCaller(buildTestContext(undefined)).recovery.startRecovery({
    email,
    recoveryAuthKey: toBase64(await deriveRecoveryAuthKey(recoveryKey)),
    registrationRequest: started.registrationRequest,
  });
}

async function enrollDevice(session: { sessionId: string; authKey: Uint8Array }) {
  const authenticator = fakeAuthenticator();
  const input = {
    credentialId: authenticator.credentialId,
    publicKey: authenticator.publicKey,
    algorithm: authenticator.algorithm,
  };
  const caller = await callSigned(
    session.sessionId,
    session.authKey,
    "mutation",
    "user.registerDeviceCredential",
    input,
  );
  await caller.user.registerDeviceCredential(input);
  return authenticator;
}

async function deviceLogin(authenticator: ReturnType<typeof fakeAuthenticator>) {
  const caller = createCaller(buildTestContext(undefined, "Laptop"));
  const started = await caller.login.startDeviceLogin({ credentialId: authenticator.credentialId });
  const serverPublicKey = fromBase64(started.serverPublicKey);
  const { ciphertext } = encapsulateDeviceLogin(serverPublicKey);
  const challenge = deviceLoginChallenge(fromBase64(started.nonce), serverPublicKey, ciphertext);
  return await caller.login.finishDeviceLogin({
    attemptId: started.attemptId,
    clientCiphertext: toBase64(ciphertext),
    ...authenticator.assert(challenge),
    authSalt: toBase64(genKey()),
  });
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
  runs.length = 0;
});

afterEach(() => {
  // No command prints or logs an email or a session id.
  const printed = JSON.stringify(runs);
  expect(printed).not.toMatch(/@example\.com/);
  for (const key of ["sessionId", "sid"]) expect(printed).not.toContain(`"${key}"`);
});

describe("admin users", () => {
  it("counts, lists and finds accounts without printing an email or session", async () => {
    const alice = await signUp("alice@example.com");
    const bob = await signUp("bob@example.com");
    await admin("users", "disable", bob.userId);

    expect((await admin("users", "count")).out).toEqual(["total: 2", "verified: 2", "disabled: 1"]);

    const list = await admin("users", "list");
    expect(list.code).toBe(EXIT_OK);
    expect(list.out[0]).toMatch(/^ID\s+CREATED\s+VERIFIED\s+DISABLED\s+LAST ACTIVITY\s+VAULTS$/);
    const [aliceLine, bobLine] = list.out.slice(1);
    expect(aliceLine).toMatch(new RegExp(`^${alice.userId}\\s+\\S+Z\\s+yes\\s+no\\s+\\S+Z\\s+1$`));
    // Disabled: every session ended, so no last activity.
    expect(bobLine).toMatch(new RegExp(`^${bob.userId}\\s+\\S+Z\\s+yes\\s+\\S+Z\\s+–\\s+1$`));
    expect(JSON.stringify(list)).not.toContain(alice.sessionId);

    const found = await admin("users", "find", "--email", "  Alice@Example.com ");
    expect(found.out).toHaveLength(2);
    expect(found.out[1]).toContain(alice.userId);
    const missing = await admin("users", "find", "--email", "nobody@example.org");
    expect(missing).toMatchObject({ code: EXIT_FAILED, out: ["not found"] });
  });

  it("disable refuses login, device login, recovery and every session; enable lets them in again", async () => {
    const alice = await signUp("alice@example.com");
    const authenticator = await enrollDevice(alice);
    const streamHeaders = await signRequest({
      authKey: alice.authKey,
      sessionId: alice.sessionId,
      type: "subscription",
      path: SUBSCRIPTION_SIGNATURE_PATH,
      input: {},
    });
    const stream = (await createCaller(buildTestContext(streamHeaders)).record.onRecordChange())[
      Symbol.asyncIterator
    ]();
    await stream.next();

    const disabled = await admin("users", "disable", alice.userId);
    expect(disabled.code).toBe(EXIT_OK);
    expect(disabled.logs).toEqual([
      expect.objectContaining({ level: 30, msg: "admin.user.disabled", userId: alice.userId }),
    ]);

    // Open sessions and streams end at once.
    await expect(heartbeat(alice)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: SESSION_SIGNED_OUT,
    });
    // A server-side caller gets the raw envelope [id, data, marker].
    const { value } = await stream.next();
    expect((value as unknown as unknown[])[1]).toEqual({ type: "signedOut" });

    // Only after the password / credential / recovery key checked out.
    const refused = { code: "FORBIDDEN", message: ACCOUNT_DISABLED };
    await expect(loginAndGetAuthKey(alice.email, password)).rejects.toMatchObject(refused);
    await expect(deviceLogin(authenticator)).rejects.toMatchObject(refused);
    await expect(startRecovery(alice.email, alice.recoveryKey)).rejects.toMatchObject(refused);
    await expect(startRecovery(alice.email, genKey())).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    // A session that slipped past the sign-out is refused on every protected call.
    const authKey = genKey();
    const racing = await setSession({
      userId: alice.userId,
      rawAuthKey: toBase64(authKey),
      authenticatedAt: Date.now() + 1000,
    });
    await expect(heartbeat({ sessionId: racing, authKey })).rejects.toMatchObject(refused);

    expect((await admin("users", "disable", alice.userId)).out[0]).toContain("already disabled");

    const enabled = await admin("users", "enable", alice.userId);
    expect(enabled.code).toBe(EXIT_OK);
    expect(enabled.logs).toEqual([
      expect.objectContaining({ msg: "admin.user.enabled", userId: alice.userId }),
    ]);
    const again = await loginAndGetAuthKey(alice.email, password);
    await expect(heartbeat(again)).resolves.toEqual({ ok: true });
    await expect(deviceLogin(authenticator)).resolves.toMatchObject({ userId: alice.userId });

    expect(await eventTypes(alice.userId)).toEqual(
      expect.arrayContaining(["account_disabled", "account_enabled"]),
    );
    expect((await eventTypes(alice.userId)).filter((t) => t === "account_disabled")).toHaveLength(
      1,
    );
  });

  it("reports an unknown user", async () => {
    for (const command of ["disable", "enable", "delete"]) {
      expect(await admin("users", command, crypto.randomUUID())).toMatchObject({
        code: EXIT_FAILED,
        logs: [],
      });
    }
  });

  it("delete refuses a sole owner of a shared vault with members; --force hands it over", async () => {
    const alice = await signUp("alice@example.com");
    const bob = await signUp("bob@example.com");
    const carol = await signUp("carol@example.com");
    const vault = createVault(alice.accountKey, { name: "Team" });
    await (
      await callSigned(alice.sessionId, alice.authKey, "mutation", "vault.create", vault)
    ).vault.create(vault);
    for (const member of [bob, carol]) {
      await db.insert(vaultMembersTable).values({
        vaultId: vault.vaultId,
        userId: member.userId,
        role: "read",
        keyVersion: 1,
        encryptedVaultKey: crypto.randomUUID(),
        vaultKeyEncryptionNonce: crypto.randomUUID(),
      });
    }

    const refused = await admin("users", "delete", alice.userId);
    expect(refused.code).toBe(EXIT_FAILED);
    expect(refused.err.join("\n")).toContain(vault.vaultId);
    expect(
      await db.select().from(usersTable).where(eq(usersTable.userId, alice.userId)),
    ).toHaveLength(1);

    const forced = await admin("users", "delete", alice.userId, "--force");
    expect(forced.code).toBe(EXIT_OK);
    // Bob joined first.
    expect(forced.out).toEqual([
      `vault ${vault.vaultId}: ${bob.userId} is owner now`,
      `deleted ${alice.userId}`,
    ]);
    expect(forced.logs.map((log) => log.msg)).toEqual([
      "admin.vault.ownership_handed_over",
      "admin.user.deleted",
    ]);

    expect(await db.select().from(usersTable).where(eq(usersTable.userId, alice.userId))).toEqual(
      [],
    );
    const [team] = await db
      .select()
      .from(vaultsTable)
      .where(eq(vaultsTable.vaultId, vault.vaultId));
    expect(team).toMatchObject({ ownerId: bob.userId, keyRotationNeeded: true });
    const members = await db
      .select({ userId: vaultMembersTable.userId, role: vaultMembersTable.role })
      .from(vaultMembersTable)
      .where(eq(vaultMembersTable.vaultId, vault.vaultId));
    expect(members).toEqual(
      expect.arrayContaining([
        { userId: bob.userId, role: "owner" },
        { userId: carol.userId, role: "read" },
      ]),
    );
    await expect(heartbeat(alice)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("admin invites", () => {
  beforeEach(() => {
    process.env.REGISTRATION_DISABLED = "true";
    return () => {
      delete process.env.REGISTRATION_DISABLED;
    };
  });

  function created(run: Run) {
    const code = new URL(run.out[0]!).searchParams.get("invite")!;
    const id = /^Invite (\w+):/.exec(run.out[1]!)![1]!;
    return { code, id };
  }

  it("lists open invites, revokes one, and drops redeemed and expired ones", async () => {
    const url = ["--url", "https://pass.example.org/"];
    const bound = created(await admin("invite", "create", "--email", "dave@example.com", ...url));
    const open = created(await admin("invite", "create", ...url));
    const revoked = created(await admin("invite", "create", "--ttl", "2", ...url));
    await admin("invite", "create", "--ttl", "0.0003", ...url);

    const listed = await admin("invite", "list");
    expect(listed.out[0]).toMatch(/^ID\s+EMAIL\s+EXPIRES$/);
    expect(listed.out.slice(1).map((line) => line.split(/\s+/).slice(0, 2))).toEqual(
      expect.arrayContaining([
        [bound.id, "bound"],
        [open.id, "any"],
        [revoked.id, "any"],
      ]),
    );

    const revoke = await admin("invite", "revoke", revoked.id);
    expect(revoke).toMatchObject({ code: EXIT_OK, out: [`revoked ${revoked.id}`] });
    expect(revoke.logs).toEqual([
      expect.objectContaining({ msg: "admin.invite.revoked", inviteId: revoked.id }),
    ]);
    expect((await admin("invite", "revoke", revoked.id)).code).toBe(EXIT_FAILED);
    await expect(register("erin@example.com", password, revoked.code)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    await register("frank@example.com", password, open.code);
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const after = await admin("invite", "list");
    expect(after.out.slice(1).map((line) => line.split(/\s+/)[0])).toEqual([bound.id]);
    await register("dave@example.com", password, bound.code);
    expect((await admin("invite", "list")).out).toHaveLength(1);
  });
});
