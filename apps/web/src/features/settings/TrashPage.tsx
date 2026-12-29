import {
  formatTimeAgo,
  getRecordSubtitle,
  itemCount,
  type TrashedRecord,
  useSyncClock,
  useTrash,
  useVaults,
} from "@repo/client";
import { toast } from "@repo/ui";
import RemoveDialog from "@repo/ui/complex-components/RemoveDialog";
import { Button } from "@repo/ui/components/Button";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { useRetainedWhileClosing } from "@repo/ui/hooks/use-retained-while-closing";
import { ArchiveRestoreIcon, EllipsisIcon, Trash2Icon, TrashIcon } from "lucide-react";
import { RecordAvatar } from "@/features/records";
import { SettingsActionsSheet } from "./SettingsActionsSheet";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPage } from "./SettingsPage";
import { SettingsRow, useSettingsButtonSize } from "./SettingsRow";

/** What a confirmation is for: one record, or everything in the trash. */
type Purging = { kind: "one"; record: TrashedRecord } | { kind: "all"; count: number };

type Trash = ReturnType<typeof useTrash>;

/** Restore and delete for good, each with its toast. */
function trashActions({ restore, purge, emptyTrash }: Trash) {
  return {
    onRestore: async (record: TrashedRecord) => {
      try {
        await restore(record);
        toast.success(`${record.title} restored`);
      } catch {
        toast.error(`${record.title} couldn't be restored. Try again.`);
      }
    },
    onPurge: async (target: Purging) => {
      try {
        if (target.kind === "one") await purge([target.record.recordId]);
        else await emptyTrash();
      } catch {
        toast.error("The trash couldn't be emptied. Try again.");
      }
    },
  };
}

/** The vault (when there are several), the subtitle and how long ago it went. */
function useTrashHint(records: TrashedRecord[]) {
  const { getVault, hasSeveralVaults } = useVaults();
  // Ticks so "deleted just now" moves on while the page stays open.
  const now = useSyncClock(records[0] ? Date.parse(records[0].deletedAt) : null);
  return (record: TrashedRecord) =>
    [
      hasSeveralVaults && getVault(record.vaultId)?.name,
      getRecordSubtitle(record),
      `deleted ${formatTimeAgo(Date.parse(record.deletedAt), now)}`,
    ]
      .filter(Boolean)
      .join(" · ");
}

/**
 * Deleted items (newest first): put one back, or delete it for good with its
 * history, here and on every device. Read-only vaults show theirs without
 * actions. On a phone, delete for good is in a row's ⋯ sheet (no swipe actions
 * in the web app).
 */
export default function TrashPage() {
  const trash = useTrash();
  const { records, ready, pending } = trash;
  const confirmDialog = useRetainedWhileClosing<Purging>();
  const purgeable = records.filter((record) => record.writable).length;
  const isMobile = useIsMobile();
  const hint = useTrashHint(records);
  const sheet = useRetainedWhileClosing<TrashedRecord>();
  const { onRestore, onPurge } = trashActions(trash);
  const confirm = confirmDialog.show;

  const emptyButton = (
    <EmptyTrashButton
      disabled={pending || purgeable === 0}
      onClick={() => confirm({ kind: "all", count: purgeable })}
    />
  );

  return (
    <SettingsPage
      title="Trash"
      description="Deleted items stay here until you restore them or delete them for good."
      action={isMobile ? undefined : emptyButton}
    >
      {records.length > 0 ? (
        <TrashList
          records={records}
          pending={pending}
          hint={hint}
          onRestore={onRestore}
          onMore={sheet.show}
          onPurge={(record) => confirm({ kind: "one", record })}
        />
      ) : (
        ready && <EmptyTrash />
      )}
      {isMobile && records.length > 0 && emptyButton}
      {sheet.value && (
        <TrashSheet
          sheet={sheet}
          record={sheet.value}
          hint={hint(sheet.value)}
          onRestore={onRestore}
          onPurge={(record) => confirm({ kind: "one", record })}
        />
      )}
      {confirmDialog.value && (
        <PurgeDialog
          purging={confirmDialog.value}
          open={confirmDialog.open}
          onOpenChange={confirmDialog.setOpen}
          onPurge={onPurge}
        />
      )}
    </SettingsPage>
  );
}

