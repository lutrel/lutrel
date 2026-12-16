import { hashString, websiteHost } from "@repo/util";
import { createContext, useContext, useEffect, useState } from "react";
import { loadImage } from "../utils/load-image";

type Website = { value: string };

type Status = "loading" | "ok" | "fail";

/** Where a favicon comes from for a host, or `null` to show the initial. */
export type WebsiteIconUrl = (host: string) => string | null;

export const WEBSITE_ICONS_HINT =
  "Fetches each site's icon from DuckDuckGo, which then learns the host names of your saved logins.";

/** Off unless the user opted in: every favicon lookup sends the login's host to DuckDuckGo. */
export const WebsiteIconsContext = createContext(false);

/** Straight from DuckDuckGo: apps without a cross-origin-isolated page (native, desktop shell). */
export const duckDuckGoIconUrl: WebsiteIconUrl = (host) =>
  `https://icons.duckduckgo.com/ip3/${host}.ico`;

function faviconUrl(websites: Website[] | undefined, iconUrl: WebsiteIconUrl): string | null {
  const host = websites?.map(({ value }) => websiteHost(value)).find(Boolean);
  return host ? iconUrl(host) : null;
}

export function useWebsiteAvatar({
  title,
  websites,
  iconUrl,
}: {
  title: string;
  websites: Website[] | undefined;
  iconUrl: WebsiteIconUrl;
}) {
  const enabled = useContext(WebsiteIconsContext);
  const src = enabled ? faviconUrl(websites, iconUrl) : null;
  const [status, setStatus] = useState<Status>(src ? "loading" : "fail");

  useEffect(() => {
    if (!src) {
      setStatus("fail");
      return;
    }
    setStatus("loading");
    loadImage(src)
      .then(setStatus)
      .catch(() => setStatus("fail"));
  }, [src]);

  const hue = hashString(title) % 360;

  return {
    hue,
    status,
    src,
  };
}
