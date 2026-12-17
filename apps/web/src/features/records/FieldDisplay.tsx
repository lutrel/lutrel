import { type DetailFieldSpec, REVEAL_TIMEOUT_PREFERENCE, useChoicePreference } from "@repo/client";
import {
  DetailBadge,
  DetailCodeBlock,
  DetailField,
  DetailStatus,
} from "@repo/ui/complex-components/DetailField";
import { buttonVariants } from "@repo/ui/components/Button";
import { ExternalLink } from "@repo/ui/components/ExternalLink";
import { FieldBoxHiddenMarker } from "@repo/ui/components/FieldBox";
import { cn } from "@repo/ui/lib/utils";
import { websiteLink } from "@repo/util";
import { ExternalLinkIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { shortcutHint } from "@/lib/formatShortcut";
import TotpField from "./login/TotpField";
import { RECORD_SHORTCUTS } from "./use-record-actions";

type OnCopy = (value: string | undefined, label: string) => void;

type FieldDisplayProps = {
  spec: DetailFieldSpec;
  /** Omit to render the field without a copy action (a historical revision). */
  onCopy?: OnCopy;
  /** Show the copy shortcuts of the record on screen next to their fields. */
  showShortcuts?: boolean;
  /** Before the copy button (open a host); under it on a key block (download). */
  actions?: ReactNode;
  className?: string;
};

type DetailFieldProps = ComponentProps<typeof DetailField>;

/** What a field's kind adds to the plain field: masking, its copy shortcut, several lines. */
function kindProps(
  spec: DetailFieldSpec,
  showShortcuts: boolean,
  revealTimeoutMs: number,
): Partial<DetailFieldProps> {
  const shortcut = (key: keyof typeof RECORD_SHORTCUTS) =>
    showShortcuts ? shortcutHint(RECORD_SHORTCUTS[key]) : undefined;
  const hidden = { hidden: true, maskedValue: spec.maskedValue, revealTimeoutMs };
  switch (spec.kind) {
    case "username":
      return { shortcut: shortcut("copyUsername") };
    case "password":
      return { ...hidden, shortcut: shortcut("copyPassword") };
    case "secret":
      return hidden;
    case "note":
      return { multiline: true };
    default:
      return {};
  }
}

function LabelSuffix({ spec }: { spec: DetailFieldSpec }) {
  if (!spec.hiddenMark && !spec.badge) return null;
  return (
    <>
      {spec.hiddenMark && <FieldBoxHiddenMarker />}
      {spec.badge && <DetailBadge>{spec.badge}</DetailBadge>}
    </>
  );
}

function FieldActions({ spec, actions }: { spec: DetailFieldSpec; actions?: ReactNode }) {
  if (!spec.status && !actions) return null;
  return (
    <>
      {spec.status && <DetailStatus tone={spec.status.tone}>{spec.status.label}</DetailStatus>}
      {actions}
    </>
  );
}

function WebsiteList({ spec, className }: { spec: DetailFieldSpec; className?: string }) {
  return (
    <DetailField
      className={className}
      label={spec.label}
      value={
        <ul>
          {spec.values?.map((value, i) => (
            <li key={i}>{websiteLink(value).text}</li>
          ))}
        </ul>
      }
      multiline
    />
  );
}

/**
 * Renders one field spec. The specs themselves are shared with mobile
 * (`@repo/client`), so everything web-specific — components, icons, copy
 * behaviour — lives here.
 */
export default function FieldDisplay({
  spec,
  onCopy,
  showShortcuts = false,
  actions,
  className,
}: FieldDisplayProps) {
  const [revealSeconds] = useChoicePreference(REVEAL_TIMEOUT_PREFERENCE);
  const revealTimeoutMs = revealSeconds * 1_000;
  const copyValue = spec.copyValue ?? spec.value;
  const copy = onCopy && (() => onCopy(copyValue, spec.label));

  if (spec.block && spec.value) {
    return (
      <DetailCodeBlock
        label={spec.label}
        copyLabel={spec.label.toLowerCase()}
        onCopy={copy}
        concealable={spec.block === "blur"}
        revealTimeoutMs={revealTimeoutMs}
        actions={actions}
      >
        {spec.value}
      </DetailCodeBlock>
    );
  }
  if (spec.kind === "totp") return <TotpField onCopy={onCopy} totpData={spec.value ?? ""} />;
  if (spec.kind === "websites") return <WebsiteList spec={spec} className={className} />;

  return (
    <DetailField
      className={className}
      label={spec.label}
      labelSuffix={<LabelSuffix spec={spec} />}
      value={spec.value}
      hint={spec.hint}
      valueClassName={spec.mono ? "font-mono text-[0.9rem]" : undefined}
      onCopy={copy}
      actions={<FieldActions spec={spec} actions={actions} />}
      {...kindProps(spec, showShortcuts, revealTimeoutMs)}
    />
  );
}

export function OpenLink({ href, label }: { href: string; label: string }) {
  return (
    <ExternalLink
      href={href}
      aria-label={label}
      className={cn(
        buttonVariants({ variant: "ghost", size: "icon-sm" }),
        "text-muted-foreground no-underline",
      )}
    >
      <ExternalLinkIcon />
    </ExternalLink>
  );
}

export function WebsiteRow({ value, onCopy }: { value: string; onCopy?: OnCopy }) {
  const { text, href } = websiteLink(value);

  return (
    <DetailField
      value={text}
      copyLabel="website"
      onCopy={onCopy && (() => onCopy(value, "Website"))}
      actions={href && <OpenLink href={href} label={`Open ${text}`} />}
    />
  );
}
