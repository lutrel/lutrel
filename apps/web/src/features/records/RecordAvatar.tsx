import { getRecordWebsites, RECORD_TYPE_HUES, type VaultInfo } from "@repo/client";
import type { RecordData, RecordType } from "@repo/schema";
import { hueTint } from "@repo/ui/lib/hue-tint";
import { cn } from "@repo/ui/lib/utils";
import {
  BracesIcon,
  CreditCardIcon,
  FingerprintIcon,
  IdCardIcon,
  KeyRoundIcon,
  type LucideIcon,
  NotebookTextIcon,
  SquareTerminalIcon,
  WifiIcon,
} from "lucide-react";
import { VaultMark } from "@/features/vaults";
import { AVATAR_SIZES, type AvatarSize } from "./avatar-sizes";
import { WebsiteAvatar } from "./WebsiteAvatar";

export const RECORD_TYPE_ICONS: Record<RecordType, LucideIcon> = {
  login: KeyRoundIcon,
  card: CreditCardIcon,
  identity: IdCardIcon,
  note: NotebookTextIcon,
  ssh_key: SquareTerminalIcon,
  api_key: BracesIcon,
  wifi: WifiIcon,
  passkey: FingerprintIcon,
};

const ICON_SIZES = {
  default: "size-[1.125rem]",
  md: "size-5",
  ml: "size-6",
  header: "size-[1.625rem]",
  lg: "size-7",
  xl: "size-8",
} as const satisfies Record<AvatarSize, string>;

type RecordTypeTileProps = {
  type: RecordType;
  size?: AvatarSize;
  className?: string;
};

/** The type's icon on a tile tinted with its hue (the avatar's fallback colours). */
export function RecordTypeTile({ type, size = "default", className }: RecordTypeTileProps) {
  const Icon = RECORD_TYPE_ICONS[type];

  return (
    <span
      style={hueTint(RECORD_TYPE_HUES[type])}
      className={cn("grid shrink-0 place-items-center", AVATAR_SIZES[size].box, className)}
      aria-hidden
    >
      <Icon className={ICON_SIZES[size]} />
    </span>
  );
}

type RecordAvatarProps = {
  record: RecordData;
  className?: string;
  size?: AvatarSize;
  /** Marked in the bottom-right corner (a list mixing several vaults). */
  vault?: VaultInfo;
};

/** A login's site icon (or initial); every other type shows its type icon. */
export function RecordAvatar({ record, className, size = "default", vault }: RecordAvatarProps) {
  const avatar =
    record.type === "login" ? (
      <WebsiteAvatar
        title={record.title}
        websites={getRecordWebsites(record)}
        size={size}
        className={className}
      />
    ) : (
      <RecordTypeTile type={record.type} size={size} className={className} />
    );
  if (!vault) return avatar;
  return (
    <span className="relative flex shrink-0">
      {avatar}
      <VaultMark vault={vault} className="absolute -right-1 -bottom-1" />
    </span>
  );
}
