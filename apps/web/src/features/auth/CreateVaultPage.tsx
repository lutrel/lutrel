import { zodResolver } from "@hookform/resolvers/zod";
import {
  type LinkAccountError,
  linkAccountErrorMessage,
  type NewRecoveryKey,
  PENDING_LINK_FAILED_NOTE,
  useAppConfig,
  useCreateVault,
} from "@repo/client";
import { Controller, toast, useForm, useWatch } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { Card, CardContent } from "@repo/ui/components/Card";
import { FieldError, FieldGroup } from "@repo/ui/components/Field";
import { ControlledInput } from "@repo/ui/components/form/ControlledInput";
import { FormLock } from "@repo/ui/components/form/FormLock";
import { Spinner } from "@repo/ui/components/Spinner";
import {
  ArrowRightIcon,
  CloudIcon,
  HardDriveIcon,
  LockIcon,
  type LucideIcon,
  MailIcon,
  RefreshCwIcon,
  SmartphoneIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useLocation, useSearchParams } from "wouter";
import z from "zod";
import { authPaths } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import { requestPersistentStorage } from "@/hooks/use-storage-durability";
import { useStoragePersistent } from "@/hooks/use-storage-persistent";
import AuthCardHeader from "./AuthCardHeader";
import { useAuthHome } from "./auth-home";
import CreateErrorBox from "./CreateErrorBox";
import LinkKitDialog from "./LinkKitDialog";
import NewVaultFields, {
  NEW_VAULT_DEFAULTS,
  type NewVaultValues,
  newVaultSchema,
} from "./NewVaultFields";
import PasswordNote from "./PasswordNote";
import PrivateWindowNote from "./PrivateWindowNote";
import RecoveryKeyDialog from "./RecoveryKeyDialog";
import SecretKeyOption from "./SecretKeyOption";
import StepBar from "./StepBar";
import { useHoldUnlockRedirect } from "./unlock-redirect";
import { useFormEdit } from "./use-form-edit";

const emailSchema = z.object({ email: z.email(), secretKey: z.boolean() });
type EmailValues = z.infer<typeof emailSchema>;

type Step = "vault" | "sync" | "email";

const SYNC_BENEFITS: { icon: LucideIcon; text: string }[] = [
  { icon: SmartphoneIcon, text: "Access saved logins on your other devices" },
  { icon: CloudIcon, text: "Encrypted backup on the server" },
  { icon: LockIcon, text: "The server never sees your password" },
];

/** The note asks for something (keep the new kit, write on the saved one): longer than a toast's default. */
const LINKED_NOTE_MS = 20_000;

/** The steps and what they create: a local vault, or one with an account (`useCreateVault`). */
function useCreateVaultFlow() {
  const [searchParams] = useSearchParams();
  const invite = searchParams.get("invite") ?? undefined;
  const { registrationEnabled } = useAppConfig();
  const holdRedirect = useHoldUnlockRedirect();
  const vaultCreation = useCreateVault({ onOpening: () => holdRedirect(true) });
  const { keepLocal: keepLocalVault, createAccount: createAccountVault, created } = vaultCreation;
  const [step, setStep] = useState<Step>("vault");
  const [vault, setVault] = useState<NewVaultValues>();
  const [loading, setLoading] = useState(false);
  const [shown, setShown] = useState<NewRecoveryKey>();
  const canSync = registrationEnabled || invite !== undefined;

  async function run(action: () => Promise<NewRecoveryKey | undefined>) {
    // This vault's only copy may live in OPFS (ADR 0001 D12). Asked before the
    // key derivation, while the click still counts as a user gesture.
    if (!created) void requestPersistentStorage();
    setLoading(true);
    try {
      setShown(await action());
    } finally {
      setLoading(false);
    }
  }

  const linked = () => {
    holdRedirect(false);
    const note = vaultCreation.linkedNote();
    if (note) toast.success(note, { duration: LINKED_NOTE_MS });
  };

  const keepLocal = () => {
    if (!vault) return;
    // Open, its key saved, linking failed: nothing left to do but leave.
    if (vaultCreation.keySaved) holdRedirect(false);
    else void run(() => keepLocalVault(vault.password, vault.name));
  };

  const createAccount = ({ email, secretKey }: EmailValues) =>
    run(async () => {
      if (!vault) return;
      const next = await createAccountVault(vault.password, vault.name, email, invite, secretKey);
      if (next !== "linked") return next;
      linked();
    });

  const onVaultSubmit = (values: NewVaultValues) => {
    setVault(values);
    if (canSync) setStep("sync");
    else void run(() => keepLocalVault(values.password, values.name));
  };

  const onKeyStored = async () => {
    if (!shown) return;
    setShown(undefined);
    // Local only: the unlock leaves the auth routes on its own.
    if (!shown.link) holdRedirect(false);
    setLoading(true);
    try {
      // A failed write or link stays here, to try again.
      if (!(await vaultCreation.recoveryKeySaved(shown))) return;
      if (shown.link) linked();
      else setVault(undefined);
    } finally {
      setLoading(false);
    }
  };

  return {
    ...vaultCreation,
    step,
    setStep,
    canSync,
    vault,
    loading,
    shown,
    keepLocal,
    createAccount,
    onVaultSubmit,
    onKeyStored,
  };
}

