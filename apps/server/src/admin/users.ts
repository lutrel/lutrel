import { hashEmail } from "@repo/crypto";
import { db, usersTable, vaultMembersTable } from "@repo/db";
import { toBase64 } from "@repo/util";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, isNotNull, isNull, ne, type SQL } from "drizzle-orm";
import { serverKey } from "../opaque";
import { recordAccountEvent } from "../user/account-events";
import { deleteAccount } from "../user/delete-account";
import { SoleOwnerCause } from "../user/sole-owner";
import {
  clearUserDisabled,
  endDeletedUserSessions,
  listUserSessions,
  markUserDisabled,
  resetLoginThrottle,
  revokeUserSessions,
} from "../util/redis-utils";
import { lockUserThenVaults, notifyVaultMembers } from "../vault/access";

export type AdminLog = {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

/** A user as the admin CLI shows them: never the email. */
export type UserSummary = {
  userId: string;
  createdAt: Date;
  emailVerified: boolean;
  disabledAt: Date | null;
  // Unix ms of the last request of a live session, null without one.
  lastActivity: number | null;
  // Vaults they are an active member of.
  vaults: number;
};

export async function countUsers(): Promise<{ total: number; verified: number; disabled: number }> {
  const [row] = await db
    .select({
      total: count(),
      verified: count(usersTable.emailVerifiedAt),
      disabled: count(usersTable.disabledAt),
    })
    .from(usersTable)
    .where(isNull(usersTable.deleted_at));
  return row ?? { total: 0, verified: 0, disabled: 0 };
}

async function summaries(where?: SQL): Promise<UserSummary[]> {
  const vaultCounts = db
    .select({ userId: vaultMembersTable.userId, vaults: count().as("vaults") })
    .from(vaultMembersTable)
    .where(eq(vaultMembersTable.status, "active"))
    .groupBy(vaultMembersTable.userId)
    .as("vault_counts");
  const rows = await db
    .select({
      userId: usersTable.userId,
      createdAt: usersTable.created_at,
      emailVerifiedAt: usersTable.emailVerifiedAt,
      disabledAt: usersTable.disabledAt,
      vaults: vaultCounts.vaults,
    })
    .from(usersTable)
    .leftJoin(vaultCounts, eq(vaultCounts.userId, usersTable.userId))
    .where(and(isNull(usersTable.deleted_at), where))
    .orderBy(asc(usersTable.created_at), asc(usersTable.userId));

  return await Promise.all(
    rows.map(async (row) => ({
      userId: row.userId,
      createdAt: row.createdAt,
      emailVerified: row.emailVerifiedAt !== null,
      disabledAt: row.disabledAt,
      lastActivity: (await listUserSessions(row.userId))[0]?.lastSeenAt ?? null,
      vaults: Number(row.vaults ?? 0),
    })),
  );
}

/** Every account, oldest first. */
export async function listUsers(): Promise<UserSummary[]> {
  return await summaries();
}

/** The account of an email (normalized as at login), looked up by its keyed hash. */
export async function findUserByEmail(email: string): Promise<UserSummary | undefined> {
  const emailHash = toBase64(await hashEmail(serverKey, email));
  const [user] = await summaries(eq(usersTable.emailHash, emailHash));
  return user;
}

async function userExists(userId: string): Promise<boolean> {
  const [user] = await db
    .select({ userId: usersTable.userId })
    .from(usersTable)
    .where(eq(usersTable.userId, userId));
  return user !== undefined;
}

type ToggleResult = "done" | "unchanged" | "not_found";

/**
 * Block the account: no login, recovery or request until `enableUser`, and every session
 * and record stream ends now. Data and shared vaults stay. Run again on a disabled account,
 * it re-applies the session part (and records nothing).
 */
export async function disableUser(userId: string, log: AdminLog): Promise<ToggleResult> {
  const [changed] = await db
    .update(usersTable)
    .set({ disabledAt: new Date(), updated_at: new Date() })
    .where(and(eq(usersTable.userId, userId), isNull(usersTable.disabledAt)))
    .returning({ userId: usersTable.userId });
  if (!changed && !(await userExists(userId))) return "not_found";

  // The flag first: a session created while the epoch is set is refused anyway.
  await markUserDisabled(userId);
  await revokeUserSessions(userId);
  if (!changed) return "unchanged";

  log.info({ userId }, "admin.user.disabled");
  await recordAccountEvent(userId, "account_disabled", { log });
  return "done";
}

/** Lift `disableUser`'s block. Sessions it ended stay ended: the user logs in again. */
export async function enableUser(userId: string, log: AdminLog): Promise<ToggleResult> {
  const [changed] = await db
    .update(usersTable)
    .set({ disabledAt: null, updated_at: new Date() })
    .where(and(eq(usersTable.userId, userId), isNotNull(usersTable.disabledAt)))
    .returning({ userId: usersTable.userId });
  if (!changed && !(await userExists(userId))) return "not_found";

  await clearUserDisabled(userId);
  if (!changed) return "unchanged";

  log.info({ userId }, "admin.user.enabled");
  await recordAccountEvent(userId, "account_enabled", { log });
  return "done";
}

type Handover = { vaultId: string; newOwnerId: string };

type DeleteResult =
  | { status: "deleted"; handovers: Handover[] }
  | { status: "sole_owner"; vaultIds: string[] }
  | { status: "not_found" };

// A handover and the delete are two transactions: a member promoted meanwhile can leave again.
const DELETE_ATTEMPTS = 3;

/**
 * Hard-delete the account through `deleteAccount`. A sole owner of shared vaults with other
 * members is refused (`sole_owner`, with the vaults) unless `force`: then the longest-standing
 * active member of each becomes an owner first.
 */
export async function deleteUser(
  userId: string,
  { force }: { force: boolean },
  log: AdminLog,
): Promise<DeleteResult> {
  const handovers: Handover[] = [];
  for (let attempt = 1; ; attempt++) {
    const attempted = await attemptDelete(userId);
    if (attempted.status === "not_found") return attempted;
    if (attempted.status === "deleted") {
      log.info(
        { userId, emailHash: attempted.deleted.emailHash, handovers: handovers.length },
        "admin.user.deleted",
      );
      await tidyUpDeleted(userId, attempted.deleted, log);
      return { status: "deleted", handovers };
    }
    if (!force || attempt >= DELETE_ATTEMPTS) return attempted;
    handovers.push(...(await handOverVaults(userId, attempted.vaultIds, log)));
  }
}

type Deleted = Awaited<ReturnType<typeof deleteAccount>>;

async function attemptDelete(
  userId: string,
): Promise<{ status: "deleted"; deleted: Deleted } | Exclude<DeleteResult, { status: "deleted" }>> {
  try {
    return { status: "deleted", deleted: await deleteAccount(userId) };
  } catch (err) {
    if (err instanceof TRPCError && err.code === "NOT_FOUND") return { status: "not_found" };
    const cause = err instanceof TRPCError ? err.cause : undefined;
    if (!(cause instanceof SoleOwnerCause)) throw err;
    return { status: "sole_owner", vaultIds: cause.vaultIds };
  }
}

/** The account is gone either way; this only tidies up (see `user.deleteAccount`). */
async function tidyUpDeleted(userId: string, deleted: Deleted, log: AdminLog): Promise<void> {
  try {
    await endDeletedUserSessions(userId);
    await resetLoginThrottle(deleted.emailHash);
    await notifyVaultMembers(...deleted.leftVaultIds);
  } catch (err) {
    log.error({ err, userId }, "admin.user.deleted.cleanup_failed");
  }
}

/**
 * Make the longest-standing other active member of each vault an owner (what
 * `vault.transferOwnership` does, without the quota check: a leave never fails on it either).
 * `deleteAccount` then hands `ownerId` over. A vault that has another owner by now is skipped.
 */
async function handOverVaults(
  userId: string,
  vaultIds: string[],
  log: AdminLog,
): Promise<Handover[]> {
  const handovers = await db.transaction(async (tx) => {
    await lockUserThenVaults(tx, userId, vaultIds);
    const done: Handover[] = [];
    for (const vaultId of vaultIds) {
      const others = await tx
        .select({ userId: vaultMembersTable.userId, role: vaultMembersTable.role })
        .from(vaultMembersTable)
        .where(
          and(
            eq(vaultMembersTable.vaultId, vaultId),
            eq(vaultMembersTable.status, "active"),
            ne(vaultMembersTable.userId, userId),
          ),
        )
        .orderBy(asc(vaultMembersTable.created_at), asc(vaultMembersTable.userId));
      const heir = others[0];
      if (!heir || others.some((m) => m.role === "owner")) continue;
      await tx
        .update(vaultMembersTable)
        .set({ role: "owner", updated_at: new Date() })
        .where(
          and(eq(vaultMembersTable.vaultId, vaultId), eq(vaultMembersTable.userId, heir.userId)),
        );
      done.push({ vaultId, newOwnerId: heir.userId });
    }
    return done;
  });
  for (const handover of handovers) {
    log.info({ ...handover, fromUserId: userId }, "admin.vault.ownership_handed_over");
  }
  return handovers;
}
