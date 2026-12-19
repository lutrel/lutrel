import {
  type LoginFormValues,
  type LoginRecord,
  RECORD_TYPES,
  type RecordData,
  type RecordType,
  recordFormSchemas,
} from "@repo/schema";
import { describe, expect, it } from "vitest";
import { duplicateValues, recordFormDefaults, recordFromForm } from "../src/records/record-edit";

const login: LoginRecord = {
  type: "login",
  title: "GitHub",
  username: "me",
  password: "hunter2",
  passwordChangedAt: "2025-01-01T00:00:00.000Z",
  websites: [{ value: "https://github.com" }],
  totp: "otpauth://totp/GitHub?secret=ABC",
  note: "work account",
  tags: ["work"],
  customFields: [{ type: "secret", title: "PIN", value: "1234" }],
  favorite: true,
};

describe("duplicateValues", () => {
  it("copies the content under a new title, without the star or password age", () => {
    expect(duplicateValues(login)).toEqual({
      title: "GitHub (copy)",
      username: "me",
      password: "hunter2",
      websites: [{ value: "https://github.com" }],
      totp: "otpauth://totp/GitHub?secret=ABC",
      note: "work account",
      tags: ["work"],
      customFields: [{ type: "secret", title: "PIN", value: "1234" }],
    });
  });

  it("saves as a new, unstarred record", () => {
    const values = duplicateValues(login) as LoginFormValues;
    const record = recordFromForm("login", values);
    expect(record.favorite).toBeUndefined();
    expect(record.passwordChangedAt).toBeUndefined();
    expect(record.tags).toEqual(["work"]);
  });
});

/** Saves `current` the way an edit does: its defaults, the user's changes, the form's schema. */
function edit(current: RecordData, changes: Record<string, unknown>) {
  const values = { ...recordFormDefaults(current), ...changes };
  return recordFromForm(current.type, recordFormSchemas[current.type].parse(values), current);
}

describe("editing a record with fields this version doesn't know", () => {
  const extra = { type: "text", title: "PIN", value: "1234", addedLater: "item" };
  const recordOf = (type: RecordType) =>
    ({
      type,
      title: "Old",
      note: "old note",
      customFields: [extra],
      addedLater: { nested: true },
    }) as RecordData;

  it.each(RECORD_TYPES)("keeps them on a %s", (type) => {
    const current = recordOf(type);
    expect(edit(current, { title: "New" })).toEqual({ ...current, title: "New" });
  });

  it.each(RECORD_TYPES)("keeps a cleared field cleared on a %s", (type) => {
    const saved = edit(recordOf(type), { note: "" });
    expect(saved.note).toBe("");
    expect(saved).toHaveProperty("addedLater", { nested: true });
  });

  it("keeps them inside a login's websites", () => {
    const current = {
      type: "login",
      title: "x",
      websites: [{ value: "github.com", addedLater: "site" }],
    } as RecordData;

    expect(edit(current, {})).toHaveProperty("websites", [
      { value: "https://github.com", addedLater: "site" },
    ]);
  });

  it("drops the websites and extra fields the user removed", () => {
    const current = { ...recordOf("login"), websites: [{ value: "a.example" }] } as RecordData;

    expect(edit(current, { websites: [{ value: "" }], customFields: [] })).toMatchObject({
      websites: [],
      customFields: [],
    });
  });

  it("keeps a login's password date for the repository to judge", () => {
    const current = { ...login, passwordChangedAt: "2026-01-01T00:00:00.000Z" };
    expect(edit(current, {})).toHaveProperty("passwordChangedAt", current.passwordChangedAt);
  });
});
