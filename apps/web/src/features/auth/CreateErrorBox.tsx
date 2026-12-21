import type { CreateLocalVaultError } from "@repo/client";
import { FieldError } from "@repo/ui/components/Field";
import type { ReactNode } from "react";
import { authPaths } from "@/app/route-paths";
import AuthTextLink from "./AuthTextLink";

const CREATE_FAILURES = {
  failed: "Creating the vault failed. Please try again.",
  save_failed:
    "Saving the vault failed. Please try again. If you saved a recovery key just now, it opens nothing.",
};

/** A new vault that wasn't created, or was created but didn't open (`useCreateLocalVault`). */
export default function CreateErrorBox({
  error,
  afterUnlock,
}: {
  error: CreateLocalVaultError;
  /** What to do once unlocked, after the unlock link. */
  afterUnlock?: ReactNode;
}) {
  return (
    <FieldError variant="box">
      {error === "unlock_failed" ? (
        <span>
          Your vault was created, but it couldn&apos;t be opened.{" "}
          <AuthTextLink href={authPaths.unlock}>Unlock it with your password</AuthTextLink>
          {afterUnlock}
        </span>
      ) : (
        CREATE_FAILURES[error]
      )}
    </FieldError>
  );
}
