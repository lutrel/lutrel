import {
  createUserKeyPair,
  getPasswordKekParams,
  rotateVaultKey,
  sealVaultKey,
  setPasswordKekParams,
  unwrapUserPrivateKey,
  unwrapVaultKey,
} from "@repo/crypto";
import type { MemberVault, RecordData, VaultKeyUpdate } from "@repo/schema";
import { secretsStore, Vault } from "@repo/store";
import { createTestDriver } from "@repo/store/testing";
import { TRPCClientError } from "@trpc/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateLocalVault } from "../src/account/create-local-vault";
import { RecordRepository } from "../src/records/record-repository";
import { decryptRecord } from "../src/util/decrypt-record";
import { copyRevokedRecords, getRevokedVaults } from "../src/vaults/revoked";
import {
  getMembers,
  PeerKeyChangedError,
  removeMember,
  rotateVault,
  runSharingTasks,
  type SharingDeps,
  UnverifiedMembersError,
  verifyMember,
} from "../src/vaults/sharing";

// The client side of sharing (ADR 0001 D7): what a pull's sharing tasks do,
// and rescuing unsent changes from a vault the user lost.

const SELF = "0199a3c4-0000-7000-8000-000000000001";
const ALICE = "0199a3c4-0000-7000-8000-000000000002";

let local: Awaited<ReturnType<typeof generateLocalVault>>;
let work: MemberVault;
let vault: Vault;

function otherUser() {
  const accountKey = crypto.getRandomValues(new Uint8Array(32));
  const keyPair = createUserKeyPair(accountKey);
  const privateKey = unwrapUserPrivateKey(accountKey, keyPair);
  return { keyPair, secret: { privateKey, publicKey: keyPair.publicKey } };
}

const previousParams = getPasswordKekParams();
beforeAll(async () => {
  setPasswordKekParams({ t: 1, m: 8, p: 1 });
  local = await generateLocalVault("pw");
  secretsStore.unlockWithAccountKey(local.accountKey);
  secretsStore.loadUserKeyPair(local.material.userKeyPair);
  work = { ...secretsStore.createVault({ name: "Team" }), kind: "shared", role: "manage" };
});
afterAll(() => {
  secretsStore.lock();
  setPasswordKekParams(previousParams);
});

beforeEach(async () => {
  secretsStore.loadVaultKeys([...local.vaults, work]);
  vault = new Vault(createTestDriver());
  const { recoveryVerifier: _, ...recoveryWrap } = local.recovery;
  await vault.setAccountKeyMaterial(local.material, [...local.vaults, work], {
    profile: { profileId: "p-1", mode: "linked", email: "me@example.com", userId: SELF },
    recoveryWrap,
  });
});
afterEach(async () => {
  await vault.destroy();
});

function fakeTrpc(members: unknown[] = []) {
  return {
    vault: {
      acceptKey: { mutate: vi.fn(async () => undefined) },
      rotateKey: { mutate: vi.fn(async () => undefined) },
      removeMember: { mutate: vi.fn(async () => undefined) },
      members: { query: vi.fn(async () => members) },
    },
  };
}

function deps(trpc: ReturnType<typeof fakeTrpc>) {
  return {
    vault,
    trpc: trpc as unknown as SharingDeps["trpc"],
    reloadVaultKeys: vi.fn((vaults: readonly MemberVault[]) => {
      secretsStore.loadVaultKeys(vaults);
    }),
  };
}

/** Alice rotates the team vault and seals the new key to this user, as the server hands it out. */
async function rotatedByAlice(alice = otherUser(), sealer = alice) {
  const aliceAccountKey = crypto.getRandomValues(new Uint8Array(32));
  const currentKey = unwrapVaultKey(local.accountKey, work);
  const next = rotateVaultKey(aliceAccountKey, currentKey, work.vaultId, 1, { name: "Team" });
  const newKey = unwrapVaultKey(aliceAccountKey, next);
  const update: VaultKeyUpdate = {
    vaultId: work.vaultId,
    keyVersion: 2,
    recipientKeyVersion: 1,
    sealedVaultKey: await sealVaultKey(
      sealer.secret,
      local.material.userKeyPair.publicKey,
      newKey,
      work.vaultId,
      2,
    ),
    sender: { userId: ALICE, ...alice.keyPair },
    links: [next.previousKey],
  };
  return { update, newKey, alice };
}

