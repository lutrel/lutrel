import { getPrimaryWebsite, useRecordVault, useSortedRecords } from "@repo/client";
import type { DecryptedRecord } from "@repo/schema";
import { Button } from "@repo/ui/components/Button";
import Link from "@repo/ui/components/Link";
import { useFlatGround } from "@repo/ui/hooks/use-flat-ground";
import { useScrollCollapse } from "@repo/ui/hooks/use-scroll-collapse";
import { holdKeyboard } from "@repo/ui/lib/keyboard-handoff";
import { cn } from "@repo/ui/lib/utils";
import { ChevronLeftIcon, CopyIcon, ExternalLinkIcon, PencilLineIcon } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { Redirect, useParams } from "wouter";
import { usePageBack } from "@/app/page-transitions";
import { recordPaths } from "@/app/route-paths";
import { FavoriteButton, MoreDropdown } from "./RecordActions";
import { RecordAvatar } from "./RecordAvatar";
import { RecordDetail } from "./RecordDetail";
import { RecordFallback } from "./RecordFallback";
import { RecordSubtitle } from "./RecordSubtitle";
import { useCopyField } from "./record-utils";
import { openedFromSearch } from "./search-history";
import { useRecordActions, useRecordShortcuts } from "./use-record-actions";

type MobileRecordScreenProps = {
  record: DecryptedRecord;
  onBack: () => void;
  onDelete: () => void;
};

/** The collapsed title ends before the bar's actions (px-4 + their width + gap-2). */
function useTitleEnd(
  titleRef: RefObject<HTMLHeadingElement | null>,
  actionsRef: RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    const title = titleRef.current;
    const actions = actionsRef.current;
    if (!title || !actions) return;
    const observer = new ResizeObserver(() => {
      title.style.setProperty("--title-end", `calc(1.5rem + ${actions.offsetWidth}px)`);
    });
    observer.observe(actions);
    return () => {
      observer.disconnect();
      title.style.removeProperty("--title-end");
    };
  }, [titleRef, actionsRef]);
}

const dockPassword = (record: DecryptedRecord) =>
  record.type === "login" || record.type === "wifi" ? record.password : undefined;

/**
 * A record as a pushed page (`PageTransitions` slides it in): floating
 * back/edit/more over the content, the fields full-bleed, and the action you
 * open a login for — copying its password — in a bottom dock. The large title
 * scrolls up into the bar between back and edit, shrinking as it goes; avatar
 * and website scroll away.
 */
