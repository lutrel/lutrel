import type { DecryptedRecord } from "@repo/schema";
import { counted } from "@repo/util";
import type { BreachedPassword } from "./breach-check";
import type {
  InsecureWebsite,
  MissingTwoFactor,
  MonitorGroup,
  OldPassword,
  WeakPassword,
} from "./pass-monitor";

export type SecurityScoreLevel = "good" | "fair" | "poor";

/** A check left out of the score: off, or it couldn't run (fully). */
export type SkippedCheck = "weak" | "breached" | "missingTwoFactor";

export type SecurityScore = {
  /** 0–100; `null` without anything to score. */
  score: number | null;
  level: SecurityScoreLevel | null;
  checked: number;
  atRisk: number;
  skipped: SkippedCheck[];
};

export type SecurityScoreInput = {
  /** Every record with a monitored password. */
  monitored: readonly DecryptedRecord[] | null;
  weak: WeakPassword[] | null;
  weakFailed: boolean;
  reused: MonitorGroup[] | null;
  old: OldPassword[] | null;
  insecure: InsecureWebsite[] | null;
  missingTwoFactor: MissingTwoFactor[] | null;
  twoFactorFailed: boolean;
  breach: {
    /** `null` while the setting loads. */
    enabled: boolean | null;
    /** `null` when off or nothing is known yet. */
    breached: BreachedPassword[] | null;
    checking: boolean;
    failed: boolean;
    offline: boolean;
  };
};

export const SCORE_PENALTY = {
  breached: 1,
  weak: 0.6,
  fair: 0.3,
  reused: 0.5,
  insecure: 0.3,
  old: 0.2,
  missingTwoFactor: 0.2,
} as const;

const GOOD_SCORE = 80;
const FAIR_SCORE = 50;

export function securityScoreLevel(score: number): SecurityScoreLevel {
  return score >= GOOD_SCORE ? "good" : score >= FAIR_SCORE ? "fair" : "poor";
}

/**
 * One score over the pass monitor's findings: each monitored password scores 1 minus
 * its penalties, the score is their mean. Duplicates aren't a risk and don't count;
 * a login without a password has nothing to score. A breached password keeps it below good.
 * `undefined` while a check that counts is still running.
 */
export function securityScore(input: SecurityScoreInput): SecurityScore | undefined {
  if (!isReady(input)) return undefined;
  const { breached } = input.breach;
  const penalties = recordPenalties(input);
  const skipped = skippedChecks(input);

  const checked = penalties.size;
  if (checked === 0) return { score: null, level: null, checked, atRisk: 0, skipped };

  let health = 0;
  let atRisk = 0;
  for (const penalty of penalties.values()) {
    // Capped, so a breached password is lost whatever else holds.
    health += 1 - Math.min(1, penalty);
    if (penalty > 0) atRisk++;
  }
  const score = Math.round((health / checked) * 100);
  const level = securityScoreLevel(score);
  return {
    score,
    level: level === "good" && breached?.length ? "fair" : level,
    checked,
    atRisk,
    skipped,
  };
}

type ReadyInput = SecurityScoreInput & {
  monitored: readonly DecryptedRecord[];
  reused: MonitorGroup[];
  old: OldPassword[];
  insecure: InsecureWebsite[];
};

/** Every check that counts has finished (or failed, for those that can be skipped). */
function isReady(input: SecurityScoreInput): input is ReadyInput {
  const { monitored, weak, reused, old, insecure, missingTwoFactor, breach } = input;
  if (!monitored || !reused || !old || !insecure) return false;
  if (!weak && !input.weakFailed) return false;
  if (!missingTwoFactor && !input.twoFactorFailed) return false;
  return !breachPending(breach);
}

/** Each monitored password's summed penalties, by record id. */
function recordPenalties(input: ReadyInput): Map<string, number> {
  const { weak, reused, old, insecure, missingTwoFactor, breach } = input;
  const found: [DecryptedRecord, number][] = [
    ...(weak ?? []).map(({ record, strength }): [DecryptedRecord, number] => [
      record,
      strength.level === "weak" ? SCORE_PENALTY.weak : SCORE_PENALTY.fair,
    ]),
    ...reused.flatMap((group) => withPenalty(group.records, SCORE_PENALTY.reused)),
    ...withPenalty(
      old.map(({ record }) => record),
      SCORE_PENALTY.old,
    ),
    ...withPenalty(
      insecure.map(({ record }) => record),
      SCORE_PENALTY.insecure,
    ),
    ...withPenalty(
      (missingTwoFactor ?? []).map(({ record }) => record),
      SCORE_PENALTY.missingTwoFactor,
    ),
    ...withPenalty(
      (breach.breached ?? []).map(({ record }) => record),
      SCORE_PENALTY.breached,
    ),
  ];
  const penalties = new Map<string, number>(input.monitored.map(({ recordId }) => [recordId, 0]));
  for (const [{ recordId }, penalty] of found) {
    const current = penalties.get(recordId);
    if (current !== undefined) penalties.set(recordId, current + penalty);
  }
  return penalties;
}

const withPenalty = (records: readonly DecryptedRecord[], penalty: number) =>
  records.map((record): [DecryptedRecord, number] => [record, penalty]);

function skippedChecks({ weak, missingTwoFactor, breach }: ReadyInput): SkippedCheck[] {
  const skipped: SkippedCheck[] = [];
  if (!weak) skipped.push("weak");
  if (!breach.breached || breach.failed) skipped.push("breached");
  if (!missingTwoFactor) skipped.push("missingTwoFactor");
  return skipped;
}

// A run publishes results in batches, and an enabled check without results is about to start:
// both would score breached passwords as clean.
function breachPending({
  enabled,
  breached,
  checking,
  failed,
  offline,
}: SecurityScoreInput["breach"]) {
  if (enabled === null) return true;
  return enabled && (checking || (!breached && !failed && !offline));
}

export const SECURITY_SCORE_LABEL: Record<SecurityScoreLevel, string> = {
  good: "Good",
  fair: "Fair",
  poor: "Poor",
};

export const SKIPPED_CHECK_LABEL: Record<SkippedCheck, string> = {
  weak: "weak passwords",
  breached: "breaches",
  missingTwoFactor: "missing 2FA",
};

const passwords = (n: number) => counted(n, "password", "passwords");

/** "2 of 24 passwords need attention." */
export function securityScoreSummary({ checked, atRisk }: SecurityScore): string {
  if (atRisk === 0) return `No issues found in ${passwords(checked)}.`;
  return `${atRisk} of ${passwords(checked)} ${atRisk === 1 ? "needs" : "need"} attention.`;
}