type CreateFlow = ReturnType<typeof useCreateVaultFlow>;

/** Create a vault: name + password, then optionally an account to sync it (`useCreateVault`). */
export default function CreateVaultPage() {
  const flow = useCreateVaultFlow();
  const [visitedEmail, setVisitedEmail] = useState(false);
  const privateWindow = useStoragePersistent() === false;
  const { step, canSync, createError } = flow;
  const createFailure = createError && (
    <CreateErrorBox
      error={createError}
      afterUnlock={<NoAccountNote skipped={flow.accountSkipped} />}
    />
  );

  return (
    <>
      <PageMeta
        title="Create a vault"
        description="Create a Lutrel vault. Encrypted on your device; sync it across devices whenever you want."
        canonicalPath={authPaths.create}
      />
      <CreatedKeyDialog flow={flow} />

      <div className="flex w-full flex-col sm:col-span-full sm:mx-auto sm:max-w-sm">
        <Card variant="plain">
          <CreateStepBar flow={flow} />

          <div hidden={step !== "vault"} className="flex flex-col gap-6">
            <VaultStep
              onSubmit={flow.onVaultSubmit}
              loading={flow.loading}
              single={!canSync}
              note={!canSync && privateWindow && <LocalPrivateWindowNote />}
              error={step === "vault" && createFailure}
            />
          </div>

          {step === "sync" && (
            <SyncStep
              flow={flow}
              privateWindow={privateWindow}
              error={createFailure}
              onSync={() => {
                setVisitedEmail(true);
                flow.setStep("email");
              }}
            />
          )}

          {visitedEmail && (
            <EmailStep
              visible={step === "email"}
              password={flow.vault?.password ?? ""}
              onSubmit={flow.createAccount}
              onKeepLocal={flow.keepLocal}
              loading={flow.loading}
              linkError={flow.linkError}
              keySaved={flow.keySaved}
              pendingLinkFor={flow.pendingLinkFor}
              newKit={flow.pendingNewKit}
              onEdit={flow.clearLinkError}
              error={createFailure}
            />
          )}
        </Card>
      </div>
    </>
  );
}

function CreatedKeyDialog({ flow }: { flow: CreateFlow }) {
  const { shown } = flow;
  const name = flow.vault?.name || undefined;
  return (
    <>
      <RecoveryKeyDialog
        recoveryKey={shown?.recoveryKey ?? null}
        email={shown?.email}
        secretKey={shown?.secretKey}
        name={name}
        onDone={() => void flow.onKeyStored()}
      />
      <LinkKitDialog kit={flow.linkKit} name={name} onDone={flow.onLinkKitSaved} />
    </>
  );
}

function NoAccountNote({ skipped }: { skipped?: { secretKey: boolean } }) {
  if (!skipped) return null;
  return (
    <>
      . No account was created
      {skipped.secretKey && ", so the secret key you saved isn't in use"}. Create it in Settings
      after unlocking.
    </>
  );
}

