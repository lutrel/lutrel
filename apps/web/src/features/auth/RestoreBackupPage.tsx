import { zodResolver } from "@hookform/resolvers/zod";
import {
  DELETE_EXPORT_FILE_HINT,
  type ForeignImport,
  foreignImportDone,
  foreignImportIntro,
  IMPORT_ERROR_MESSAGES,
  IMPORT_FILE_ACCEPT,
  IMPORT_SOURCE_LABELS,
  type ImportError,
  type ImportResult,
  importStoppedMessage,
  type LockedImportFile,
  leftBehindNotes,
  type OpenedImportFile,
  skippedNote,
  useOpenImportFile,
  useRestoreBackup,
  useStore,
} from "@repo/client";
import { toast, useForm } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { Card, CardContent } from "@repo/ui/components/Card";
import { FieldError, FieldGroup } from "@repo/ui/components/Field";
import { FileDropZone, type FileDropZoneHandle } from "@repo/ui/components/FileDropZone";
import { ControlledPasswordInput } from "@repo/ui/components/form/ControlledPasswordInput";
import { FormLock } from "@repo/ui/components/form/FormLock";
import { Note } from "@repo/ui/components/Note";
import { Spinner } from "@repo/ui/components/Spinner";
import { cn } from "@repo/ui/lib/utils";
import { formatBytes } from "@repo/util";
import {
  ArrowRightIcon,
  CheckIcon,
  FileLockIcon,
  FileUpIcon,
  FileXIcon,
  InfoIcon,
  KeyRoundIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import z from "zod";
import KeyFileButton from "@/components/KeyFileButton";
import { PageMeta } from "@/components/PageMeta";
import { requestPersistentStorage } from "@/hooks/use-storage-durability";
import { useStoragePersistent } from "@/hooks/use-storage-persistent";
import AuthCardHeader from "./AuthCardHeader";
import AuthChip from "./AuthChip";
import { useAuthHome } from "./auth-home";
import CreateErrorBox from "./CreateErrorBox";
import NewVaultFields, {
  NEW_VAULT_DEFAULTS,
  type NewVaultValues,
  newVaultSchema,
} from "./NewVaultFields";
import PasswordNote from "./PasswordNote";
import PrivateWindowNote from "./PrivateWindowNote";
import RecoveryKeyDialog from "./RecoveryKeyDialog";
import StepBar from "./StepBar";

const backupPasswordSchema = z.object({ filePassword: z.string().min(1) });
// A KeePass database may have an empty password.
const kdbxPasswordSchema = z.object({ filePassword: z.string() });
type FilePasswordValues = z.infer<typeof kdbxPasswordSchema>;

/** Extra help after `IMPORT_ERROR_MESSAGES` where the restore page has some. */
const ERROR_HINTS: Partial<Record<ImportError, string>> = {
  wrong_password: "It's the one you gave the backup, not your vault password.",
  wrong_kdbx_key: "It's the one you open it with in KeePass, not your vault password.",
};

const recordCount = (opened: OpenedImportFile) =>
  (opened.kind === "foreign" ? opened.foreign.data : opened.data).records.length;

/** Another app's export with nothing in it: no vault to make from it. */
const emptyForeign = (opened: OpenedImportFile | undefined) =>
  opened?.kind === "foreign" && opened.foreign.data.records.length === 0
    ? opened.foreign
    : undefined;

/** A plaintext copy of the passwords that should go once they're in the vault. */
const isPlaintext = (opened: OpenedImportFile) =>
  opened.kind === "foreign" ? !opened.foreign.fileEncrypted : !opened.encrypted;

function toastImported(foreign: ForeignImport, result: ImportResult) {
  const notes = [
    skippedNote(foreign.report),
    ...leftBehindNotes(foreign.report),
    !foreign.fileEncrypted && DELETE_EXPORT_FILE_HINT,
  ].filter((note): note is string => !!note);
  toast.success(foreignImportDone(foreign.source, result.created), {
    description: notes.length > 0 && (
      <span className="flex flex-col gap-1">
        {notes.map((note) => (
          <span key={note}>{note}</span>
        ))}
      </span>
    ),
    duration: notes.length > 0 ? 20_000 : undefined,
  });
}

type RestoreOutcome = Awaited<ReturnType<ReturnType<typeof useRestoreBackup>["finishRestore"]>>;

function toastRestored(source: OpenedImportFile | undefined, outcome: RestoreOutcome) {
  if (source?.kind === "foreign") {
    if (outcome.ok) toastImported(source.foreign, outcome.result);
    else
      toast.error(
        `Your vault was created, but the import into it failed. ${
          (outcome.stopped && importStoppedMessage(outcome.stopped)) ??
          "Import the file again under Settings → Import & export."
        }`,
      );
  } else if (outcome.ok) toast.success(`Backup restored: ${outcome.result.created} record(s).`);
  else
    toast.error(
      "Your vault was created, but the backup couldn't be restored into it. Import the file again under Settings → Import & export.",
    );
}

function fileDetail(
  file: { size: number },
  unopenable: boolean,
  locked: LockedImportFile | undefined,
) {
  if (unopenable) return "Can't be opened";
  if (locked === "backup") return `Encrypted backup · ${formatBytes(file.size)}`;
  if (locked === "kdbx") return `KeePass database · ${formatBytes(file.size)}`;
  return formatBytes(file.size);
}

/** Open the file (step 1), then name the vault and pick its password (step 2). */
function useRestoreFlow() {
  const [step, setStep] = useState<"file" | "vault">("file");
  const [opened, setOpened] = useState<OpenedImportFile>();
  const importFile = useOpenImportFile(
    (next) => {
      setOpened(next);
      if (!emptyForeign(next)) setStep("vault");
    },
    { foreign: true },
  );
  const { restore, finishRestore, restoreError } = useRestoreBackup();
  const [loading, setLoading] = useState(false);
  const [created, setCreated] = useState<{ recoveryKey: Uint8Array; name: string }>();
  const [restoreTried, setRestoreTried] = useState(false);
  const [pickCount, setPickCount] = useState(0);

  const pickFile = (file: File) => {
    setOpened(undefined);
    setStep("file");
    setRestoreTried(false);
    setPickCount((n) => n + 1);
    void importFile.pick(file);
  };

  const onVaultSubmit = async ({ name, password }: NewVaultValues) => {
    if (!opened) return;
    // The restored vault's only copy lives in OPFS: asked while the submit is a user gesture.
    void requestPersistentStorage();
    setRestoreTried(true);
    setLoading(true);
    try {
      const recoveryKey = await restore(opened, password, name);
      if (recoveryKey) setCreated({ recoveryKey, name });
    } finally {
      setLoading(false);
    }
  };

  const onKeyStored = () => {
    setCreated(undefined);
    const source = opened;
    setLoading(true);
    // Unlocking leaves the auth routes on its own; the import runs on after that.
    void finishRestore()
      .then((outcome) => {
        // No vault to speak of: the page shows why.
        if (outcome.ok || !outcome.unsaved) toastRestored(source, outcome);
      })
      .finally(() => setLoading(false));
  };

  // An import failure is toasted: the unlock has already left this page.
  const createFailure = restoreError === "import_failed" ? undefined : restoreError;

  return {
    step,
    setStep,
    opened,
    importFile,
    loading,
    created,
    pickCount,
    pickFile,
    onVaultSubmit,
    onKeyStored,
    restoreError: restoreTried ? createFailure : undefined,
  };
}

type RestoreFlow = ReturnType<typeof useRestoreFlow>;

/**
 * Start a new vault on this device from a file, next to the vaults already
 * here: restore a backup of this app (ADR 0001 D12) or import another password
 * manager's export. Open the file, then name the vault and pick its password.
 */
export default function RestoreBackupPage() {
  const dropZone = useRef<FileDropZoneHandle>(null);
  const flow = useRestoreFlow();
  const { created } = flow;

  return (
    <>
      <PageMeta title="Restore or import" noindex />
      <RecoveryKeyDialog
        recoveryKey={created?.recoveryKey ?? null}
        name={created?.name || undefined}
        onDone={flow.onKeyStored}
      />

      <div className="flex w-full flex-col sm:col-span-full sm:mx-auto sm:max-w-sm">
        <Card variant="plain">
          <RestoreStepBar flow={flow} />
          <FileStep flow={flow} dropZone={dropZone} />
          <RestoreVaultStep flow={flow} dropZone={dropZone} />
        </Card>
      </div>
    </>
  );
}

type StepProps = { flow: RestoreFlow; dropZone: RefObject<FileDropZoneHandle | null> };

function RestoreStepBar({ flow }: { flow: RestoreFlow }) {
  const [, navigate] = useLocation();
  const home = useAuthHome();
  const { step, created } = flow;
  const back =
    step === "file" ? () => navigate(home) : created ? undefined : () => flow.setStep("file");
  return (
    <StepBar
      onBack={back}
      step={step === "file" ? 1 : 2}
      disabled={flow.loading || flow.importFile.opening}
    />
  );
}

function FileStep({ flow, dropZone }: StepProps) {
  const hasVaults = useStore().profiles.length > 0;
  const { file, error, locked, opening } = flow.importFile;
  const unopenable = error !== undefined && !locked;
  const empty = emptyForeign(flow.opened);

  return (
    <div hidden={flow.step !== "file"} className="flex flex-col gap-6">
      <AuthCardHeader
        title="Restore or import"
        description={
          hasVaults
            ? "Open a Lutrel backup or another password manager's export. It becomes a new vault on this device, next to the ones already here."
            : "Open a Lutrel backup or another password manager's export. It becomes a new vault on this device."
        }
      />
      <CardContent className="flex flex-col gap-5">
        <FileDropZone
          ref={dropZone}
          onFile={flow.pickFile}
          accept={IMPORT_FILE_ACCEPT}
          label="Backup or export file"
          icon={<FileUpIcon />}
          title="Choose a file"
          hint="or drop it here · Lutrel backup, CSV, JSON, 1PUX, KeePass"
          className={cn(file && "hidden")}
        />
        {file && (
          <AuthChip
            icon={unopenable ? <FileXIcon /> : <FileLockIcon />}
            tone={unopenable ? "error" : "neutral"}
            title={file.name}
            detail={fileDetail(file, unopenable, locked)}
            onChange={() => dropZone.current?.open()}
            disabled={opening}
          />
        )}
        <FileStepActions flow={flow} />
        {empty && (
          <Note icon={<InfoIcon className="text-primary-text" />}>{foreignImportIntro(empty)}</Note>
        )}
        <PasswordNote>The file is opened on this device only</PasswordNote>
      </CardContent>
    </div>
  );
}

/** The file's password while it's locked, else what opening it gave: an error or Continue. */
function FileStepActions({ flow }: { flow: RestoreFlow }) {
  const { importFile, opened } = flow;
  const { error, locked } = importFile;
  const errorBox = error && <OpenErrorBox error={error} />;
  if (locked) {
    return (
      <FilePasswordForm
        key={flow.pickCount}
        locked={locked}
        onSubmit={(password, keyFile) => importFile.open(password, keyFile)}
        opening={importFile.opening}
        error={errorBox}
      />
    );
  }
  return (
    <>
      {errorBox}
      {opened && !emptyForeign(opened) && (
        <Button type="button" size="lg" className="w-full" onClick={() => flow.setStep("vault")}>
          Continue
          <ArrowRightIcon data-icon="inline-end" />
        </Button>
      )}
    </>
  );
}

function RestoreVaultStep({ flow, dropZone }: StepProps) {
  const persistent = useStoragePersistent();
  const { opened, restoreError } = flow;
  if (!opened || emptyForeign(opened)) return null;

  return (
    <VaultStep
      key={flow.pickCount}
      visible={flow.step === "vault"}
      opened={opened}
      fileName={flow.importFile.file?.name ?? ""}
      onChangeFile={() => dropZone.current?.open()}
      onSubmit={flow.onVaultSubmit}
      loading={flow.loading || flow.created !== undefined}
      note={
        persistent === false && (
          <PrivateWindowNote>
            <strong className="font-semibold">This browser can&apos;t keep your vault</strong>{" "}
            (private window?). The new vault is gone once you close this tab. Keep the file.
          </PrivateWindowNote>
        )
      }
      error={
        restoreError && (
          <CreateErrorBox
            error={restoreError}
            afterUnlock=" and import the file under Settings → Import & export."
          />
        )
      }
    />
  );
}

function OpenErrorBox({ error }: { error: ImportError }) {
  const hint = ERROR_HINTS[error];
  return (
    <FieldError variant="box">
      {hint ? (
        <span>
          <strong className="font-semibold">{IMPORT_ERROR_MESSAGES[error]}</strong> {hint}
        </span>
      ) : (
        IMPORT_ERROR_MESSAGES[error]
      )}
    </FieldError>
  );
}

function FilePasswordForm({
  locked,
  onSubmit,
  opening,
  error,
}: {
  locked: LockedImportFile;
  onSubmit: (password: string, keyFile?: Uint8Array) => Promise<void>;
  opening: boolean;
  error: ReactNode;
}) {
  const kdbx = locked === "kdbx";
  const [keyFile, setKeyFile] = useState<{ name: string; bytes: Uint8Array }>();
  const { handleSubmit, control, setFocus } = useForm<FilePasswordValues>({
    resolver: zodResolver(kdbx ? kdbxPasswordSchema : backupPasswordSchema),
    defaultValues: { filePassword: "" },
  });

  useEffect(() => setFocus("filePassword"), [setFocus]);

  return (
    <form onSubmit={handleSubmit(({ filePassword }) => onSubmit(filePassword, keyFile?.bytes))}>
      <FormLock locked={opening}>
        <FieldGroup className="gap-5">
          <ControlledPasswordInput
            control={control}
            name="filePassword"
            label={kdbx ? "Database password" : "Backup password"}
            autoComplete="off"
            leadingIcon={<KeyRoundIcon />}
            hint={
              !error && (
                <p className="text-muted-foreground text-xs">
                  {kdbx
                    ? "The password you open the database with in KeePass."
                    : "The password you gave the backup when you exported it."}
                </p>
              )
            }
          />
          {kdbx && <KeyFileButton keyFile={keyFile} onKeyFile={setKeyFile} disabled={opening} />}
          {error}
          <Button type="submit" size="lg" className="w-full" disabled={opening}>
            Continue
            {opening ? (
              <Spinner data-icon="inline-end" />
            ) : (
              <ArrowRightIcon data-icon="inline-end" />
            )}
          </Button>
        </FieldGroup>
      </FormLock>
    </form>
  );
}

function vaultStepCopy(opened: OpenedImportFile, fileName: string) {
  const count = recordCount(opened);
  if (opened.kind === "foreign") {
    const { source, fileEncrypted } = opened.foreign;
    return {
      description: `Choose a password for the new vault. Everything from ${IMPORT_SOURCE_LABELS[source]} goes into it, and you'll get a recovery key for it.`,
      chipTitle: `${count} item(s) ready to import`,
      chipDetail: `${IMPORT_SOURCE_LABELS[source]} ${fileEncrypted ? "database" : "export"} · ${fileName}`,
      submit: "Create vault & import",
    };
  }
  return {
    description: "Choose a password for the restored vault. You'll get a new recovery key for it.",
    chipTitle: `${count} record(s) ready to restore`,
    chipDetail: opened.encrypted ? fileName : "Plain JSON export · not encrypted",
    submit: "Restore vault",
  };
}

function VaultStep({
  visible,
  opened,
  fileName,
  onChangeFile,
  onSubmit,
  loading,
  note,
  error,
}: {
  /** Hidden, not unmounted, on Back: the typed name and password stay. */
  visible: boolean;
  opened: OpenedImportFile;
  fileName: string;
  onChangeFile: () => void;
  onSubmit: (values: NewVaultValues) => Promise<void>;
  loading: boolean;
  note: ReactNode;
  error: ReactNode;
}) {
  const { handleSubmit, control, setValue } = useForm<NewVaultValues>({
    resolver: zodResolver(newVaultSchema),
    defaultValues: NEW_VAULT_DEFAULTS,
  });

  const copy = vaultStepCopy(opened, fileName);

  return (
    <div hidden={!visible} className="flex flex-col gap-6">
      <AuthCardHeader title="Set up the vault" description={copy.description} />
      <CardContent>
        <form onSubmit={handleSubmit(onSubmit)}>
          <FormLock locked={loading}>
            <FieldGroup className="gap-5">
              <AuthChip
                icon={<CheckIcon />}
                tone="success"
                title={copy.chipTitle}
                detail={copy.chipDetail}
                onChange={onChangeFile}
                disabled={loading}
              />
              {isPlaintext(opened) && (
                <Note icon={<Trash2Icon className="text-muted-foreground" />}>
                  <strong className="font-semibold">This file isn&apos;t encrypted.</strong> Anyone
                  who can read it can read your passwords: delete it once the vault is set up.
                </Note>
              )}
              {note}
              <NewVaultFields control={control} setValue={setValue} />
              {error}
              <Button type="submit" size="lg" className="w-full" disabled={loading}>
                {copy.submit}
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
    </div>
  );
}
