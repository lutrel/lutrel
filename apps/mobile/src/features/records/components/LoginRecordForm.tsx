import { zodResolver } from "@hookform/resolvers/zod";
import { type LoginFormValues as FormValues, loginFormSchema } from "@repo/schema";
import {
  ControlledInput,
  ControlledTextarea,
  FieldError,
  FieldGroup,
  FieldSeparator,
  FieldSet,
  FormLock,
} from "@repo/ui-native";
import { LockIcon, MailIcon, NotebookPenIcon, TagIcon, UserIcon } from "lucide-react-native";
import { type Ref, useImperativeHandle } from "react";
import { useForm } from "react-hook-form";
import { useCSSVariable } from "uniwind";
import ExtraFormFields from "@/features/records/components/ExtraFormFields";
import PasswordField from "@/features/records/components/PasswordField";
import { RecordTagsField } from "@/features/records/components/RecordTagsField";
import WebsiteFormFields from "@/features/records/components/WebsiteFormFields";
import type { RecordFormHandle } from "./RecordFormSheet";

type LoginRecordFormProps = {
  onSubmit: (data: FormValues) => void;
  serverError?: string;
  /** Locks every field while a save is in flight. */
  disabled?: boolean;
  defaultValues?: Partial<FormValues>;
  ref?: Ref<RecordFormHandle>;
};

export default function LoginRecordForm({
  onSubmit,
  serverError,
  disabled = false,
  defaultValues,
  ref,
}: LoginRecordFormProps) {
  const iconColor = useCSSVariable("--color-muted-foreground") as string;

  const {
    register,
    handleSubmit,
    formState: { errors },
    control,
    setValue,
  } = useForm<FormValues>({
    resolver: zodResolver(loginFormSchema),
    defaultValues,
  });

  useImperativeHandle(
    ref,
    () => ({
      triggerSubmit: handleSubmit(onSubmit),
    }),
    [handleSubmit, onSubmit],
  );

  return (
    <FormLock locked={disabled}>
      <FieldGroup className="*:pr-8">
        <FieldSet>
          <ControlledInput
            control={control}
            name="title"
            label="Title"
            autoComplete="off"
            icon={<TagIcon size={18} color={iconColor} />}
          />

          <ControlledInput
            control={control}
            name="username"
            label="Username"
            autoComplete="off"
            icon={<UserIcon size={18} color={iconColor} />}
          />

          <ControlledInput
            control={control}
            name="email"
            label="Email"
            autoComplete="off"
            autoCapitalize="none"
            keyboardType="email-address"
            icon={<MailIcon size={18} color={iconColor} />}
          />

          <PasswordField control={control} setValue={setValue} />

          <ControlledInput
            control={control}
            name="totp"
            label="2FA token secret (TOTP)"
            autoComplete="off"
            icon={<LockIcon size={18} color={iconColor} />}
          />
        </FieldSet>

        <FieldSeparator />

        <WebsiteFormFields control={control} register={register} errors={errors} />

        <FieldSeparator />

        <FieldSet>
          <ControlledTextarea
            control={control}
            name="note"
            label="Notes"
            autoComplete="off"
            icon={<NotebookPenIcon size={18} color={iconColor} />}
          />
        </FieldSet>

        <FieldSeparator />

        <ExtraFormFields control={control} register={register} errors={errors} />

        <FieldSeparator />

        <RecordTagsField control={control} />

        {serverError && <FieldError>{serverError}</FieldError>}
      </FieldGroup>
    </FormLock>
  );
}
