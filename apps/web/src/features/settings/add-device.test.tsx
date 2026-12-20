import { SessionContext } from "@repo/client";
import { generateLocalVault } from "@repo/client/src/account/create-local-vault";
import { encodeSetupCode } from "@repo/client/src/account/setup-code";
import {
  generateSecretKey,
  getPasswordKekParams,
  type SecretKey,
  setPasswordKekParams,
} from "@repo/crypto";
import { type LocalProfile, secretsStore } from "@repo/store";
import userEvent from "@testing-library/user-event";
import { type ContextType, type ReactNode, useContext } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { fill, renderWithProviders, screen, waitFor } from "@/test/render";
import { AddDeviceRow } from "./AddDeviceRow";

// Real hook; the store and the session are replaced.
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const PASSWORD = "hunter2hunter2";
const ALICE: LocalProfile = {
  profileId: "p-alice",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-alice",
};

let secretKey: SecretKey;
const params = getPasswordKekParams();

beforeAll(() => setPasswordKekParams({ ...params, t: 1, m: 1024 }));
afterAll(() => setPasswordKekParams(params));

beforeEach(async () => {
  const { material } = await generateLocalVault(PASSWORD);
  secretKey = generateSecretKey();
  store.profile = ALICE;
  store.profiles = [profileEntry(ALICE)];
  store.accountKeyMaterial = material;
  store.secretKeys.set(ALICE.profileId, secretKey.slice());
  secretsStore.unlockWithAccountKey(new Uint8Array(32).fill(1));
});

function Session({ unlocked, children }: { unlocked: boolean; children: ReactNode }) {
  const session = {
    ...useContext(SessionContext),
    vaultUnlocked: unlocked,
  } as ContextType<typeof SessionContext>;
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

const row = (unlocked: boolean) => (
  <Session unlocked={unlocked}>
    <AddDeviceRow />
  </Session>
);

async function submit(password: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Show code" }));
  await fill(screen.getByLabelText("Password"), password, user);
  await user.click(screen.getByRole("button", { name: "Show setup code" }));
  return user;
}

const codeText = () => screen.queryByLabelText("Setup code");

describe("Add a device (ADR 0008 D5)", () => {
  it("shows the QR code and text only after the master password", async () => {
    renderWithProviders(row(true));
    const user = await submit(PASSWORD);

    await waitFor(() => expect(codeText()).not.toBeNull());
    expect(codeText()).toHaveValue(encodeSetupCode(ALICE.email, secretKey));
    expect(screen.getByTitle("Setup code QR code")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /download|save/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(screen.getByRole("button", { name: "Show code" }));
    expect(codeText()).toBeNull();
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("shows nothing for a wrong password", async () => {
    renderWithProviders(row(true));
    await submit("not the password");

    expect(await screen.findByText("That's not your Lutrel password.")).toBeInTheDocument();
    expect(codeText()).toBeNull();
  });

  it("hides on lock", async () => {
    const { rerender } = renderWithProviders(row(true));
    await submit(PASSWORD);
    await waitFor(() => expect(codeText()).not.toBeNull());

    rerender(row(false));
    expect(codeText()).toBeNull();
    rerender(row(true));
    expect(codeText()).toBeNull();
  });
});