function LocalPrivateWindowNote() {
  return (
    <PrivateWindowNote>
      This browser can&apos;t keep your vault (private window?). It&apos;s lost when you reload or
      close the tab. Use a normal window to keep it.
    </PrivateWindowNote>
  );
}

function CreateStepBar({ flow }: { flow: CreateFlow }) {
  const [, navigate] = useLocation();
  const home = useAuthHome();
  const { step, setStep } = flow;
  const back = {
    vault: () => navigate(home),
    sync: flow.created ? undefined : () => setStep("vault"),
    email: () => {
      flow.clearLinkError();
      setStep("sync");
    },
  }[step];
  const stepNumber = step === "vault" ? 1 : 2;
  return (
    <StepBar onBack={back} step={flow.canSync ? stepNumber : undefined} disabled={flow.loading} />
  );
}

function SyncStep({
  flow,
  privateWindow,
  error,
  onSync,
}: {
  flow: CreateFlow;
  privateWindow: boolean;
  error: ReactNode;
  onSync: () => void;
}) {
  const { loading } = flow;
  return (
    <>
      <AuthCardHeader
        title="Sync across devices?"
        description="Create an account to keep this vault on your other devices too. Still end-to-end encrypted."
      />
      <CardContent className="flex flex-col gap-6">
        {privateWindow ? (
          <PrivateWindowNote>
            <strong className="font-semibold">This browser can&apos;t keep your vault</strong>{" "}
            (private window?). It only survives a reload or closing the tab if you create an online
            account.
          </PrivateWindowNote>
        ) : (
          <ul className="flex flex-col gap-3">
            {SYNC_BENEFITS.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-center gap-3 text-sm">
                <span
                  aria-hidden
                  className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary-text"
                >
                  <Icon className="size-4" />
                </span>
                {text}
              </li>
            ))}
          </ul>
        )}
        {error}
        <div className="flex flex-col gap-3">
          <Button type="button" size="lg" className="w-full" disabled={loading} onClick={onSync}>
            Yes, sync this vault
          </Button>
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full"
            disabled={loading}
            onClick={flow.keepLocal}
          >
            Not now
            {loading && <Spinner data-icon="inline-end" />}
          </Button>
        </div>
        <SyncLaterNote />
      </CardContent>
    </>
  );
}

function VaultStep({
  onSubmit,
  loading,
  single,
  note,
  error,
}: {
  onSubmit: (values: NewVaultValues) => void;
  loading: boolean;
  /** No sync step follows: this one creates the vault. */
  single: boolean;
  note: ReactNode;
  error: ReactNode;
}) {
  const { handleSubmit, control, setValue } = useForm<NewVaultValues>({
    resolver: zodResolver(newVaultSchema),
    defaultValues: NEW_VAULT_DEFAULTS,
  });

  return (
    <>
      <AuthCardHeader
        title="Create a new vault"
        description="Give it a name and choose a password. You'll use the password every time you unlock."
      />
      <CardContent>
        <form onSubmit={handleSubmit(onSubmit)}>
          <FormLock locked={loading}>
            <FieldGroup className="gap-5">
              {note}
              <NewVaultFields control={control} setValue={setValue} />
              {error}
              <Button type="submit" size="lg" className="w-full" disabled={loading}>
                {single ? "Create vault" : "Continue"}
                {loading ? (
                  <Spinner data-icon="inline-end" />
                ) : (
                  <ArrowRightIcon data-icon="inline-end" />
                )}
              </Button>
              <PasswordNote />
            </FieldGroup>
          </FormLock>
        </form>
      </CardContent>
    </>
  );
}

