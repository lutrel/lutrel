import { strengthWorkerService } from "@repo/crypto/services/strength-worker-service";
import type { DecryptedRecord } from "@repo/schema";
import { logError } from "@repo/util";
import { useEffect, useMemo, useState } from "react";
import { useRecordsContext } from "../providers/RecordsProvider";
import { useStore } from "../providers/StoreProvider";
import { findBreachedPasswords } from "../records/breach-check";
import {
  findDuplicateLogins,
  findInsecureWebsites,
  findMissingTwoFactor,
  findOldPasswords,
  findReusedPasswords,
  type InsecureWebsite,
  type MissingTwoFactor,
  type MonitorGroup,
  type OldPassword,
  passMonitorIssueCount,
  sortWeakPasswords,
  strengthInputs,
  type WeakPassword,
  weakPasswordOf,
} from "../records/pass-monitor";
import { monitoredPassword } from "../records/password-health";
import { passwordRatingsOf } from "../records/password-ratings";
import { useStoredBreachChecks } from "./use-breach-check";
import { useTwoFactorDirectory } from "./use-two-factor-directory";

export type PassMonitor = {
  /** Every record with a monitored password; `null` until the records are decrypted. */
  monitored: DecryptedRecord[] | null;
  /** `null` until the records are decrypted and every password is rated. */
  weak: WeakPassword[] | null;
  /** The strength estimator didn't load: `weak` stays `null`. */
  weakFailed: boolean;
  reused: MonitorGroup[] | null;
  duplicates: MonitorGroup[] | null;
  old: OldPassword[] | null;
  insecure: InsecureWebsite[] | null;
  /** `null` until the records are decrypted and the 2FA directory loaded. */
  missingTwoFactor: MissingTwoFactor[] | null;
  /** The 2FA directory didn't load: `missingTwoFactor` stays `null`. */
  twoFactorFailed: boolean;
};

const CHUNK_SIZE = 20;

const NO_CHEAP_FINDINGS = {
  monitored: null,
  reused: null,
  duplicates: null,
  old: null,
  insecure: null,
} as const;

const versionKey = (record: DecryptedRecord) =>
  `${record.recordId}|${record.version}|${record.clientUpdatedAt}`;

function useCheapFindings() {
  const { records: snapshot, ready } = useRecordsContext();

  const cheap = useMemo(
    () =>
      ready
        ? {
            monitored: snapshot.filter((record) => monitoredPassword(record)),
            reused: findReusedPasswords(snapshot),
            duplicates: findDuplicateLogins(snapshot),
            old: findOldPasswords(snapshot),
            insecure: findInsecureWebsites(snapshot),
          }
        : null,
    [snapshot, ready],
  );

  return { snapshot, ready, cheap };
}

/**
 * Weak, reused, duplicate and old passwords, insecure websites and logins missing 2FA
 * across every vault, from the decrypted records.
 */
export function usePassMonitor(): PassMonitor {
  const { snapshot, ready, cheap } = useCheapFindings();
  const { vault } = useStore();
  const [rated, setRated] = useState<WeakPassword[] | null>(null);
  const [weakFailed, setWeakFailed] = useState(false);
  const { directory, failed: twoFactorFailed } = useTwoFactorDirectory();

  useEffect(() => {
    if (!ready || !vault) {
      // The findings hold decrypted records: none may outlive a lock.
      setRated(null);
      return;
    }
    let cancelled = false;
    const ratings = passwordRatingsOf(vault);
    void (async () => {
      const found: WeakPassword[] = [];
      for (let start = 0; start < snapshot.length; start += CHUNK_SIZE) {
        const chunk = snapshot.slice(start, start + CHUNK_SIZE);
        await Promise.all(
          chunk.map(async (record) => {
            if (cancelled) return;
            const password = monitoredPassword(record);
            const key = versionKey(record);
            if (password && !ratings.has(key))
              ratings.set(key, await strengthWorkerService.rate(password, strengthInputs(record)));
          }),
        );
        if (cancelled) return;
        for (const record of chunk) {
          const finding = weakPasswordOf(record, () => ratings.get(versionKey(record)) ?? null);
          if (finding) found.push(finding);
        }
      }
      setWeakFailed(false);
      const current = new Set(snapshot.map(versionKey));
      for (const key of ratings.keys()) if (!current.has(key)) ratings.delete(key);
      if (!cancelled) setRated(sortWeakPasswords(found));
    })().catch((error: unknown) => {
      logError("Failed to load the password strength estimator", error);
      if (!cancelled) setWeakFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [snapshot, ready, vault]);

  // The last rating shows while the next one runs, so a sync doesn't blank the list; only
  // for records still present (record ids are UUIDs, so another profile's never match).
  const weak = useMemo(() => {
    if (!ready || !rated) return null;
    const ids = new Set(snapshot.map((record) => record.recordId));
    return rated.filter((finding) => ids.has(finding.record.recordId));
  }, [snapshot, ready, rated]);

  const missingTwoFactor = useMemo(
    () => (ready && directory ? findMissingTwoFactor(snapshot, directory) : null),
    [snapshot, ready, directory],
  );

  return useMemo(
    () => ({
      ...(cheap ?? NO_CHEAP_FINDINGS),
      weak,
      weakFailed,
      missingTwoFactor,
      twoFactorFailed,
    }),
    [cheap, weak, weakFailed, missingTwoFactor, twoFactorFailed],
  );
}

/**
 * The Pass Monitor's issue count (`passMonitorIssueCount`) without its heavy part:
 * weak passwords only as far as `usePassMonitor` rated them already, breaches only
 * from stored results (nothing is checked). `null` until the records, the 2FA
 * directory and the breach setting are known.
 */
export function usePassMonitorIssueCount(): number | null {
  const { snapshot, cheap } = useCheapFindings();
  const { vault } = useStore();
  const { directory, failed: twoFactorFailed } = useTwoFactorDirectory();
  const { current: breach } = useStoredBreachChecks();

  return useMemo(() => {
    if (!cheap || !vault || !breach || (!directory && !twoFactorFailed)) return null;
    const ratings = passwordRatingsOf(vault);
    const cachedRating = (record: DecryptedRecord) => () => ratings.get(versionKey(record)) ?? null;
    return passMonitorIssueCount({
      ...cheap,
      weak: snapshot.flatMap((record) => weakPasswordOf(record, cachedRating(record)) ?? []),
      missingTwoFactor: directory ? findMissingTwoFactor(snapshot, directory) : null,
      breached: breach.enabled ? findBreachedPasswords(cheap.monitored, breach.checks) : null,
    });
  }, [snapshot, cheap, vault, directory, twoFactorFailed, breach]);
}
