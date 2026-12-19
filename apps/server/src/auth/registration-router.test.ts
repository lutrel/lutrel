import { createVault } from "@repo/crypto";
import { db, userKeyPairsTable, usersTable, vaultMembersTable, vaultsTable } from "@repo/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { truncateAll } from "../../test/setup/db-helpers";
import { clientStartRegistration } from "../../test/setup/opaque-client";
import { buildTestContext } from "../../test/setup/test-context";
import { buildRegistrationKeys } from "../../test/setup/user-keys";
import { redis } from "../redis";
import { appRouter } from "../router";
import { createCallerFactory } from "../trpc";
import { createInvite, getInvite } from "../util/redis-utils";

const createCaller = createCallerFactory(appRouter);

async function runRegistration(
  email: string,
  password: string,
  invite?: string,
  vaultId?: string,
  publicKey?: string,
  extraVaults?: (accountKey: Uint8Array) => ReturnType<typeof createVault>[],
) {
  const caller = createCaller(buildTestContext(undefined));
  const started = await clientStartRegistration(password, email);
  const { registrationResponse } = await caller.register.startRegistration({
    email,
    registrationRequest: started.registrationRequest,
    invite,
  });
  const { registrationRecord, exportKey } = await started.finish(registrationResponse);
  const keys = await buildRegistrationKeys(exportKey);
  const { userKeys } = keys;
  const userKeyPair = { ...keys.userKeyPair, publicKey: publicKey ?? keys.userKeyPair.publicKey };
  const personalVault = { ...keys.personalVault, vaultId: vaultId ?? keys.personalVault.vaultId };
  await caller.register.finishRegistration({
    email,
    registrationRecord,
    userKeys,
    personalVault,
    userKeyPair,
    vaults: extraVaults?.(keys.accountKey),
    invite,
  });
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

describe("registrationRouter — edge cases", () => {
  it("startRegistration → FORBIDDEN when REGISTRATION_DISABLED=true", async () => {
    process.env.REGISTRATION_DISABLED = "true";
    try {
      const caller = createCaller(buildTestContext(undefined));
      const started = await clientStartRegistration("x", "x@y.zz");
      await expect(
        caller.register.startRegistration({
          email: "x@y.zz",
          registrationRequest: started.registrationRequest,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      delete process.env.REGISTRATION_DISABLED;
    }
  });

  it("duplicate-email registration is a no-op at the users table (onConflictDoNothing)", async () => {
    const email = "dupe@example.com";
    await runRegistration(email, "first-password");
    await runRegistration(email, "different-password").catch(() => undefined);

    const users = await db.select().from(usersTable);
    expect(users).toHaveLength(1);
  });

  it("creates the personal vault with its owner membership", async () => {
    await runRegistration("alice@example.com", "pw");

    const [user] = await db.select().from(usersTable);
    const [vault] = await db.select().from(vaultsTable);
    expect(vault).toMatchObject({ ownerId: user!.userId, kind: "personal", keyVersion: 1 });
    expect(await db.select().from(vaultMembersTable)).toEqual([
      expect.objectContaining({ vaultId: vault!.vaultId, userId: user!.userId, role: "owner" }),
    ]);
  });

  it("finishRegistration → BAD_REQUEST when the vaultId is taken, and rolls back the new user", async () => {
    await runRegistration("alice@example.com", "pw");
    const [taken] = await db.select().from(vaultsTable);

    await expect(
      runRegistration("bob@example.com", "pw", undefined, taken!.vaultId),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.select().from(usersTable)).toHaveLength(1);
    expect(await db.select().from(vaultsTable)).toHaveLength(1);
    expect(await db.select().from(vaultMembersTable)).toHaveLength(1);
  });

  it("stores the user's keypair (first key version)", async () => {
    await runRegistration("alice@example.com", "pw");

    const [user] = await db.select().from(usersTable);
    expect(await db.select().from(userKeyPairsTable)).toEqual([
      expect.objectContaining({ userId: user!.userId, keyVersion: 1 }),
    ]);
  });

  it("finishRegistration → BAD_REQUEST when the public key is taken, and rolls back the new user", async () => {
    await runRegistration("alice@example.com", "pw");
    const [taken] = await db.select().from(userKeyPairsTable);

    await expect(
      runRegistration("bob@example.com", "pw", undefined, undefined, taken!.publicKey),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.select().from(usersTable)).toHaveLength(1);
    expect(await db.select().from(vaultsTable)).toHaveLength(1);
    expect(await db.select().from(userKeyPairsTable)).toHaveLength(1);
  });

  it("creates the other vaults of a linked local vault, owned by the new user", async () => {
    let work: ReturnType<typeof createVault> | undefined;
    await runRegistration("alice@example.com", "pw", undefined, undefined, undefined, (key) => {
      work = createVault(key, { name: "Work" });
      return [work];
    });

    const [user] = await db.select().from(usersTable);
    const vaults = await db.select().from(vaultsTable);
    expect(vaults).toHaveLength(2);
    expect(vaults.find((v) => v.vaultId === work!.vaultId)).toMatchObject({
      ownerId: user!.userId,
      kind: "shared",
      encryptedMeta: work!.encryptedMeta,
    });
    expect(
      await db.select().from(vaultMembersTable).where(eq(vaultMembersTable.vaultId, work!.vaultId)),
    ).toEqual([
      expect.objectContaining({
        userId: user!.userId,
        role: "owner",
        encryptedVaultKey: work!.encryptedVaultKey,
      }),
    ]);
  });

  it("finishRegistration → BAD_REQUEST when a vault is named twice, and rolls back the new user", async () => {
    await expect(
      runRegistration("alice@example.com", "pw", undefined, undefined, undefined, (key) => {
        const twice = createVault(key, { name: "Twice" });
        return [twice, twice];
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.select().from(usersTable)).toHaveLength(0);
    expect(await db.select().from(vaultsTable)).toHaveLength(0);
  });

  it("finishRegistration → BAD_REQUEST on malformed userKeys (Zod)", async () => {
    const caller = createCaller(buildTestContext(undefined));
    await expect(
      caller.register.finishRegistration({
        email: "alice@example.com",
        registrationRecord: "AAAA",
        // @ts-expect-error — passing a partial userKeys to trigger schema rejection.
        userKeys: { recoveryKekSalt: "too-short" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("registrationRouter — invites while REGISTRATION_DISABLED=true", () => {
  beforeEach(() => {
    process.env.REGISTRATION_DISABLED = "true";
    return () => {
      delete process.env.REGISTRATION_DISABLED;
    };
  });

  it("valid invite registers the user and is consumed", async () => {
    const { code: invite } = await createInvite();
    await runRegistration("invited@example.com", "pw-pw-pw-pw", invite);

    expect(await db.select().from(usersTable)).toHaveLength(1);
    expect(await getInvite(invite)).toBeUndefined();
  });

  it("invite is single use", async () => {
    const { code: invite } = await createInvite();
    await runRegistration("first@example.com", "pw-pw-pw-pw", invite);

    await expect(
      runRegistration("second@example.com", "pw-pw-pw-pw", invite),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.select().from(usersTable)).toHaveLength(1);
  });

  it("unknown invite → FORBIDDEN", async () => {
    await expect(runRegistration("x@example.com", "pw-pw-pw-pw", "nope")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("email-bound invite rejects a different email", async () => {
    const { code: invite } = await createInvite({ email: "bob@example.com" });

    await expect(runRegistration("eve@example.com", "pw-pw-pw-pw", invite)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await getInvite(invite)).toEqual({ email: "bob@example.com" });
  });

  it("email-bound invite accepts its email case-insensitively", async () => {
    const { code: invite } = await createInvite({ email: "bob@example.com" });
    await runRegistration("Bob@Example.com", "pw-pw-pw-pw", invite);

    expect(await db.select().from(usersTable)).toHaveLength(1);
  });

  it("stores only a hash of the code", async () => {
    const { code: invite } = await createInvite();
    const keys = await redis.keys("invite:*");

    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(invite);
  });
});
