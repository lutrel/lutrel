import {
  assignableRoles,
  LAST_OWNER_MESSAGE,
  type MemberInfo,
  memberActions,
  ROTATION_PENDING_NOTICE,
  type SharingRefusals,
  sharingErrorMessage,
  TRANSFER_REFUSED_MESSAGE,
  UNVERIFIED_MEMBERS_NOTICE,
  useRotationPending,
  useVaultMembers,
  useVaultSharing,
  VAULT_ROLE_LABELS,
  type VaultInfo,
  VERIFY_FAILED_MESSAGE,
  vaultMembersRules,
} from "@repo/client";
import type { VaultRole } from "@repo/schema";
import { toast } from "@repo/ui";
import RemoveDialog from "@repo/ui/complex-components/RemoveDialog";
import { Badge } from "@repo/ui/components/Badge";
import { Button } from "@repo/ui/components/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/Dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@repo/ui/components/DropdownMenu";
import { FieldError } from "@repo/ui/components/Field";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@repo/ui/components/Item";
import { Note } from "@repo/ui/components/Note";
import { Skeleton } from "@repo/ui/components/Skeleton";
import {
  CrownIcon,
  EllipsisIcon,
  KeyRoundIcon,
  LogOutIcon,
  ShieldCheckIcon,
  UserMinusIcon,
  UserPlusIcon,
} from "lucide-react";
import { useState } from "react";
import { InviteMemberDialog } from "./InviteMemberDialog";
import { RoleSelect } from "./RoleSelect";
import { VaultTile } from "./VaultTile";

type VaultMembersDialogProps = {
  vault: VaultInfo;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the user left the vault. */
  onLeft?: () => void;
};

/** A confirmation the dialog is asking for. */
type Pending =
  | { kind: "remove"; member: MemberInfo }
  | { kind: "transfer"; member: MemberInfo }
  | { kind: "verify"; member: MemberInfo }
  | { kind: "leave" };

type Sharing = ReturnType<typeof useVaultSharing>;

/** What a confirmed `Pending` runs, with its messages. */
function confirmAction(confirm: Pending, vault: VaultInfo, sharing: Sharing) {
  switch (confirm.kind) {
    case "remove": {
      const { member } = confirm;
      return {
        action: () => sharing.removeMember(vault.vaultId, member.userId),
        fallback: "They couldn't be removed. Try again.",
        success:
          member.status === "pending"
            ? `Invite for ${member.email} withdrawn`
            : `${member.email} removed. The vault gets a new key.`,
      };
    }
    case "verify": {
      const { member } = confirm;
      return {
        action: () => sharing.verifyMember(vault.vaultId, member.userId, member.publicKey),
        fallback: VERIFY_FAILED_MESSAGE,
        success: `${member.email} verified`,
      };
    }
    case "transfer": {
      const { member } = confirm;
      return {
        action: () => sharing.transferOwnership(vault.vaultId, member.userId),
        fallback: "The vault couldn't be handed over. Try again.",
        success: `${member.email} now owns “${vault.name}”`,
        byCode: { PRECONDITION_FAILED: TRANSFER_REFUSED_MESSAGE },
      };
    }
    case "leave":
      return {
        action: () => sharing.leaveVault(vault.vaultId),
        fallback: "You couldn't leave the vault. Try again.",
        success: `You left “${vault.name}”`,
        byCode: { PRECONDITION_FAILED: LAST_OWNER_MESSAGE },
      };
  }
}

/** Role changes and the confirmed actions, with the error the dialog shows. */
function useMemberActions(vault: VaultInfo, onLeave: () => void) {
  const sharing = useVaultSharing();
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<Pending>();
  const [confirmOpen, setConfirmOpen] = useState(false);

  function ask(next: Pending) {
    setError(undefined);
    setConfirm(next);
    setConfirmOpen(true);
  }

  async function run(
    action: () => Promise<void>,
    fallback: string,
    success: string,
    byCode: SharingRefusals = {},
  ) {
    setError(undefined);
    try {
      await action();
      toast.success(success);
      return true;
    } catch (e) {
      setError(
        sharingErrorMessage(e, fallback, {
          NOT_FOUND: "They aren't in this vault any more.",
          ...byCode,
        }),
      );
      return false;
    }
  }

  function changeRole(member: MemberInfo, role: VaultRole) {
    if (role === member.role) return;
    void run(
      () => sharing.setMemberRole(vault.vaultId, member.userId, role),
      "The role couldn't be changed. Try again.",
      `${member.email} is now “${VAULT_ROLE_LABELS[role]}”`,
      { PRECONDITION_FAILED: LAST_OWNER_MESSAGE },
    );
  }

  async function confirmed() {
    if (!confirm) return;
    setConfirmOpen(false);
    const { action, fallback, success, byCode } = confirmAction(confirm, vault, sharing);
    const done = await run(action, fallback, success, byCode);
    if (done && confirm.kind === "leave") onLeave();
  }

  return {
    pending: sharing.pending,
    error,
    clearError: () => setError(undefined),
    confirm,
    confirmOpen,
    setConfirmOpen,
    ask,
    changeRole,
    confirmed,
  };
}

