import { expect, extensionFrame, signIn, test, waitUntilClickable } from "./helpers/extension.ts";
import { SITE as site } from "./helpers/paths.ts";

// One vault for the file: each test builds on the logins the ones before it saved.
test.describe.configure({ mode: "serial" });

const USER = "alice";
const PASSWORD = "first-password-1";

test("saves a submitted login from the in-page prompt and fills it from the inline menu", async ({
  page,
}) => {
  await page.goto(`${site.origin}/login`);
  await signIn(page, USER, PASSWORD);

  // The page's CSP frame-src doesn't name the extension: its frames load all the same.
  const prompt = extensionFrame(page);
  const save = prompt.getByRole("button", { name: "Save" });
  await expect(prompt.getByText("Save the login for localhost")).toBeVisible({ timeout: 15_000 });
  await waitUntilClickable(save);
  await save.click();
  await expect(prompt.getByRole("status")).toHaveText("Saved.");

  await page.goto(`${site.origin}/login`);
  await page.getByLabel("Username").click();
  const login = extensionFrame(page).getByRole("button", { name: new RegExp(USER) });
  await waitUntilClickable(login);
  await login.click();
  await expect(page.getByLabel("Username")).toHaveValue(USER);
  await expect(page.getByLabel("Password")).toHaveValue(PASSWORD);
});

test("in a same-origin frame, fills with one click and prompts on the top page", async ({
  page,
}) => {
  // Both need the top page's URL from the browser (sender.tab.url) without the tabs permission:
  // without it every frame counts as cross-origin.
  await page.goto(`${site.origin}/framed?src=/login`);
  const frameLocator = page.frameLocator("#login");
  await frameLocator.getByLabel("Username").click();
  const menu = extensionFrame(frameLocator);
  const login = menu.getByRole("button", { name: new RegExp(USER) });
  await waitUntilClickable(login);
  await login.click();
  await expect(frameLocator.getByLabel("Password")).toHaveValue(PASSWORD);

  const frame = page.frame({ name: "login" });
  if (!frame) throw new Error("login frame not found");
  await signIn(frame, USER, "second-password-2");
  const prompt = extensionFrame(page);
  await expect(prompt.getByText("Update the password of localhost")).toBeVisible({
    timeout: 15_000,
  });
  const update = prompt.getByRole("button", { name: "Update" });
  await waitUntilClickable(update);
  await update.click();
  await expect(prompt.getByRole("status")).toHaveText("Saved.");
});

test("shows the inline menu whole inside a small cross-origin frame", async ({ page }) => {
  await page.goto(
    `${site.origin}/framed?src=${encodeURIComponent(`${site.crossOrigin}/login`)}&width=320&height=200`,
  );
  const frameLocator = page.frameLocator("#login");
  await frameLocator.getByLabel("Username").click();
  await expect(extensionFrame(frameLocator).getByRole("status")).toContainText(
    "No logins saved for 127.0.0.1",
  );
  const frame = page.frame({ name: "login" });
  if (!frame) throw new Error("login frame not found");
  const outside = await frame.evaluate(() => {
    const menu = document.querySelector('iframe[title="Lutrel"]');
    if (!menu) return "no menu";
    const { top, left, bottom, right } = menu.getBoundingClientRect();
    const fits = top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth;
    return fits ? null : { top, left, bottom, right, innerWidth, innerHeight };
  });
  expect(outside).toBeNull();
});

test("offers a login captured while locked in the popup after the unlock", async ({
  page,
  extension,
}) => {
  const popup = await extension.openPopup();
  await popup.getByRole("button", { name: "Lock" }).click();
  await expect(popup.getByRole("button", { name: "Unlock" })).toBeVisible();

  await page.goto(`${site.origin}/login`);
  await signIn(page, "bob", "bobs-password-3");
  await expect.poll(() => extension.badge()).toBe("1");
  // Locked: no in-page prompt.
  await expect(page.locator('iframe[title="Lutrel"]')).toHaveCount(0);

  await popup.reload();
  await popup.getByLabel("Password").fill(extension.password);
  await popup.getByRole("button", { name: "Unlock" }).click();
  const captured = popup.getByRole("region", { name: "Captured login" });
  await expect(captured).toContainText("Save the login for localhost", { timeout: 30_000 });
  await expect(captured).toContainText("as bob");
  await captured.getByRole("button", { name: "Save" }).click();
  await expect(captured).toHaveCount(0);
  await expect.poll(() => extension.badge()).toBe("");
});
