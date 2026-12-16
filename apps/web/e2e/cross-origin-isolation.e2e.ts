import { expect, test } from "@playwright/test";
import { randomPassword } from "./helpers/auth";
import {
  createLocalVault,
  createLogin,
  expectInApp,
  expectLogin,
  lockFromSidebar,
  reloadAndUnlock,
} from "./helpers/vault";

/**
 * sqlocal keeps a database on disk (OPFS) only on a cross-origin-isolated page; elsewhere it runs in
 * memory and a local vault is gone on reload. Also runs in WebKit (playwright.config.ts), which has
 * no COEP credentialless.
 */
test.describe("cross-origin isolation", () => {
  test("the page is cross-origin isolated", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate("crossOriginIsolated")).toBe(true);
  });

  test("a local vault survives a lock and a reload", async ({
    playwright,
    browserName,
  }, testInfo) => {
    // Playwright's WebKit on Linux (the CI runner) has no OPFS even in a persistent profile: the
    // vault stays in memory and the reload lands on the welcome page. macOS WebKit is Safari's engine.
    test.skip(
      browserName === "webkit" && process.platform !== "darwin",
      "no OPFS in Playwright's Linux WebKit",
    );
    // WebKit gives Playwright's ephemeral contexts no OPFS at all (getDirectory rejects), so the
    // vault would stay in memory: only a profile on disk is like a normal Safari window.
    const { baseURL, viewport, userAgent, deviceScaleFactor } = testInfo.project.use;
    const context = await playwright[browserName].launchPersistentContext(
      testInfo.outputPath("profile"),
      { baseURL, viewport, userAgent, deviceScaleFactor, reducedMotion: "reduce" },
    );
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      const persistenceWarnings: string[] = [];
      page.on("console", (msg) => {
        if (/Persistence failed/i.test(msg.text())) persistenceWarnings.push(msg.text());
      });
      const password = randomPassword();

      await createLocalVault(page, "Laptop", password);
      const recordId = await createLogin(page, { title: "Mail", username: "first-user" });

      await lockFromSidebar(page);
      await page.locator('input[name="password"]').fill(password);
      await page.locator('form button[type="submit"]').click();
      await expectInApp(page);
      await expectLogin(page, recordId, { title: "Mail", username: "first-user" });

      await reloadAndUnlock(page, password);
      await expectLogin(page, recordId, { title: "Mail", username: "first-user" });
      expect(persistenceWarnings).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
