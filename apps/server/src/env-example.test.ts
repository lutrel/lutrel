import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SERVER_ENV_KEYS } from "./env";

const SERVER = path.resolve(import.meta.dirname, "..");

// DATABASE_URL is read by @repo/db. NODE_ENV comes from the runtime.
const READ_ELSEWHERE = ["DATABASE_URL"];
const NOT_CONFIG = new Set(["NODE_ENV"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [file] : [];
  });
}

function keysRead(): string[] {
  const keys = new Set([...SERVER_ENV_KEYS, ...READ_ELSEWHERE]);
  for (const file of [...sourceFiles(path.join(SERVER, "src")), path.join(SERVER, "index.ts")]) {
    for (const [, key] of readFileSync(file, "utf8").matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) {
      keys.add(key);
    }
  }
  return [...keys].filter((key) => !NOT_CONFIG.has(key)).sort();
}

function exampleKeys(): string[] {
  const text = readFileSync(path.join(SERVER, ".env.example"), "utf8");
  return [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(([, key]) => key).sort();
}

describe(".env.example", () => {
  it("lists every variable the server reads, and nothing else", () => {
    expect(exampleKeys()).toEqual(keysRead());
  });
});
