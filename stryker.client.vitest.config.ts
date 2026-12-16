import { defineConfig } from "vitest/config";

// register.ts and login.ts are covered by the client unit tests and the server integration suite.
export default defineConfig({
  test: {
    projects: ["packages/client/vitest.config.ts", "apps/server/vitest.integration.config.ts"],
  },
});
