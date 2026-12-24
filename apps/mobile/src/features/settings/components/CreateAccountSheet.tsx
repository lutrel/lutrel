import { zodResolver } from "@hookform/resolvers/zod";
import {
  LINK_ACCOUNT_INTRO,
  type LinkKit,
  linkFailureMessage,
  linkKitDescription,
  useAppConfig,
  useLinkAccount,
  useSecondFactorRequest,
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
import { type Control, Controller, useForm, useWatch } from "react-hook-form";
import { Text, View } from "react-native";
import { RecoveryKeyDialog } from "@/features/auth/components/RecoveryKeyDialog";
import { SecondFactorStep } from "@/features/auth/components/SecondFactorStep";
import { SecretKeyOption } from "@/features/auth/components/SecretKeyOption";
import { useHideSheetForKit } from "./use-hide-sheet-for-kit";

/** The native sheet drops a show that comes before it has finished closing. */
const SHEET_CLOSE_MS = 500;

const DEFAULTS: LinkAccountFormValues = { email: "", password: "", invite: "", secretKey: true };

/** A link's own kit, both new keys, saved before its first request (ADR 0008 D4, Linking). */
function LinkKitDialog({ kit, onDone }: { kit: LinkKit; onDone: () => void }) {
  return (
    <RecoveryKeyDialog
      recoveryKey={kit.recoveryKey}
      secretKey={kit.secretKey}
      email={kit.email}
      description={linkKitDescription(kit)}
      onDone={onDone}
    />
  );
}

/** `hidden`, not unmounted, during the code step: the input stays. */
function LinkForm({
  control,
  link: { linkError, linking, pendingLinkFor, pendingNewKit },
  hidden,
}: {
  control: Control<LinkAccountFormValues>;
  link: ReturnType<typeof useLinkAccount>;
  hidden: boolean;
}) {
  const { registrationEnabled } = useAppConfig();
  const pendingLink = pendingLinkFor(useWatch({ control, name: "email" }));
  return (
    <View className={hidden ? "hidden" : "gap-6"}>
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
              pendingLink={pendingLink}
            />
          )}
        />
      </FormLock>

      {linkError && (
        <FieldError
          variant="box"
          errors={[{ message: linkFailureMessage(linkError, pendingNewKit, pendingLink) }]}
        />
      )}
    </View>
  );
}

/**
 * Create an online account from this local vault (ADR 0001 D9): same master
 * password; same recovery key, or with a secret key a new kit holding both
 * (ADR 0008 D4, Linking). The vault then syncs with the account.
 */
export function CreateAccountSheet({ ref }: { ref: Ref<BottomSheetRef> }) {
  const sheetRef = useRef<BottomSheetRef>(null);
  // The account exists already with two-factor on: its login asks in the sheet.
  const secondFactor = useSecondFactorRequest();
  const { request: secondFactorRequest } = secondFactor;
  const link = useLinkAccount(secondFactor.prompt);
  const { clearLinkError, linkError, linking, kit } = link;
  const forKit = useHideSheetForKit(sheetRef, kit);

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

  // Swiped away before the code was asked for, the link would wait on a hidden prompt.
  useEffect(() => {
    if (secondFactorRequest) sheetRef.current?.triggerShowHide(true);
  }, [secondFactorRequest]);

  // Swiped away meanwhile: the failure says which kit holds, so show it. A lock unmounts this first.
  useEffect(() => {
    if (!linkError) return;
    const timer = setTimeout(() => sheetRef.current?.triggerShowHide(true), SHEET_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [linkError]);

  const onKitSaved = () => {
    forKit.show();
    link.onKitSaved();
  };

  const onSubmit = async ({ email, password, invite, secretKey }: LinkAccountFormValues) => {
    if (!(await link.linkAccount(email, password, invite, secretKey ? "new" : undefined))) return;
    reset();
    sheetRef.current?.triggerShowHide(false);
    const note = link.linkedNote();
    if (note) toast.success(note);
  };

  return (
    <>
      {kit && <LinkKitDialog kit={kit} onDone={onKitSaved} />}

      <BottomSheet
        ref={sheetRef}
        snapPoints={["full"]}
        // The typed password doesn't outlive the sheet.
        onDismiss={() => {
          if (forKit.hidden.current) return;
          secondFactor.cancel();
          reset();
        }}
        className="gap-6 px-6 pt-7 pb-6"
        footer={
          secondFactorRequest ? (
            <View />
          ) : (
            <Button size="lg" loading={linking} onPress={handleSubmit(onSubmit)}>
              Create account
            </Button>
          )
        }
      >
        {secondFactorRequest && (
          <SecondFactorStep
            request={secondFactorRequest}
            onSubmit={secondFactor.submit}
            onCancel={secondFactor.cancel}
          />
        )}
        <LinkForm control={control} link={link} hidden={secondFactorRequest !== null} />
      </BottomSheet>
    </>
  );
}
