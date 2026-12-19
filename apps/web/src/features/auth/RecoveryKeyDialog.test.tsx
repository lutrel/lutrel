import { formatSecretKey, generateSecretKey } from "@repo/crypto";
import { toBase64 } from "@repo/util";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/test/render";
import RecoveryKeyDialog from "./RecoveryKeyDialog";

const button = (name: string | RegExp) => screen.getByRole("button", { name });

describe("RecoveryKeyDialog", () => {
  it("shows the recovery key alone for an account without a secret key", () => {
    renderWithProviders(
      <RecoveryKeyDialog recoveryKey={new Uint8Array(32).fill(7)} onDone={vi.fn()} />,
    );

    expect(screen.getByRole("heading", { name: "Save your recovery key" })).toBeInTheDocument();
    expect(screen.queryByText(/secret key/i)).not.toBeInTheDocument();
    expect(button("Copy to clipboard")).toBeInTheDocument();
  });

  it("shows both keys with what each is for, and needs both saved", async () => {
    const user = userEvent.setup();
    const recoveryKey = new Uint8Array(32).fill(7);
    const recoveryKeyB64 = toBase64(recoveryKey);
    const secretKey = generateSecretKey();
    const onDone = vi.fn();
    renderWithProviders(
      <RecoveryKeyDialog recoveryKey={recoveryKey} secretKey={secretKey} onDone={onDone} />,
    );

    expect(screen.getByRole("heading", { name: "Save your keys" })).toBeInTheDocument();
    expect(screen.getByText(formatSecretKey(secretKey))).toBeInTheDocument();
    expect(
      screen.getByText("Needed with your password to sign in on a new device."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Replaces your password and secret key if you lose them."),
    ).toBeInTheDocument();

    await user.click(button("Copy secret key"));
    expect(await navigator.clipboard.readText()).toBe(formatSecretKey(secretKey));
    expect(button(/i saved it/i)).toBeDisabled();

    await user.click(button("Copy recovery key"));
    expect(await navigator.clipboard.readText()).toBe(recoveryKeyB64);
    await user.click(button(/i saved it/i));

    expect(onDone).toHaveBeenCalled();
    // The caller's: it still hands it to the sign-in (ADR 0008).
    expect(secretKey.some((byte) => byte !== 0)).toBe(true);
  });
});