/** The server's member list with Alice as an active manager holding `key`. */
function aliceManages(key: { keyVersion: number; publicKey: string }, role = "manage") {
  return [{ userId: ALICE, email: "alice@example.com", role, status: "active", publicKey: key }];
}

const selfListed = () => ({
  userId: SELF,
  email: "me@example.com",
  role: "owner",
  status: "active",
  publicKey: { keyVersion: 1, publicKey: local.material.userKeyPair.publicKey },
});

describe("runSharingTasks", () => {
  it("accepts a newer key sealed by a verified member", async () => {
    const alice = otherUser();
    await vault.pinPeerKey(ALICE, alice.keyPair);
    const trpc = fakeTrpc(aliceManages(alice.keyPair));
    const { update, newKey } = await rotatedByAlice(alice);

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [update], rotationsDue: [] }),
    ).toMatchObject({ changed: true });

    const [wrap] = trpc.vault.acceptKey.mutate.mock.calls[0] as unknown as [MemberVault];
    expect(wrap).toMatchObject({ vaultId: work.vaultId, keyVersion: 2 });
    expect(unwrapVaultKey(local.accountKey, wrap)).toEqual(newKey);
  });

  it("refuses a key from a manager this device never verified, without pinning them", async () => {
    // A server listing a manager of its own, handing out a key it knows.
    const ghost = otherUser();
    const trpc = fakeTrpc(aliceManages(ghost.keyPair));
    const { update } = await rotatedByAlice(ghost);

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [update], rotationsDue: [] }),
    ).toMatchObject({ changed: false });
    expect(trpc.vault.acceptKey.mutate).not.toHaveBeenCalled();
    expect(await vault.getPeerKey(ALICE)).toBeNull();
  });

  it("refuses a key from a sender whose key differs from the pinned one", async () => {
    const alice = otherUser();
    const trpc = fakeTrpc(aliceManages(alice.keyPair));
    // A server pairing Alice's name with its own keypair.
    await vault.pinPeerKey(ALICE, otherUser().keyPair);
    const { update } = await rotatedByAlice(alice);

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [update], rotationsDue: [] }),
    ).toMatchObject({ changed: false });
    expect(trpc.vault.acceptKey.mutate).not.toHaveBeenCalled();
  });

  it("refuses a key not sealed by the named sender", async () => {
    const alice = otherUser();
    await vault.pinPeerKey(ALICE, alice.keyPair);
    const trpc = fakeTrpc(aliceManages(alice.keyPair));
    const { update } = await rotatedByAlice(alice, otherUser());

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [update], rotationsDue: [] }),
    ).toMatchObject({ changed: false });
    expect(trpc.vault.acceptKey.mutate).not.toHaveBeenCalled();
  });

  it.each([
    ["isn't listed as a member", () => []],
    [
      "is only a writer",
      (key: { keyVersion: number; publicKey: string }) => aliceManages(key, "write"),
    ],
    [
      "is listed with another key",
      () => aliceManages({ keyVersion: 1, publicKey: otherUser().keyPair.publicKey }),
    ],
  ])("refuses a key from a sender who %s", async (_label, listing) => {
    const alice = otherUser();
    await vault.pinPeerKey(ALICE, alice.keyPair);
    const trpc = fakeTrpc(listing(alice.keyPair));
    const { update } = await rotatedByAlice(alice);

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [update], rotationsDue: [] }),
    ).toMatchObject({ changed: false });
    expect(trpc.vault.acceptKey.mutate).not.toHaveBeenCalled();
  });

  it("refuses a key from a former member this device removed, even if the server lists them", async () => {
    // Alice was removed here: she knows key 1 and could chain a forged key 2 to it.
    const alice = otherUser();
    await vault.pinPeerKey(ALICE, alice.keyPair);
    await vault.markPeerRemoved(work.vaultId, ALICE);
    const trpc = fakeTrpc(aliceManages(alice.keyPair));
    const { update } = await rotatedByAlice(alice);

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [update], rotationsDue: [] }),
    ).toMatchObject({ changed: false });
    expect(trpc.vault.acceptKey.mutate).not.toHaveBeenCalled();
  });

  it("ends the tasks on a request that didn't get through, without counting it as failed", async () => {
    const alice = otherUser();
    await vault.pinPeerKey(ALICE, alice.keyPair);
    const trpc = fakeTrpc(aliceManages(alice.keyPair));
    trpc.vault.acceptKey.mutate.mockRejectedValueOnce(new TRPCClientError("fetch failed"));
    const { update } = await rotatedByAlice(alice);
    const d = deps(trpc);

    await expect(runSharingTasks(d, { keyUpdates: [update], rotationsDue: [] })).rejects.toThrow(
      "fetch failed",
    );
    // Tried again on the next round.
    expect(await runSharingTasks(d, { keyUpdates: [update], rotationsDue: [] })).toMatchObject({
      changed: true,
    });
  });

  it("rotates a vault that lost a member, sealing the new key to the members left", async () => {
    const bob = otherUser();
    await vault.pinPeerKey(ALICE, bob.keyPair);
    const trpc = fakeTrpc([
      selfListed(),
      { userId: ALICE, email: "a@x.org", role: "write", status: "active", publicKey: bob.keyPair },
    ]);
    const d = deps(trpc);

    expect(
      await runSharingTasks(d, { keyUpdates: [], rotationsDue: [work.vaultId] }),
    ).toMatchObject({ changed: true });

    const [input] = trpc.vault.rotateKey.mutate.mock.calls[0] as unknown as [
      { keyVersion: number; memberKeys: { userId: string }[]; senderKeyVersion: number },
    ];
    expect(input).toMatchObject({ keyVersion: 2, senderKeyVersion: 1 });
    expect(input.memberKeys.map((m) => m.userId)).toEqual([ALICE]);
    expect((await vault.getVaults()).find((v) => v.vaultId === work.vaultId)?.keyVersion).toBe(2);
    expect(await vault.getRekeyTargets()).toEqual({ [work.vaultId]: 2 });
    expect(d.reloadVaultKeys).toHaveBeenCalled();
    expect(secretsStore.currentKeyVersion(work.vaultId)).toBe(2);
  });
});

