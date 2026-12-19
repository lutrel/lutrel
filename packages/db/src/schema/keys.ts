import { type InferSelectModel, sql } from "drizzle-orm";
import { index, pgTable, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { timestamps } from "../utils/columns.helpers";
import { usersTable } from "./users";

export const keysTable = pgTable(
  "keys",
  {
    keySetId: varchar()
      .$defaultFn(() => crypto.randomUUID())
      .primaryKey(),

    userId: varchar()
      .notNull()
      .references(() => usersTable.userId, { onDelete: "cascade" }),

    // Recovery-side material is copied unchanged into every new key-set version
    // (a password change), so it is not unique across rows.
    recoveryKekSalt: varchar().notNull(),

    // Under a KEK from OPAQUE's export key (ADR 0007), never a password wrap.
    encryptedAccountKey: varchar().notNull().unique(),
    accountKeyEncryptionNonce: varchar().notNull().unique(),

    encryptedAccountKeyRecovery: varchar().notNull(),
    accountKeyEncryptionNonceRecovery: varchar().notNull(),

    // SHA-256 of the client's recovery auth key (see `deriveRecoveryAuthKey`).
    recoveryVerifier: varchar().notNull(),

    valid_from: timestamp().defaultNow().notNull(),
    valid_to: timestamp(),

    ...timestamps,
  },
  (table) => [
    index("key_user_id_idx").on(table.userId),
    // Key sets are versioned (valid_from / valid_to); at most one is active per user.
    uniqueIndex("key_active_user_idx")
      .on(table.userId)
      .where(sql`${table.valid_to} IS NULL AND ${table.deleted_at} IS NULL`),
    index("key_closed_valid_to_idx").on(table.valid_to).where(sql`${table.valid_to} IS NOT NULL`),
  ],
);

export type KeyType = InferSelectModel<typeof keysTable>;
