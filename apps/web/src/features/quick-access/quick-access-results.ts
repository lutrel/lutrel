import { matchRecords } from "@repo/client";
import { type DecryptedRecord, isRecordType } from "@repo/schema";

export type QuickLogin = Extract<DecryptedRecord, { type: "login" }>;

/** Enough to pick from with the keyboard; a longer list only scrolls. */
export const QUICK_ACCESS_LIMIT = 50;

/** Logins only (the panel's actions are a login's), A–Z within each tier of the vault search. */
export function quickAccessResults(
  records: readonly DecryptedRecord[],
  query: string,
): QuickLogin[] {
  const logins = records
    .filter((record): record is QuickLogin => isRecordType(record, "login"))
    .sort((a, b) => a.title.localeCompare(b.title));
  return matchRecords(logins, query.trim())
    .slice(0, QUICK_ACCESS_LIMIT)
    .map(({ record }) => record as QuickLogin);
}
