import { zodResolver } from "@hookform/resolvers/zod";
import {
  LINK_ACCOUNT_INTRO,
  LINK_KIT_DESCRIPTION,
  LINK_REPLACED_KIT_NOTE,
  type LinkKit,
  linkFailureMessage,
  useAppConfig,
  useLinkAccount,
} from "@repo/client";
import { type LinkAccountFormValues, linkAccountFormSchema } from "@repo/schema";
import {
  BottomSheet,
  type BottomSheetRef,
  Button,
  ControlledInput,
  ControlledPasswordInput,
  FieldError,
  FormLock,
  toast,
} from "@repo/ui-native";
import { type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { Controller, useForm } from "react-hook-form";
import { Text, View } from "react-native";
import { RecoveryKeyDialog } from "@/features/auth/components/RecoveryKeyDialog";
import { SecretKeyOption } from "@/features/auth/components/SecretKeyOption";

const DEFAULTS: LinkAccountFormValues = { email: "", password: "", invite: "", secretKey: true };

/** A link's own kit, both new keys, saved before its first request (ADR 0008 D4, Linking). */
function LinkKitDialog({ kit, onDone }: { kit: LinkKit; onDone: () => void }) {
  return (
    <RecoveryKeyDialog
      recoveryKey={kit.recoveryKey}
      secretKey={kit.secretKey}
      email={kit.email}
      description={LINK_KIT_DESCRIPTION}
      onDone={onDone}
    />
  );
}

/**
 * Create an online account from this local vault (ADR 0001 D9): same master
 * password; same recovery key, or with a secret key a new kit holding both
 * (ADR 0008 D4, Linking). The vault then syncs with the account.
 */
export function CreateAccountSheet({ ref }: { ref: Ref<BottomSheetRef> }) {
  const sheetRef = useRef<BottomSheetRef>(null);
  const { registrationEnabled } = useAppConfig();
  const link = useLinkAccount();
  const { linkError, clearLinkError, linking, kit } = link;
  // Hidden for the kit, not dismissed: the typed values stay for the link going on.
  const hiddenForKit = useRef(false);

  const { handleSubmit, control, reset } = useForm<LinkAccountFormValues>({
    resolver: zodResolver(linkAccountFormSchema),
    defaultValues: DEFAULTS,
  });

  useImperativeHandle(ref, () => ({
    triggerShowHide: (show: boolean) => {
      if (show) clearLinkError();
      else reset();
      sheetRef.current?.triggerShowHide(show);
    },
  }));

  useEffect(() => {
    if (!kit) return;
    hiddenForKit.current = true;
    sheetRef.current?.triggerShowHide(false);
  }, [kit]);

  const onKitSaved = () => {
    // Back from the kit: errors show here.
    sheetRef.current?.triggerShowHide(true);
    hiddenForKit.current = false;
    link.onKitSaved();
  };

  const onSubmit = async ({ email, password, invite, secretKey }: LinkAccountFormValues) => {
    if (!(await link.linkAccount(email, password, invite, secretKey ? "new" : undefined))) return;
    reset();
    sheetRef.current?.triggerShowHide(false);
    if (link.replacedKit()) toast.success(LINK_REPLACED_KIT_NOTE);
  };

  return (
    <>
      {kit && <LinkKitDialog kit={kit} onDone={onKitSaved} />}

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        // The typed password doesn't outlive the sheet.
        onDismiss={() => {
          if (!hiddenForKit.current) reset();
        }}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          <Button size="lg" loading={linking} onPress={handleSubmit(onSubmit)}>
            Create account
          </Button>
        }
      >
        <View className="gap-1">
          <Text className="font-display-bold text-[28px] text-foreground tracking-[-0.6px]">
            Create online account
          </Text>
          <Text className="text-muted-foreground text-sm">{LINK_ACCOUNT_INTRO}</Text>
        </View>

        <FormLock locked={linking} className="gap-5">
          <ControlledInput
            control={control}
            name="email"
            label="Email"
            autoCapitalize="none"
            autoComplete="username"
            keyboardType="email-address"
            textContentType="emailAddress"
          />
          <ControlledPasswordInput
            control={control}
            name="password"
            label="Password"
            textContentType="password"
          />
          {!registrationEnabled && (
            <ControlledInput
              control={control}
              name="invite"
              label="Invite code"
              autoCapitalize="none"
              autoComplete="off"
            />
          )}
          <Controller
            control={control}
            name="secretKey"
            render={({ field }) => (
              <SecretKeyOption
                checked={field.value}
                onChange={field.onChange}
                pendingLink={link.pendingLink}
              />
            )}
          />
        </FormLock>

        {linkError && (
          <FieldError
            variant="box"
            errors={[
              { message: linkFailureMessage(linkError, link.pendingNewKit, link.pendingLink) },
            ]}
          />
        )}
      </BottomSheet>
    </>
  );
}
