import { unzipSync } from "fflate";
import { csvRecords } from "./csv";
import {
  type ForeignField,
  type ForeignImport,
  ForeignImportBuilder,
  type ForeignRecord,
  isoDate,
  latestDate,
} from "./foreign-import";

/*
 * 1Password's 1PUX export: a zip whose `export.data` is JSON (accounts → vaults → items).
 * Its CSV export (1Password 8) holds logins only.
 */

type FieldValue = Partial<{
  string: string;
  concealed: string;
  totp: string;
  url: string;
  email: { email_address?: string } | string;
  phone: string;
  date: number;
  monthYear: number;
  creditCardNumber: string;
  creditCardType: string;
  menu: string;
  gender: string;
  address: { street?: string; city?: string; country?: string; zip?: string; state?: string };
  sshKey: { privateKey?: string; metadata?: { publicKey?: string } } | string;
  file: unknown;
}>;

type SectionField = { title?: string; id?: string; value?: FieldValue };

type OnePasswordItem = {
  categoryUuid?: string;
  favIndex?: number;
  createdAt?: number;
  state?: string;
  details?: {
    loginFields?: { value?: string; designation?: string; name?: string; fieldType?: string }[];
    notesPlain?: string;
    password?: string;
    sections?: { title?: string; fields?: SectionField[] }[];
    passwordHistory?: { value?: string; time?: number }[];
    documentAttributes?: unknown;
    passkey?: unknown;
  };
  overview?: { title?: string; url?: string; urls?: { url?: string }[]; tags?: string[] };
};

type OnePasswordExport = {
  accounts?: { vaults?: { attrs?: { name?: string }; items?: OnePasswordItem[] }[] }[];
};

const CATEGORY = {
  login: "001",
  card: "002",
  note: "003",
  identity: "004",
  password: "005",
  document: "006",
  wifi: "109",
  apiKey: "112",
  sshKey: "114",
} as const;

const WIFI_SECURITY: Record<string, string> = {
  none: "none",
  wep: "wep",
  wpa: "wpa",
  wpa2p: "wpa2",
  wpa2e: "wpa2",
  wpa3p: "wpa3",
  wpa3e: "wpa3",
};

const seconds = (value: number | undefined) => (value ? isoDate(value * 1000) : undefined);

/** Every section field as text; `secret` for concealed ones. Files have no text. */
type Field = { id: string; title: string; value: string; secret: boolean; raw: FieldValue };

const asText = (value: string) => value;

/** How each kind of value reads as text, in the order a value with several is read. */
const FIELD_TEXT: {
  [K in Exclude<keyof FieldValue, "file">]-?: (
    value: NonNullable<FieldValue[K]>,
  ) => string | undefined;
} = {
  string: asText,
  concealed: asText,
  totp: asText,
  url: asText,
  email: (email) => (typeof email === "string" ? email : email.email_address),
  phone: asText,
  creditCardNumber: asText,
  creditCardType: asText,
  menu: asText,
  gender: asText,
  date: (date) => seconds(date)?.slice(0, 10),
  monthYear: (monthYear) => {
    const text = String(monthYear);
    return `${text.slice(4, 6)}/${text.slice(2, 4)}`;
  },
  address: (a) =>
    [a.street, [a.zip, a.city].filter(Boolean).join(" "), a.state, a.country]
      .filter(Boolean)
      .join("\n"),
  sshKey: (key) => (typeof key === "string" ? key : key.privateKey),
};

type TextKind = keyof typeof FIELD_TEXT;

function fieldText(value: FieldValue): string | undefined {
  const kind = (Object.keys(FIELD_TEXT) as TextKind[]).find((k) => value[k] !== undefined);
  // TypeScript can't tie a looked-up kind to its reader's parameter type.
  const read = kind && (FIELD_TEXT[kind] as (value: unknown) => string | undefined);
  return kind && read ? read(value[kind]) : undefined;
}

