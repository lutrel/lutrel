import { publicKeyFingerprint } from "@repo/crypto";
import type {
  MemberVault,
  UserPublicKey,
  VaultInvitation,
  VaultKeyUpdate,
  VaultMember,
  VaultMeta,
  VaultRole,
} from "@repo/schema";
import {
  canManageVault,
  userPublicKeySchema,
  vaultInvitationSchema,
  vaultMemberSchema,
} from "@repo/schema";
import { secretsStore, type Vault } from "@repo/store";
import { logError, logWarning } from "@repo/util";
import { TRPCClientError } from "@trpc/client";
import type { SharingTasksResult } from "../sync-manager";
import type { useTRPCClient } from "../util/trpc";
import {
  InvalidServerResponseError,
  isConflict,
  isPreconditionFailed,
  isRetryLater,
  isServerAnswer,
  isServerError,
  isUnauthorized,
  parseServerResponse,
} from "../util/trpc-errors";

/*
 * Sharing a vault between accounts (ADR 0001 D7), the client side. A vault key
 * reaches another member sealed to their public key from this user's keypair;
 * the member opens it, checks who sealed it and stores their own wrap.
 *
 * Public keys come from the server, which could hand out its own in place of a
 * member's, or list a member of its own. Each device pins the keys the user
 * verified (`Vault.pinPeerKey`): the invitee's when inviting and the inviter's
 * when accepting (after comparing fingerprints), any other member's when the
 * user marks them verified (`verifyMember`). Only pinned keys are sealed to or
 * opened from: an unpinned one is refused (`UnverifiedMembersError`), as is a
 * key that differs from its pin (`PeerKeyChangedError`).
 */

type TrpcClient = ReturnType<typeof useTRPCClient>;

const vaultMembersSchema = vaultMemberSchema.array();
const vaultInvitationsSchema = vaultInvitationSchema.array();

async function listMembers(trpc: TrpcClient, vaultId: string): Promise<VaultMember[]> {
  return parseServerResponse(vaultMembersSchema, await trpc.vault.members.query({ vaultId }));
}

/** What the sharing calls need: the profile's database and the server. */
export type SharingDeps = { vault: Vault; trpc: TrpcClient };

/** The server handed out a public key for a user that isn't the one this device pinned. */
export class PeerKeyChangedError extends Error {
  readonly userId: string;

  constructor(userId: string) {
    super("This person's key changed since you last shared with them. Compare their fingerprint.");
    this.userId = userId;
  }
}

/** Members whose key this device hasn't verified: nothing is sealed to (or opened from) them. */
export class UnverifiedMembersError extends Error {
  readonly emails: readonly string[];

  constructor(emails: readonly string[]) {
    super(
      `The vault's key wasn't rotated: first compare the security code with ${emails.join(", ")} and mark them verified.`,
    );
    this.emails = emails;
  }
}

/** The vault's members changed while it was being rotated, again and again. */
export class VaultMembersChangedError extends Error {
  override message = "The vault's members changed during the key rotation. Try again.";
}

/** Another device rotated the vault's key first; the sync after it brought the new key. */
export class VaultKeyRotatedElsewhereError extends Error {
  override message = "This vault's key was just rotated on another device";
}

function sameKey(a: UserPublicKey, b: UserPublicKey): boolean {
  return a.publicKey === b.publicKey && a.keyVersion === b.keyVersion;
}

/** Pin a key the user just verified; refuse one that differs from an earlier pin. */
async function pinVerifiedKey(vault: Vault, userId: string, key: UserPublicKey): Promise<void> {
  const pinned = await vault.getPeerKey(userId);
  if (!pinned) {
    await vault.pinPeerKey(userId, key);
    return;
  }
  if (!sameKey(pinned, key)) throw new PeerKeyChangedError(userId);
}

/** Whether `key` is the one pinned for `userId`; throws when another key is pinned. */
async function isPinnedKey(vault: Vault, userId: string, key: UserPublicKey): Promise<boolean> {
  const pinned = await vault.getPeerKey(userId);
  if (!pinned) return false;
  if (!sameKey(pinned, key)) throw new PeerKeyChangedError(userId);
  return true;
}

/** The signed-in user's id; sharing needs a linked profile. */
async function ownUserId(vault: Vault): Promise<string> {
  const profile = await vault.getProfile();
  if (profile?.mode !== "linked") throw new Error("Sharing needs an online account");
  return profile.userId;
}

