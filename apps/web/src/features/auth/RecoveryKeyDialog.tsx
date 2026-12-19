import {
  RECOVERY_KEY_PURPOSE,
  recoveryKeyChunks,
  SECRET_KEY_PURPOSE,
  useEmergencyKit,
} from "@repo/client";
import { formatSecretKey, type SecretKey, wipe } from "@repo/crypto";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/Dialog";
import { secretBlockClassName } from "@repo/ui/lib/field-styles";
import { cn } from "@repo/ui/lib/utils";
import { toBase64 } from "@repo/util";
import { ArrowRightIcon, CheckIcon, CopyIcon, FileDownIcon, KeyRoundIcon } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useCopySecret } from "@/lib/clipboard";
import { downloadFile } from "@/lib/download";
import { RECOVERY_KEY_GROUP_COLORS } from "./recovery-key-colors";

function KeyHeading({
  title,
  purpose,
  copyLabel,
  copied,
  onCopy,
}: {
  title: string;
  purpose: string;
  copyLabel: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div>
        <h3 className="font-semibold text-sm">{title}</h3>
        <p className="text-muted-foreground text-xs">{purpose}</p>
      </div>
      <Button variant="outline" size="icon" onClick={onCopy} aria-label={copyLabel}>
        {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      </Button>
    </div>
  );
}

function CopyButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  return (
    <Button variant="outline" size="lg" onClick={onCopy} aria-label="Copy to clipboard">
      {copied ? (
        <CheckIcon data-icon="inline-start" className="text-success" />
      ) : (
        <CopyIcon data-icon="inline-start" />
      )}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

/** The secret key's block, followed by the recovery key's heading (`children`). */
function SecretKeyBlock({
  secretKey,
  copied,
  onCopy,
  children,
}: {
  secretKey: SecretKey;
  copied: boolean;
  onCopy: (formatted: string) => void;
  children: ReactNode;
}) {
  const formatted = formatSecretKey(secretKey);
  return (
    <>
      <KeyHeading
        title="Secret key"
        purpose={SECRET_KEY_PURPOSE}
        copyLabel="Copy secret key"
        copied={copied}
        onCopy={() => onCopy(formatted)}
      />
      <code className={cn(secretBlockClassName, "block break-all")}>{formatted}</code>
      {children}
    </>
  );
}

function DoneNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-muted-foreground text-xs">
      <span className="grid size-4 place-items-center rounded bg-primary text-primary-foreground">
        <CheckIcon className="size-3" aria-hidden />
      </span>
      {children}
    </p>
  );
}

function SavedNotes({ copied, kitSaved }: { copied: boolean; kitSaved: boolean }) {
  return (
    <>
      {copied && <DoneNote>Copied to clipboard — paste it into a safe place</DoneNote>}
      {kitSaved && <DoneNote>Emergency kit downloaded — print it, then delete the file</DoneNote>}
    </>
  );
}

type RecoveryKeyDialogProps = {
  /** Open while set. Wiped once the user confirms. */
  recoveryKey: Uint8Array | null;
  /** The account's secret key, shown beside the recovery key. Not wiped here: the sign-in still needs it. */
  secretKey?: SecretKey | null;
  description?: ReactNode;
  /** The account's email, printed on the emergency kit; absent for a local vault. */
  email?: string;
  /** The profile's display name, printed on the emergency kit. */
  name?: string;
  onDone: () => void;
};

/**
 * Shows freshly issued keys once; "I saved it" unlocks after copying each of
 * them or downloading the emergency kit (a printable PDF built on the device).
 */
export default function RecoveryKeyDialog({
  recoveryKey,
  secretKey,
  description = secretKey ? (
    "Store both keys in a safe place. Neither is ever sent to the server."
  ) : (
    <>
      Store this key in a safe place. It is the{" "}
      <strong className="font-semibold text-foreground">only way to recover your vault</strong> if
      you forget your password. It is shown once and never sent to the server.
    </>
  ),
  email,
  name,
  onDone,
}: RecoveryKeyDialogProps) {
  const {
    copied,
    markCopied,
    secretKeyCopied,
    markSecretKeyCopied,
    kitSaved,
    kitBusy,
    saved,
    saveKit,
    reset,
  } = useEmergencyKit(recoveryKey, { email, name, secretKey, appUrl: window.location.origin });
  const copy = useCopySecret();
  const recoveryKeyB64 = useMemo(() => (recoveryKey ? toBase64(recoveryKey) : ""), [recoveryKey]);
  const chunks = useMemo(() => (recoveryKey ? recoveryKeyChunks(recoveryKey) : []), [recoveryKey]);

  const onCopy = async () => {
    if (!recoveryKey) return;
    if (await copy(recoveryKeyB64)) markCopied();
    else toast.error("The key couldn't be copied. Download the emergency kit instead.");
  };

  const onCopySecretKey = async (formatted: string) => {
    if (await copy(formatted)) markSecretKeyCopied();
    else toast.error("The key couldn't be copied. Download the emergency kit instead.");
  };

  const onDownloadKit = async () => {
    // The browser can't tell whether the download finished: handing it over counts.
    const result = await saveKit((kit) => {
      downloadFile(kit.fileName, kit.bytes, "application/pdf");
      return true;
    });
    if (result === "failed") {
      toast.error("The emergency kit couldn't be created. Copy the key instead.");
    }
  };

  const onConfirm = () => {
    if (recoveryKey) wipe(recoveryKey);
    reset();
    onDone();
  };

  return (
    <Dialog
      open={recoveryKey !== null}
      onOpenChange={(open) => {
        if (!open && saved) onConfirm();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-4rem)] overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader className="gap-3">
          <span className="grid size-12 place-items-center rounded-2xl bg-primary text-primary-foreground">
            <KeyRoundIcon className="size-5" aria-hidden />
          </span>
          <DialogTitle>{secretKey ? "Save your keys" : "Save your recovery key"}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {secretKey && (
          <SecretKeyBlock secretKey={secretKey} copied={secretKeyCopied} onCopy={onCopySecretKey}>
            <KeyHeading
              title="Recovery key"
              purpose={RECOVERY_KEY_PURPOSE}
              copyLabel="Copy recovery key"
              copied={copied}
              onCopy={onCopy}
            />
          </SecretKeyBlock>
        )}

        {/* Inline chunks with no whitespace between them, so selecting or reading the
            element yields the exact key (grid/flex items would copy with newlines). */}
        <code className={cn(secretBlockClassName, "block break-all")}>
          {chunks.map((part, i) => (
            <span
              key={i}
              className={cn(
                "inline-block w-1/2 py-0.5",
                RECOVERY_KEY_GROUP_COLORS[i % RECOVERY_KEY_GROUP_COLORS.length],
              )}
            >
              {part}
            </span>
          ))}
        </code>

        <SavedNotes copied={copied || secretKeyCopied} kitSaved={kitSaved} />

        <DialogFooter className="sm:grid sm:grid-cols-2">
          {!secretKey && <CopyButton copied={copied} onCopy={onCopy} />}
          <Button
            variant="outline"
            size="lg"
            className={cn(secretKey && "sm:col-span-2")}
            onClick={onDownloadKit}
            disabled={kitBusy}
          >
            {kitSaved ? (
              <CheckIcon data-icon="inline-start" className="text-success" />
            ) : (
              <FileDownIcon data-icon="inline-start" />
            )}
            Emergency kit
          </Button>
          <Button size="lg" className="sm:col-span-2" onClick={onConfirm} disabled={!saved}>
            I saved it
            <ArrowRightIcon data-icon="inline-end" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
