/** The open profile's password wrap of the account key, as the host last saw it. */
export type SeenWrap = { profileId: string; wrap: string };

/**
 * A password change elsewhere reaches the extension as a new password wrap of the same profile
 * (taken in by the next login here); its biometric enrollment goes with it, as on web.
 */
export function passwordWrapChanged(seen: SeenWrap | null, now: SeenWrap | null): boolean {
  return (
    seen !== null && now !== null && seen.profileId === now.profileId && seen.wrap !== now.wrap
  );
}