/** Someone to invite: their current public key and its fingerprint, to compare out of band. */
export type Invitee = { email: string; publicKey: UserPublicKey; fingerprint: string };

/** Look up a user to invite by email. NOT_FOUND (from the server) when there's no such account. */
export async function lookupInvitee(trpc: TrpcClient, email: string): Promise<Invitee> {
  const publicKey = parseServerResponse(
    userPublicKeySchema,
    await trpc.user.publicKey.mutate({ email }),
  );
  return { email, publicKey, fingerprint: publicKeyFingerprint(publicKey.publicKey) };
}

/**
 * Invite `invitee` (looked up and verified with `lookupInvitee`) into a vault
 * with `role`: the vault's current key sealed to their key. Pins their key once
 * the server lists them, so a later rotation seals to the same key.
 */
export async function inviteMember(
  { vault, trpc }: SharingDeps,
  vaultId: string,
  invitee: Invitee,
  role: VaultRole,
): Promise<void> {
  const { sealedVaultKey, keyVersion } = await secretsStore.sealVaultKeyTo(
    vaultId,
    invitee.publicKey,
  );
  await trpc.vault.invite.mutate({
    vaultId,
    email: invitee.email,
    role,
    keyVersion,
    recipientKeyVersion: invitee.publicKey.keyVersion,
    senderKeyVersion: secretsStore.userKeyVersion,
    sealedVaultKey,
  });
  // The invite went through: a malformed member list only skips the pin, which
  // the user can still set by verifying the member.
  const members = await listMembers(trpc, vaultId).catch((e: unknown) => {
    if (e instanceof InvalidServerResponseError) return [];
    throw e;
  });
  const listed = members.find(
    (m) => m.email === invitee.email && m.publicKey.publicKey === invitee.publicKey.publicKey,
  );
  if (listed) {
    await pinVerifiedKey(vault, listed.userId, listed.publicKey);
    // Invited back: their key updates count again.
    await vault.markPeerRemoved(vaultId, listed.userId, false);
  }
}

/** An invite as the invitee sees it, opened: the vault's name and who invited them. */
export type OpenedInvitation = {
  invitation: VaultInvitation;
  meta: VaultMeta;
  /** The inviter's key fingerprint, for the invitee to compare out of band. */
  senderFingerprint: string;
};

/** The user's pending invites, as the server lists them (`openInvitations` opens them). */
export async function fetchInvitations(trpc: TrpcClient): Promise<VaultInvitation[]> {
  return parseServerResponse(vaultInvitationsSchema, await trpc.vault.invitations.query());
}

/**
 * Open invites. One that doesn't open (not sealed from the named inviter's
 * key, or to this keypair) is left out.
 */
export async function openInvitations(
  invitations: readonly VaultInvitation[],
): Promise<OpenedInvitation[]> {
  const opened: OpenedInvitation[] = [];
  for (const invitation of invitations) {
    try {
      const { meta } = await secretsStore.openInvitation(invitation);
      opened.push({
        invitation,
        meta,
        senderFingerprint: publicKeyFingerprint(invitation.sender.publicKey),
      });
    } catch (error) {
      logWarning(`Invite to ${invitation.vaultId} doesn't open`, error);
    }
  }
  return opened;
}

/**
 * Accept an invite: the key opened from the inviter, wrapped under this user's
 * account key and stored on the server. Pins the inviter's key (the user just
 * compared its fingerprint). The vault arrives with the next sync.
 */
export async function acceptInvitation(
  { vault, trpc }: SharingDeps,
  invitation: VaultInvitation,
): Promise<void> {
  const { sender } = invitation;
  await pinVerifiedKey(vault, sender.userId, sender);
  const { wrap } = await secretsStore.openInvitation(invitation);
  await trpc.vault.acceptKey.mutate(wrap);
}

export async function declineInvitation(trpc: TrpcClient, vaultId: string): Promise<void> {
  await trpc.vault.declineInvite.mutate({ vaultId });
}

/** A member with their key's fingerprint and whether it's the one this device pinned. */
export type MemberInfo = VaultMember & {
  fingerprint: string;
  /** `false`: the server lists another key than the one pinned for them (`PeerKeyChangedError`). */
  keyTrusted: boolean;
  /** The listed key is the one pinned for them: rotations seal to it (`verifyMember`). */
  keyVerified: boolean;
  isSelf: boolean;
};

