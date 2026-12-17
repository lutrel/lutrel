import { normalizeTags, type RecordData, tagKey } from "@repo/schema";

/** One version of a record on one side of a merge. */
export type MergeVersion = {
  data: RecordData;
  /** When the edit was made: the version's `clientUpdatedAt`, clamped against clock skew. */
  editedAt: string;
  deleted: boolean;
};

export type MergeResult = { data: RecordData; deleted: boolean };

// Tags are their own identity (without case), so they merge per tag. Websites
// and custom fields have no stable item ids and count as one field.
const TAGS = "tags";

// Merged with the field it dates, never on its own: a new password with the old date would look stale.
const PASSWORD_DATE = "passwordChangedAt";

/**
 * `local` and `remote`: each side's versions since `base`, oldest first, never empty. The rules:
 * ADR 0001 D5, see docs/architecture/vaults-and-sync.md (conflict merge).
 *
 * Fields are a record's payload keys rather than its `getRecordFieldSpecs`:
 * those leave out favourite and tags and format values.
 */
export function mergeRecord(
  base: RecordData,
  local: readonly MergeVersion[],
  remote: readonly MergeVersion[],
): MergeResult {
  const localHead = local.at(-1);
  const remoteHead = remote.at(-1);
  if (!localHead || !remoteHead) throw new Error("mergeRecord needs a version on both sides");
  const deleted = localHead.deleted && remoteHead.deleted;

  if (localHead.data.type !== base.type || remoteHead.data.type !== base.type) {
    const winner = isLater(localHead.editedAt, remoteHead.editedAt) ? localHead : remoteHead;
    return { data: winner.data, deleted };
  }

  const localTimes = fieldEditTimes(base, local);
  const remoteTimes = fieldEditTimes(base, remote);
  const baseFields = fieldsOf(base);
  const localFields = fieldsOf(localHead.data);
  const remoteFields = fieldsOf(remoteHead.data);

  const merged: Record<string, unknown> = { type: base.type };
  for (const key of fieldKeys(localHead.data, remoteHead.data, base)) {
    if (key === PASSWORD_DATE) continue;
    const value = mergeField(key, [baseFields[key], localFields[key], remoteFields[key]], () =>
      isLater(localTimes.get(key), remoteTimes.get(key)),
    );
    if (value !== undefined) merged[key] = value;
  }
  const passwordDate = mergedPasswordDate(merged.password, [baseFields, localFields, remoteFields]);
  if (passwordDate !== undefined) merged[PASSWORD_DATE] = passwordDate;
  return { data: merged as RecordData, deleted };
}

/** One field three ways: the side that changed it wins, the later edit when both did. */
function mergeField(
  key: string,
  [b, l, r]: [base: unknown, local: unknown, remote: unknown],
  localIsLater: () => boolean,
): unknown {
  if (key === TAGS) return mergeTags(b, l, r);
  if (sameValue(r, b) || sameValue(l, r)) return l;
  if (sameValue(l, b)) return r;
  return localIsLater() ? l : r;
}

/** The latest `passwordChangedAt` among the versions holding the merged password. */
function mergedPasswordDate(
  password: unknown,
  versions: Record<string, unknown>[],
): string | undefined {
  if (!password) return undefined;
  let latest: string | undefined;
  for (const fields of versions) {
    const date = fields[PASSWORD_DATE];
    if (sameValue(fields.password, password) && typeof date === "string" && isLater(date, latest)) {
      latest = date;
    }
  }
  return latest;
}

/**
 * Whether two versions hold the same record content (empty values count as absent).
 * The password's date alone isn't content: a version just for it shows no change.
 */
export function sameRecordData(a: RecordData, b: RecordData): boolean {
  const [fieldsA, fieldsB] = [fieldsOf(a), fieldsOf(b)];
  return fieldKeys(a, b)
    .filter((key) => key !== PASSWORD_DATE)
    .every((key) => sameValue(fieldsA[key], fieldsB[key]));
}

/** Per field, when the chain last changed it (walking from `base`). */
function fieldEditTimes(base: RecordData, chain: readonly MergeVersion[]): Map<string, string> {
  const times = new Map<string, string>();
  let previous = base;
  for (const version of chain) {
    const [before, after] = [fieldsOf(previous), fieldsOf(version.data)];
    for (const key of fieldKeys(previous, version.data)) {
      if (!sameValue(before[key], after[key])) times.set(key, version.editedAt);
    }
    previous = version.data;
  }
  return times;
}

function fieldsOf(record: RecordData): Record<string, unknown> {
  return record as unknown as Record<string, unknown>;
}

/** Every payload key of the records, `type` (and the envelope's `schemaVersion`) aside. */
function fieldKeys(...records: RecordData[]): string[] {
  const keys = new Set(records.flatMap((record) => Object.keys(record)));
  keys.delete("type");
  keys.delete("schemaVersion");
  return [...keys];
}

/** Three-way merge of a string list: additions and removals of either side both apply. */
function mergeTags(base: unknown, local: unknown, remote: unknown): string[] | undefined {
  const l = normalizeTags(asStrings(local));
  const r = normalizeTags(asStrings(remote));
  const localKeys = new Set(l.map(tagKey));
  const remoteKeys = new Set(r.map(tagKey));
  const removed = new Set(
    normalizeTags(asStrings(base))
      .map(tagKey)
      .filter((key) => !localKeys.has(key) || !remoteKeys.has(key)),
  );
  const merged = normalizeTags([...l, ...r]).filter((tag) => !removed.has(tagKey(tag)));
  return merged.length > 0 ? merged : undefined;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/** Deep equality of two field values; `undefined`, `""` and `[]` all mean "not set". */
function sameValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (Array.isArray(value) && value.length === 0) return "";
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** Whether `a` is strictly later than `b`; an unknown time is never later. */
function isLater(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined) return false;
  if (b === undefined) return true;
  return Date.parse(a) > Date.parse(b);
}