function EmailStep({
  visible,
  password,
  onSubmit,
  onKeepLocal,
  loading,
  linkError,
  keySaved,
  pendingLinkFor,
  newKit,
  onEdit,
  error,
}: {
  /** The recovery key was saved before the account could be created. */
  keySaved: boolean;
  pendingLinkFor: (email: string) => boolean;
  /** The pending link holds a new recovery key: the saved one is this vault's only. */
  newKit: boolean;
  /** Hidden, not unmounted, on Back: the typed email stays. */
  visible: boolean;
  password: string;
  onSubmit: (values: EmailValues) => void;
  onKeepLocal: () => void;
  loading: boolean;
  linkError?: LinkAccountError;
  onEdit: () => void;
  error: ReactNode;
}) {
  const { handleSubmit, control, watch, setFocus } = useForm<EmailValues>({
    resolver: zodResolver(emailSchema),
    defaultValues: { email: "", secretKey: true },
  });
  const email = useWatch({ control, name: "email" });

  useEffect(() => {
    if (visible) setFocus("email");
  }, [visible, setFocus]);

  useFormEdit(watch, onEdit);

  return (
    <div hidden={!visible} className="flex flex-col gap-6">
      <AuthCardHeader
        title="Sync across devices"
        description="Add your email to sign in on other devices."
      />
      <CardContent>
        <form onSubmit={handleSubmit(onSubmit)}>
          <FormLock locked={loading}>
            <FieldGroup className="gap-5">
              {/* For password managers: the new password goes with this email. */}
              <input
                type="password"
                name="password"
                autoComplete="new-password"
                value={password}
                readOnly
                hidden
              />
              <ControlledInput
                control={control}
                name="email"
                label="Email"
                type="email"
                autoComplete="username"
                leadingIcon={<MailIcon />}
                hint={
                  !linkError && <p className="text-muted-foreground text-xs">Stored encrypted.</p>
                }
              />
              <Controller
                control={control}
                name="secretKey"
                render={({ field }) => (
                  <SecretKeyOption
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    pendingLink={pendingLinkFor(email)}
                  />
                )}
              />
              <LinkFailure error={linkError} newKit={newKit} keySaved={keySaved} />
              {error}
              <div className="flex flex-col gap-3">
                <CreateAccountButton retry={!!linkError} loading={loading} />
                {linkError && (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    className="w-full"
                    disabled={loading}
                    onClick={onKeepLocal}
                  >
                    <HardDriveIcon data-icon="inline-start" />
                    Create local vault only
                  </Button>
                )}
              </div>
              {linkError && <SyncLaterNote />}
            </FieldGroup>
          </FormLock>
        </form>
      </CardContent>
    </div>
  );
}

function LinkFailure({
  error,
  newKit,
  keySaved,
}: {
  error?: LinkAccountError;
  newKit: boolean;
  keySaved: boolean;
}) {
  if (!error) return null;
  // These messages say themselves what the saved key opens.
  const saysWhatKeyOpens =
    error === "registration_unconfirmed" || error === "second_factor" || error === "unfinished";
  return (
    <>
      <LinkErrorBox error={error} newKit={newKit} />
      {keySaved && !saysWhatKeyOpens && <SavedKeyNote newKit={newKit} />}
    </>
  );
}

/** What the saved recovery key opens after a failed link. */
function SavedKeyNote({ newKit }: { newKit: boolean }) {
  return (
    <p className="text-muted-foreground text-xs">
      {newKit
        ? PENDING_LINK_FAILED_NOTE
        : "The recovery key you saved still opens the vault on this device; it also works for the account once one is created."}
    </p>
  );
}

function LinkErrorBox({ error, newKit }: { error: LinkAccountError; newKit: boolean }) {
  return (
    <FieldError variant="box">
      {error === "unreachable" ? (
        <span>
          <strong className="font-semibold">Couldn&apos;t reach the server.</strong> Try again, or
          keep the vault on this device for now.
        </span>
      ) : (
        linkAccountErrorMessage(error, newKit)
      )}
    </FieldError>
  );
}

function CreateAccountButton({ retry, loading }: { retry: boolean; loading: boolean }) {
  return (
    <Button type="submit" size="lg" className="w-full" disabled={loading}>
      {retry ? (
        <>
          <RefreshCwIcon data-icon="inline-start" />
          Try again
        </>
      ) : (
        <>
          Create account
          {!loading && <ArrowRightIcon data-icon="inline-end" />}
        </>
      )}
      {loading && <Spinner data-icon="inline-end" />}
    </Button>
  );
}

function SyncLaterNote() {
  return (
    <p className="text-center text-muted-foreground text-xs">
      You can turn on sync later in Settings.
    </p>
  );
}