export async function getMembers(
  { vault, trpc }: SharingDeps,
  vaultId: string,
): Promise<MemberInfo[]> {
  const self = await ownUserId(vault);
  const members = await listMembers(trpc, vaultId);
  return await Promise.all(
    members.map(async (member) => {
      const pinned = await vault.getPeerKey(member.userId);
      return {
        ...member,
        fingerprint: publicKeyFingerprint(member.publicKey.publicKey),
        keyTrusted: !pinned || sameKey(pinned, member.publicKey),
        keyVerified: !!pinned && sameKey(pinned, member.publicKey),
        isSelf: member.userId === self,
      };
    }),
  );
}

/**
 * Pin `publicKey` for `userId` after the user compared its fingerprint with
 * them: rotations seal to it, key updates from them are accepted. Replaces a
 * key pinned before (the user verified the changed one).
 */
export async function verifyMember(
  vault: Vault,
  userId: string,
  publicKey: UserPublicKey,
): Promise<void> {
  await vault.pinPeerKey(userId, {
    keyVersion: publicKey.keyVersion,
    publicKey: publicKey.publicKey,
  });
}

export async function setMemberRole(
  trpc: TrpcClient,
  vaultId: string,
  userId: string,
  role: VaultRole,
): Promise<void> {
  await trpc.vault.setMemberRole.mutate({ vaultId, userId, role });
}

export async function transferOwnership(
  trpc: TrpcClient,
  vaultId: string,
  userId: string,
): Promise<void> {
  await trpc.vault.transferOwnership.mutate({ vaultId, userId });
}

/**
 * Remove a member (or withdraw an invite), then rotate the vault's key right
 * away so they can't read what's written from now on. Should the rotation
 * fail, the server keeps the vault marked and the next sync of a manager
 * retries it (`rotationsDue`). Resolves the rotation's failure when the user
 * can fix it (`UnverifiedMembersError`, `PeerKeyChangedError`): the removal
 * itself went through.
 */
export async function removeMember(
  deps: SharingDeps,
  vaultId: string,
  userId: string,
): Promise<Error | undefined> {
  await deps.trpc.vault.removeMember.mutate({ vaultId, userId });
  // They still know the current key: no key update sealed by them is taken for this vault.
  await deps.vault.markPeerRemoved(vaultId, userId);
  try {
    await rotateVault(deps, vaultId);
  } catch (error) {
    if (error instanceof UnverifiedMembersError || error instanceof PeerKeyChangedError) {
      return error;
    }
    logWarning(`Rotation after removing a member of ${vaultId} failed; retried on sync`, error);
  }
  return undefined;
}

/**
 * Leave a shared vault: it goes from this device right away; its unsent
 * changes are kept aside to copy elsewhere (`getRevokedVaults`).
 */
export async function leaveVault({ vault, trpc }: SharingDeps, vaultId: string): Promise<void> {
  await trpc.vault.leave.mutate({ vaultId });
  await vault.removeVault(vaultId, { keepUnsent: true });
}

/**
 * Rotate a vault's key (ADR 0001 D7; owners and managers): a new key for
 * everything written from now on, the old one kept under it for the history,
 * and, for a linked profile, the new key sealed to every other member, each
 * one's key verified on this device (`UnverifiedMembersError` else); the
 * personal vault's is sealed to nobody. The device notes the rotation before
 * the server sees it, so the re-encryption of the live records carries on with
 * a later sync should this stop halfway.
 * Doesn't sync: the caller does (`syncFresh`), or the round that called it
 * runs again, after loading the new key (`reloadVaultKeys`); a local vault then
 * re-encrypts its records (`reencryptForPush`). Resolves the vault as rotated.
 *
 * A member list that moved on meanwhile (PRECONDITION_FAILED) is fetched again
 * once; CONFLICT means another rotation won (`VaultKeyRotatedElsewhereError`).
 */
