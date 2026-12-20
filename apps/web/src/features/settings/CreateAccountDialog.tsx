import { zodResolver } from "@hookform/resolvers/zod";
import {
  LINK_REPLACED_KIT_NOTE,
  type LinkAccountError,
  linkAccountErrorMessage,
  PENDING_LINK_FAILED_NOTE,
  useAppConfig,
  useLinkAccount,
} from "@repo/client";
import { Controller, toast, useForm } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@repo/ui/components/Dialog";
import { FieldError, FieldGroup } from "@repo/ui/components/Field";
import { ControlledInput } from "@repo/ui/components/form/ControlledInput";
import { ControlledPasswordInput } from "@repo/ui/components/form/ControlledPasswordInput";
import { FormLock } from "@repo/ui/components/form/FormLock";
import { Spinner } from "@repo/ui/components/Spinner";
import { CloudUploadIcon, LockIcon, MailIcon, TicketIcon } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { Control } from "react-hook-form";
import z from "zod";
import { LinkKitDialog, SecretKeyOption } from "@/features/auth";

const schema = z.object({
  email: z.email(),
  password: z.string().min(1),
  invite: z.string().max(128),
  secretKey: z.boolean(),
});

type FormValues = z.infer<typeof schema>;

/**
 * Create an online account from this local vault (ADR 0001 D9): same master
 * password; same recovery key, or with a secret key a new kit holding both
 * (ADR 0008 D4, Linking). The vault then syncs with the account.
 */
export default function CreateAccountDialog({
  children,
  open: controlledOpen,
  onOpenChange,
}:
  | { children: ReactElement; open?: never; onOpenChange?: never }
  | { children?: never; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const link = useLinkAccount();
  const { linking } = link;
  const { handleSubmit, control, reset } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { email: "", password: "", invite: "", secretKey: true },
  });

  const onSubmit = async ({ email, password, invite, secretKey }: FormValues) => {
    if (!(await link.linkAccount(email, password, invite, secretKey ? "new" : undefined))) return;
    reset();
    setOpen(false);
    if (link.replacedKit()) toast.success(LINK_REPLACED_KIT_NOTE);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (linking) return;
        if (next) link.clearLinkError();
        setOpen(next);
      }}
    >
      {children && <DialogTrigger render={children} />}

      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit(onSubmit)}>
          <FormLock locked={linking}>
            <DialogHeader>
              <DialogTitle>Create online account</DialogTitle>
              <DialogDescription>
                Your vault keeps its password and recovery key. Once the account exists, everything
                in it syncs, end-to-end encrypted.
              </DialogDescription>
            </DialogHeader>

            <LinkFields
              control={control}
              pendingLink={link.pendingLink}
              newKit={link.pendingNewKit}
              linkError={link.linkError}
            />

            <DialogFooter>
              <DialogClose
                render={
                  <Button variant="secondary" disabled={linking}>
                    Cancel
                  </Button>
                }
              />
              <Button type="submit" disabled={linking}>
                {linking ? <Spinner /> : <CloudUploadIcon />}
                Create account
              </Button>
            </DialogFooter>
          </FormLock>
        </form>
      </DialogContent>
      <LinkKitDialog kit={link.kit} onDone={link.onKitSaved} />
    </Dialog>
  );
}

function LinkFields({
  control,
  pendingLink,
  newKit,
  linkError,
}: {
  control: Control<FormValues>;
  pendingLink: boolean;
  newKit: boolean;
  linkError?: LinkAccountError;
}) {
  const { registrationEnabled } = useAppConfig();
  return (
    <FieldGroup className="my-4 gap-4">
      <ControlledInput
        control={control}
        name="email"
        label="Email"
        type="email"
        autoComplete="username"
        leadingIcon={<MailIcon />}
      />
      <ControlledPasswordInput
        control={control}
        name="password"
        label="Password"
        autoComplete="current-password"
        leadingIcon={<LockIcon />}
      />
      {!registrationEnabled && (
        <ControlledInput
          control={control}
          name="invite"
          label="Invite code"
          autoComplete="off"
          leadingIcon={<TicketIcon />}
        />
      )}
      <Controller
        control={control}
        name="secretKey"
        render={({ field }) => (
          <SecretKeyOption
            checked={field.value}
            onCheckedChange={field.onChange}
            pendingLink={pendingLink}
          />
        )}
      />
      {linkError && (
        <FieldError variant="box">
          {linkAccountErrorMessage(linkError, newKit)}
          {pendingLink && !saysWhichKitHolds(linkError, newKit) && ` ${PENDING_LINK_FAILED_NOTE}`}
        </FieldError>
      )}
    </FieldGroup>
  );
}

/** A wrong password says nothing about the kits; an unanswered one with a new kit says it itself. */
function saysWhichKitHolds(error: LinkAccountError, newKit: boolean): boolean {
  return error === "wrong_password" || (error === "registration_unconfirmed" && newKit);
}