function TrashList({
  records,
  pending,
  hint,
  onRestore,
  onMore,
  onPurge,
}: {
  records: TrashedRecord[];
  pending: boolean;
  hint: (record: TrashedRecord) => string;
  onRestore: (record: TrashedRecord) => Promise<void>;
  onMore: (record: TrashedRecord) => void;
  onPurge: (record: TrashedRecord) => void;
}) {
  return (
    <SettingsGroup label={itemCount(records.length)} list>
      {records.map((record) => (
        <li key={record.recordId}>
          <SettingsRow
            media={<RecordAvatar record={record} />}
            label={record.title}
            hint={hint(record)}
            control={
              record.writable ? (
                <TrashRowActions
                  record={record}
                  pending={pending}
                  onRestore={() => void onRestore(record)}
                  onMore={() => onMore(record)}
                  onPurge={() => onPurge(record)}
                />
              ) : undefined
            }
          />
        </li>
      ))}
    </SettingsGroup>
  );
}

function EmptyTrashButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  const isMobile = useIsMobile();
  return (
    <Button
      variant="destructive"
      disabled={disabled}
      onClick={onClick}
      className={isMobile ? "w-full" : undefined}
    >
      Empty trash
    </Button>
  );
}

function EmptyTrash() {
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl border border-border bg-card px-5 py-8 text-center max-sm:gap-1.5 max-sm:px-4 max-sm:py-7">
      <span
        aria-hidden="true"
        className="mb-1 grid size-11 place-items-center rounded-xl bg-muted text-primary-text"
      >
        <Trash2Icon className="size-5" />
      </span>
      <p className="font-medium text-sm">Trash is empty</p>
      <p className="text-[13px] text-muted-foreground">Items you delete show up here first.</p>
    </div>
  );
}

/** Restore, then delete for good (desktop) or the ⋯ sheet (phone). */
function TrashRowActions({
  record,
  pending,
  onRestore,
  onMore,
  onPurge,
}: {
  record: TrashedRecord;
  pending: boolean;
  onRestore: () => void;
  onMore: () => void;
  onPurge: () => void;
}) {
  const isMobile = useIsMobile();
  const buttonSize = useSettingsButtonSize();
  return (
    <>
      <Button
        variant="outline"
        size={buttonSize}
        disabled={pending}
        aria-label={`Restore ${record.title}`}
        onClick={onRestore}
      >
        Restore
      </Button>
      {isMobile ? (
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={pending}
          aria-label={`More actions for ${record.title}`}
          onClick={onMore}
        >
          <EllipsisIcon />
        </Button>
      ) : (
        <Button
          variant="ghost-destructive"
          size="icon"
          disabled={pending}
          aria-label={`Delete ${record.title} for good`}
          title="Delete for good"
          onClick={onPurge}
        >
          <TrashIcon />
        </Button>
      )}
    </>
  );
}

function TrashSheet({
  sheet,
  record,
  hint,
  onRestore,
  onPurge,
}: {
  sheet: { open: boolean; setOpen: (open: boolean) => void };
  record: TrashedRecord;
  hint: string;
  onRestore: (record: TrashedRecord) => Promise<void>;
  onPurge: (record: TrashedRecord) => void;
}) {
  return (
    <SettingsActionsSheet
      title={record.title}
      summary={<span className="text-muted-foreground text-sm">{hint}</span>}
      actions={[
        {
          key: "restore",
          label: "Restore",
          icon: ArchiveRestoreIcon,
          run: () => void onRestore(record),
        },
        {
          key: "purge",
          label: "Delete for good",
          icon: TrashIcon,
          destructive: true,
          run: () => onPurge(record),
        },
      ]}
      open={sheet.open}
      onOpenChange={sheet.setOpen}
    />
  );
}

function PurgeDialog({
  purging,
  open,
  onOpenChange,
  onPurge,
}: {
  purging: Purging;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPurge: (purging: Purging) => Promise<void>;
}) {
  const one = purging.kind === "one";
  return (
    <RemoveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        one
          ? `Delete ${purging.record.title} for good?`
          : `Delete ${itemCount(purging.count)} for good?`
      }
      description={`${one ? "Its" : "Their"} history goes too, on every device. This can't be undone.`}
      removeTitle="Delete for good"
      onRemove={() => {
        onOpenChange(false);
        void onPurge(purging);
      }}
    />
  );
}