describe("rotating to verified members only", () => {
  const ghostListed = (key: { keyVersion: number; publicKey: string }) => ({
    userId: ALICE,
    email: "ghost@example.com",
    role: "read",
    status: "active",
    publicKey: key,
  });

  it("aborts on a member this device never verified, sealing nothing and pinning nothing", async () => {
    const ghost = otherUser();
    const trpc = fakeTrpc([selfListed(), ghostListed(ghost.keyPair)]);

    await expect(rotateVault(deps(trpc), work.vaultId)).rejects.toBeInstanceOf(
      UnverifiedMembersError,
    );
    expect(trpc.vault.rotateKey.mutate).not.toHaveBeenCalled();
    expect(await vault.getPeerKey(ALICE)).toBeNull();
    expect(await vault.getRekeyTargets()).toEqual({});
  });

  it("aborts on a member listed with another key than the verified one", async () => {
    await vault.pinPeerKey(ALICE, otherUser().keyPair);
    const trpc = fakeTrpc([selfListed(), ghostListed(otherUser().keyPair)]);

    await expect(rotateVault(deps(trpc), work.vaultId)).rejects.toBeInstanceOf(PeerKeyChangedError);
    expect(trpc.vault.rotateKey.mutate).not.toHaveBeenCalled();
  });

  it("leaves a ghost member in rotationsDue without a rotation", async () => {
    const trpc = fakeTrpc([selfListed(), ghostListed(otherUser().keyPair)]);

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [], rotationsDue: [work.vaultId] }),
    ).toEqual({ changed: false, rotationsPending: [work.vaultId] });
    expect(trpc.vault.rotateKey.mutate).not.toHaveBeenCalled();
    // Not retried this session, still pending.
    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [], rotationsDue: [work.vaultId] }),
    ).toEqual({ changed: false, rotationsPending: [work.vaultId] });
  });

  it("refuses the personal vault in rotationsDue", async () => {
    const trpc = fakeTrpc([selfListed(), ghostListed(otherUser().keyPair)]);
    const personal = local.vaults.find((v) => v.kind === "personal")!;

    expect(
      await runSharingTasks(deps(trpc), { keyUpdates: [], rotationsDue: [personal.vaultId] }),
    ).toEqual({ changed: false, rotationsPending: [] });
    expect(trpc.vault.rotateKey.mutate).not.toHaveBeenCalled();
  });

  it("seals the personal vault's rotated key to nobody, whatever members the server lists", async () => {
    const ghost = otherUser();
    await vault.pinPeerKey(ALICE, ghost.keyPair);
    const trpc = fakeTrpc([selfListed(), ghostListed(ghost.keyPair)]);
    const personal = local.vaults.find((v) => v.kind === "personal")!;

    await rotateVault(deps(trpc), personal.vaultId);

    expect(trpc.vault.members.query).not.toHaveBeenCalled();
    const [input] = trpc.vault.rotateKey.mutate.mock.calls[0] as unknown as [
      { memberKeys: unknown[] },
    ];
    expect(input.memberKeys).toEqual([]);
  });

  it("surfaces an unverified member when removing someone, after the removal", async () => {
    const trpc = fakeTrpc([selfListed(), ghostListed(otherUser().keyPair)]);

    expect(await removeMember(deps(trpc), work.vaultId, "someone")).toBeInstanceOf(
      UnverifiedMembersError,
    );
    expect(trpc.vault.removeMember.mutate).toHaveBeenCalled();
    expect(trpc.vault.rotateKey.mutate).not.toHaveBeenCalled();
  });

  it("rotates once the user verified the member", async () => {
    const bob = otherUser();
    const trpc = fakeTrpc([selfListed(), ghostListed(bob.keyPair)]);
    const [listed] = (await getMembers(deps(trpc), work.vaultId)).filter((m) => !m.isSelf);
    expect(listed).toMatchObject({ keyTrusted: true, keyVerified: false });

    await verifyMember(vault, listed!.userId, listed!.publicKey);

    expect((await getMembers(deps(trpc), work.vaultId)).find((m) => !m.isSelf)).toMatchObject({
      keyVerified: true,
    });
    await rotateVault(deps(trpc), work.vaultId);
    const [input] = trpc.vault.rotateKey.mutate.mock.calls[0] as unknown as [
      { memberKeys: { userId: string }[] },
    ];
    expect(input.memberKeys.map((m) => m.userId)).toEqual([ALICE]);
  });
});

