import type { DecryptedRecord } from "@repo/schema";
import { useEffect, useEffectEvent } from "react";
import { CREATABLE_RECORD_TYPES } from "../records/record-form-fields";
import { useGetRecord } from "./use-records";

/**
 * The record a create form copies (`recordId`). `onUnavailable` gets the message to show once it isn't
 * there (deleted, synced away) or can't be copied (a passkey: only the extension makes one).
 */
export function useDuplicateSource(
  recordId: string | null | undefined,
  onUnavailable: (message: string) => void,
): DecryptedRecord | undefined {
  const { record, ready } = useGetRecord(recordId ?? "");
  const gone = Boolean(recordId) && ready && !record;
  const refused = record !== undefined && !CREATABLE_RECORD_TYPES.includes(record.type);
  const handleUnavailable = useEffectEvent(onUnavailable);
  useEffect(() => {
    if (gone) handleUnavailable("This item is no longer available");
    else if (refused) handleUnavailable("This item can't be duplicated");
  }, [gone, refused]);
  return refused ? undefined : record;
}
