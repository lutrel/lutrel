// Creates apps/server/.env from .env.example with fresh dev secrets: pnpm setup:env
// New OPAQUE secrets invalidate every registration in the dev database: pnpm db:reset:hard && pnpm db:seed.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateOpaqueSecrets } from "./server-secrets";

const server = path.resolve(import.meta.dirname, "..");
const target = path.join(server, ".env");

if (existsSync(target)) {
  console.error(`${target} exists already; delete it first to start over with fresh secrets.`);
  process.exit(1);
}

const secrets: Record<string, string> = {
  ...(await generateOpaqueSecrets()),
  SERVER_DATA_KEY: randomBytes(32).toString("base64"),
};
const example = readFileSync(path.join(server, ".env.example"), "utf8");
const env = example.replace(/^([A-Z][A-Z0-9_]*)=$/gm, (line, key: string) =>
  key in secrets ? `${key}=${secrets[key]}` : line,
);
writeFileSync(target, env, { mode: 0o600 });
console.log(`Wrote ${target}. Then: pnpm db:up, pnpm db:migrate, pnpm db:seed.`);
