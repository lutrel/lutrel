import { exportKdf, genSalt, normalizePassword, openExport, sealExport, wipe } from "@repo/crypto";
import { argon2WorkerService } from "@repo/crypto/services/argon2-worker-service";
import {
  CURRENT_SCHEMA_VERSION,
  EXPORT_FORMAT,
  EXPORT_FORMAT_VERSION,
  type ExportData,
  type ExportEnvelope,
  type ExportKdf,
  type ExportRecord,
  type ExportVault,
  exportDataSchema,
  exportEnvelopeSchema,
} from "@repo/schema";
import { fromBase64, localDateStamp } from "@repo/util";
import { devicePasswordKekParams } from "../account/password-kek-params";
import { timed } from "../util/perf";

/*
 * Export files (ADR 0001 D12): an encrypted backup, or the same data as plain
 * JSON or CSV for another tool. Building the data is in `collect-export.ts`;
 * this file only turns it into file contents.
 */

export type ExportFormat = "encrypted" | "json" | "csv";

export function buildExportData(
  vaults: ExportVault[],
  records: ExportRecord[],
  now: Date = new Date(),
): ExportData {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_FORMAT_VERSION,
    exportedAt: now.toISOString(),
    recordSchemaVersion: CURRENT_SCHEMA_VERSION,
    vaults,
    records,
  };
}

export function exportToJson(data: ExportData): string {
  return JSON.stringify(data, null, 2);
}

/** The export key: Argon2id over the export password, in the worker (native: off the JS thread). */
function deriveExportKey(password: string, kdf: ExportKdf): Promise<Uint8Array> {
  return timed(`argon2 export (t:${kdf.t} m:${kdf.m} p:${kdf.p})`, () =>
    argon2WorkerService.derive(normalizePassword(password), fromBase64(kdf.salt), kdf),
  );
}

/** An encrypted backup, with this device's Argon2 cost for a master password. */
export async function encryptExport(data: ExportData, password: string): Promise<string> {
  const kdf = exportKdf(genSalt(), await devicePasswordKekParams());
  const key = await deriveExportKey(password, kdf);
  try {
    return JSON.stringify(sealExport(key, kdf, JSON.stringify(data)), null, 2);
  } finally {
    wipe(key);
  }
}

/** The export file isn't one (or of a version this app doesn't read). */
export class InvalidExportFileError extends Error {
  override message = "InvalidExportFileError";
}

/** The password doesn't open the encrypted export (or the file was changed). */
export class WrongExportPasswordError extends Error {
  override message = "WrongExportPasswordError";
}

/** The file's ExportData, or `InvalidExportFileError`. Records are kept as written (`exportRecordSchema`). */
function parseExportData(json: unknown): ExportData {
  const result = exportDataSchema.safeParse(json);
  if (!result.success) throw new InvalidExportFileError();
  return result.data as unknown as ExportData;
}

/** An export file as read: a sealed backup still needs its password, a plain one is the data. */
export type ExportFileContents =
  | { encrypted: true; envelope: ExportEnvelope }
  | { encrypted: false; data: ExportData };

/** Tell an encrypted backup from a plain JSON export. Throws `InvalidExportFileError` for anything else. */
export function readExportFile(file: string): ExportFileContents {
  let json: unknown;
  try {
    json = JSON.parse(file);
  } catch {
    throw new InvalidExportFileError();
  }
  const envelope = exportEnvelopeSchema.safeParse(json);
  if (envelope.success) return { encrypted: true, envelope: envelope.data };
  return { encrypted: false, data: parseExportData(json) };
}

/** Open a sealed backup with its password. */
export async function openExportEnvelope(
  envelope: ExportEnvelope,
  password: string,
): Promise<ExportData> {
  const key = await deriveExportKey(password, envelope.kdf);
  let json: string;
  try {
    json = openExport(key, envelope);
  } catch {
    throw new WrongExportPasswordError();
  } finally {
    wipe(key);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new InvalidExportFileError();
  }
  return parseExportData(parsed);
}

/** Read an encrypted export back. */
export async function decryptExport(file: string, password: string): Promise<ExportData> {
  const contents = readExportFile(file);
  if (!contents.encrypted) throw new InvalidExportFileError();
  return await openExportEnvelope(contents.envelope, password);
}

