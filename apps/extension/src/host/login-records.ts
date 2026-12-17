import { type DecryptedRecord, isRecordType } from "@repo/schema";

export type Login = Extract<DecryptedRecord, { type: "login" }>;

export const isLogin = (record: DecryptedRecord): record is Login => isRecordType(record, "login");

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
export const byTitle = (a: Login, b: Login) => collator.compare(a.title, b.title);
