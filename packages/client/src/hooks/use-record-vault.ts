import type { DecryptedRecord } from "@repo/schema";
import { RECORD_FORM_LAYOUT } from "../records/record-form-fields";
import { useVaults } from "./use-vaults";

/**
 * The vault a record lives in, whether the user may change the record there
 * (not as a `read` member), whether the UI should name the vault at all
 * (more than one exists), and where it can be moved or copied to.
 */
export function useRecordVault(record: Pick<DecryptedRecord, "vaultId" | "type"> | undefined) {
  const { getVault, canWrite, hasSeveralVaults, writableVaults } = useVaults();
  return {
    vault: record ? getVault(record.vaultId) : undefined,
    writable: record ? canWrite(record.vaultId) : true,
    showVault: hasSeveralVaults,
    /** The other vaults it can move to. */
    moveTargets: writableVaults.filter((target) => target.vaultId !== record?.vaultId),
    // A `read` member may copy it into a vault of their own. A passkey's copy would be no passkey.
    canDuplicate:
      writableVaults.length > 0 && !(record && RECORD_FORM_LAYOUT[record.type].fixedFields),
  };
}
