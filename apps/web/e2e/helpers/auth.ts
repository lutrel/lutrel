import { randomBytes } from "node:crypto";
import { expect, type Page } from "@playwright/test";

export function randomEmail(): string {
  return `e2e-${randomBytes(8).toString("hex")}@example.test`;
}

export function randomPassword(): string {
  return `pw-${randomBytes(16).toString("base64url")}`;
}

/**
 * Open the create flow and fill step 1. Resolves once the app config is in:
 * only then does the flow know whether the sync step follows ("Step 1 of 2").
 */
export async function startCreateVault(
  page: Page,
  password: string,
  { name, withSync = true }: { name?: string; withSync?: boolean } = {},
): Promise<void> {
  await page.goto("/create");
  if (withSync) await expect(page.getByText("Step 1 of 2")).toBeVisible({ timeout: 15_000 });
  if (name) await page.locator('input[name="name"]').fill(name);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await page.locator('form button[type="submit"]').click();
}

/** Confirm the recovery-key dialog; resolves the key as displayed. */
export async function saveRecoveryKey(page: Page): Promise<string> {
  // Argon2id at prod params dominates; the round-trip is comfortably under 30s.
  await expect(page.getByText(/save your recovery key/i)).toBeVisible({ timeout: 30_000 });
  const recoveryKey = (await page.locator("code").first().textContent())?.trim() ?? "";
  expect(recoveryKey).not.toBe("");
  await page.getByRole("button", { name: /copy to clipboard/i }).click();
  await page.getByRole("button", { name: /i saved it/i }).click();
  return recoveryKey;
}

/**
 * Create a vault with sync on: a local vault linked to a new account, left
 * unlocked. Returns the base64 recovery key as displayed (useful for leakage
 * assertions and the recovery flow).
 */
export async function registerUser(page: Page, email: string, password: string): Promise<string> {
  await startCreateVault(page, password);
  await page.getByRole("button", { name: /yes, sync this vault/i }).click();
  await page.locator('input[name="email"]').fill(email);
  // Its suites sign in with email and password only (ADR 0008: the key is optional).
  await page.getByRole("checkbox", { name: /secret key/i }).uncheck();
  await page.getByRole("button", { name: /create account/i }).click();
  const recoveryKey = await saveRecoveryKey(page);
  // The account is created once the key is saved.
  await page.waitForURL((url) => !url.pathname.startsWith("/create"), { timeout: 30_000 });
  await verifyEmail(page, email);
  return recoveryKey;
}

const mailpitApi = `http://localhost:${process.env.MAILPIT_PORT ?? "18025"}/api/v1`;

/** The 6-digit code in the newest mail Mailpit caught for `email`. */
async function mailedCode(page: Page, email: string): Promise<string | undefined> {
  const search = await page.request.get(`${mailpitApi}/search`, {
    params: { query: `to:"${email}"`, limit: 1 },
  });
  if (!search.ok()) return undefined;
  const id = ((await search.json()) as { messages: { ID: string }[] }).messages[0]?.ID;
  if (!id) return undefined;
  const message = await page.request.get(`${mailpitApi}/message/${id}`);
  if (!message.ok()) return undefined;
  return ((await message.json()) as { Text: string }).Text.match(/\b\d{6}\b/)?.[0];
}

/** Enter the code a new account was mailed (to the test stack's Mailpit) into the dialog that asks for it. */
export async function verifyEmail(page: Page, email: string): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Verify your email" });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  let code: string | undefined;
  await expect
    .poll(async () => (code = await mailedCode(page, email)), { timeout: 15_000 })
    .toBeDefined();
  await dialog.getByLabel("Code from the email").fill(code ?? "");
  await dialog.getByRole("button", { name: "Verify" }).click();
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
}

/** The account login (email + password); a fresh page load, so nothing is unlocked. */
export async function openAccountLogin(page: Page): Promise<void> {
  await page.goto("/login/account");
  await expect(page.locator('input[name="email"]')).toBeVisible({ timeout: 15_000 });
}

/** From the last used profile's unlock card, "Switch" to the list of every profile. */
export async function showProfiles(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^switch$/i }).click();
  await expect(page.getByRole("list", { name: /vaults on this device/i })).toBeVisible();
}

/** OPAQUE login on the account login; resolves when redirected away from it. */
export async function loginUser(page: Page, email: string, password: string): Promise<void> {
  await openAccountLogin(page);
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 });
}

/**
 * Submit the login form on screen with `password` (and `email`, for the email
 * login; an unlock card asks for the password only) and expect it turned down.
 */
export async function expectLoginRejected(
  page: Page,
  password: string,
  email?: string,
): Promise<void> {
  if (email !== undefined) await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByText(/that didn.t work/i)).toBeVisible({ timeout: 30_000 });
}

/** Once the vault opens: click "Skip" if the biometric enrollment comes before the app. */
export async function skipBiometricIfShown(page: Page): Promise<void> {
  const skip = page.getByRole("button", { name: /^skip$/i });
  const app = page.getByRole("button", { name: /^New (record|item)$/ });
  // The vault can open well after the click that leads here: wait before deciding.
  await expect(skip.or(app).first()).toBeVisible({ timeout: 30_000 });
  if (await skip.isVisible()) {
    await skip.click();
    await page.waitForURL((url) => !url.pathname.startsWith("/enroll-biometric"));
  }
}

/**
 * Desktop, from the unlocked app: Sign out at the foot of the settings. It ends the
 * server session and reloads to the unlock screen; the vault stays on the device.
 */
export async function signOut(page: Page): Promise<void> {
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  // The lock can show the unlock screen before the reload lands: wait for the reload.
  const reloaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await reloaded;
  await expect(page.locator('input[name="password"]')).toBeVisible({ timeout: 15_000 });
}
