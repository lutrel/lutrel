import { describe, expect, it } from "vitest";
import {
  MAX_CUSTOM_FIELDS,
  MAX_FIELD_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_WEBSITES,
} from "../src/record-limits";
import {
  CURRENT_SCHEMA_VERSION,
  InvalidRecordPayloadError,
  type RecordPayload,
  UnknownRecordTypeError,
  UnsupportedSchemaVersionError,
  upgradeRecordPayload,
} from "../src/record-payload";
import {
  isRecordType,
  loginRecordSchema,
  RECORD_TYPES,
  type RecordData,
  type RecordOfType,
  type RecordType,
  recordDataSchema,
  recordFormSchemas,
} from "../src/record-types";
import { edgeCaseLoginRecords, exampleLoginRecords } from "../src/seed/login-record-seed";
import { exampleTypedRecords } from "../src/seed/typed-record-seed";

const MIN_LOGIN = { type: "login", title: "My account" } as const;

/** One fully populated record per type, each under its own type's key. */
const RECORDS: { [T in RecordType]: RecordOfType<T> } = {
  login: {
    type: "login",
    title: "GitHub",
    username: "octo",
    email: "octo@example.com",
    password: "hunter2",
    websites: [{ value: "https://github.com" }],
    totp: "JBSWY3DPEHPK3PXP",
    note: "Work account",
    favorite: true,
    tags: ["work"],
    customFields: [{ type: "secret", title: "Recovery code", value: "a1b2" }],
  },
  card: {
    type: "card",
    title: "Visa",
    cardholderName: "Lin Park",
    number: "4111 1111 1111 1111",
    expiry: "09/29",
    securityCode: "123",
    pin: "0000",
  },
  identity: {
    type: "identity",
    title: "Me",
    firstName: "Lin",
    lastName: "Park",
    email: "lin@example.com",
    phone: "+49 30 123456",
    birthDate: "1990-04-01",
    street: "Hauptstr. 1",
    postalCode: "10115",
    city: "Berlin",
    country: "DE",
  },
  note: { type: "note", title: "Door code", note: "1234#" },
  ssh_key: {
    type: "ssh_key",
    title: "MacBook",
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----",
    publicKey: "ssh-ed25519 AAAA… lin@mac",
    passphrase: "correct horse",
  },
  api_key: {
    type: "api_key",
    title: "Stripe",
    keyId: "pk_live_1",
    secret: "sk_live_1",
    host: "api.stripe.com",
  },
  wifi: {
    type: "wifi",
    title: "Home",
    ssid: "FRITZ!Box",
    password: "s3cret",
    security: "wpa2",
    hidden: false,
  },
  passkey: {
    type: "passkey",
    title: "GitHub",
    rpId: "github.com",
    credentialId: "q0VTn8kq3vL0Yb2dE5xwRg",
    userHandle: "dXNlci0xMjM0NTY3OA",
    userName: "octo",
    displayName: "Octo Cat",
    privateKey: "fake-passkey-private-key",
    algorithm: -48,
    signCount: 7,
    credentialCreatedAt: "2026-09-14T08:12:00.000Z",
    lastUsedAt: "2026-12-01T19:40:00.000Z",
    note: "Work account",
    tags: ["work"],
  },
};