/** Fields with a column of their own; the rest of a type's fields go into `fields`. */
export const CSV_COLUMNS = [
  "vault",
  "type",
  "title",
  "username",
  "email",
  "password",
  "websites",
  "totp",
  "note",
  "fields",
  "customFields",
  "tags",
  "favorite",
  "createdAt",
  "updatedAt",
] as const;

const OWN_COLUMN = new Set<string>([
  ...CSV_COLUMNS,
  "id",
  "vaultId",
  "attachments",
  "importedFrom",
  "schemaVersion",
  "passwordChangedAt",
]);

/** RFC 4180: quoted when it holds a comma, quote or line break; quotes doubled. */
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * Every cell: any member of a shared vault can write a record's fields, and a
 * leading `=`, `+`, `-`, `@`, tab or CR would run as a formula when another
 * member opens their export in a spreadsheet, so it gets a `'` in front (OWASP
 * CSV injection). Credentials too (a username `=HYPERLINK(…)`): this app's own
 * import takes the `'` off again (`unescapeFormula`), another tool keeps it.
 * A value that already starts with `'` before such a character gets one more,
 * so the round trip gives back exactly what was exported.
 */
const FORMULA_START = /^'*[=+\-@\t\r]/;

export function escapeFormula(value: string): string {
  return FORMULA_START.test(value) ? `'${value}` : value;
}

/** Undo `escapeFormula` (this app's own CSV import). */
export function unescapeFormula(value: string): string {
  return value.startsWith("'") && FORMULA_START.test(value.slice(1)) ? value.slice(1) : value;
}

/** One line per value: "key: value" for type fields and custom fields. */
function keyValueLines(entries: [string, unknown][]): string {
  return entries
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join("\n");
}

function csvRow(record: ExportRecord, vaultNames: Map<string, string>): string[] {
  const r = record as ExportRecord & Partial<Record<string, unknown>>;
  const str = (key: string) => (typeof r[key] === "string" ? (r[key] as string) : "");
  const cells: Record<(typeof CSV_COLUMNS)[number], string> = {
    vault: vaultNames.get(record.vaultId) ?? "",
    type: record.type,
    title: record.title,
    username: str("username"),
    email: str("email"),
    password: str("password"),
    websites: record.type === "login" ? (record.websites ?? []).map((w) => w.value).join("\n") : "",
    totp: str("totp"),
    note: record.note ?? "",
    fields: keyValueLines(Object.entries(record).filter(([key]) => !OWN_COLUMN.has(key))),
    customFields: keyValueLines((record.customFields ?? []).map((f) => [f.title, f.value])),
    tags: (record.tags ?? []).join(", "),
    favorite: record.favorite ? "true" : "",
    createdAt: record.createdAt ?? "",
    updatedAt: record.updatedAt,
  };
  return CSV_COLUMNS.map((column) => escapeFormula(cells[column]));
}

/**
 * One row per record. Logins fill the usual columns (most importers read
 * those); every other type-specific field goes into `fields` as "key: value"
 * lines, so nothing is left out.
 */
export function exportToCsv(data: ExportData): string {
  const vaultNames = new Map(data.vaults.map((v) => [v.id, v.name]));
  const rows = [[...CSV_COLUMNS], ...data.records.map((r) => csvRow(r, vaultNames))];
  return `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export type ExportFile = { fileName: string; mimeType: string; content: string };

/** `lutrel-backup-2026-10-08.json`, `lutrel-export-2026-10-08.csv`, …: the local date. */
export function exportFileName(format: ExportFormat, now: Date = new Date()): string {
  const date = localDateStamp(now);
  return format === "encrypted" ? `lutrel-backup-${date}.json` : `lutrel-export-${date}.${format}`;
}

/** The file for `format`. `password` is the export password, needed for `encrypted`. */
export async function exportFile(
  data: ExportData,
  format: ExportFormat,
  password?: string,
): Promise<ExportFile> {
  const fileName = exportFileName(format, new Date(data.exportedAt));
  switch (format) {
    case "encrypted":
      if (!password) throw new Error("An encrypted export needs a password");
      return {
        fileName,
        mimeType: "application/json",
        content: await encryptExport(data, password),
      };
    case "json":
      return { fileName, mimeType: "application/json", content: exportToJson(data) };
    case "csv":
      return { fileName, mimeType: "text/csv", content: exportToCsv(data) };
  }
}