function MobileRecordScreen({ record, onBack, onDelete }: MobileRecordScreenProps) {
  const password = dockPassword(record);
  const primaryWebsite = getPrimaryWebsite(record);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  useScrollCollapse(titleRef);
  useFlatGround();
  useTitleEnd(titleRef, actionsRef);

  return (
    <main className="relative isolate flex min-h-dvh flex-col">
      <RecordPageBar record={record} onBack={onBack} onDelete={onDelete} actionsRef={actionsRef} />

      {/* Sticky as a direct child of the page, so it can pin inside the bar at
          --record-title-top, collapsing from its hero spot next to the avatar. */}
      <h1
        ref={titleRef}
        className={cn(
          "scroll-collapse pointer-events-none sticky top-(--record-title-top) z-page-title h-9 truncate font-display font-extrabold leading-9 tracking-tight",
          "ms-[calc(5.625rem-1.125rem*var(--scroll-collapse))] me-[calc(1.25rem+(var(--title-end,1rem)-1.25rem)*var(--scroll-collapse))] text-[calc(1.75rem-0.6875rem*var(--scroll-collapse))]",
          primaryWebsite
            ? "mt-4 [--scroll-collapse-range:4.375rem]"
            : "mt-6.5 [--scroll-collapse-range:5rem]",
        )}
      >
        {record.title}
      </h1>

      {/* Laid out under the title: the spacer takes the title's place. */}
      <div className={cn("relative -mt-9 flex items-start gap-3.5 px-5 pb-2")}>
        <RecordAvatar record={record} size="lg" className="mt-1" />
        <div className="flex min-w-0 flex-col pt-9">
          {primaryWebsite && (
            <a
              href={primaryWebsite.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-fit items-center gap-1.5 text-muted-foreground text-sm"
            >
              {primaryWebsite.host}
              <ExternalLinkIcon className="size-3.5" aria-hidden />
            </a>
          )}
          <RecordSubtitle record={record} />
        </div>
      </div>

      <div className="relative flex-1 px-4 pt-5 pb-[max(env(safe-area-inset-bottom),1rem)]">
        <RecordDetail record={record} />
      </div>

      {(password || primaryWebsite) && <RecordDock password={password} website={primaryWebsite} />}
    </main>
  );
}

function RecordPageBar({
  record,
  onBack,
  onDelete,
  actionsRef,
}: MobileRecordScreenProps & { actionsRef: RefObject<HTMLDivElement | null> }) {
  const { writable } = useRecordVault(record);
  return (
    <header className="sticky-bar sticky-bar-edge z-page-bar flex items-center gap-2 px-4 pt-(--page-bar-pad) pb-3">
      <Button variant="floating" size="icon-xl" onClick={onBack} aria-label="Back">
        <ChevronLeftIcon className="size-5" />
      </Button>
      <span className="flex-1" />
      <div ref={actionsRef} className="flex items-center gap-2">
        <FavoriteButton record={record} variant="floating" />
        {writable && (
          <Link variant="floating" size="lg" href={recordPaths.editRecord(record.recordId)}>
            <PencilLineIcon />
            Edit
          </Link>
        )}
        <MoreDropdown record={record} onDelete={onDelete} variant="floating" />
      </div>
    </header>
  );
}

function RecordDock({
  password,
  website,
}: {
  password: string | undefined;
  website: ReturnType<typeof getPrimaryWebsite>;
}) {
  const copyField = useCopyField();
  return (
    // Sticky, not fixed: see `MobileVault` on `DrawerProvider`'s containment.
    <div className="sticky bottom-(--dock-inset) z-dock mx-4 mb-(--dock-inset) flex items-center gap-2.5">
      {password && (
        <Button
          size="lg"
          className="h-(--dock-height) flex-1 rounded-full bg-primary text-base"
          onClick={() => copyField(password, "Password")}
        >
          <CopyIcon className="size-5" />
          Copy password
        </Button>
      )}
      {website && (
        <Button
          variant="floating"
          size="fab"
          className={password ? undefined : "w-auto flex-1 gap-2 text-base"}
          nativeButton={false}
          render={
            <a
              href={website.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open website"
            />
          }
        >
          <ExternalLinkIcon className="size-5" />
          {!password && "Open website"}
        </Button>
      )}
    </div>
  );
}

export default function MobileRecordPage() {
  const { recordId } = useParams();
  if (!recordId) return <Redirect to={recordPaths.index} replace />;

  return <MobileRecordLoader key={recordId} recordId={recordId} />;
}

function MobileRecordLoader({ recordId }: { recordId: string }) {
  useRecordShortcuts({ recordId });
  const { record, ready, deleteRecord } = useRecordActions({ recordId });
  const goBack = usePageBack(recordPaths.index);
  // Opened from the search (`MobileSearch`), which takes the keyboard back on return.
  const back = () => {
    if (openedFromSearch()) holdKeyboard();
    goBack();
  };
  const { noteOpened } = useSortedRecords();
  const found = record !== undefined;

  // Desktop's RecordList notes the open record; on phones it isn't mounted here.
  useEffect(() => {
    if (found) noteOpened(recordId);
  }, [found, recordId, noteOpened]);

  if (!ready) return <RecordFallback />;
  if (!record) return <Redirect to={recordPaths.index} replace />;

  return (
    <MobileRecordScreen record={record} onBack={back} onDelete={() => deleteRecord(recordId)} />
  );
}
