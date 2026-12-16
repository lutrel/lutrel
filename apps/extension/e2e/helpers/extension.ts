import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type BrowserContext,
  test as base,
  expect,
  type Frame,
  type FrameLocator,
  type Locator,
  type Page,
} from "@playwright/test";
import { randomEmail, randomPassword, registerUser } from "../../../web/e2e/helpers/auth.ts";
import { MIN_VISIBLE_MS } from "../../src/shared/protocol.ts";
import { EXTENSION_DIR, WEB_URL } from "./paths.ts";

export { expect };

export type Extension = {
  context: BrowserContext;
  /** The password of the account the extension is signed in to. */
  password: string;
  /** The toolbar popup, opened as a tab. */
  openPopup(): Promise<Page>;
  /** The action icon's badge text. */
  badge(): Promise<string>;
};

/**
 * One browser with the built extension per worker, signed in to a new account (created in the web
 * app, in another browser): the specs share its vault and run in order. `page` is a tab of that browser.
 */
export const test = base.extend<{ page: Page }, { extension: Extension }>({
  extension: [
    async ({ playwright }, use) => {
      const profile = await mkdtemp(path.join(tmpdir(), "lutrel-extension-e2e-"));
      // channel "chromium": the new headless mode, the only one that loads extensions.
      const context = await playwright.chromium.launchPersistentContext(profile, {
        channel: "chromium",
        args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
      });
      // Chrome stops an idle service worker and starts a new one: always ask the current one.
      const worker = async () =>
        context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
      const id = new URL((await worker()).url()).host;
      const openPopup = async () => {
        const popup = await context.newPage();
        await popup.goto(`chrome-extension://${id}/popup/index.html`);
        return popup;
      };

      const email = randomEmail();
      const password = randomPassword();
      // A browser of its own: the extension's inline menu would open over the web app's email field.
      const browser = await playwright.chromium.launch();
      // The recovery key step goes on only after its Copy: the clipboard needs these.
      const web = await browser.newPage({
        baseURL: WEB_URL,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await registerUser(web, email, password);
      await browser.close();
      const popup = await openPopup();
      await popup.getByLabel("Email").fill(email);
      await popup.getByLabel("Password").fill(password);
      await popup.getByRole("button", { name: "Sign in" }).click();
      await expect(popup.getByLabel("Search logins")).toBeVisible({ timeout: 30_000 });
      await popup.close();

      await use({
        context,
        password,
        openPopup,
        badge: async () => (await worker()).evaluate(() => chrome.action.getBadgeText({})),
      });
      await context.close();
      await rm(profile, { recursive: true, force: true });
    },
    { scope: "worker", timeout: 120_000 },
  ],

  page: async ({ extension }, use) => {
    const page = await extension.context.newPage();
    await use(page);
    await page.close();
  },
});

/** The extension's iframe (inline menu or save prompt) in a page or frame. */
export const extensionFrame = (parent: Page | FrameLocator): FrameLocator =>
  parent.frameLocator('iframe[title="Lutrel"]');

/** The menu and the prompt count a click only once shown for `MIN_VISIBLE_MS`: wait for that. */
export async function waitUntilClickable(target: Locator) {
  await expect(target).toBeVisible({ timeout: 15_000 });
  await new Promise((resolve) => setTimeout(resolve, MIN_VISIBLE_MS + 250));
}

/** Fills and submits the fixture's sign-in form in `frame`, and waits for the signed-in page. */
export async function signIn(frame: Page | Frame, username: string, password: string) {
  await frame.getByLabel("Username").fill(username);
  await frame.getByLabel("Password").fill(password);
  await frame.getByRole("button", { name: "Sign in" }).click();
  await expect(frame.getByRole("heading", { name: "Signed in" })).toBeVisible();
}
