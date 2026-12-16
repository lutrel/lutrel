import { defineConfig, devices } from "@playwright/test";

const WEB_PORT = process.env.WEB_PORT ?? "8080";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.e2e\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    permissions: ["clipboard-read", "clipboard-write"],
    contextOptions: { reducedMotion: "reduce" },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Safari needs COEP require-corp to keep vaults on disk; WebKit grants no clipboard-read.
      name: "webkit",
      testMatch: /cross-origin-isolation\.e2e\.ts$/,
      use: { ...devices["Desktop Safari"], permissions: [] },
    },
  ],
});
