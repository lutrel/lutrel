import { type DecryptedRecord, isRecordType } from "@repo/schema";
import { websiteHost, websiteUrl } from "@repo/util";

/** The hosts of a login's websites (`websiteHost`); none for other record types. */
export function loginHosts(record: DecryptedRecord): string[] {
  if (!isRecordType(record, "login")) return [];
  return (record.websites ?? []).flatMap(({ value }) => websiteHost(value) ?? []);
}

/**
 * Whether a login saved for `loginHost` belongs on a page at `pageHost`: the same host or a
 * subdomain of it (`example.com` covers `login.example.com`, never the reverse).
 */
export function hostCoversPage(loginHost: string, pageHost: string): boolean {
  return pageHost === loginHost || pageHost.endsWith(`.${loginHost}`);
}

/**
 * Whether a fill of the login on the page at `pageUrl` needs no second look: a website whose host
 * covers the page's, and on an http page one saved as `http://` (a bare host counts as https).
 */
export function loginFitsPage(record: DecryptedRecord, pageUrl: string): boolean {
  if (!/^https?:\/\//i.test(pageUrl) || !isRecordType(record, "login")) return false;
  const pageHost = websiteHost(pageUrl);
  if (!pageHost) return false;
  const insecurePage = /^http:/i.test(pageUrl);
  return (record.websites ?? []).some(({ value }) => {
    const host = websiteHost(value);
    if (!host || !hostCoversPage(host, pageHost)) return false;
    return !insecurePage || /^\s*http:\/\//i.test(value);
  });
}

/**
 * Whether a website of the login has the exact origin (scheme, host, port) of the http(s) page at
 * `pageUrl`, a bare host counting as https: the inline menu fills only such a login on one click.
 */
export function loginMatchesOrigin(record: DecryptedRecord, pageUrl: string): boolean {
  if (!/^https?:\/\//i.test(pageUrl) || !isRecordType(record, "login")) return false;
  const pageOrigin = originOf(pageUrl);
  return (
    pageOrigin !== undefined &&
    (record.websites ?? []).some(({ value }) => {
      const url = websiteUrl(value);
      return url !== undefined && originOf(url) === pageOrigin;
    })
  );
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The logins with a website for the http(s) page at `pageUrl`; none for any other page. */
export function loginsForPage<T extends DecryptedRecord>(
  records: readonly T[],
  pageUrl: string,
): T[] {
  if (!/^https?:\/\//i.test(pageUrl)) return [];
  const pageHost = websiteHost(pageUrl);
  if (!pageHost) return [];
  return records.filter((record) =>
    loginHosts(record).some((host) => hostCoversPage(host, pageHost)),
  );
}
