import { type LinkKit, linkKitDescription } from "@repo/client";
import RecoveryKeyDialog from "./RecoveryKeyDialog";

/** A link's own kit, both new keys, saved before its first request (ADR 0008 D4, Linking). */
export default function LinkKitDialog({
  kit,
  name,
  onDone,
}: {
  kit: LinkKit | null;
  name?: string;
  onDone: () => void;
}) {
  return (
    <RecoveryKeyDialog
      recoveryKey={kit?.recoveryKey ?? null}
      email={kit?.email}
      secretKey={kit?.secretKey}
      name={name}
      description={linkKitDescription(kit ?? {})}
      onDone={onDone}
    />
  );
}
