import {
  itemCount,
  SessionContext,
  useGetRecords,
  useVaultActions,
  useVaults,
  type VaultInfo,
  vaultAccessLabel,
  vaultSettingsActions,
} from "@repo/client";
import { Badge } from "@repo/ui/components/Badge";
import { Button } from "@repo/ui/components/Button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@repo/ui/components/DropdownMenu";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { useRetainedWhileClosing } from "@repo/ui/hooks/use-retained-while-closing";
import {
  EllipsisIcon,
  KeyRoundIcon,
  PencilLineIcon,
  PlusIcon,
  TrashIcon,
  UsersIcon,
} from "lucide-react";
import { type ContextType, useContext, useState } from "react";
import {
  DeleteVaultDialog,
  RevokedVaults,
  RotateVaultKeyDialog,
  VaultDialog,
  VaultInvitations,
  VaultMembersDialog,
  VaultTile,
} from "@/features/vaults";
import CreateAccountDialog from "./CreateAccountDialog";
import { SecurityCodeCard } from "./SecurityCodeCard";
import { type SettingsAction, SettingsActionsSheet } from "./SettingsActionsSheet";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPage } from "./SettingsPage";
import { SettingsRow, SettingsRowButton } from "./SettingsRow";

/** Who the vault is for, after its item count: "only you", "you own it", "can edit". */
function vaultRelation(vault: VaultInfo, phone: boolean): string {
  if (vault.kind === "personal") return phone ? "default for new items" : "only you";
  return vaultAccessLabel(vault)?.toLowerCase() ?? "you own it";
}

type SessionMode = ContextType<typeof SessionContext>["mode"];

