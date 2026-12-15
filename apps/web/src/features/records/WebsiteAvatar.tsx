import { Avatar, AvatarFallback, AvatarImage } from "@repo/ui/components/Avatar";
import { hueTint } from "@repo/ui/lib/hue-tint";
import { cn } from "@repo/ui/lib/utils";
import { useWebsiteAvatar } from "@repo/ui-shared";
import { websiteIconUrl } from "@/lib/website-icons";
import { AVATAR_SIZES, type AvatarSize } from "./avatar-sizes";

type Website = { value: string };

type WebsiteAvatarProps = {
  title: string;
  websites: Website[] | undefined;
  className?: string;
  size?: AvatarSize;
};

const WEBSITE_SIZES = {
  default: { pad: "p-1.5", fallback: "-m-1.5 font-semibold" },
  md: { pad: "p-2", fallback: "-m-2 font-semibold text-lg" },
  ml: { pad: "p-2", fallback: "-m-2 font-bold font-display text-xl" },
  header: { pad: "p-2.5", fallback: "-m-2.5 font-bold font-display text-2xl" },
  lg: { pad: "p-2.5", fallback: "-m-2.5 font-bold font-display text-2xl" },
  xl: { pad: "p-3.5", fallback: "-m-3.5 font-bold font-display text-3xl" },
} as const satisfies Record<AvatarSize, { pad: string; fallback: string }>;

/** Site favicon on a white rounded tile, or a hue-tinted initial. */
export function WebsiteAvatar({
  title,
  websites,
  className,
  size = "default",
}: WebsiteAvatarProps) {
  const { hue, src, status } = useWebsiteAvatar({ title, websites, iconUrl: websiteIconUrl });
  const { box, after } = AVATAR_SIZES[size];
  const { pad, fallback } = WEBSITE_SIZES[size];

  return (
    <Avatar className={cn(box, "bg-white", pad, after, className)}>
      {status === "ok" && src && <AvatarImage src={src} className="rounded-sm" />}
      <AvatarFallback style={hueTint(hue)} className={cn(box, fallback)}>
        {title.charAt(0)}
      </AvatarFallback>
    </Avatar>
  );
}
