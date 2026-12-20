import { expect } from "@playwright/test";
import {
  expectLoginRejected,
  loginUser,
  openAccountLogin,
  randomEmail,
  randomPassword,
  registerUser,
  signOut,
  skipBiometricIfShown,
} from "./helpers/auth";
import { test } from "./helpers/devices";
import {
  createLogin,
  expectInApp,
  expectLogin,
  expectSynced,
  expectSyncStatus,
} from "./helpers/vault";

test.describe("forgotten password → recover with recovery key", () => {
  test("resets the password, rotates the recovery key and logs in with the new one", async ({
    page,
    secondDevice,
  }) => {
    const email = randomEmail();
    const oldPassword = randomPassword();
    const newPassword = randomPassword();

    const recoveryKey = await registerUser(page, email, oldPassword);

    // A device with nothing of the account on it: the recovery runs on the server alone.
    const device = secondDevice;
    await openAccountLogin(device);
    await device.locator('a[href="/recover"]').click();
    await expect(device).toHaveURL(/\/recover$/);

    await device.locator('input[name="email"]').fill(email);
    // A paste into the first group spreads over all four.
    await device.locator('input[name="recoveryKey-1"]').fill(recoveryKey);
    await device.locator('form button[type="submit"]').click();

    await device.locator('input[name="password"]').fill(newPassword);
    await device.locator('input[name="confirmPassword"]').fill(newPassword);
    await device.locator('form button[type="submit"]').click();

    // Both new keys (a new secret key is preselected) are saved before the reset is sent.
    await expect(device.getByText(/save these keys before/i)).toBeVisible({ timeout: 30_000 });
    // The secret key's block comes first, the recovery key's last.
    const newRecoveryKey = (await device.locator("code").last().textContent())?.trim() ?? "";
    expect(newRecoveryKey).not.toBe("");
    expect(newRecoveryKey).not.toBe(recoveryKey);
    await device.getByRole("button", { name: /copy secret key/i }).click();
    await device.getByRole("button", { name: /copy recovery key/i }).click();
    await device.getByRole("button", { name: /i saved it/i }).click();

    // The vault opens with the new password, no second entry.
    await device.waitForURL((url) => !url.pathname.startsWith("/recover"), { timeout: 30_000 });
    await skipBiometricIfShown(device);
    await expect(device).toHaveURL(/\/(\?.*)?$/);

    await signOut(device);
    await openAccountLogin(device);
    await expectLoginRejected(device, oldPassword, email);

    await loginUser(device, email, newPassword);
    await skipBiometricIfShown(device);
    await expect(device).toHaveURL(/\/(\?.*)?$/);
    // The server takes the new password too, not only the device's copy.
    await expectSynced(device);
  });
});

test.describe("forgotten password, offline → reset on the device, account follows", () => {
  test("opens the vault with the new password offline and finishes the reset once online", async ({
    page,
    secondDevice,
  }) => {
    const email = randomEmail();
    const oldPassword = randomPassword();
    const newPassword = randomPassword();

    const recoveryKey = await registerUser(page, email, oldPassword);
    await skipBiometricIfShown(page);
    await expectInApp(page);

    // Locked (keys dropped), the profile stays on the device; then the network goes.
    await page.goto("/login");
    await expect(page.locator('input[name="password"]')).toBeVisible({ timeout: 15_000 });
    await page.context().setOffline(true);

    await page.getByRole("link", { name: /forgot password/i }).click();
    await page.locator('input[name="recoveryKey-1"]').fill(recoveryKey);
    await page.locator('form button[type="submit"]').click();
    await page.locator('input[name="password"]').fill(newPassword);
    await page.locator('input[name="confirmPassword"]').fill(newPassword);
    await page.getByRole("radio", { name: /no secret key/i }).check();
    await page.locator('form button[type="submit"]').click();

    await expect(page.getByText(/save this new recovery key before/i)).toBeVisible({
      timeout: 30_000,
    });
    const newRecoveryKey = (await page.locator("code").first().textContent())?.trim() ?? "";
    expect(newRecoveryKey).not.toBe(recoveryKey);
    await page.getByRole("button", { name: /copy to clipboard/i }).click();
    await page.getByRole("button", { name: /i saved it/i }).click();

    await page.waitForURL((url) => !url.pathname.startsWith("/recover"), { timeout: 30_000 });
    await skipBiometricIfShown(page);
    await expectInApp(page);
    await expectSyncStatus(page, "Password reset waiting");
    const recordId = await createLogin(page, { title: "Made offline", username: "offline-user" });

    // Back online: the reset reaches the server first, then the outbox.
    await page.context().setOffline(false);
    await expectSynced(page);

    await openAccountLogin(secondDevice);
    await expectLoginRejected(secondDevice, oldPassword, email);
    await loginUser(secondDevice, email, newPassword);
    await skipBiometricIfShown(secondDevice);
    await expectInApp(secondDevice);
    await expectLogin(secondDevice, recordId, { title: "Made offline", username: "offline-user" });
  });
});
