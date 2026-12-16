import { RELEASE_ORIGINS } from "../shared/web-verify";

/** The web app's host as rpId, plus the host permissions to ask for. Null without a web app. */
export function relyingParty(): { rpId: string; origin: string; origins: string[] } | null {
  const origin = import.meta.env.VITE_WEB_ORIGIN;
  if (!origin) return null;
  return {
    rpId: new URL(origin).hostname,
    origin,
    origins: [origin, ...RELEASE_ORIGINS].map((o) => `${o}/*`),
  };
}
