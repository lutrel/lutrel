import { join } from "node:path";
import { defineConfig } from "vitest/config";

const packages = join(import.meta.dirname, "../../packages");

export const serverVitestBase = defineConfig({
  // pnpm's links leave a Stryker sandbox for the real packages, which loads a second `secretsStore`.
  resolve: {
    alias: [
      { find: /^@repo\/crypto\/services\//, replacement: `${packages}/crypto/src/services/` },
      // Bypasses package `exports` on purpose: db/schema/util have none; store and types are imported by the client sources the tests load, root only.
      { find: /^@repo\/(crypto|db|schema|util)(?=\/|$)/, replacement: `${packages}/$1` },
      { find: /^@repo\/(store|types)$/, replacement: `${packages}/$1` },
    ],
  },
  test: {
    environment: "node",
    pool: "forks",
    fileParallelism: false,
    globalSetup: ["./test/setup/global-setup.ts"],
    setupFiles: ["./test/setup/argon2-fast.ts", "./test/setup/settle-background.ts"],
    // @repo/db loads apps/server/.env via dotenv/config; dotenv never overrides
    // vars already set, so pin flags here to keep a local dev .env from leaking in.
    env: {
      REGISTRATION_DISABLED: "false",
      SMTP_URL: "",
      APP_VERSION: "",
      CLIENT_VERSIONS: "v1.2.3",
    },
  },
});
