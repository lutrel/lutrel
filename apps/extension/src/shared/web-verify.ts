/** Where the web app's releases live; the extension compares the served code with their checksums. */
export const RELEASE_REPO = "lutrel/lutrel";
export const SUMS_ASSET = "lutrel-web.SHA256SUMS";

/** Hosts the code check fetches from, redirect targets included. */
export const RELEASE_ORIGINS = [
  "https://api.github.com",
  "https://github.com",
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
];

/** The two files every other one of the web app is pinned to (docs/security/web-served-code-trust.md). */
const CHECKED_FILES = { "index.html": "/", "sw.js": "/sw.js" } as const;
const FETCH_TIMEOUT_MS = 15_000;
// The newest release may not be deployed yet, so the one before it counts too (as web-served-code.yml).
const CANDIDATES = 2;

/** Outcome of the code check; `unavailable` is not evidence of tampering. See docs/security/web-served-code-trust.md. */
export type WebCheck =
  | { status: "verified"; tag: string }
  | { status: "mismatch"; message: string }
  | { status: "unavailable"; message: string };

type Release = {
  tag_name?: unknown;
  draft?: unknown;
  assets?: { name?: unknown; browser_download_url?: unknown }[];
};

class Unavailable extends Error {}

async function get(fetchFn: typeof fetch, url: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      ...init,
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Unavailable(`${url}: ${String(error)}`);
  }
  return response;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `<hex digest>  <path>` lines, as the release's SHA256SUMS has them. */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match?.[1] && match[2]) sums.set(match[2], match[1]);
  }
  return sums;
}

async function candidates(fetchFn: typeof fetch): Promise<{ tag: string; url: string }[]> {
  const response = await get(
    fetchFn,
    `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=20`,
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (!response.ok) throw new Unavailable(`GitHub releases: HTTP ${response.status}`);
  const releases = (await response.json().catch(() => null)) as Release[] | null;
  if (!Array.isArray(releases)) throw new Unavailable("GitHub releases: unexpected answer");
  const found: { tag: string; url: string }[] = [];
  for (const release of releases) {
    const asset = release.assets?.find((a) => a.name === SUMS_ASSET);
    if (
      release.draft === true ||
      typeof release.tag_name !== "string" ||
      typeof asset?.browser_download_url !== "string"
    )
      continue;
    // Only a download from GitHub: the answer of an API is not a place to send the extension to.
    if (!asset.browser_download_url.startsWith("https://github.com/")) continue;
    found.push({ tag: release.tag_name, url: asset.browser_download_url });
  }
  if (found.length === 0) throw new Unavailable(`No release with ${SUMS_ASSET}`);
  return found.slice(0, CANDIDATES);
}

async function servedDigests(
  fetchFn: typeof fetch,
  webOrigin: string,
): Promise<Record<string, string> | { mismatch: string }> {
  const digests: Record<string, string> = {};
  for (const [file, path] of Object.entries(CHECKED_FILES)) {
    const response = await get(fetchFn, new URL(path, webOrigin).href);
    if (response.status >= 500) throw new Unavailable(`${file}: HTTP ${response.status}`);
    if (!response.ok) return { mismatch: `${file}: HTTP ${response.status}` };
    try {
      digests[file] = await sha256Hex(await response.arrayBuffer());
    } catch (error) {
      throw new Unavailable(`${file}: ${String(error)}`);
    }
  }
  return digests;
}

/**
 * Compares the web app's `index.html` and `sw.js`, as `webOrigin` serves them now, with the
 * published checksums of the newest releases. See docs/security/web-served-code-trust.md.
 */
export async function verifyWebApp(
  webOrigin: string,
  fetchFn: typeof fetch = fetch,
): Promise<WebCheck> {
  try {
    const served = await servedDigests(fetchFn, webOrigin);
    if ("mismatch" in served) return { status: "mismatch", message: served.mismatch };
    let unreachable: string | undefined;
    for (const { tag, url } of await candidates(fetchFn)) {
      try {
        const response = await get(fetchFn, url);
        if (!response.ok) throw new Unavailable(`${tag} ${SUMS_ASSET}: HTTP ${response.status}`);
        const sums = parseSums(await response.text());
        if (Object.keys(CHECKED_FILES).some((file) => !sums.has(file)))
          throw new Unavailable(`${tag} ${SUMS_ASSET} lacks index.html or sw.js`);
        if (Object.entries(served).every(([file, digest]) => sums.get(file) === digest))
          return { status: "verified", tag };
      } catch (error) {
        if (!(error instanceof Unavailable)) throw error;
        unreachable ??= error.message;
      }
    }
    return unreachable === undefined
      ? { status: "mismatch", message: "index.html or sw.js differ from the latest releases" }
      : { status: "unavailable", message: unreachable };
  } catch (error) {
    if (error instanceof Unavailable) return { status: "unavailable", message: error.message };
    return { status: "unavailable", message: String(error) };
  }
}