export async function rotateVault(
  deps: { vault: Vault; trpc: TrpcClient | null },
  vaultId: string,
): Promise<MemberVault> {
  const { vault: store, trpc } = deps;
  const vault = (await store.getVaults()).find((v) => v.vaultId === vaultId);
  if (!vault) throw new Error(`No vault ${vaultId}`);

  for (let attempt = 0; ; attempt++) {
    const members =
      trpc && vault.kind !== "personal" ? await otherMembers({ vault: store, trpc }, vaultId) : [];
    const { previousKey, memberKeys, ...rotated } = await secretsStore.rotateVaultKey(
      vault,
      members,
    );
    const next: MemberVault = {
      ...vault,
      ...rotated,
      previousKeys: [...vault.previousKeys, previousKey],
    };
    await store.setRekeyTarget(vaultId, next.keyVersion);

    const request = {
      ...rotated,
      previousKey,
      senderKeyVersion: secretsStore.userKeyVersion,
      memberKeys,
    };
    if (trpc && !(await sendRotation({ vault: store, trpc }, next, request, attempt === 0)))
      continue;
    // In place before the sync: its push re-encrypts the records under the new key.
    await store.saveVault(next);
    return next;
  }
}

/** Resolves `false` when the member list moved on and the first try should be made again. */
async function sendRotation(
  { vault: store, trpc }: SharingDeps,
  next: MemberVault,
  request: Parameters<TrpcClient["vault"]["rotateKey"]["mutate"]>[0],
  firstTry: boolean,
): Promise<boolean> {
  try {
    await trpc.vault.rotateKey.mutate(request);
    return true;
  } catch (e) {
    // Refused (not just unanswered): the vault stays at its key, so must its records.
    if (isServerAnswer(e) && !isServerError(e) && !isRetryLater(e)) {
      await store.clearRekeyTarget(next.vaultId, next.keyVersion);
    }
    if (isPreconditionFailed(e)) {
      if (firstTry) return false;
      throw new VaultMembersChangedError();
    }
    if (isConflict(e)) throw new VaultKeyRotatedElsewhereError();
    throw e;
  }
}

/**
 * Every other member and invitee with their public key. Throws unless each key
 * is the one pinned for them: the server could list a member of its own.
 */
async function otherMembers(deps: SharingDeps, vaultId: string) {
  const self = await ownUserId(deps.vault);
  const others = (await listMembers(deps.trpc, vaultId)).filter((m) => m.userId !== self);
  const pinned = await Promise.all(
    others.map((m) => isPinnedKey(deps.vault, m.userId, m.publicKey)),
  );
  const unverified = others.filter((_, i) => !pinned[i]).map((m) => m.email);
  if (unverified.length > 0) throw new UnverifiedMembersError(unverified);
  return others;
}

/** What a pull hands the client to do for sharing (`record.sync`). */
export type SharingTasks = { keyUpdates: VaultKeyUpdate[]; rotationsDue: string[] };

/** Tasks that failed, by `vaultId/keyVersion`, per profile: not retried on every sync of this session. */
const failedTasks = new WeakMap<Vault, Set<string>>();

function failedTasksOf(vault: Vault): Set<string> {
  let failed = failedTasks.get(vault);
  if (!failed) {
    failed = new Set();
    failedTasks.set(vault, failed);
  }
  return failed;
}

/** The sender of a key update isn't someone who may hand out this vault's keys. */
export class UntrustedKeySenderError extends Error {
  override message = "The new vault key wasn't sealed by a verified current owner or manager";
}

/**
 * A request that didn't get through or whose session was rejected: about the
 * connection, not the task, so it ends the tasks without counting against one.
 */
function isRequestFailure(error: unknown): boolean {
  if (error instanceof InvalidServerResponseError) return true;
  return error instanceof TRPCClientError && (!isServerAnswer(error) || isUnauthorized(error));
}

/**
 * Whether `sender` may hand out the vault's keys: not removed by this device
 * (they'd still know the key before the rotation and could chain a forged one
 * to it), their key verified here, and listed by the server as an active owner
 * or manager with this public key. The listing is the server's word; together
 * with the pins it means a server forging a rotation with a former member must
 * also lie about the membership to every device that didn't see the removal.
 */
async function trustedSender(
  deps: SharingDeps,
  update: VaultKeyUpdate,
  members: Map<string, VaultMember[]>,
): Promise<boolean> {
  const { vaultId, sender } = update;
  if (await deps.vault.isPeerRemoved(vaultId, sender.userId)) return false;
  if (!(await isPinnedKey(deps.vault, sender.userId, sender))) return false;
  let listed = members.get(vaultId);
  if (!listed) {
    listed = await listMembers(deps.trpc, vaultId);
    members.set(vaultId, listed);
  }
  const member = listed.find((m) => m.userId === sender.userId);
  return (
    member !== undefined &&
    member.status === "active" &&
    canManageVault(member.role) &&
    member.publicKey.publicKey === sender.publicKey &&
    member.publicKey.keyVersion === sender.keyVersion
  );
}

