import { type SecondFactorPrompt, startDeviceLogin } from "@repo/client";
import { useSecondFactorPrompt } from "@repo/client/src/providers/SecondFactorPromptProvider";
import { generateDeviceLoginKeyPair } from "@repo/crypto";
import { secretsStore } from "@repo/store";
import { toBase64 } from "@repo/util";
import { act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderWithProviders, screen, waitFor } from "@/test/render";
import { SecondFactorPromptRoot } from "./SecondFactorPromptRoot";

/** Stands in for a login outside the login form (reconnect, fresh login). */
function Asker() {
  const prompt = useSecondFactorPrompt();
  const [answer, setAnswer] = useState<string>();
  return (
    <>
      <button
        type="button"
        onClick={async () => {
          const first = await prompt({ invalid: false });
          const code = first === "000000" ? await prompt({ invalid: true }) : first;
          if (code !== null) prompt.done?.();
          setAnswer(String(code));
        }}
      >
        Ask
      </button>
      {answer !== undefined && <output>{answer}</output>}
    </>
  );
}

function renderRoot() {
  renderWithProviders(
    <SecondFactorPromptRoot>
      <Asker />
    </SecondFactorPromptRoot>,
  );
}

/** The app's prompt, for a login started outside React. */
function renderPrompt(): SecondFactorPrompt {
  let prompt: SecondFactorPrompt | undefined;
  function Probe() {
    prompt = useSecondFactorPrompt();
    return null;
  }
  renderWithProviders(
    <SecondFactorPromptRoot>
      <Probe />
    </SecondFactorPromptRoot>,
  );
  return prompt!;
}

/** A real login of an account with two-factor on; the server's challenge waits for `challenge`. */
async function startLogin(prompt: SecondFactorPrompt) {
  let challenge = () => {};
  const challenged = new Promise<void>((resolve) => {
    challenge = resolve;
  });
  const trpc = {
    login: {
      startDeviceLogin: {
        mutate: async () => ({
          attemptId: crypto.randomUUID(),
          nonce: toBase64(new Uint8Array(32)),
          serverPublicKey: toBase64(generateDeviceLoginKeyPair().publicKey),
        }),
      },
      finishDeviceLogin: {
        mutate: async () => {
          await challenged;
          return { secondFactorRequired: true, challengeId: crypto.randomUUID() };
        },
      },
    },
  } as unknown as Parameters<typeof startDeviceLogin>[0];
  const pending = await startDeviceLogin(trpc, "credential-1");
  const assertion = { authenticatorData: "YQ==", clientDataJSON: "Yg==", signature: "Yw==" };
  const outcome = pending
    .finish(assertion, async () => {}, "alice@example.com", prompt)
    .then(
      () => "signed in",
      (e: Error) => e.message,
    );
  return { challenge, outcome };
}

describe("SecondFactorPromptRoot", () => {
  it("asks in a dialog and hands back the code", async () => {
    renderRoot();
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));

    await userEvent.type(await screen.findByLabelText("Authentication code"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("status")).toHaveTextContent("123456");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says when the last code was wrong", async () => {
    renderRoot();
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    await userEvent.type(await screen.findByLabelText("Authentication code"), "000000");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByText(/that code didn't work/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Authentication code"), "654321");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByRole("status")).toHaveTextContent("654321");
  });

  it("a lock closes the dialog and cancels", async () => {
    renderRoot();
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByLabelText("Authentication code");

    act(() => secretsStore.lockVault());

    expect(await screen.findByRole("status")).toHaveTextContent("null");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a lock before the code is asked for: opens no dialog and cancels the login", async () => {
    const { challenge, outcome } = await startLogin(renderPrompt());

    act(() => secretsStore.lockVault());
    await act(async () => challenge());

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await outcome).toBe("SecondFactorCancelledError");
  });

  it("a login started from the locked state still asks", async () => {
    const prompt = renderPrompt();
    act(() => secretsStore.lockVault());
    const { challenge, outcome } = await startLogin(prompt);
    await act(async () => challenge());

    expect(await screen.findByLabelText("Authentication code")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await outcome).toBe("SecondFactorCancelledError");
  });

  it("a login refused after a lock leaves the prompt of a newer one open", async () => {
    const prompt = renderPrompt();
    const before = await startLogin(prompt);
    act(() => secretsStore.lockVault());
    const after = await startLogin(prompt);
    await act(async () => after.challenge());
    await screen.findByLabelText("Authentication code");

    await act(async () => before.challenge());

    expect(await before.outcome).toBe("SecondFactorCancelledError");
    expect(screen.getByLabelText("Authentication code")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await after.outcome).toBe("SecondFactorCancelledError");
  });

  it("a link's second login says why it needs another, new code", async () => {
    const prompt = renderPrompt();
    act(() => void prompt({ invalid: false, again: true }));

    expect(await screen.findByRole("dialog")).toHaveAccessibleDescription(
      /keys were just updated.*enter a new code/i,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  });

  it("closing the dialog cancels (null)", async () => {
    renderRoot();
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByLabelText("Authentication code");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(await screen.findByRole("status")).toHaveTextContent("null");
  });
});
