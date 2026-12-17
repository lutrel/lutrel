import { useShortcut, useSortedRecords } from "@repo/client";
import { Button } from "@repo/ui/components/Button";
import { Kbd } from "@repo/ui/components/Kbd";
import { SidebarDivider } from "@repo/ui/components/SidebarItem";
import { TooltipProvider } from "@repo/ui/components/Tooltip";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { cn } from "@repo/ui/lib/utils";
import { LockIcon } from "lucide-react";
import { type Dispatch, type ReactNode, type SetStateAction, useId, useState } from "react";
import { useLocation } from "wouter";
import { recordPaths } from "@/app/route-paths";
import { AppShell, ShellPanel } from "@/components/AppShell";
import ShortcutsHelpDialog from "@/components/ShortcutsHelpDialog";
import { VerifyEmailPrompt } from "@/components/VerifyEmailDialog";
import { useLockVault } from "@/hooks/use-lock-vault";
import { useOneShotParam } from "@/hooks/use-one-shot-param";
import { modKey } from "@/lib/formatShortcut";
import { SHORTCUTS } from "@/lib/shortcuts";
import BackupReminder from "./BackupReminder";
import { CategorySidebar, SidebarTagsRow } from "./CategorySidebar";
import { createSheetSearch } from "./CreateRecordSheet";
import { NoSearchResults } from "./NoSearchResults";
import RecordList from "./RecordList";
import { SidebarFooter } from "./SidebarFooter";
import { SidebarHeader, SidebarToggle } from "./SidebarHeader";
import { useSidebarCollapsed } from "./use-sidebar-collapsed";

type RecordLayoutProps = {
  children: ReactNode;
};

function LockButton({ collapsed, onLock }: { collapsed: boolean; onLock: () => void }) {
  if (collapsed)
    return (
      <Button
        variant="outline"
        size="icon-lg"
        onClick={onLock}
        aria-label="Lock vault"
        title="Lock vault"
      >
        <LockIcon />
      </Button>
    );

  return (
    <Button
      variant="outline"
      size="lg"
      onClick={onLock}
      className="h-10 px-3 font-semibold text-sm"
    >
      <LockIcon />
      <span className="flex-1 text-left">Lock vault</span>
      <Kbd aria-hidden>{modKey}L</Kbd>
    </Button>
  );
}

function MainContent({ children, className }: { children: ReactNode; className?: string }) {
  const { searching, sortedRecords } = useSortedRecords();
  const noResults = searching && sortedRecords.length === 0;

  return (
    <ShellPanel surface="ground" className={cn("hidden sm:block", className)}>
      {noResults ? <NoSearchResults /> : children}
    </ShellPanel>
  );
}

function useLayoutShortcuts(setHelpOpen: Dispatch<SetStateAction<boolean>>) {
  const [, navigate] = useLocation();
  useShortcut(SHORTCUTS.createRecord.key, () => navigate(createSheetSearch()), {
    description: SHORTCUTS.createRecord.description,
  });
  useShortcut(SHORTCUTS.showShortcuts.key, () => setHelpOpen((o) => !o), {
    description: SHORTCUTS.showShortcuts.description,
    allowInInput: false,
  });
}

type SidebarCollapse = ReturnType<typeof useSidebarCollapsed>;

/** Collapsed, the expand toggle moves from the header to the foot, above Lock. */
function Sidebar({
  id,
  collapsed,
  onCollapsedChange,
  toggleRef,
  onLock,
}: {
  id: string;
  collapsed: boolean;
  onCollapsedChange: SidebarCollapse[1];
  toggleRef: SidebarCollapse[2];
  onLock: () => void;
}) {
  return (
    <ShellPanel
      id={id}
      surface="ground"
      className="row-start-2"
      viewportClassName={cn("flex flex-col gap-3 p-0.5", !collapsed && "pr-1.5")}
    >
      <TooltipProvider>
        <SidebarHeader
          collapsed={collapsed}
          onCollapsedChange={onCollapsedChange}
          controlsId={id}
          toggleRef={toggleRef}
        />
        <CategorySidebar collapsed={collapsed} />
        <SidebarTagsRow collapsed={collapsed} />
        <div className={cn("mt-auto flex flex-col gap-2", collapsed && "items-center")}>
          <SidebarFooter collapsed={collapsed} />
          {collapsed && (
            <>
              {onCollapsedChange && (
                <SidebarToggle
                  ref={toggleRef}
                  collapsed
                  onCollapsedChange={onCollapsedChange}
                  controlsId={id}
                />
              )}
              <SidebarDivider collapsed />
            </>
          )}
          <LockButton collapsed={collapsed} onLock={onLock} />
        </div>
      </TooltipProvider>
    </ShellPanel>
  );
}

export default function RecordLayout({ children }: RecordLayoutProps) {
  // Settings → Keyboard shortcuts asks for the list.
  const helpRequested = useOneShotParam(recordPaths.shortcutsParam);
  const [helpOpen, setHelpOpen] = useState(helpRequested);
  const isMobile = useIsMobile();
  const lockVault = useLockVault();

  const [sidebarCollapsed, setSidebarCollapsed, toggleRef] = useSidebarCollapsed();
  const sidebarId = useId();

  useLayoutShortcuts(setHelpOpen);

  // The siblings keep their place across the 640px breakpoint, so they don't remount.
  return (
    <>
      {/* Phones: every route is its own page (`MobileVault`, `MobileRecordPage`). */}
      {isMobile ? (
        children
      ) : (
        <AppShell
          mainClassName={cn(
            "gap-y-0! pl-3 sm:grid-rows-[0.75rem_minmax(0,1fr)_0.75rem]",
            "transition-[grid-template-columns] duration-200 ease-out motion-reduce:transition-none",
            sidebarCollapsed
              ? "sm:grid-cols-[4rem_19rem_minmax(0,1fr)] xl:grid-cols-[4rem_24rem_minmax(0,1fr)]"
              : "sm:grid-cols-[15rem_20rem_minmax(0,1fr)] xl:grid-cols-[15rem_24rem_minmax(0,1fr)]",
          )}
        >
          <Sidebar
            id={sidebarId}
            collapsed={sidebarCollapsed}
            onCollapsedChange={setSidebarCollapsed}
            toggleRef={toggleRef}
            onLock={lockVault}
          />
          <ShellPanel className="row-start-2" viewportClassName="scroll-pt-[10.25rem] scroll-pb-3">
            <RecordList />
          </ShellPanel>
          <MainContent className="row-span-3">{children}</MainContent>
        </AppShell>
      )}
      {!isMobile && <ShortcutsHelpDialog open={helpOpen} onOpenChange={setHelpOpen} />}
      <BackupReminder />
      <VerifyEmailPrompt />
    </>
  );
}
