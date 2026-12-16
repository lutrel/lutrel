// @ts-check

/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
const config = {
  $schema: "./node_modules/@stryker-mutator/core/schema/stryker-schema.json",
  packageManager: "pnpm",
  testRunner: "vitest",
  vitest: {
    configFile: "stryker.client.vitest.config.ts",
    related: false,
  },
  coverageAnalysis: "perTest",
  mutate: ["packages/client/src/register.ts", "packages/client/src/login.ts"],
  ignorePatterns: ["**/dist/**", "**/coverage/**", "reports/**", ".stryker-tmp/**"],
  disableTypeChecks: true,
  tempDirName: ".stryker-tmp/client",
  incremental: true,
  incrementalFile: "reports/stryker-incremental-client.json",
  concurrency: 2,
  timeoutMS: 180000,
  // The dry run includes the server integration suite: about 4 min on a CI runner, the default is 5.
  dryRunTimeoutMinutes: 15,
  reporters: ["progress", "html", "json", "clear-text"],
  htmlReporter: { fileName: "reports/mutation/client/index.html" },
  jsonReporter: { fileName: "reports/mutation/client/mutation.json" },
  thresholds: { high: 95, low: 85, break: 80 },
};

export default config;
