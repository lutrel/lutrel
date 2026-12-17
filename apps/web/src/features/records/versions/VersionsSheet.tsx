import { ShortcutLayer } from "@repo/client";
import {
  ResponsiveSheet,
  SheetDrawerHeader,
  SheetIconAction,
} from "@repo/ui/complex-components/ResponsiveSheet";
import { Button } from "@repo/ui/components/Button";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { ChevronLeftIcon } from "lucide-react";
import { Link } from "wouter";
import { recordPaths } from "@/app/route-paths";
import { useRouteSheet } from "../use-route-sheet";
import VersionDetail, { VersionHeadings } from "./VersionDetail";
import VersionList from "./VersionList";

type VersionsRouteParams = { recordId: string; version?: string };

/** Back from a version to the list: a sheet action on phones, the header's leading button on desktop. */
function BackToList({ recordId }: { recordId: string }) {
  const isMobile = useIsMobile();
  const props = {
    "aria-label": "All versions",
    nativeButton: false,
    render: <Link href={recordPaths.recordVersions(recordId)} />,
  };
  return isMobile ? (
    <SheetIconAction {...props}>
      <ChevronLeftIcon />
    </SheetIconAction>
  ) : (
    <Button variant="outline" size="icon-lg" {...props}>
      <ChevronLeftIcon />
    </Button>
  );
}

/** A version number, or the list: a malformed segment (`/versions/abc`) falls back to it. */
function parseVersion(segment: string | undefined) {
  const parsed = Number(segment);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function sheetCopy(version: number | undefined) {
  return version === undefined
    ? { title: "Version history", description: undefined }
    : { title: `Version ${version}`, description: "Changes since the previous version" };
}

function versionsRoute(params: VersionsRouteParams | undefined) {
  if (!params) return { recordId: undefined, version: undefined, detail: undefined };
  const { recordId } = params;
  const version = parseVersion(params.version);
  return {
    recordId,
    version,
    detail: version === undefined ? undefined : { recordId, version },
  };
}

export default function VersionsSheet() {
  const isMobile = useIsMobile();

  const { open, params, setOpen, onOpenChangeComplete } = useRouteSheet<VersionsRouteParams>(
    recordPaths.versions,
    (p) => recordPaths.record(p.recordId),
  );

  const { recordId, version, detail } = versionsRoute(params);
  const { title, description } = sheetCopy(version);

  return (
    <ShortcutLayer active={open}>
      <ResponsiveSheet
        open={open}
        onOpenChange={setOpen}
        onOpenChangeComplete={onOpenChangeComplete}
        title={title}
        description={description}
        media={!isMobile && detail && <BackToList recordId={detail.recordId} />}
        sheetClassName="sm:max-w-3xl!"
        actions={
          isMobile ? (
            <PhoneHeader title={title} description={description} detail={detail} />
          ) : undefined
        }
      >
        {recordId && <VersionsBody recordId={recordId} version={version} />}
      </ResponsiveSheet>
    </ShortcutLayer>
  );
}

function PhoneHeader({
  title,
  description,
  detail,
}: {
  title: string;
  description: string | undefined;
  detail: { recordId: string; version: number } | undefined;
}) {
  return (
    <div className="flex flex-col gap-4">
      <SheetDrawerHeader title={title} description={description}>
        {detail && <BackToList recordId={detail.recordId} />}
      </SheetDrawerHeader>
      {detail && <VersionHeadings recordId={detail.recordId} version={detail.version} />}
    </div>
  );
}

function VersionsBody({ recordId, version }: { recordId: string; version: number | undefined }) {
  if (version === undefined) return <VersionList recordId={recordId} />;
  return <VersionDetail recordId={recordId} version={version} />;
}
