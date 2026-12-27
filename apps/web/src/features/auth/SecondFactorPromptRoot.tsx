import { SecondFactorPromptProvider, useSecondFactorRequest } from "@repo/client";
import { secretsStore } from "@repo/store";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/Dialog";
import { type ReactNode, Suspense, useEffect } from "react";
import { lazyPreload } from "@/lib/lazy-preload";

const SecondFactorForm = lazyPreload(() => import("./SecondFactorForm"));

/**
 * Asks for the two-factor code of logins outside the login form: reconnecting
 * after an offline unlock, the fresh login of a password change, account
 * deletion or a two-factor change, linking a local vault. A dialog over whatever is open.
 */
export function SecondFactorPromptRoot({ children }: { children: ReactNode }) {
  const { request, prompt, submit, cancel } = useSecondFactorRequest();

  // Not every lock reloads the page (signed out elsewhere), and none may leave a prompt open.
  useEffect(() => secretsStore.onLock(cancel), [cancel]);

  return (
    <SecondFactorPromptProvider prompt={prompt}>
      {children}
      <Dialog
        open={request !== null}
        onOpenChange={(open) => {
          if (!open) cancel();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Two-factor authentication</DialogTitle>
            <DialogDescription>
              Your account asks for a code to sign in to the server. Enter the code from your
              authenticator app.
            </DialogDescription>
          </DialogHeader>
          {request && (
            <Suspense fallback={null}>
              <SecondFactorForm request={request} onSubmit={submit} onCancel={cancel} />
            </Suspense>
          )}
        </DialogContent>
      </Dialog>
    </SecondFactorPromptProvider>
  );
}