type MemberActions = ReturnType<typeof useMemberActions>;

/**
 * Who is in a shared vault (ADR 0001 D7), with their key fingerprints. Owners
 * and managers invite people, change roles (never above their own) and remove
 * members, which rotates the vault's key; owners hand the vault over. Anyone
 * but the last owner can leave.
 */
export function VaultMembersDialog({ vault, open, onOpenChange, onLeft }: VaultMembersDialogProps) {
  const membersQuery = useVaultMembers(open ? vault.vaultId : undefined);
  const { members, isPending, error: loadError } = membersQuery;
  const rotationPending = useRotationPending(vault.vaultId);
  const actions = useMemberActions(vault, () => {
    onOpenChange(false);
    onLeft?.();
  });
  const { pending, error, confirm, ask } = actions;
  const [inviteOpen, setInviteOpen] = useState(false);

  const {
    manage: manages,
    lastOwner,
    verifyPrompt,
  } = vaultMembersRules(vault, loadError ? undefined : members);
  const loaded = !isPending;

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (pending) return;
          onOpenChange(next);
        }}
        onOpenChangeComplete={(next) => {
          if (!next) actions.clearError();
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader className="flex-row items-center gap-3">
            <VaultTile vault={vault} />
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle className="truncate">Members of “{vault.name}”</DialogTitle>
              <DialogDescription>
                Compare a security code with its person before you trust it.
              </DialogDescription>
            </div>
          </DialogHeader>

          <div className="my-4 flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
            {rotationPending && (
              <Note tone="warning" icon={<KeyRoundIcon />}>
                {ROTATION_PENDING_NOTICE}
              </Note>
            )}
            <MemberList query={membersQuery} vault={vault} actions={actions} />
            {verifyPrompt && loaded && (
              <p className="text-muted-foreground text-xs">{UNVERIFIED_MEMBERS_NOTICE}</p>
            )}
            {error && <FieldError variant="box">{error}</FieldError>}
          </div>

          <DialogFooter className="sm:justify-between">
            <Button
              variant="ghost-destructive"
              disabled={pending || isPending || lastOwner}
              title={lastOwner ? LAST_OWNER_MESSAGE : undefined}
              onClick={() => ask({ kind: "leave" })}
            >
              <LogOutIcon />
              Leave vault
            </Button>
            {manages && (
              <Button disabled={pending} onClick={() => setInviteOpen(true)}>
                <UserPlusIcon />
                Invite people
              </Button>
            )}
          </DialogFooter>
          {lastOwner && loaded && (
            <p className="text-muted-foreground text-xs">{LAST_OWNER_MESSAGE}</p>
          )}
        </DialogContent>
      </Dialog>

      {manages && (
        <InviteMemberDialog vault={vault} open={inviteOpen} onOpenChange={setInviteOpen} />
      )}
      {confirm && (
        <RemoveDialog
          open={actions.confirmOpen}
          onOpenChange={actions.setConfirmOpen}
          onRemove={() => void actions.confirmed()}
          {...confirmText(confirm, vault)}
        />
      )}
    </>
  );
}

function MemberList({
  query: { members, isPending, error },
  vault,
  actions,
}: {
  query: ReturnType<typeof useVaultMembers>;
  vault: VaultInfo;
  actions: MemberActions;
}) {
  if (isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy>
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-16 w-full rounded-xl" />
      </div>
    );
  }
  if (error) {
    return <FieldError variant="box">The members couldn't be loaded. Try again.</FieldError>;
  }
  const { ask } = actions;
  return (
    <ItemGroup>
      {members.map((member) => (
        <MemberRow
          key={member.userId}
          member={member}
          actorRole={vault.role}
          disabled={actions.pending}
          onRoleChange={(role) => actions.changeRole(member, role)}
          onVerify={() => ask({ kind: "verify", member })}
          onRemove={() => ask({ kind: "remove", member })}
          onTransfer={() => ask({ kind: "transfer", member })}
        />
      ))}
    </ItemGroup>
  );
}