describe("revoked vaults", () => {
  const login = (title: string) => ({ type: "login", title }) as RecordData;

  it("keeps the unsent edits of a lost vault and copies them into the personal vault", async () => {
    const records = new RecordRepository(vault);
    await records.create(login("Shared login"), work.vaultId);
    // The next pull no longer lists the vault: access was revoked.
    await vault.applySync({
      records: [],
      vaults: local.vaults,
      cursors: {},
      serverTimestamp: new Date().toISOString(),
    });
    expect(await records.getAll(work.vaultId)).toEqual([]);

    const [revoked] = await getRevokedVaults(vault);
    expect(revoked).toMatchObject({
      vaultId: work.vaultId,
      name: "Team",
      unreadable: 0,
      records: [{ payload: expect.objectContaining({ title: "Shared login" }) }],
    });

    expect(await copyRevokedRecords({ vault }, work.vaultId)).toBe(1);
    const copied = await records.getAll(local.vaults[0]!.vaultId);
    expect(copied.map((row) => (decryptRecord(row) as { title: string }).title)).toEqual([
      "Shared login",
    ]);
    expect(await getRevokedVaults(vault)).toEqual([]);
    // Queued for the server like any new record.
    expect(await vault.countPendingChanges()).toBe(1);
  });

  it("refuses to copy into a vault the user can't write to", async () => {
    const records = new RecordRepository(vault);
    await records.create(login("Shared login"), work.vaultId);
    const readOnly: MemberVault = { ...work, vaultId: crypto.randomUUID(), role: "read" };
    await vault.applySync({
      records: [],
      vaults: [...local.vaults, readOnly],
      cursors: {},
      serverTimestamp: new Date().toISOString(),
    });

    await expect(copyRevokedRecords({ vault }, work.vaultId, readOnly.vaultId)).rejects.toThrow(
      "vault you can edit",
    );
    // Still kept for another try.
    expect(await getRevokedVaults(vault)).toHaveLength(1);
  });
});
