import { loginAccountName, loginMatchesOrigin, newLoginValues, recordDataOf } from "@repo/client";
import { type DecryptedRecord, isRecordType, type RecordData } from "@repo/schema";
import type { OriginLogin, SaveChoice, SaveOffer } from "../shared/protocol";

type Login = Extract<DecryptedRecord, { type: "login" }>;

const isLogin = (record: DecryptedRecord): record is Login => isRecordType(record, "login");

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/**
 * The logins saved for exactly the login's origin with exactly its username; for a login captured
 * without one (a change-password form), every login of the origin.
 */
function matchingLogins(records: readonly DecryptedRecord[], login: OriginLogin): Login[] {
  return records
    .filter(isLogin)
    .filter(
      (record) =>
        loginMatchesOrigin(record, login.origin) &&
        (login.username === "" || loginAccountName(record) === login.username),
    )
    .sort((a, b) => collator.compare(a.title, b.title));
}

function choiceOf(record: Login): SaveChoice {
  const username = loginAccountName(record);
  return { recordId: record.recordId, title: record.title, ...(username && { username }) };
}

/**
 * What to offer for a login submitted on a page of `login.origin`: nothing when a matching login
 * holds that password already, or when the only matches are in vaults this user can't write;
 * the update of a writable match (without a username: of the only one, else a choice); else a new login.
 */
export function saveOffer(
  records: readonly DecryptedRecord[],
  login: OriginLogin,
  canWrite: (vaultId: string) => boolean,
): SaveOffer | undefined {
  const matches = matchingLogins(records, login);
  if (matches.some((record) => record.password === login.password)) return undefined;
  const writable = matches.filter((record) => canWrite(record.vaultId));
  const [first] = writable;
  if (!first) return matches.length > 0 ? undefined : { kind: "save" };
  if (login.username === "" && writable.length > 1)
    return { kind: "choose", logins: writable.map(choiceOf) };
  return { kind: "update", recordId: first.recordId, title: first.title };
}

/** Whether the offer lets the user update `recordId`: the offered login, or one of the choice. */
export function offersUpdateOf(
  offer: SaveOffer | undefined,
  recordId: string | undefined,
): boolean {
  if (recordId === undefined) return false;
  if (offer?.kind === "update") return offer.recordId === recordId;
  return offer?.kind === "choose" && offer.logins.some((choice) => choice.recordId === recordId);
}

/** A new login for the origin, titled by its host. */
export function newLoginData({ origin, username, password }: OriginLogin): RecordData {
  return {
    type: "login",
    title: "",
    ...newLoginValues(origin),
    ...(username && { username }),
    password,
  };
}

/** The login's next version: everything as it is, with the new password; undefined for another type. */
export function updatedLoginData(
  record: DecryptedRecord,
  password: string,
): RecordData | undefined {
  const data = recordDataOf(record);
  return data.type === "login" ? { ...data, password } : undefined;
}