function confirmText(confirm: Pending, vault: VaultInfo) {
  switch (confirm.kind) {
    case "remove":
      return confirm.member.status === "pending"
        ? {
            title: `Withdraw the invite for ${confirm.member.email}?`,
            description: "They can't join with it any more. The vault gets a new key.",
            removeTitle: "Withdraw invite",
          }
        : {
            title: `Remove ${confirm.member.email}?`,
            description:
              "They lose the vault on their devices. The vault gets a new key, so they can't open anything changed from now on. What they've already seen, they may have kept.",
            removeTitle: "Remove",
          };
    case "verify":
      return {
        title: `Verify ${confirm.member.email}?`,
        description: `${confirm.member.keyTrusted ? "" : "Their key changed since this device last used it. "}Does their security code read ${confirm.member.fingerprint}? Compare it with them, by phone or in person.`,
        removeTitle: "Codes match",
        removeVariant: "default" as const,
      };
    case "transfer":
      return {
        title: `Make ${confirm.member.email} the owner?`,
        description:
          "They become owner of the vault and you can still manage it. Only an owner can make you owner again.",
        removeTitle: "Hand over",
      };
    case "leave":
      return {
        title: `Leave “${vault.name}”?`,
        description:
          "Its items disappear from your devices. Unsent changes are kept aside so you can copy them to another vault. To get back in, someone has to invite you again.",
        removeTitle: "Leave vault",
      };
  }
}

type MemberRowProps = {
  member: MemberInfo;
  actorRole: VaultRole;
  disabled: boolean;
  onRoleChange: (role: VaultRole) => void;
  onVerify: () => void;
  onRemove: () => void;
  onTransfer: () => void;
};

function MemberRow({
  member,
  actorRole,
  disabled,
  onRoleChange,
  onVerify,
  onRemove,
  onTransfer,
}: MemberRowProps) {
  const {
    manage: manageable,
    transfer: canTransfer,
    verify: unverified,
  } = memberActions(actorRole, member);

  return (
    <Item variant="outline" size="sm" className="flex-nowrap">
      <ItemContent className="min-w-0 gap-1">
        <ItemTitle className="flex w-full min-w-0 items-center gap-2">
          <span className="truncate">{member.email}</span>
          <MemberBadges member={member} unverified={unverified} />
        </ItemTitle>
        <ItemDescription className="font-mono text-xs tracking-wide">
          {member.fingerprint}
        </ItemDescription>
        {!member.keyTrusted && (
          <ItemDescription className="text-xs">
            Their key differs from the one this device used before. Compare the code with them
            before sharing anything new.
          </ItemDescription>
        )}
        {unverified && (
          <Button
            variant="outline"
            size="sm"
            className="mt-1 self-start"
            disabled={disabled}
            onClick={onVerify}
          >
            <ShieldCheckIcon />
            Verify…
          </Button>
        )}
      </ItemContent>
      <ItemActions>
        {manageable ? (
          <RoleSelect
            size="sm"
            className="w-36"
            aria-label={`Role of ${member.email}`}
            value={member.role}
            roles={assignableRoles(actorRole)}
            disabled={disabled}
            onValueChange={onRoleChange}
          />
        ) : (
          <span className="whitespace-nowrap text-muted-foreground text-sm">
            {VAULT_ROLE_LABELS[member.role]}
          </span>
        )}
        {manageable && (
          <MemberMenu
            member={member}
            canTransfer={canTransfer}
            disabled={disabled}
            onRemove={onRemove}
            onTransfer={onTransfer}
          />
        )}
      </ItemActions>
    </Item>
  );
}

function MemberBadges({ member, unverified }: { member: MemberInfo; unverified: boolean }) {
  return (
    <>
      {member.isSelf && <Badge variant="secondary">You</Badge>}
      {member.status === "pending" && <Badge variant="outline">Invited</Badge>}
      {!member.keyTrusted && <Badge variant="warning">Key changed</Badge>}
      {unverified && member.keyTrusted && <Badge variant="outline">Not verified</Badge>}
    </>
  );
}

function MemberMenu({
  member,
  canTransfer,
  disabled,
  onRemove,
  onTransfer,
}: {
  member: MemberInfo;
  canTransfer: boolean;
  disabled: boolean;
  onRemove: () => void;
  onTransfer: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`More for ${member.email}`}
            disabled={disabled}
          >
            <EllipsisIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        {canTransfer && (
          <DropdownMenuItem onClick={onTransfer}>
            <CrownIcon />
            Make owner
          </DropdownMenuItem>
        )}
        <DropdownMenuItem variant="destructive" onClick={onRemove}>
          <UserMinusIcon />
          {member.status === "pending" ? "Withdraw invite" : "Remove"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
