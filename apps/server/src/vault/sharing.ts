import { decryptEmail, hashEmail } from "@repo/crypto";
import { db, userKeyPairsTable, usersTable, vaultMembersTable, vaultsTable } from "@repo/db";
import {
  acceptVaultKeyInputSchema,
  canAssignRole,
  inviteMemberInputSchema,
  MAX_PENDING_INVITES_FROM_ONE_SENDER,
  MAX_PENDING_INVITES_PER_INVITEE,
  MAX_PENDING_INVITES_PER_SENDER,
  MAX_VAULT_MEMBERS,
  MAX_VAULTS_PER_USER,
  setMemberRoleInputSchema,
  VAULT_MANAGE_ROLES,
  type VaultInvitation,
  type VaultMember,
  type VaultRole,
  vaultIdInputSchema,
  vaultInvitationSchema,
  vaultMemberInputSchema,
  vaultMemberSchema,
  vaultRoleSchema,
} from "@repo/schema";
import { toBase64 } from "@repo/util";
import { TRPCError } from "@trpc/server";
import { and, count, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import z from "zod";
import { verifiedProcedure } from "../auth/auth-middleware";
import { emitRecordsChanged } from "../events/record-events";
import { recordRateLimited } from "../metrics";
import { serverKey } from "../opaque";
import { ownedUsage, STORAGE_QUOTA_BYTES } from "../record/quota";
import { isUniqueViolation } from "../util/general";
import { claimAccountLookup } from "../util/redis-utils";
import {
  currentKeyPairVersions,
  currentPublicKeys,
  type DbExecutor,
  keepOwnerIdActive,
  lockUserThenVaults,
  lockVaultForRole,
  notifyVaultMembers,
  requireVaultRole,
} from "./access";

/*
 * The vault key never reaches the server: an invite carries it sealed to the invitee's public key.
 * Roles, leaving and the rotation after it: docs/architecture/vaults-and-sync.md (Sharing), ADR 0001 D7.
 */

const ANY_ROLE = vaultRoleSchema.options;

function memberIs(vaultId: string, userId: string) {
  return and(eq(vaultMembersTable.vaultId, vaultId), eq(vaultMembersTable.userId, userId));
}

/** The caller's membership row, any status; NOT_FOUND without one. */
async function ownMembership(tx: DbExecutor, userId: string, vaultId: string) {
  const [row] = await tx
    .select({
      role: vaultMembersTable.role,
      status: vaultMembersTable.status,
      keyVersion: vaultMembersTable.keyVersion,
      sealedKeyVersion: vaultMembersTable.sealedKeyVersion,
      kind: vaultsTable.kind,
      vaultKeyVersion: vaultsTable.keyVersion,
    })
    .from(vaultMembersTable)
    .innerJoin(vaultsTable, eq(vaultsTable.vaultId, vaultMembersTable.vaultId))
    .where(memberIs(vaultId, userId));
  if (!row) throw new TRPCError({ code: "NOT_FOUND" });
  return row;
}

/** The caller's membership row; NOT_FOUND unless they are an active member. */
async function activeMembership(tx: DbExecutor, userId: string, vaultId: string) {
  const own = await ownMembership(tx, userId, vaultId);
  if (own.status !== "active") throw new TRPCError({ code: "NOT_FOUND" });
  return own;
}

/** Another member's row (active or pending); NOT_FOUND when they aren't one. */
async function memberRow(tx: DbExecutor, vaultId: string, userId: string) {
  const [row] = await tx
    .select({ role: vaultMembersTable.role, status: vaultMembersTable.status })
    .from(vaultMembersTable)
    .where(memberIs(vaultId, userId));
  if (!row) throw new TRPCError({ code: "NOT_FOUND" });
  return row;
}

/** The caller's role (owners and managers only, the vault locked for it) and the member's row. */
async function managedMember(tx: DbExecutor, actorId: string, vaultId: string, userId: string) {
  const actor = await lockVaultForRole(tx, actorId, vaultId, VAULT_MANAGE_ROLES);
  return { actor, target: await memberRow(tx, vaultId, userId) };
}

/** How many active owners the vault has (an invite to own it doesn't count). */
async function activeOwners(tx: DbExecutor, vaultId: string): Promise<number> {
  const [row] = await tx
    .select({ owners: count() })
    .from(vaultMembersTable)
    .where(
      and(
        eq(vaultMembersTable.vaultId, vaultId),
        eq(vaultMembersTable.role, "owner"),
        eq(vaultMembersTable.status, "active"),
      ),
    );
  return row?.owners ?? 0;
}

/** Whether one more invite from `senderId` to `inviteeId` would pass a pending-invite cap. */
async function tooManyInvites(tx: DbExecutor, senderId: string, inviteeId: string) {
  const toInvitee = eq(vaultMembersTable.userId, inviteeId);
  const fromSender = eq(vaultMembersTable.invitedByUserId, senderId);
  const [row] = await tx
    .select({
      toInvitee: sql`count(*) filter (where ${toInvitee})`.mapWith(Number),
      fromSenderToInvitee: sql`count(*) filter (where ${and(toInvitee, fromSender)})`.mapWith(
        Number,
      ),
      fromSender: sql`count(*) filter (where ${fromSender})`.mapWith(Number),
    })
    .from(vaultMembersTable)
    .where(and(eq(vaultMembersTable.status, "pending"), or(toInvitee, fromSender)));
  return (
    !!row &&
    (row.toInvitee >= MAX_PENDING_INVITES_PER_INVITEE ||
      row.fromSenderToInvitee >= MAX_PENDING_INVITES_FROM_ONE_SENDER ||
      row.fromSender >= MAX_PENDING_INVITES_PER_SENDER)
  );
}

/** Someone who knows the current key lost access: the next manager online rotates it. */
async function requireRotation(tx: DbExecutor, vaultId: string) {
  await tx
    .update(vaultsTable)
    .set({ keyRotationNeeded: true, updated_at: new Date() })
    .where(eq(vaultsTable.vaultId, vaultId));
}

type InviteInput = z.infer<typeof inviteMemberInputSchema>;

function requireInviteRights(own: { role: VaultRole; kind: string }, role: VaultRole) {
  if (!canAssignRole(own.role, "manage") || !canAssignRole(own.role, role)) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  // The personal vault is every account's own (it is their default vault).
  if (own.kind !== "shared") throw new TRPCError({ code: "FORBIDDEN" });
}

/** CONFLICT when the vault was rotated since the invite's key was sealed. */
async function requireKeyVersion(tx: DbExecutor, vaultId: string, keyVersion: number) {
  const [vault] = await tx
    .select({ keyVersion: vaultsTable.keyVersion })
    .from(vaultsTable)
    .where(eq(vaultsTable.vaultId, vaultId));
  if (vault?.keyVersion !== keyVersion) throw new TRPCError({ code: "CONFLICT" });
}

/** The verified account of an email hash; NOT_FOUND without one, BAD_REQUEST for the caller. */
async function inviteeOf(tx: DbExecutor, emailHash: string, callerId: string): Promise<string> {
  const [invitee] = await tx
    .select({ userId: usersTable.userId })
    .from(usersTable)
    .where(
      and(
        eq(usersTable.emailHash, emailHash),
        isNull(usersTable.deleted_at),
        isNotNull(usersTable.emailVerifiedAt),
      ),
    );
  if (!invitee) throw new TRPCError({ code: "NOT_FOUND" });
  if (invitee.userId === callerId) throw new TRPCError({ code: "BAD_REQUEST" });
  return invitee.userId;
}

/** PRECONDITION_FAILED when a keypair changed, the vault is full or a pending-invite cap is hit. */
async function requireInviteRoom(
  tx: DbExecutor,
  senderId: string,
  inviteeId: string,
  input: InviteInput,
) {
  const keyPairs = await currentKeyPairVersions(tx, [inviteeId, senderId]);
  if (
    keyPairs.get(inviteeId) !== input.recipientKeyVersion ||
    keyPairs.get(senderId) !== input.senderKeyVersion
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "keypair changed" });
  }

  const [members] = await tx
    .select({ members: count() })
    .from(vaultMembersTable)
    .where(eq(vaultMembersTable.vaultId, input.vaultId));
  if ((members?.members ?? 0) >= MAX_VAULT_MEMBERS) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "vault is full" });
  }
  if (await tooManyInvites(tx, senderId, inviteeId)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "too many invites" });
  }
}