describe("recordDataSchema", () => {
  it("covers every record type", () => {
    expect(Object.keys(RECORDS).toSorted()).toEqual([...RECORD_TYPES].toSorted());
  });

  it.each(Object.entries(RECORDS))("round-trips a %s record through JSON", (_type, record) => {
    const payload: RecordPayload = { schemaVersion: CURRENT_SCHEMA_VERSION, ...record };
    const decoded = upgradeRecordPayload(JSON.parse(JSON.stringify(payload)));

    expect(decoded).toEqual(payload);
    expect(recordDataSchema.parse(decoded)).toEqual(record);
  });

  it("rejects a record without a type", () => {
    expect(recordDataSchema.safeParse({ title: "Untyped" }).success).toBe(false);
  });

  it("refuses a passkey sign count that isn't a whole number from 0", () => {
    for (const signCount of [-1, 1.5]) {
      expect(recordDataSchema.safeParse({ ...RECORDS.passkey, signCount }).success).toBe(false);
    }
  });

  it("takes a passkey without an algorithm (ES256), refuses one that isn't a whole number", () => {
    const { algorithm: _, ...es256 } = RECORDS.passkey;
    expect(recordDataSchema.safeParse(es256).success).toBe(true);
    expect(recordDataSchema.safeParse({ ...RECORDS.passkey, algorithm: 1.5 }).success).toBe(false);
  });

  it("rejects an unknown type", () => {
    expect(recordDataSchema.safeParse({ type: "bitcoin_wallet", title: "x" }).success).toBe(false);
  });

  it("checks the fields of the given type only", () => {
    expect(recordDataSchema.safeParse({ type: "wifi", title: "x", security: "open" }).success).toBe(
      false,
    );
  });

  it("requires a title on every type", () => {
    for (const type of RECORD_TYPES) {
      expect(recordDataSchema.safeParse({ type, title: "" }).success).toBe(false);
    }
  });

  it("caps field lengths and list sizes", () => {
    const fits = (record: object) =>
      recordDataSchema.safeParse({ ...MIN_LOGIN, ...record }).success;
    expect(fits({ title: "t".repeat(MAX_TITLE_LENGTH) })).toBe(true);
    expect(fits({ title: "t".repeat(MAX_TITLE_LENGTH + 1) })).toBe(false);
    expect(fits({ username: "u".repeat(MAX_FIELD_LENGTH + 1) })).toBe(false);
    expect(fits({ email: "e".repeat(MAX_FIELD_LENGTH + 1) })).toBe(false);
    expect(fits({ note: "n".repeat(MAX_NOTE_LENGTH + 1) })).toBe(false);
    const website = { value: "https://example.com" };
    expect(fits({ websites: Array.from({ length: MAX_WEBSITES + 1 }, () => website) })).toBe(false);
    const field = { type: "text", title: "f", value: "v" };
    expect(fits({ customFields: Array.from({ length: MAX_CUSTOM_FIELDS + 1 }, () => field) })).toBe(
      false,
    );
  });
});

describe("isRecordType", () => {
  it("narrows to the given type", () => {
    const record: RecordData = RECORDS.login;
    expect(isRecordType(record, "login") && record.username).toBe("octo");
    expect(isRecordType(record, "card")).toBe(false);
  });
});

describe("upgradeRecordPayload", () => {
  it("returns a current payload unchanged", () => {
    const payload = { schemaVersion: CURRENT_SCHEMA_VERSION, ...MIN_LOGIN };
    expect(upgradeRecordPayload(payload)).toBe(payload);
  });

  it("keeps a field this version doesn't know, so a newer version's record opens whole", () => {
    const payload = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      ...RECORDS.passkey,
      futureField: { kept: true },
    };
    expect(upgradeRecordPayload(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
  });

  it.each([
    ["a newer version", { schemaVersion: CURRENT_SCHEMA_VERSION + 1, ...MIN_LOGIN }],
    ["no version", MIN_LOGIN],
    ["no object", null],
  ])("rejects %s", (_label, payload) => {
    expect(() => upgradeRecordPayload(payload)).toThrow(UnsupportedSchemaVersionError);
  });

  it.each([
    ["no type", { schemaVersion: CURRENT_SCHEMA_VERSION, title: "Untyped" }],
    ["an unknown type", { schemaVersion: CURRENT_SCHEMA_VERSION, type: "wallet", title: "x" }],
    [
      "a type that is an inherited property name",
      { schemaVersion: 1, type: "toString", title: "x" },
    ],
  ])("rejects a payload with %s", (_label, payload) => {
    expect(() => upgradeRecordPayload(payload)).toThrow(UnknownRecordTypeError);
  });

  it.each([
    ["no title", { type: "login" }],
    ["a numeric title", { type: "login", title: 5 }],
    ["tags that aren't an array", { ...MIN_LOGIN, tags: 5 }],
    ["a tag that isn't a string", { ...MIN_LOGIN, tags: [1] }],
    ["custom fields that aren't an array", { ...MIN_LOGIN, customFields: "x" }],
    [
      "a custom field without a value",
      { ...MIN_LOGIN, customFields: [{ type: "text", title: "a" }] },
    ],
    ["a website value that isn't a string", { ...MIN_LOGIN, websites: [{ value: 3 }] }],
    ["websites that aren't objects", { ...MIN_LOGIN, websites: ["example.com"] }],
    ["a numeric note", { ...MIN_LOGIN, note: 5 }],
    ["a numeric username", { ...MIN_LOGIN, username: 5 }],
    ["a string favorite", { ...MIN_LOGIN, favorite: "yes" }],
    ["a numeric wifi security", { type: "wifi", title: "x", security: 2 }],
    ["a string passkey sign count", { type: "passkey", title: "x", signCount: "7" }],
    ["a string passkey algorithm", { type: "passkey", title: "x", algorithm: "ML-DSA-44" }],
  ])("rejects a payload with %s", (_label, data) => {
    const payload = { schemaVersion: CURRENT_SCHEMA_VERSION, ...data };
    expect(() => upgradeRecordPayload(payload)).toThrow(InvalidRecordPayloadError);
  });

  it("opens a record whose content a form would refuse", () => {
    const payload = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      ...MIN_LOGIN,
      title: "x".repeat(MAX_TITLE_LENGTH + 1),
      websites: [{ value: "not a url" }],
      customFields: [{ type: "url", title: "", value: "" }],
      fromANewerField: { kept: true },
    };
    expect(upgradeRecordPayload(payload)).toBe(payload);
  });

  it.each(RECORD_TYPES)("opens a fully populated %s record", (type) => {
    const payload = { schemaVersion: CURRENT_SCHEMA_VERSION, ...RECORDS[type] };
    expect(upgradeRecordPayload(payload)).toBe(payload);
  });
});

