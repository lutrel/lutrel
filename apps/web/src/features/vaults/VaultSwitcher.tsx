import {
  useSortedRecords,
  useVaultActions,
  useVaultRecordCounts,
  useVaults,
  type VaultFilter,
  vaultAccessLabel,
} from "@repo/client";
import { Button } from "@repo/ui/components/Button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@repo/ui/components/DropdownMenu";
import Link from "@repo/ui/components/Link";
import { useScrollCollapse } from "@repo/ui/hooks/use-scroll-collapse";
import { cn } from "@repo/ui/lib/utils";
import {
  ChevronDownIcon,
  ChevronsUpDownIcon,
  LayersIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import { useRef, useState } from "react";
import { settingsPaths } from "@/app/route-paths";
import { VaultDialog } from "./VaultDialog";
import { VaultSheet } from "./VaultSheet";
import { VaultTile } from "./VaultTile";

type VaultSwitcherProps = {
  /**
   * `scope`: the vault in view, by name, with a menu (desktop sidebar); `pill`:
   * a floating pill with tile and name opening `VaultSheet` (phone bar), which
   * shrinks to its tile as the page scrolls, making room for the list title.
   */
  variant: "scope" | "pill";
  /** `scope` on the sidebar rail: the tile only. */
  collapsed?: boolean;
  className?: string;
};

type Vaults = ReturnType<typeof useVaults>["vaults"];
type Vault = Vaults[number];

function CurrentVaultTile({
  vault,
  iconClassName,
}: {
  vault: Vault | undefined;
  iconClassName: string;
}) {
  if (vault) return <VaultTile vault={vault} size="sm" />;
  return (
    <span className="grid size-7 shrink-0 place-items-center">
      <LayersIcon className={iconClassName} />
    </span>
  );
}

/** Pick the vault the app shows (or all of them), or create one. */
export function VaultSwitcher({ variant, collapsed = false, className }: VaultSwitcherProps) {
  const { vaults, getVault } = useVaults();
  const counts = useVaultRecordCounts();
  const { vaultFilter, setVaultFilter } = useSortedRecords();
  const [createOpen, setCreateOpen] = useState(false);
  const current = vaultFilter === "all" ? undefined : getVault(vaultFilter);
  const total = vaults.reduce((sum, vault) => sum + (counts.get(vault.vaultId) ?? 0), 0);
  const scope = { current, name: current?.name ?? "All vaults", counts, total };

  return (
    <>
      {variant === "pill" ? (
        <VaultPill {...scope} onNewVault={() => setCreateOpen(true)} />
      ) : (
        <VaultScopeMenu
          {...scope}
          vaults={vaults}
          vaultFilter={vaultFilter}
          setVaultFilter={setVaultFilter}
          collapsed={collapsed}
          className={className}
          onNewVault={() => setCreateOpen(true)}
        />
      )}
      <VaultDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={setVaultFilter} />
    </>
  );
}

type ScopeProps = {
  current: Vault | undefined;
  name: string;
  counts: ReadonlyMap<string, number>;
  total: number;
  onNewVault: () => void;
};

function VaultPill({ current, name, counts, total, onNewVault }: ScopeProps) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const pillRef = useRef<HTMLButtonElement>(null);
  useScrollCollapse(pillRef);
  return (
    <>
      <Button
        ref={pillRef}
        variant="floating"
        size="lg"
        aria-label={`Vault: ${name}`}
        // Collapses over MobileListTitle's range, so the title arrives as the name goes.
        className="scroll-collapse min-w-0 gap-0 px-2.5 font-semibold text-[0.9375rem] [--scroll-collapse-range:4.125rem]"
        aria-haspopup="dialog"
        onClick={() => setSheetOpen(true)}
      >
        <CurrentVaultTile vault={current} iconClassName="size-4.5" />
        <span className="flex min-w-0 max-w-[calc(11rem*(1-var(--scroll-collapse)))] items-center gap-1.5 overflow-hidden pl-[calc(0.5rem*(1-var(--scroll-collapse)))] opacity-[calc(1-var(--scroll-collapse)*1.5)]">
          <span className="truncate">{name}</span>
          <ChevronDownIcon className="text-muted-foreground" />
        </span>
      </Button>
      <VaultSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        counts={counts}
        total={total}
        onNewVault={onNewVault}
      />
    </>
  );
}

function VaultScopeMenu({
  current,
  name,
  counts,
  total,
  onNewVault,
  vaults,
  vaultFilter,
  setVaultFilter,
  collapsed,
  className,
}: ScopeProps & {
  vaults: Vaults;
  vaultFilter: VaultFilter;
  setVaultFilter: (filter: VaultFilter) => void;
  collapsed: boolean;
  className?: string;
}) {
  const { canChangeVaults } = useVaultActions();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            aria-label={`Vault: ${name}`}
            title={collapsed ? name : undefined}
            className={cn(
              "h-10 min-w-0 gap-2.5 font-semibold text-[0.9375rem]",
              collapsed ? "w-10 px-0" : "justify-start pr-2.5 pl-1.5",
              className,
            )}
          >
            <CurrentVaultTile vault={current} iconClassName="size-4" />
            {!collapsed && (
              <>
                <span className="flex-1 truncate text-left">{name}</span>
                <ChevronsUpDownIcon className="text-muted-foreground" />
              </>
            )}
          </Button>
        }
      />
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Show</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={vaultFilter}
            onValueChange={(value) => setVaultFilter(value as VaultFilter)}
          >
            {/* A switch, not a setting: close once picked. */}
            <DropdownMenuRadioItem value="all" closeOnClick>
              <span className="grid size-5 place-items-center">
                <LayersIcon className="size-4" />
              </span>
              <span className="flex-1">All vaults</span>
              <VaultCount count={total} />
            </DropdownMenuRadioItem>
            {vaults.map((vault) => (
              <VaultOption
                key={vault.vaultId}
                vault={vault}
                count={counts.get(vault.vaultId) ?? 0}
              />
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!canChangeVaults} onClick={onNewVault}>
          <PlusIcon /> New vault…
        </DropdownMenuItem>
        <DropdownMenuItem render={<Link href={settingsPaths.vaults} />}>
          <Settings2Icon /> Manage vaults
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function VaultOption({ vault, count }: { vault: Vault; count: number }) {
  const access = vaultAccessLabel(vault);
  return (
    <DropdownMenuRadioItem value={vault.vaultId} closeOnClick>
      <VaultTile vault={vault} size="xs" />
      <span className="min-w-0 flex-1 truncate">{vault.name}</span>
      {access && <span className="text-muted-foreground text-xs">{access}</span>}
      <VaultCount count={count} />
    </DropdownMenuRadioItem>
  );
}

function VaultCount({ count }: { count: number }) {
  return <span className="text-muted-foreground text-xs tabular-nums">{count}</span>;
}
