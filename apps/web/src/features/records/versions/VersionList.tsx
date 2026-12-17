import { describeVersionChanges, useRecordHistory, type VersionChange } from "@repo/client";
import { Badge } from "@repo/ui/components/Badge";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@repo/ui/components/Item";
import { Skeleton } from "@repo/ui/components/Skeleton";
import { cn } from "@repo/ui/lib/utils";
import { toLocalDateStr } from "@repo/util";
import { ChevronRightIcon, ClockCheckIcon, PencilIcon, SparklesIcon } from "lucide-react";
import { Link } from "wouter";
import { recordPaths } from "@/app/route-paths";

const CHANGE_BADGE: Record<VersionChange["status"], "warning" | "success" | "destructive"> = {
  edited: "warning",
  added: "success",
  removed: "destructive",
};

type Version = ReturnType<typeof useRecordHistory>["versions"][number];

const VERSION_KINDS = {
  current: { name: "Current version", Icon: ClockCheckIcon },
  created: { name: "Created", Icon: SparklesIcon },
  modified: { name: "Modified", Icon: PencilIcon },
} as const;

function versionKind(index: number, count: number): keyof typeof VERSION_KINDS {
  if (index === 0) return "current";
  return index === count - 1 ? "created" : "modified";
}

export default function VersionList({ recordId }: { recordId: string }) {
  const { versions, ready, error } = useRecordHistory(recordId);

  if (error) {
    return <p className="px-7 py-6 text-destructive text-sm">Could not load version history.</p>;
  }
  if (!ready) return <VersionListSkeleton />;

  return (
    <ItemGroup className="gap-3 px-5 py-6 sm:px-7">
      {versions.map((version, i) => (
        <VersionItem
          key={version.version}
          recordId={recordId}
          version={version}
          previous={versions[i + 1]}
          kind={versionKind(i, versions.length)}
        />
      ))}
    </ItemGroup>
  );
}

function VersionListSkeleton() {
  return (
    <ItemGroup className="gap-3 px-5 py-6 sm:px-7">
      {Array.from({ length: 4 }).map((_, i) => (
        <Item key={i} className="p-0">
          <ItemMedia className="self-stretch! flex flex-col justify-start">
            <Skeleton className="mt-1 size-9 rounded-full" />
            {i < 3 && <div className="-mb-3 w-0.5 flex-1 bg-border"></div>}
          </ItemMedia>
          <ItemContent>
            <Item variant="outline">
              <ItemContent className="gap-2">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-3 w-40" />
              </ItemContent>
            </Item>
          </ItemContent>
        </Item>
      ))}
    </ItemGroup>
  );
}

function VersionItem({
  recordId,
  version,
  previous,
  kind,
}: {
  recordId: string;
  version: Version;
  previous: Version | undefined;
  kind: keyof typeof VERSION_KINDS;
}) {
  const isCurrent = kind === "current";
  const isOldest = kind === "created";
  const { name, Icon } = VERSION_KINDS[kind];

  return (
    <Item className="p-0">
      <ItemMedia className="self-stretch! flex flex-col justify-start gap-2">
        <div
          className={cn(
            "mt-1 grid size-9 place-items-center rounded-full border",
            isCurrent
              ? "border-primary bg-primary text-primary-foreground"
              : "border-foreground/12 bg-white/70 text-muted-foreground dark:border-white/12 dark:bg-white/5",
          )}
        >
          <Icon className="size-4" />
        </div>
        {!isOldest && <div className="-mb-4 w-px flex-1 bg-foreground/12 dark:bg-white/12" />}
      </ItemMedia>
      <ItemContent>
        <Item
          variant={isCurrent ? "active" : "outline"}
          className="rounded-2xl px-4 py-3.5"
          // The first version has nothing earlier to diff against.
          render={
            isOldest ? undefined : <Link href={recordPaths.version(recordId, version.version)} />
          }
        >
          <ItemContent className="gap-1">
            <ItemTitle className="font-semibold text-[0.95rem]">
              {name}
              {isCurrent && (
                <Badge variant="secondary" className="h-5 text-[0.65rem] tracking-wider">
                  NOW
                </Badge>
              )}
            </ItemTitle>
            <ItemDescription>{toLocalDateStr(version.clientUpdatedAt)}</ItemDescription>
            <VersionChanges changes={describeVersionChanges(version, previous)} />
          </ItemContent>
          {!isOldest && (
            <ItemActions>
              <ChevronRightIcon className="size-4" />
            </ItemActions>
          )}
        </Item>
      </ItemContent>
    </Item>
  );
}

function VersionChanges({ changes }: { changes: VersionChange[] }) {
  if (changes.length === 0) return null;
  return (
    <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Changes">
      {changes.map((change) => (
        <li key={change.key}>
          <Badge variant={CHANGE_BADGE[change.status]}>{change.label}</Badge>
        </li>
      ))}
    </ul>
  );
}
