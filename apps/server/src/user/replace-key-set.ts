import { type db, keysTable, usersTable } from "@repo/db";
import type { UserKeySchema } from "@repo/schema";
import { and, eq, isNull } from "drizzle-orm";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The only way a key set or OPAQUE record is replaced: both in the caller's transaction, since the
 * server's account key wrap opens only with its own registration (ADR 0007 D2). The old set is
 * closed, never updated in place, and kept until `purgeClosedKeySets`.
 *
 * @param active the active key set, row-locked by the caller
 * @returns the user's email hash, undefined when the user is gone
 */
export async function replaceKeySet(
  tx: Tx,
  active: { userId: string; keySetId: string },
  { userKeys, registrationRecord }: { userKeys: UserKeySchema; registrationRecord: string },
): Promise<string | undefined> {
  const { userId, keySetId } = active;
  const now = new Date();
  await tx
    .update(keysTable)
    .set({ valid_to: now, updated_at: now })
    .where(eq(keysTable.keySetId, keySetId));
  await tx.insert(keysTable).values({ userId, ...userKeys, valid_from: now });
  const [user] = await tx
    .update(usersTable)
    .set({ registrationRecord, updated_at: now })
    .where(and(eq(usersTable.userId, userId), isNull(usersTable.deleted_at)))
    .returning({ emailHash: usersTable.emailHash });
  return user?.emailHash;
}