function sectionField(field: SectionField): Field | undefined {
  const raw = field.value ?? {};
  if (raw.file !== undefined) return undefined;
  const value = fieldText(raw);
  if (value === undefined) return undefined;
  return {
    id: field.id ?? "",
    title: field.title || field.id || "",
    value,
    secret: raw.concealed !== undefined,
    raw,
  };
}

function sectionFields(item: OnePasswordItem): { fields: Field[]; files: number } {
  const all = (item.details?.sections ?? []).flatMap((section) => section.fields ?? []);
  return {
    fields: all.map(sectionField).filter((field) => field !== undefined),
    files: all.filter((field) => field.value?.file !== undefined).length,
  };
}

/** Takes fields out of `fields` as they are used; what's left becomes custom fields. */
class FieldPool {
  readonly #fields: Field[];

  constructor(fields: Field[]) {
    this.#fields = [...fields];
  }

  take(match: (field: Field) => boolean): Field | undefined {
    const index = this.#fields.findIndex(match);
    if (index < 0) return undefined;
    const [field] = this.#fields.splice(index, 1);
    return field;
  }

  byId(...ids: string[]): string | undefined {
    return this.take((f) => ids.includes(f.id))?.value;
  }

  rest(): ForeignField[] {
    return this.#fields.map(({ title, value, secret }) => ({ title, value, secret }));
  }
}

type TypedRecord = Omit<ForeignRecord, "title" | "note" | "favorite" | "tags">;

function loginRecord(item: OnePasswordItem, pool: FieldPool): TypedRecord {
  const details = item.details ?? {};
  const loginField = (designation: string) =>
    details.loginFields?.find((f) => f.designation === designation)?.value;
  return {
    type: "login",
    fields: {
      username: loginField("username"),
      email: pool.take((f) => f.raw.email !== undefined)?.value,
      password: loginField("password") ?? details.password,
      totp: pool.take((f) => f.raw.totp !== undefined)?.value,
    },
    websites: [...(item.overview?.urls ?? []).map((u) => u.url ?? ""), item.overview?.url ?? ""],
  };
}

function identityRecord(_: OnePasswordItem, pool: FieldPool): TypedRecord {
  const address = pool.take((f) => f.id === "address")?.raw.address;
  return {
    type: "identity",
    fields: {
      firstName: pool.byId("firstname"),
      lastName: pool.byId("lastname"),
      birthDate: pool.byId("birthdate"),
      email: pool.byId("email"),
      phone: pool.byId("defphone", "cellphone", "homephone", "busphone"),
      street: address?.street,
      postalCode: address?.zip,
      city: address?.city,
      country: address?.country,
    },
    customFields: address?.state ? [{ title: "State", value: address.state }] : [],
  };
}

function wifiRecord(item: OnePasswordItem, pool: FieldPool): TypedRecord {
  const security = pool.byId("wireless_security");
  const mapped = security ? WIFI_SECURITY[security] : undefined;
  return {
    type: "wifi",
    fields: {
      ssid: pool.byId("network_name"),
      password: pool.byId("wireless_password") ?? item.details?.password,
      security: mapped,
    },
    customFields: security && !mapped ? [{ title: "Security", value: security }] : [],
  };
}

function sshKeyRecord(_: OnePasswordItem, pool: FieldPool): TypedRecord {
  const key = pool.take((f) => f.raw.sshKey !== undefined)?.raw.sshKey;
  return {
    type: "ssh_key",
    fields:
      typeof key === "object"
        ? { privateKey: key.privateKey, publicKey: key.metadata?.publicKey }
        : { privateKey: key },
  };
}

const TYPED = new Map<string, (item: OnePasswordItem, pool: FieldPool) => TypedRecord>([
  [CATEGORY.login, loginRecord],
  [CATEGORY.password, loginRecord],
  [
    CATEGORY.card,
    (_, pool) => ({
      type: "card",
      fields: {
        cardholderName: pool.byId("cardholder"),
        number: pool.byId("ccnum"),
        expiry: pool.byId("expiry"),
        securityCode: pool.byId("cvv"),
        pin: pool.byId("pin"),
      },
    }),
  ],
  [CATEGORY.identity, identityRecord],
  [CATEGORY.note, () => ({ type: "note" })],
  [CATEGORY.wifi, wifiRecord],
  [
    CATEGORY.apiKey,
    (_, pool) => ({
      type: "api_key",
      fields: {
        keyId: pool.byId("username"),
        secret: pool.byId("credential"),
        host: pool.byId("hostname"),
      },
    }),
  ],
  [CATEGORY.sshKey, sshKeyRecord],
]);

