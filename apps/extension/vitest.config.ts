import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/**/*.test.ts", "src/**/*.test.{ts,tsx}"],
    // The bundle test runs two real Vite builds.
    testTimeout: 60_000,
  },
});