/** PRECONDITION_FAILED when the vault would take its new owner past their vault count or quota. */
async function requireOwnershipRoom(tx: DbExecutor, vaultId: string, userId: string) {
  const [vault] = await tx
    .select({ ownerId: vaultsTable.ownerId, usedBytes: vaultsTable.usedBytes })
    .from(vaultsTable)
    .where(eq(vaultsTable.vaultId, vaultId));
  if (vault?.ownerId === userId) return;
  const usage = await ownedUsage(tx, userId);
  if (
    usage.vaults >= MAX_VAULTS_PER_USER ||
    usage.usedBytes + (vault?.usedBytes ?? 0) > STORAGE_QUOTA_BYTES
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "quota" });
  }
}

async function handOverOwnership(tx: DbExecutor, vaultId: string, fromId: string, toId: string) {
  const now = new Date();
  await tx
    .update(vaultMembersTable)
    .set({ role: "owner", updated_at: now })
    .where(memberIs(vaultId, toId));
  await tx
    .update(vaultMembersTable)
    .set({ role: "manage", updated_at: now })
    .where(memberIs(vaultId, fromId));
  await tx
    .update(vaultsTable)
    .set({ ownerId: toId, updated_at: now })
    .where(eq(vaultsTable.vaultId, vaultId));
}

