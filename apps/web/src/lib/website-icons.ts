import { duckDuckGoIconUrl, WEBSITE_ICONS_HINT, type WebsiteIconUrl } from "@repo/ui-shared";
import { isDesktopShell } from "./desktop-shell";
import { ICON_HOST_PATTERN } from "./icon-proxy";

const ICON_HOST = new RegExp(`^${ICON_HOST_PATTERN}$`);

const PROXIED_HINT =
  "Fetches each site's icon from DuckDuckGo through this app's server, which then sees the host names of your saved logins.";

/**
 * The page is cross-origin isolated with COEP require-corp (`Caddyfile`) and DuckDuckGo sends no CORP
 * header, so icons come through our own origin. The desktop shell (`tauri://`) has no such route.
 */
export const websiteIconUrl: WebsiteIconUrl = (host) => {
  if (isDesktopShell()) return duckDuckGoIconUrl(host);
  return ICON_HOST.test(host) ? `/icons/${host}.ico` : null;
};

export function websiteIconsHint(): string {
  return isDesktopShell() ? WEBSITE_ICONS_HINT : PROXIED_HINT;
}