/** The page's dialogs, each holding its vault while it animates closed. */
function useVaultDialogs() {
  const [createOpen, setCreateOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const edit = useRetainedWhileClosing<VaultInfo>();
  const rotate = useRetainedWhileClosing<VaultInfo>();
  const remove = useRetainedWhileClosing<VaultInfo>();
  const members = useRetainedWhileClosing<VaultInfo>();
  return { createOpen, setCreateOpen, shareOpen, setShareOpen, edit, rotate, remove, members };
}

type VaultDialogsState = ReturnType<typeof useVaultDialogs>;

/** Members, or Share for a local profile: sharing needs an online account. */
function membersAction(
  vault: VaultInfo,
  mode: SessionMode,
  dialogs: VaultDialogsState,
): SettingsAction {
  if (mode === "local")
    return {
      key: "members",
      label: "Share",
      ariaLabel: `Share ${vault.name}`,
      description: "Sharing needs an online account",
      icon: UsersIcon,
      run: () => dialogs.setShareOpen(true),
    };
  const offline = mode === "offline";
  return {
    key: "members",
    label: "Members",
    ariaLabel: `Members of ${vault.name}`,
    description: offline ? "Connect to see members or share" : undefined,
    icon: UsersIcon,
    disabled: offline,
    run: () => dialogs.members.show(vault),
  };
}

/** Members (or Share, for a local profile), then Edit, Rotate key and Delete. */
function vaultActions(
  vault: VaultInfo,
  mode: SessionMode,
  canChangeVaults: boolean,
  dialogs: VaultDialogsState,
): SettingsAction[] {
  const allowed = vaultSettingsActions(vault);
  const actions: (SettingsAction | false)[] = [
    vault.kind === "shared" && membersAction(vault, mode, dialogs),
    allowed.edit && {
      key: "edit",
      label: "Edit",
      icon: PencilLineIcon,
      run: () => dialogs.edit.show(vault),
    },
    allowed.rotateKey && {
      key: "rotate",
      label: "Rotate key",
      icon: KeyRoundIcon,
      run: () => dialogs.rotate.show(vault),
    },
    allowed.delete && {
      key: "delete",
      label: "Delete",
      icon: TrashIcon,
      destructive: true,
      run: () => dialogs.remove.show(vault),
    },
  ];
  return actions.filter(
    (action): action is SettingsAction => !!action && (canChangeVaults || action.key === "members"),
  );
}

/**
 * The profile's vaults (ADR 0001 D6): create one, rename it or change its icon
 * and colour or rotate its key (owners and managers), delete it (owners; never
 * the personal one). Shared vaults show their members (ADR 0001 D7): owners and
 * managers invite people there; a local profile needs an online account first.
 * Invites to other people's vaults and changes left over from a lost vault show
 * above the list. Desktop: Members + a ⋯ menu per row; phone: a row opens
 * `SettingsActionsSheet`.
 */
/** "3 items" per vault, from the records on this device. */
function useVaultItemCounts() {
  const { records } = useGetRecords();
  const counts = new Map<string, number>();
  for (const record of records) counts.set(record.vaultId, (counts.get(record.vaultId) ?? 0) + 1);
  return (vault: VaultInfo) => itemCount(counts.get(vault.vaultId) ?? 0);
}

export default function VaultsSettingsPage() {
  const { vaults } = useVaults();
  const countOf = useVaultItemCounts();
  const { canChangeVaults } = useVaultActions();
  const { mode } = useContext(SessionContext);
  const isMobile = useIsMobile();
  const dialogs = useVaultDialogs();
  // By id, so the sheet follows a rename or a role change while it's open.
  const sheet = useRetainedWhileClosing<string>();
  const sheetVault = vaults.find((vault) => vault.vaultId === sheet.value);

  const actionsOf = (vault: VaultInfo) => vaultActions(vault, mode, canChangeVaults, dialogs);

  const newVault = (
    <Button
      disabled={!canChangeVaults}
      onClick={() => dialogs.setCreateOpen(true)}
      className={isMobile ? "w-full" : undefined}
    >
      <PlusIcon />
      New vault
    </Button>
  );

  return (
    <SettingsPage
      title="Vaults"
      description="Keep items apart, and share a vault with the people who need it."
      action={isMobile ? undefined : newVault}
    >
      {!canChangeVaults && (
        <p className="text-muted-foreground text-sm">
          You're offline. Vaults change on the server, so connect to create, edit, delete or share
          one. Shared vaults stay usable meanwhile.
        </p>
      )}
      <VaultInvitations />
      <RevokedVaults />
      <SettingsGroup
        label="Your vaults"
        list
        footnote={
          isMobile
            ? "Tap a vault for Members, Edit, Rotate key and Delete."
            : "Edit, Rotate key and Delete are in each vault's ⋯ menu. Personal can't be shared or deleted."
        }
      >
        {vaults.map((vault) => (
          <li key={vault.vaultId}>
            <VaultRow
              vault={vault}
              hint={`${countOf(vault)} · ${vaultRelation(vault, isMobile)}`}
              actions={actionsOf(vault)}
              onOpenSheet={() => sheet.show(vault.vaultId)}
            />
          </li>
        ))}
      </SettingsGroup>
      {isMobile && newVault}
      {mode === "online" && <SecurityCodeCard />}

      <VaultDialogs dialogs={dialogs} mode={mode} />
      {sheetVault && (
        <SettingsActionsSheet
          title={sheetVault.name}
          summary={
            <>
              <VaultTile vault={sheetVault} />
              <span className="text-muted-foreground text-sm">{countOf(sheetVault)}</span>
            </>
          }
          actions={actionsOf(sheetVault)}
          open={sheet.open}
          onOpenChange={sheet.setOpen}
        />
      )}
    </SettingsPage>
  );
}

function VaultRow({
  vault,
  hint,
  actions,
  onOpenSheet,
}: {
  vault: VaultInfo;
  hint: string;
  actions: SettingsAction[];
  onOpenSheet: () => void;
}) {
  const isMobile = useIsMobile();
  const media = <VaultTile vault={vault} />;
  if (isMobile) {
    return actions.some((action) => !action.disabled) ? (
      <SettingsRowButton
        media={media}
        label={vault.name}
        hint={hint}
        chevron
        onClick={onOpenSheet}
      />
    ) : (
      <SettingsRow media={media} label={vault.name} hint={hint} />
    );
  }
  const members = actions.find((action) => action.key === "members");
  const menu = actions.filter((action) => action !== members);
  return (
    <SettingsRow
      media={media}
      label={vault.name}
      hint={hint}
      control={
        <>
          {vault.kind === "personal" && <Badge variant="secondary">Default for new items</Badge>}
          {members && (
            <Button
              variant="outline"
              disabled={members.disabled}
              title={members.description}
              aria-label={members.ariaLabel}
              onClick={members.run}
            >
              <UsersIcon />
              {members.label}
            </Button>
          )}
          {menu.length > 0 && <VaultMenu vault={vault} actions={menu} />}
        </>
      }
    />
  );
}

function VaultMenu({ vault, actions }: { vault: VaultInfo; actions: SettingsAction[] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon" aria-label={`More actions for ${vault.name}`}>
            <EllipsisIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        {actions.map((action) => (
          <DropdownMenuItem
            key={action.key}
            variant={action.destructive ? "destructive" : undefined}
            onClick={action.run}
          >
            <action.icon />
            {action.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function VaultDialogs({ dialogs, mode }: { dialogs: VaultDialogsState; mode: SessionMode }) {
  const { edit, remove, rotate, members } = dialogs;
  return (
    <>
      <VaultDialog open={dialogs.createOpen} onOpenChange={dialogs.setCreateOpen} />
      <VaultDialog open={edit.open} vault={edit.value} onOpenChange={edit.setOpen} />
      {remove.value && (
        <DeleteVaultDialog vault={remove.value} open={remove.open} onOpenChange={remove.setOpen} />
      )}
      {rotate.value && (
        <RotateVaultKeyDialog
          vault={rotate.value}
          open={rotate.open}
          onOpenChange={rotate.setOpen}
        />
      )}
      {members.value && (
        <VaultMembersDialog
          vault={members.value}
          open={members.open}
          onOpenChange={members.setOpen}
        />
      )}
      {mode === "local" && (
        <CreateAccountDialog open={dialogs.shareOpen} onOpenChange={dialogs.setShareOpen} />
      )}
    </>
  );
}
