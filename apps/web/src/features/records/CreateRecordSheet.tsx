import {
  CREATABLE_RECORD_TYPES,
  duplicateValues,
  RECORD_TYPE_LABELS,
  recordErrorMessage,
  recordFromForm,
  useCreateRecord,
  useDuplicateSource,
  userMessage,
  useTargetVault,
} from "@repo/client";
import type { RecordFormValues, RecordType } from "@repo/schema";
import { toast } from "@repo/ui";
import { SheetMediaHeader } from "@repo/ui/complex-components/ResponsiveSheet";
import { Button } from "@repo/ui/components/Button";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { ChevronLeftIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { useLocation, useSearchParams } from "wouter";
import { recordPaths } from "@/app/route-paths";
import { VaultPicker } from "@/features/vaults";
import { RecordTypeTile } from "./RecordAvatar";
import { RecordFormFields, type RecordFormHandle, useRecordForm } from "./RecordForm";
import RecordFormSheet from "./RecordFormSheet";
import { RecordTypePicker } from "./RecordTypePicker";
import { searchReturnState } from "./search-history";
import { type DiscardGuard, useDiscardGuard } from "./use-discard-guard";

/**
 * Href that opens the create sheet over whatever is currently in view. Without
 * a `type` the sheet starts at the type picker. The sheet is a URL mode, so
 * entry points are links — which also makes ⌘-click and middle-click work.
 */
export function createSheetSearch(type?: RecordType) {
  const params = new URLSearchParams({ [recordPaths.createParam]: "" });
  if (type) params.set(recordPaths.createTypeParam, type);
  return `?${params}`;
}

/** Href that opens the create sheet as a copy of `recordId`. */
export function duplicateSheetSearch(recordId: string) {
  return `?${new URLSearchParams({ [recordPaths.createParam]: "", [recordPaths.createDuplicateParam]: recordId })}`;
}

function parseType(value: string | null): RecordType | undefined {
  return CREATABLE_RECORD_TYPES.find((type) => type === value);
}

/**
 * The title the create sheet opens with (e.g. the search text). Kept in memory, never in the URL:
 * there it would stay in the browser history after the vault locks.
 */
let prefilledTitle: string | undefined;

export function prefillCreateSheet(title?: string) {
  prefilledTitle = title?.trim() || undefined;
}

/** Imperative form of {@link createSheetSearch}, for entry points that also do other work. */
export function useOpenCreateSheet() {
  const [, navigate] = useLocation();
  return (title?: string) => {
    prefillCreateSheet(title);
    navigate(createSheetSearch(), { state: searchReturnState() });
  };
}

/** The create sheet's params; the last open ones stay, so Back's "Discard changes?" keeps the content. */
function useCreateSheetParams() {
  const [searchParams, setSearchParams] = useSearchParams();
  const routeOpen = searchParams.has(recordPaths.createParam);
  const lastParams = useRef(searchParams);
  if (routeOpen) lastParams.current = searchParams;

  function close() {
    const next = new URLSearchParams(searchParams);
    next.delete(recordPaths.createParam);
    next.delete(recordPaths.createTypeParam);
    next.delete(recordPaths.createDuplicateParam);
    setSearchParams(next, { replace: true });
  }

  return { routeOpen, sheetParams: routeOpen ? searchParams : lastParams.current, close };
}

/** The prefilled title lasts while the sheet is open (type picker → form). */
function usePrefilledTitle(open: boolean) {
  useEffect(() => {
    if (!open) prefillCreateSheet(undefined);
  }, [open]);
  // Also when the sheet goes away open, e.g. the vault locks: the title mustn't outlive it.
  useEffect(() => () => prefillCreateSheet(undefined), []);
  return open ? prefilledTitle : undefined;
}

function initialValues(source: Parameters<typeof duplicateValues>[0] | undefined, title?: string) {
  if (source) return duplicateValues(source);
  return title ? { title } : undefined;
}

function sheetTitle(type: RecordType | undefined, duplicate: boolean) {
  if (!type) return "New item";
  return `${duplicate ? "Duplicate" : "New"} ${RECORD_TYPE_LABELS[type].noun}`;
}

const DESCRIPTION = "Encrypted on this device before it's saved";

function SheetMedia({ type }: { type: RecordType | undefined }) {
  if (type) return <RecordTypeTile type={type} size="header" />;
  return (
    <span className="grid size-13 shrink-0 place-items-center rounded-[14px] bg-primary text-primary-foreground">
      <PlusIcon className="size-[1.625rem]" aria-hidden />
    </span>
  );
}

/** Back to the picker drops the form, so it asks first. */
function BackToPicker({ guard, disabled }: { guard: DiscardGuard; disabled: boolean }) {
  const [, navigate] = useLocation();
  return (
    <Button
      variant="ghost"
      size="lg"
      type="button"
      disabled={disabled}
      onClick={() =>
        guard.requestDiscard(() =>
          navigate(createSheetSearch(), { replace: true, state: searchReturnState() }),
        )
      }
    >
      <ChevronLeftIcon />
      Type
    </Button>
  );
}

/** What the sheet creates: a copy of `duplicateId`, else the picked type, and where it goes. */
function useCreateTarget(
  open: boolean,
  sheetParams: URLSearchParams,
  onSourceGone: (message: string) => void,
) {
  const duplicateId = open ? sheetParams.get(recordPaths.createDuplicateParam) : null;
  const source = useDuplicateSource(duplicateId, onSourceGone);
  const type = duplicateId ? source?.type : parseType(sheetParams.get(recordPaths.createTypeParam));
  const vault = useTargetVault(open, source?.vaultId);
  return { duplicateId, source, type, ...vault };
}

function useCreate(guard: DiscardGuard, vaultId: string | undefined) {
  const [, navigate] = useLocation();
  const create = useCreateRecord({
    onSuccess: (recordId) => {
      guard.allowClose();
      // Straight to the new record — this also drops the `?new` param.
      navigate(recordPaths.record(recordId), { replace: true, state: searchReturnState() });
      toast.success("Record created");
    },
    onError: (error) => toast.error(recordErrorMessage(error, "The item couldn't be saved")),
  });
  function submit<T extends RecordType>(formType: T, formValues: RecordFormValues<T>) {
    create.createRecord(recordFromForm(formType, formValues), vaultId);
  }
  return { ...create, submit };
}

export default function CreateRecordSheet() {
  const isMobile = useIsMobile();
  const formRef = useRef<RecordFormHandle>(null);
  // Presence of the param opens the sheet.
  const { routeOpen, sheetParams, close } = useCreateSheetParams();
  const guard = useDiscardGuard({
    routeOpen,
    isDirty: () => isDirty,
    reopenState: searchReturnState,
  });
  const { open } = guard;
  const initialTitle = usePrefilledTitle(open);
  const { duplicateId, source, type, vaultId, setVaultId, canPick } = useCreateTarget(
    open,
    sheetParams,
    (message) => {
      toast.error(message);
      // Nothing left to keep editing a copy of.
      guard.allowClose();
      close();
    },
  );

  const { form, isDirty } = useRecordForm(
    type,
    initialValues(source, initialTitle),
    // A new type or copy starts the form over.
    { open, key: `${type}:${duplicateId ?? ""}` },
  );

  const { submit, createRecordError, createPending } = useCreate(guard, vaultId);

  if (!type) {
    return (
      <RecordFormSheet
        guard={guard}
        onClose={close}
        title={sheetTitle(type, false)}
        description="What would you like to save?"
        media={<SheetMedia type={type} />}
      >
        {!duplicateId && <RecordTypePicker hrefFor={(pick) => createSheetSearch(pick)} />}
      </RecordFormSheet>
    );
  }

  const typeLabel = RECORD_TYPE_LABELS[type].noun;
  const backToPicker = !duplicateId && <BackToPicker guard={guard} disabled={createPending} />;

  return (
    <RecordFormSheet
      guard={guard}
      onClose={close}
      title={sheetTitle(type, !!duplicateId)}
      description={DESCRIPTION}
      media={<SheetMedia type={type} />}
      submit={{
        label: `Create ${typeLabel}`,
        phoneLabel: "Create",
        pending: createPending,
        onClick: () => formRef.current?.triggerSubmit(),
      }}
      leading={backToPicker}
    >
      <RecordFormFields
        type={type}
        form={form}
        onSubmit={(values) => submit(type, values)}
        serverError={createRecordError ? userMessage(createRecordError) : undefined}
        disabled={createPending}
        vaultField={
          canPick &&
          vaultId && <VaultPicker value={vaultId} onChange={setVaultId} disabled={createPending} />
        }
        header={
          isMobile && (
            <SheetMediaHeader
              media={<RecordTypeTile type={type} size="ml" />}
              description={DESCRIPTION}
            >
              {backToPicker}
            </SheetMediaHeader>
          )
        }
        ref={formRef}
      />
    </RecordFormSheet>
  );
}