async function emailOf(user: {
  encryptedEmail: string;
  emailNonce: string;
  emailEncryptionKeySalt: string;
}): Promise<string> {
  return await decryptEmail(
    serverKey,
    user.encryptedEmail,
    user.emailNonce,
    user.emailEncryptionKeySalt,
  );
}

/** A call about another member: BAD_REQUEST for the caller themselves (that is `leave`). */
const otherMemberProcedure = verifiedProcedure
  .input(vaultMemberInputSchema)
  .use(async ({ ctx, input, next }) => {
    if (input.userId === ctx.userId) throw new TRPCError({ code: "BAD_REQUEST" });
    return next();
  });

export const sharingProcedures = {
  /**
   * Invite a user by email (owners and managers; never into the personal
   * vault): the vault's current key sealed to the invitee's current public key
   * from the inviter's. Nobody can give a role above their own (only owners
   * make owners). The invitee sees it in `invitations` until they accept or
   * decline.
   *
   * NOT_FOUND for an email without an account (as `user.publicKey` tells);
   * TOO_MANY_REQUESTS past the account lookup cap it shares with that.
   * CONFLICT when they are a member already, or the vault was rotated since the
   * key was sealed. PRECONDITION_FAILED when either keypair isn't the current
   * one any more, the vault is full, or a pending-invite cap is reached (per
   * invitee, from this sender to them, per sender: `MAX_PENDING_INVITES_*`;
   * counted without a lock, so concurrent invites can go a few past).
   */
  invite: verifiedProcedure.input(inviteMemberInputSchema).mutation(async ({ ctx, input }) => {
    if (!(await claimAccountLookup(ctx.userId))) {
      recordRateLimited("account_lookup");
      throw new TRPCError({ code: "TOO_MANY_REQUESTS" });
    }
    const { vaultId, role } = input;
    const emailHash = toBase64(await hashEmail(serverKey, input.email));

    const inviteeId = await db
      .transaction(async (tx) => {
        // A rotation waits for this, and this sees the key it left.
        await lockVaultForRole(tx, ctx.userId, vaultId, ANY_ROLE);
        requireInviteRights(await activeMembership(tx, ctx.userId, vaultId), role);
        await requireKeyVersion(tx, vaultId, input.keyVersion);
        const inviteeId = await inviteeOf(tx, emailHash, ctx.userId);
        await requireInviteRoom(tx, ctx.userId, inviteeId, input);

        await tx.insert(vaultMembersTable).values({
          vaultId,
          userId: inviteeId,
          role,
          status: "pending",
          keyVersion: input.keyVersion,
          sealedVaultKey: input.sealedVaultKey,
          sealedKeyVersion: input.keyVersion,
          sealedToKeyVersion: input.recipientKeyVersion,
          sealedByUserId: ctx.userId,
          sealedByKeyVersion: input.senderKeyVersion,
          invitedByUserId: ctx.userId,
        });
        return inviteeId;
      })
      .catch((error: unknown) => {
        // Already a member or invited (or a replayed box).
        if (!isUniqueViolation(error)) throw error;
        throw new TRPCError({ code: "CONFLICT" });
      });

    emitRecordsChanged(inviteeId);
    await notifyVaultMembers(vaultId);
  }),

  /**
   * The caller's pending invites, with the key sealed to them, who sealed it
   * (their public key and email: the invitee compares the fingerprint out of
   * band before accepting) and the vault's metadata (it opens with the key).
   * `invite` keeps them to about `MAX_PENDING_INVITES_PER_INVITEE`.
   */
  invitations: verifiedProcedure.output(z.array(vaultInvitationSchema)).query(async ({ ctx }) => {
    const rows = await db
      .select({
        vaultId: vaultMembersTable.vaultId,
        role: vaultMembersTable.role,
        keyVersion: vaultMembersTable.sealedKeyVersion,
        sealedVaultKey: vaultMembersTable.sealedVaultKey,
        recipientKeyVersion: vaultMembersTable.sealedToKeyVersion,
        encryptedMeta: vaultsTable.encryptedMeta,
        metaEncryptionNonce: vaultsTable.metaEncryptionNonce,
        senderUserId: usersTable.userId,
        encryptedEmail: usersTable.encryptedEmail,
        emailNonce: usersTable.emailNonce,
        emailEncryptionKeySalt: usersTable.emailEncryptionKeySalt,
        senderKeyVersion: userKeyPairsTable.keyVersion,
        senderPublicKey: userKeyPairsTable.publicKey,
      })
      .from(vaultMembersTable)
      .innerJoin(vaultsTable, eq(vaultsTable.vaultId, vaultMembersTable.vaultId))
      .innerJoin(usersTable, eq(usersTable.userId, vaultMembersTable.sealedByUserId))
      .innerJoin(
        userKeyPairsTable,
        and(
          eq(userKeyPairsTable.userId, vaultMembersTable.sealedByUserId),
          eq(userKeyPairsTable.keyVersion, vaultMembersTable.sealedByKeyVersion),
        ),
      )
      .where(
        and(
          eq(vaultMembersTable.userId, ctx.userId),
          eq(vaultMembersTable.status, "pending"),
          isNull(usersTable.deleted_at),
        ),
      );

    const invitations: VaultInvitation[] = [];
    for (const row of rows) {
      const { keyVersion, sealedVaultKey, recipientKeyVersion } = row;
      if (keyVersion === null || sealedVaultKey === null || recipientKeyVersion === null) continue;
      invitations.push({
        vaultId: row.vaultId,
        role: row.role,
        keyVersion,
        sealedVaultKey,
        recipientKeyVersion,
        encryptedMeta: row.encryptedMeta,
        metaEncryptionNonce: row.metaEncryptionNonce,
        sender: {
          userId: row.senderUserId,
          keyVersion: row.senderKeyVersion,
          publicKey: row.senderPublicKey,
          email: await emailOf(row),
        },
      });
    }
    return invitations;
  }),

  /**
   * Store the caller's own wrap of the key sealed to them: accepts an invite
   * (the membership becomes active) or a key a rotation by someone else
   * brought. CONFLICT when the key sealed to them is another version by now
   * (rotated again): they open the newer one instead.
   */
  acceptKey: verifiedProcedure.input(acceptVaultKeyInputSchema).mutation(async ({ ctx, input }) => {
    const { vaultId, keyVersion, encryptedVaultKey, vaultKeyEncryptionNonce } = input;

    await db
      .transaction(async (tx) => {
        await ownMembership(tx, ctx.userId, vaultId);
        const [accepted] = await tx
          .update(vaultMembersTable)
          .set({
            status: "active",
            keyVersion,
            encryptedVaultKey,
            vaultKeyEncryptionNonce,
            sealedVaultKey: null,
            sealedKeyVersion: null,
            sealedToKeyVersion: null,
            sealedByUserId: null,
            sealedByKeyVersion: null,
            updated_at: new Date(),
          })
          .where(
            and(
              eq(vaultMembersTable.vaultId, vaultId),
              eq(vaultMembersTable.userId, ctx.userId),
              // Not this version (resealed meanwhile, or nothing sealed): nothing to accept.
              eq(vaultMembersTable.sealedKeyVersion, keyVersion),
            ),
          )
          .returning({ vaultId: vaultMembersTable.vaultId });
        if (!accepted) throw new TRPCError({ code: "CONFLICT" });
      })
      .catch((error: unknown) => {
        if (!isUniqueViolation(error)) throw error;
        throw new TRPCError({ code: "CONFLICT" });
      });

    await notifyVaultMembers(vaultId);
  }),

  /**
   * Turn down an invite. The invitee could have opened the key, so the vault
   * is marked for a rotation like after a removal.
   */
  declineInvite: verifiedProcedure.input(vaultIdInputSchema).mutation(async ({ ctx, input }) => {
    const { vaultId } = input;
    await db.transaction(async (tx) => {
      const own = await ownMembership(tx, ctx.userId, vaultId);
      if (own.status !== "pending") throw new TRPCError({ code: "NOT_FOUND" });
      await tx.delete(vaultMembersTable).where(memberIs(vaultId, ctx.userId));
      await requireRotation(tx, vaultId);
    });
    await notifyVaultMembers(vaultId);
  }),

  /**
   * The vault's members and invitees (any member may see them), with each
   * one's current public key: a rotation seals the new key to every one of
   * them, and members compare fingerprints out of band.
   */
  members: verifiedProcedure
    .input(vaultIdInputSchema)
    .output(z.array(vaultMemberSchema))
    .query(async ({ ctx, input }) => {
      await requireVaultRole(ctx.userId, input.vaultId, ANY_ROLE);
      const rows = await db
        .select({
          userId: vaultMembersTable.userId,
          role: vaultMembersTable.role,
          status: vaultMembersTable.status,
          encryptedEmail: usersTable.encryptedEmail,
          emailNonce: usersTable.emailNonce,
          emailEncryptionKeySalt: usersTable.emailEncryptionKeySalt,
        })
        .from(vaultMembersTable)
        .innerJoin(usersTable, eq(usersTable.userId, vaultMembersTable.userId))
        .where(eq(vaultMembersTable.vaultId, input.vaultId));
      const keys = await currentPublicKeys(
        db,
        rows.map((r) => r.userId),
      );

      const members: VaultMember[] = [];
      for (const row of rows) {
        const publicKey = keys.get(row.userId);
        if (!publicKey) continue;
        members.push({
          userId: row.userId,
          email: await emailOf(row),
          role: row.role,
          status: row.status,
          publicKey,
        });
      }
      return members;
    }),

  /**
   * Change a member's (or invitee's) role. Owners and managers, and only
   * between roles they could give (`canAssignRole`): a manager can't touch an
   * owner or make one. PRECONDITION_FAILED when it would leave no owner.
   */
  setMemberRole: verifiedProcedure
    .input(setMemberRoleInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { vaultId, userId, role } = input;
      await db.transaction(async (tx) => {
        // Owner changes queue up, so two demotions can't both see another owner left.
        const { actor, target } = await managedMember(tx, ctx.userId, vaultId, userId);
        if (!canAssignRole(actor, target.role) || !canAssignRole(actor, role)) {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        if (
          target.role === "owner" &&
          target.status === "active" &&
          role !== "owner" &&
          (await activeOwners(tx, vaultId)) <= 1
        ) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "last owner" });
        }
        await tx
          .update(vaultMembersTable)
          .set({ role, updated_at: new Date() })
          .where(memberIs(vaultId, userId));
        await keepOwnerIdActive(tx, vaultId);
      });
      await notifyVaultMembers(vaultId);
    }),

  /**
   * Remove a member or withdraw an invite (owners and managers; a manager
   * can't remove an owner). To leave, a member uses `leave`. Marks the vault
   * for a key rotation: the removed member knows the current key.
   */
  removeMember: otherMemberProcedure.mutation(async ({ ctx, input }) => {
    const { vaultId, userId } = input;
    await db.transaction(async (tx) => {
      const { actor, target } = await managedMember(tx, ctx.userId, vaultId, userId);
      if (!canAssignRole(actor, target.role)) throw new TRPCError({ code: "FORBIDDEN" });
      await tx.delete(vaultMembersTable).where(memberIs(vaultId, userId));
      await keepOwnerIdActive(tx, vaultId);
      await requireRotation(tx, vaultId);
    });

    // Their next sync drops the vault from their devices.
    emitRecordsChanged(userId);
    await notifyVaultMembers(vaultId);
  }),

  /**
   * Leave a shared vault. The last owner can't (PRECONDITION_FAILED): they
   * hand the vault over first (`transferOwnership`) or delete it. Marks the
   * vault for a key rotation by the members who stay.
   */
  leave: verifiedProcedure.input(vaultIdInputSchema).mutation(async ({ ctx, input }) => {
    const { vaultId } = input;
    await db.transaction(async (tx) => {
      // Before reading the role: a concurrent promotion to owner counts in the check below.
      await lockVaultForRole(tx, ctx.userId, vaultId, ANY_ROLE);
      const own = await activeMembership(tx, ctx.userId, vaultId);
      if (own.kind !== "shared") throw new TRPCError({ code: "FORBIDDEN" });
      if (own.role === "owner" && (await activeOwners(tx, vaultId)) <= 1) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "last owner" });
      }
      await tx.delete(vaultMembersTable).where(memberIs(vaultId, ctx.userId));
      await keepOwnerIdActive(tx, vaultId);
      await requireRotation(tx, vaultId);
    });

    emitRecordsChanged(ctx.userId);
    await notifyVaultMembers(vaultId);
  }),

  /**
   * Hand the vault to another active member (owners only): they become an
   * owner (and the vault's `ownerId`, so it counts against their quota), the
   * caller a manager. PRECONDITION_FAILED when they haven't joined, or the
   * vault would take them past `MAX_VAULTS_PER_USER` or their storage quota.
   */
  transferOwnership: otherMemberProcedure.mutation(async ({ ctx, input }) => {
    const { vaultId, userId } = input;
    await db.transaction(async (tx) => {
      await requireVaultRole(ctx.userId, vaultId, ["owner"], tx);
      // Their count and usage hold until this commits.
      await lockUserThenVaults(tx, userId, [vaultId]);
      const own = await activeMembership(tx, ctx.userId, vaultId);
      if (own.role !== "owner" || own.kind !== "shared") {
        throw new TRPCError({ code: "FORBIDDEN" });
      }
      const target = await memberRow(tx, vaultId, userId);
      // An invitee can't own a vault they haven't joined.
      if (target.status !== "active") throw new TRPCError({ code: "PRECONDITION_FAILED" });
      await requireOwnershipRoom(tx, vaultId, userId);
      await handOverOwnership(tx, vaultId, ctx.userId, userId);
    });
    await notifyVaultMembers(vaultId);
  }),
};
