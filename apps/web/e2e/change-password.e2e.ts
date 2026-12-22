import { expect, type Page } from "@playwright/test";
import {
  expectLoginRejected,
  loginUser,
  openAccountLogin,
  randomEmail,
  randomPassword,
  registerUser,
} from "./helpers/auth";
import { test } from "./helpers/devices";
import {
  createLocalVault,
  createLogin,
  expectInApp,
  expectLogin,
  expectSynced,
  reloadAndUnlock,
} from "./helpers/vault";

/**
 * Changing the master password (ADR 0001 D10). An account: a new OPAQUE
 * registration and password wrap replace the server's and every session is
 * revoked; the changing device logs in again by itself, another device locks
 * (signed out) until it unlocks with the new password. A local vault: the
 * account key is rewrapped on the device. Either way the old password stops
 * working and the records stay. The secret key (ADR 0008 D6) is turned on,
 * rotated and turned off the same way, with the same password.
 */

async function changePassword(page: Page, current: string, next: string): Promise<void> {
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await page.getByRole("button", { name: "Change password", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await dialog.locator('input[name="currentPassword"]').fill(current);
  await dialog.locator('input[name="password"]').fill(next);
  await dialog.locator('input[name="confirmPassword"]').fill(next);
  await dialog.getByRole("button", { name: "Change password", exact: true }).click();
  // Linked: a fresh login, a new registration, the Argon2 wrap and a login again.
  await expect(dialog).toHaveCount(0, { timeout: 60_000 });

  await page.getByRole("button", { name: "Close settings" }).click();
  await expectInApp(page);
}

test("changing an account's password signs out other devices and keeps the records", async ({
  page,
  secondDevice,
  thirdDevice,
}) => {
  // Three devices, each with Argon2 unlocks, and two OPAQUE logins for the change.
  test.setTimeout(180_000);
  const email = randomEmail();
  const oldPassword = randomPassword();
  const newPassword = randomPassword();

  await registerUser(page, email, oldPassword);
  await loginUser(page, email, oldPassword);
  await expectInApp(page);
  const recordId = await createLogin(page, { title: "Bank", username: "before" });
  await expectSynced(page);

  const phone = secondDevice;
  await loginUser(phone, email, oldPassword);
  await expectInApp(phone);
  await expectSynced(phone);

  // The phone edits offline while the password changes elsewhere.
  await phone.context().setOffline(true);
  const phoneId = await createLogin(phone, { title: "Phone", username: "offline" });

  await changePassword(page, oldPassword, newPassword);

  // This device is back online with the new password and still syncs.
  await expectSynced(page);
  const afterId = await createLogin(page, { title: "Mail", username: "after" });
  await expectSynced(page);

  // The phone's session was revoked: back online, its next sync is turned down
  // as signed out and it locks (a reload), keeping the unsent record.
  await phone.context().setOffline(false);
  await expect(phone.getByText(/you were signed out from another device/i)).toBeVisible({
    timeout: 30_000,
  });

  // Unlocking it with the new password goes through the server (its stored
  // wrap is the old one), takes the new wrap and pushes what waited.
  await reloadAndUnlock(phone, newPassword);
  await expectSynced(phone);
  await expectLogin(phone, afterId, { title: "Mail", username: "after" });
  await expectLogin(page, phoneId, { title: "Phone", username: "offline" });

  // A device that never held the vault: the old password fails, the new one opens every record.
  const fresh = thirdDevice;
  await openAccountLogin(fresh);
  await expectLoginRejected(fresh, oldPassword, email);
  await loginUser(fresh, email, newPassword);
  await expectInApp(fresh);
  await expectSynced(fresh);
  await expectLogin(fresh, recordId, { title: "Bank", username: "before" });
  await expectLogin(fresh, afterId, { title: "Mail", username: "after" });
  await expectLogin(fresh, phoneId, { title: "Phone", username: "offline" });
});

/**
 * Settings → Security → Secret key: `action` is the row's button, `submit` the password form's.
 * Resolves the new secret key from the kit, saved before the change; turning it off has none.
 */
async function changeSecretKey(
  page: Page,
  password: string,
  action: "Turn on" | "New secret key" | "Turn off",
): Promise<string> {
  await page.getByRole("button", { name: action, exact: true }).click();
  const off = action === "Turn off";
  const form = page.getByRole("dialog");
  await form.locator('input[name="password"]').fill(password);
  await form.getByRole("button", { name: off ? "Turn off" : "Continue", exact: true }).click();

  let secretKey = "";
  if (!off) {
    const kit = page.getByRole("dialog", { name: "Save your keys" });
    await expect(kit).toBeVisible({ timeout: 30_000 });
    secretKey = (await kit.locator("code").first().textContent())?.trim() ?? "";
    expect(secretKey).toMatch(/^L1-/);
    await kit.getByRole("button", { name: "Copy secret key" }).click();
    await kit.getByRole("button", { name: "Copy recovery key" }).click();
    await kit.getByRole("button", { name: /i saved it/i }).click();
  }
  // A fresh login, a new registration and a login again.
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 60_000 });
  return secretKey;
}

test("an account's secret key is turned on, rotated and turned off", async ({
  page,
  secondDevice,
  thirdDevice,
}) => {
  test.setTimeout(180_000);
  const email = randomEmail();
  const password = randomPassword();

  await registerUser(page, email, password);
  await loginUser(page, email, password);
  await expectInApp(page);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("link", { name: "Security", exact: true }).click();

  const first = await changeSecretKey(page, password, "Turn on");
  await expect(page.getByText("· On", { exact: true })).toBeVisible();

  // A device that never held the vault: the password alone no longer opens it.
  await openAccountLogin(secondDevice);
  await expectLoginRejected(secondDevice, password, email);

  const second = await changeSecretKey(page, password, "New secret key");
  expect(second).not.toBe(first);

  await secondDevice.getByLabel("Secret key", { exact: true }).fill(first);
  await expectLoginRejected(secondDevice, password, email);
  await secondDevice.getByLabel("Secret key", { exact: true }).fill(second);
  await secondDevice.locator('form button[type="submit"]').click();
  await secondDevice.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 });
  await expectInApp(secondDevice);

  await changeSecretKey(page, password, "Turn off");
  await expect(page.getByText("· Off", { exact: true })).toBeVisible();

  await loginUser(thirdDevice, email, password);
  await expectInApp(thirdDevice);
});

test("changing a local vault's password rewraps it on the device", async ({ page }) => {
  const oldPassword = randomPassword();
  const newPassword = randomPassword();

  await createLocalVault(page, "Travel", oldPassword);
  const recordId = await createLogin(page, { title: "Hotel", username: "guest" });

  await changePassword(page, oldPassword, newPassword);

  // A reload drops every key: the unlock card takes only the new password.
  await page.goto("/login");
  await expectLoginRejected(page, oldPassword);
  await reloadAndUnlock(page, newPassword);
  await expectLogin(page, recordId, { title: "Hotel", username: "guest" });
});