/**
 * Carry out what a pull asked for: accept the newer keys sealed to this user
 * (from a current owner or manager whose key matches its pin, checked down the
 * chain to the held key), and rotate the vaults that lost a member. A task
 * that fails is logged and left for the next session; a lost connection or
 * session ends the tasks (rethrown) without counting against them. Resolves
 * whether anything changed on the server (the caller syncs again) and the
 * vaults whose due rotation didn't go through (failed now or earlier in this
 * session): the vault UI shows them as "rotation pending".
 */
export async function runSharingTasks(
  deps: SharingTaskDeps,
  tasks: SharingTasks,
): Promise<SharingTasksResult> {
  const failed = failedTasksOf(deps.vault);
  const accepted = await acceptKeyUpdates(deps, tasks.keyUpdates, failed);
  const { changed, rotationsPending } = await runDueRotations(deps, tasks.rotationsDue, failed);
  return { changed: accepted || changed, rotationsPending };
}

type SharingTaskDeps = SharingDeps & { reloadVaultKeys: (vaults: readonly MemberVault[]) => void };

/** Resolves whether anything changed on the server. */
async function acceptKeyUpdates(
  deps: SharingDeps,
  updates: readonly VaultKeyUpdate[],
  failed: Set<string>,
): Promise<boolean> {
  const members = new Map<string, VaultMember[]>();
  let changed = false;
  for (const update of updates) {
    const task = `${update.vaultId}/${update.keyVersion}`;
    if (failed.has(task)) continue;
    if (await acceptKeyUpdate(deps, update, members)) changed = true;
    else failed.add(task);
  }
  return changed;
}

/** Resolves whether anything changed on the server; `false` for a task that failed. */
async function acceptKeyUpdate(
  deps: SharingDeps,
  update: VaultKeyUpdate,
  members: Map<string, VaultMember[]>,
): Promise<boolean> {
  try {
    if (!(await trustedSender(deps, update, members))) throw new UntrustedKeySenderError();
    const wrap = await secretsStore.openKeyUpdate(update);
    await deps.trpc.vault.acceptKey.mutate(wrap);
    return true;
  } catch (error) {
    if (isRequestFailure(error)) throw error;
    // Resealed meanwhile: the next pull brings the newer key.
    if (isConflict(error)) return true;
    logError(`The new key of vault ${update.vaultId} can't be accepted`, error);
    return false;
  }
}

async function runDueRotations(
  deps: SharingTaskDeps,
  vaultIds: readonly string[],
  failed: Set<string>,
): Promise<SharingTasksResult> {
  const vaults = new Map((await deps.vault.getVaults()).map((v) => [v.vaultId, v]));
  const rotationsPending: string[] = [];
  let changed = false;
  for (const vaultId of vaultIds) {
    const vault = vaults.get(vaultId);
    const outcome = vault && (await runDueRotation(deps, vault, failed));
    if (outcome === "rotated") changed = true;
    if (outcome === "pending") rotationsPending.push(vaultId);
  }
  return { changed, rotationsPending };
}

/** `pending`: the rotation didn't go through, now or earlier in this session. */
async function runDueRotation(
  deps: SharingTaskDeps,
  vault: MemberVault,
  failed: Set<string>,
): Promise<"rotated" | "pending" | "refused"> {
  const { vaultId } = vault;
  const task = `${vaultId}/${vault.keyVersion}`;
  // Refused, not pending: nobody else holds the personal vault's key.
  if (vault.kind === "personal") {
    if (!failed.has(task))
      logWarning(`The server asked to rotate the personal vault ${vaultId}; refused`);
    failed.add(task);
    return "refused";
  }
  if (failed.has(task)) return "pending";
  try {
    await rotateVault(deps, vaultId);
    // The push of the next round re-encrypts the records under the new key.
    deps.reloadVaultKeys(await deps.vault.getVaults());
    return "rotated";
  } catch (error) {
    // Another manager rotated first: nothing left to do.
    if (error instanceof VaultKeyRotatedElsewhereError) return "rotated";
    if (isRequestFailure(error)) throw error;
    failed.add(task);
    logError(`Vault ${vaultId} needs a key rotation, which failed`, error);
    return "pending";
  }
}

/** Forget the profile's failed tasks (e.g. after the user verified a changed key). */
export function resetSharingTasks(vault: Vault): void {
  failedTasks.delete(vault);
}