describe("loginRecordSchema websites", () => {
  it.each([
    "",
    "https://example.com",
    "example.com",
    "192.168.1.1:8080",
    "androidapp://com.example.app",
    "android://hash@com.example.app/",
    "iosapp://com.example.app",
    "ssh://git@example.com:22",
    "ftp://files.example.com",
    "mailto:a@example.com",
  ])("accepts %j", (value) => {
    expect(() => loginRecordSchema.parse({ ...MIN_LOGIN, websites: [{ value }] })).not.toThrow();
  });

  it.each(["not a url", "example", "https://", "http://exa mple.com"])("rejects %j", (value) => {
    expect(() => loginRecordSchema.parse({ ...MIN_LOGIN, websites: [{ value }] })).toThrow();
  });
});

describe("seed data", () => {
  it.each(exampleLoginRecords.map((r) => [r.title, r] as const))(
    "%s is a valid login record",
    (_title, record) => {
      expect(recordDataSchema.parse(record)).toEqual(record);
    },
  );

  it.each(exampleTypedRecords.map((r) => [r.type, r.title, r] as const))(
    "%s %s is a valid record",
    (_type, _title, record) => {
      expect(recordDataSchema.parse(record)).toEqual(record);
    },
  );

  it("covers every type but login", () => {
    const types = new Set(exampleTypedRecords.map((record) => record.type));
    expect([...types].sort()).toEqual(RECORD_TYPES.filter((type) => type !== "login").sort());
  });

  it("edge cases all carry the login type", () => {
    expect(edgeCaseLoginRecords.every((record) => record.type === "login")).toBe(true);
  });
});

describe("recordFormSchemas", () => {
  it("has a form for every type", () => {
    expect(Object.keys(recordFormSchemas).sort()).toEqual([...RECORD_TYPES].sort());
  });

  it("drops the fields no form edits", () => {
    const parsed = recordFormSchemas.wifi.parse({
      type: "wifi",
      title: "Home",
      favorite: true,
      tags: ["x"],
    });
    expect(parsed).toEqual({ title: "Home", tags: ["x"] });
  });

  it("normalises tags and refuses ones the CSV export would split", () => {
    expect(recordFormSchemas.note.parse({ title: "x", tags: [" a  b ", "A B", "c"] }).tags).toEqual(
      ["a b", "c"],
    );
    expect(recordFormSchemas.note.safeParse({ title: "x", tags: ["a,b"] }).success).toBe(false);
    expect(recordFormSchemas.note.safeParse({ title: "x", tags: [" "] }).success).toBe(false);
  });

  it("lets a passkey's form change only its title, note and tags", () => {
    const parsed = recordFormSchemas.passkey.parse({ ...RECORDS.passkey, tags: ["a"] });
    expect(parsed).toEqual({ title: "GitHub", note: "Work account", tags: ["a"] });
  });

  it.each([
    ["", true],
    ["09/29", true],
    ["9/29", false],
    ["13/29", false],
    ["0929", false],
  ])("card expiry %j valid: %s", (expiry, valid) => {
    expect(recordFormSchemas.card.safeParse({ title: "x", expiry }).success).toBe(valid);
  });
});

describe("identity form", () => {
  it.each([
    ["", true],
    ["1990-04-12", true],
    ["12.04.1990", false],
    ["1990-13-01", false],
  ])("birth date %j valid: %s", (birthDate, valid) => {
    expect(recordFormSchemas.identity.safeParse({ title: "x", birthDate }).success).toBe(valid);
  });
});