function typed(item: OnePasswordItem, pool: FieldPool): TypedRecord {
  const build = TYPED.get(item.categoryUuid ?? "");
  // A category with no type here (bank account, passport, …): a note, its fields as custom fields.
  return build ? build(item, pool) : { type: "note" };
}

/** Larger is a zip bomb, not an export: the records alone, files aside, are a few MB. */
const MAX_EXPORT_DATA_BYTES = 100 * 1024 * 1024;

export function readOnePasswordExport(zip: Uint8Array): OnePasswordExport {
  const files = unzipSync(zip, {
    filter: (file) => file.name === "export.data" && file.originalSize <= MAX_EXPORT_DATA_BYTES,
  });
  const data = files["export.data"];
  if (!data) throw new Error("No export.data in the 1PUX file");
  return JSON.parse(new TextDecoder().decode(data)) as OnePasswordExport;
}

/**
 * 1Password vaults become tags when the export holds more than one; tags stay
 * tags, archived items are tagged "Archived". Documents are skipped.
 */
export function importOnePassword(file: OnePasswordExport): ForeignImport {
  const builder = new ForeignImportBuilder("1password");
  const vaults = (file.accounts ?? []).flatMap((account) => account.vaults ?? []);

  for (const vault of vaults) {
    const vaultTag = vaults.length > 1 ? vault.attrs?.name : undefined;
    for (const item of vault.items ?? []) {
      const title = item.overview?.title ?? "";
      if (item.categoryUuid === CATEGORY.document || item.details?.documentAttributes)
        builder.skip(title || "Untitled", "unsupported_type");
      else builder.add({ ...itemRecord(item), title, tags: itemTags(item, vaultTag) });
    }
  }
  return builder.build();
}

function itemTags(item: OnePasswordItem, vaultTag: string | undefined): string[] {
  return [
    ...(vaultTag ? [vaultTag] : []),
    ...(item.overview?.tags ?? []),
    ...(item.state === "archived" ? ["Archived"] : []),
  ];
}

function itemRecord(item: OnePasswordItem): Omit<ForeignRecord, "title" | "tags"> {
  const { fields, files } = sectionFields(item);
  const pool = new FieldPool(fields);
  const record = typed(item, pool);
  const details = item.details ?? {};
  const history = details.passwordHistory ?? [];
  return {
    ...record,
    note: details.notesPlain,
    favorite: (item.favIndex ?? 0) > 0,
    customFields: [...(record.customFields ?? []), ...pool.rest()],
    createdAt: seconds(item.createdAt),
    passwordChangedAt: latestDate(history.map((h) => seconds(h.time))),
    leftBehind: {
      previousPasswords: history.length,
      attachments: files,
      passkeys: details.passkey ? 1 : 0,
    },
  };
}

/**
 * 1Password 8's CSV export: `Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes`.
 * Archived items are tagged "Archived", like in the 1PUX import.
 */
export function importOnePasswordCsv(rows: string[][]): ForeignImport {
  const builder = new ForeignImportBuilder("1password");
  const yes = (value: string | undefined) => value?.trim().toLowerCase() === "true";
  for (const row of csvRecords(rows)) {
    builder.add({
      type: "login",
      title: row.title,
      fields: { username: row.username, password: row.password, totp: row.otpauth },
      websites: [row.url ?? ""],
      note: row.notes,
      favorite: yes(row.favorite),
      tags: [
        ...(row.tags ?? "")
          .split(/[,;]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
        ...(yes(row.archived) ? ["Archived"] : []),
      ],
    });
  }
  return builder.build();
}
