import { sshPublicKeyFromPrivateKey } from "@repo/crypto";
import {
  normalizeTags,
  passkeyRecordSchema,
  type RecordData,
  type RecordFormValues,
  type RecordOfType,
  RecordTooLargeError,
  type RecordType,
  recordFormSchemas,
} from "@repo/schema";
import { normalizeWebsite } from "@repo/util";
import { normalizeCardNumber } from "./card";

/**
 * Cleans up what a form hands back before it is saved: blank website rows go,
 * a bare host gets `https://`, a card number keeps its digits only (the view groups
 * them again; text that isn't a card number is kept as written), and an SSH key with a private key but no public key gets the
 * public key from the key file.
 */
function normalizeFormValues<T extends RecordType>(
  type: T,
  values: RecordFormValues<T>,
): RecordFormValues<T> {
  // Each branch only touches its own type's fields.
  const v = values as RecordFormValues;
  switch (type) {
    case "login": {
      const login = v as RecordFormValues<"login">;
      return {
        ...login,
        websites: login.websites
          ?.map(({ value, ...rest }) => ({ ...rest, value: normalizeWebsite(value) }))
          .filter(({ value }) => value !== ""),
      } as RecordFormValues<T>;
    }
    case "card": {
      const card = v as RecordFormValues<"card">;
      return { ...card, number: normalizeCardNumber(card.number) } as RecordFormValues<T>;
    }
    case "ssh_key": {
      const key = v as RecordFormValues<"ssh_key">;
      if (key.publicKey?.trim() || !key.privateKey) return values;
      return {
        ...key,
        publicKey: sshPublicKeyFromPrivateKey(key.privateKey) ?? key.publicKey,
      } as RecordFormValues<T>;
    }
    default:
      return values;
  }
}

/** A passkey's fields its form doesn't hold: the credential, extra fields, favourite. */
const PASSKEY_KEPT_FIELDS = Object.keys(passkeyRecordSchema.shape).filter(
  (key) => key !== "type" && !(key in recordFormSchemas.passkey.shape),
);

/** What a passkey's form doesn't hold, kept as it is; never where the record is stored. */
function fieldsBesideForm(current: RecordData | undefined): Partial<RecordData> {
  if (current?.type !== "passkey") return {};
  return Object.fromEntries(
    PASSKEY_KEPT_FIELDS.filter((key) => key in current).map((key) => [
      key,
      current[key as keyof typeof current],
    ]),
  );
}

/**
 * The record data to save from a form of `type`. The forms only hold some of
 * a record's fields, so the ones they don't edit (favourite, and tags when
 * the values leave them out) are carried over from the current
 * version. A record keeps its type: saving it through another type's form
 * would drop its fields.
 */
export function recordFromForm<T extends RecordType>(
  type: T,
  values: RecordFormValues<T>,
  current?: RecordData,
): RecordOfType<T> {
  if (current && current.type !== type) {
    throw new Error(`A ${current.type} record can't be saved through the ${type} form`);
  }
  const { tags: formTags, ...fields } = normalizeFormValues(type, values) as RecordFormValues & {
    tags?: string[];
  };
  const tags = formTags === undefined ? current?.tags : normalizeTags(formTags);
  return {
    ...fieldsBesideForm(current),
    favorite: current?.favorite,
    importedFrom: current?.importedFrom,
    ...fields,
    ...(tags?.length ? { tags } : {}),
    type,
  } as RecordOfType<T>;
}

/** The form's initial values for editing `record`: everything but what forms don't edit. */
export function recordFormDefaults<T extends RecordType>(
  record: RecordOfType<T>,
): Partial<RecordFormValues<T>> {
  if (record.type === "passkey") {
    const { title, note, tags } = record as RecordOfType<"passkey">;
    return { title, note, tags } as Partial<RecordFormValues<T>>;
  }
  const {
    type: _type,
    favorite: _favorite,
    importedFrom: _importedFrom,
    passwordChangedAt: _passwordChangedAt,
    ...values
  } = record as RecordOfType<T> & { passwordChangedAt?: string };
  return values as Partial<RecordFormValues<T>>;
}

/** The create form's initial values for a copy of `record`. */
export function duplicateValues<T extends RecordType>(
  record: RecordOfType<T>,
): Partial<RecordFormValues<T>> {
  return { ...recordFormDefaults(record), title: `${record.title} (copy)` } as Partial<
    RecordFormValues<T>
  >;
}

/** What a failed record write tells the user: why, when that's something they can fix. */
export function recordErrorMessage(error: unknown, fallback: string): string {
  return error instanceof RecordTooLargeError ? error.message : fallback;
}
