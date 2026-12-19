import { zodResolver } from "@hookform/resolvers/zod";
import {
  type SecretKeyChoice,
  type SignInErrorMessage,
  secretKeyInputError,
  secretKeyView,
  shownSecretKey,
  useStoredSecretKey,
} from "@repo/client";
import { normalizeEmail, parseSecretKey, type SecretKey, wipe } from "@repo/crypto";
import { passwordSchema } from "@repo/schema";
import { useForm } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { FieldGroup } from "@repo/ui/components/Field";
import { ControlledInput } from "@repo/ui/components/form/ControlledInput";
import { ControlledPasswordInput } from "@repo/ui/components/form/ControlledPasswordInput";
import { FormLock } from "@repo/ui/components/form/FormLock";
import { SecretKeyField } from "@repo/ui/components/SecretKeyField";
import { Spinner } from "@repo/ui/components/Spinner";
import { ArrowRightIcon, LockIcon, MailIcon } from "lucide-react";
import { useState } from "react";
import { Controller, useWatch } from "react-hook-form";
import z from "zod";
import { authPaths } from "@/app/route-paths";
import AuthTextLink from "./AuthTextLink";
import PasswordNote from "./PasswordNote";
import type { RecoverState } from "./recover-email";
import SignInError from "./SignInError";
import { useFormEdit } from "./use-form-edit";

const userCredentialsSchema = z.object({
  email: z.email(),
  password: passwordSchema,
  secretKey: z.string().superRefine((input, ctx) => {
    const message = secretKeyInputError(input);
    if (message) ctx.addIssue({ code: "custom", message });
  }),
});

type FormFields = z.infer<typeof userCredentialsSchema>;

export type LoginFormValues = Pick<FormFields, "email" | "password"> & {
  /** What the form showed (ADR 0008 D4): `null` none, absent the stored key. Wiped after submit. */
  secretKey?: SecretKey | null;
};

type LoginFormProps = {
  onSubmit: (formValues: LoginFormValues) => Promise<void>;
  error?: SignInErrorMessage;
  /** The last attempt didn't reach the server: the button offers to try again. */
  retry?: boolean;
  loading: boolean;
  /** The user edited a field — a shown error no longer applies. */
  onEdit?: () => void;
};

export default function LoginForm({ onSubmit, error, retry, loading, onEdit }: LoginFormProps) {
  const { handleSubmit, control, watch, setValue } = useForm<FormFields>({
    resolver: zodResolver(userCredentialsSchema),
    defaultValues: { email: "", password: "", secretKey: "" },
  });
  const email = useWatch({ control, name: "email" });
  const typedKey = useWatch({ control, name: "secretKey" });
  const recoverState: RecoverState | undefined = email ? { email } : undefined;

  const stored = useStoredSecretKey(email);
  // Picked for one email's profile: another email starts over.
  const [picked, setPicked] = useState<{ email: string; choice: SecretKeyChoice }>();
  const choice = picked?.email === normalizeEmail(email) ? picked.choice : undefined;
  const view = secretKeyView(stored === true, choice, typedKey);

  useFormEdit(watch, onEdit);

  function chooseKey(next: SecretKeyChoice) {
    if (next !== "type") setValue("secretKey", "", { shouldValidate: true });
    setPicked({ email: normalizeEmail(email), choice: next });
    onEdit?.();
  }

  async function submit({ secretKey: input, ...values }: FormFields) {
    const shown = shownSecretKey(view, input, stored);
    // The schema let only a valid key through.
    const parsed = typeof shown === "string" ? parseSecretKey(shown) : undefined;
    const secretKey = parsed?.ok ? parsed.secretKey : shown === null ? null : undefined;
    try {
      await onSubmit({ ...values, secretKey });
    } finally {
      if (secretKey) wipe(secretKey);
    }
  }

  return (
    <form onSubmit={handleSubmit(submit)}>
      <FormLock locked={loading}>
        <FieldGroup className="gap-5">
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
            labelAction={
              <AuthTextLink href={authPaths.recover} state={recoverState} tone="muted">
                Forgot password?
              </AuthTextLink>
            }
          />

          <Controller
            control={control}
            name="secretKey"
            render={({ field, fieldState }) => (
              <SecretKeyField
                view={view}
                hasStored={stored === true}
                onChoose={chooseKey}
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                inputRef={field.ref}
                error={fieldState.error?.message}
              />
            )}
          />

          <SignInError error={error} />

          <Button type="submit" size="lg" className="w-full" disabled={loading}>
            {retry ? "Try again" : "Log in"}
            {loading ? (
              <Spinner data-icon="inline-end" />
            ) : (
              !retry && <ArrowRightIcon data-icon="inline-end" />
            )}
          </Button>
          {!error && <PasswordNote />}
        </FieldGroup>
      </FormLock>
    </form>
  );
}
