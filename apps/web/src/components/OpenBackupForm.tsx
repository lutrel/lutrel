import {
  type ForeignImport,
  IMPORT_ERROR_MESSAGES,
  IMPORT_FILE_ACCEPT,
  useOpenImportFile,
} from "@repo/client";
import type { ExportData } from "@repo/schema";
import { Button } from "@repo/ui/components/Button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@repo/ui/components/Field";
import { FilePickerButton } from "@repo/ui/components/FilePickerButton";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@repo/ui/components/InputGroup";
import { Spinner } from "@repo/ui/components/Spinner";
import { ArrowRightIcon, FileUpIcon, KeyRoundIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import KeyFileButton from "./KeyFileButton";

type OpenBackupFormProps = {
  /** The file's records, decrypted. */
  onOpened: (data: ExportData, fileName: string) => void;
  /** Also accept other password managers' exports, handed over here. */
  onForeignOpened?: (foreign: ForeignImport, fileName: string) => void;
  /** Rendered under the fields, e.g. a warning. */
  children?: ReactNode;
  /** Wraps the submit button (a dialog footer with Cancel, …). */
  renderActions?: (submit: ReactNode) => ReactNode;
  /** Opened right away, as if picked (a file dropped before the form showed). */
  initialFile?: File;
};

type KeyFile = { name: string; bytes: Uint8Array };
type LockedFile = NonNullable<ReturnType<typeof useOpenImportFile>["locked"]>;

/** A locked file's password, and a KeePass database's optional key file. */
function UnlockFields({
  locked,
  password,
  onPassword,
  keyFile,
  onKeyFile,
  disabled,
}: {
  locked: LockedFile;
  password: string;
  onPassword: (password: string) => void;
  keyFile: KeyFile | undefined;
  onKeyFile: (keyFile: KeyFile | undefined) => void;
  disabled: boolean;
}) {
  const passwordId = useId();
  const kdbx = locked === "kdbx";
  return (
    <>
      <Field>
        <FieldLabel htmlFor={passwordId}>
          {kdbx ? "Database password" : "Backup password"}
        </FieldLabel>
        <InputGroup>
          <InputGroupAddon>
            <KeyRoundIcon />
          </InputGroupAddon>
          <InputGroupInput
            id={passwordId}
            type="password"
            autoComplete="off"
            value={password}
            disabled={disabled}
            onChange={(e) => onPassword(e.target.value)}
          />
        </InputGroup>
      </Field>
      {kdbx && (
        <Field>
          <KeyFileButton keyFile={keyFile} onKeyFile={onKeyFile} disabled={disabled} />
        </Field>
      )}
    </>
  );
}

function pickerCopy(foreign: boolean) {
  return foreign
    ? { accept: IMPORT_FILE_ACCEPT, label: "Export file", empty: "Choose an export file…" }
    : { accept: ".json,application/json", label: "Backup file", empty: "Choose a backup file…" };
}

/**
 * Pick an export file (ADR 0001 D12) and open it: an encrypted backup asks for
 * its backup password, a plain JSON export opens as is. With `onForeignOpened`,
 * another password manager's export too, and a KeePass database (password and
 * an optional key file).
 */
export default function OpenBackupForm({
  onOpened,
  onForeignOpened,
  children,
  renderActions = (submit) => submit,
  initialFile,
}: OpenBackupFormProps) {
  const [keyFile, setKeyFile] = useState<KeyFile>();
  const [password, setPassword] = useState("");
  // A ref: a plain file opens inside `pick`, before the hook's `file` has rendered.
  const pickedName = useRef("");
  const importFile = useOpenImportFile(
    (opened) => {
      if (opened.kind === "foreign") onForeignOpened?.(opened.foreign, pickedName.current);
      else onOpened(opened.data, pickedName.current);
    },
    { foreign: !!onForeignOpened },
  );
  const { file, locked, opening, error } = importFile;
  const picker = pickerCopy(!!onForeignOpened);

  const pickFile = (picked: File) => {
    pickedName.current = picked.name;
    setKeyFile(undefined);
    setPassword("");
    void importFile.pick(picked);
  };
  const pickInitialFile = useEffectEvent(pickFile);
  useEffect(() => {
    if (initialFile) pickInitialFile(initialFile);
  }, [initialFile]);

  // A KeePass database may have an empty password.
  const canOpen = locked === "kdbx" || (locked === "backup" && !!password);

  function open(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canOpen) void importFile.open(password, keyFile?.bytes);
  }

  return (
    <form onSubmit={open}>
      <FieldGroup className="my-4 gap-4">
        <FilePickerButton
          onFile={pickFile}
          accept={picker.accept}
          label={picker.label}
          icon={<FileUpIcon />}
          disabled={opening}
        >
          {file?.name ?? picker.empty}
        </FilePickerButton>

        {locked && (
          <UnlockFields
            locked={locked}
            password={password}
            onPassword={setPassword}
            keyFile={keyFile}
            onKeyFile={setKeyFile}
            disabled={opening}
          />
        )}

        {error && <FieldError variant="box">{IMPORT_ERROR_MESSAGES[error]}</FieldError>}
        {children}
      </FieldGroup>
      {renderActions(
        <Button type="submit" disabled={!canOpen || opening}>
          Continue
          {opening ? <Spinner data-icon="inline-end" /> : <ArrowRightIcon data-icon="inline-end" />}
        </Button>,
      )}
    </form>
  );
}
