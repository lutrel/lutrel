import type { DecryptedRecord, EncryptedRecordSchema } from "@repo/schema";
import type { LocalRecordVersion, Vault } from "@repo/store";
import { logError } from "@repo/util";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { forgetPasswordRatings } from "../records/password-ratings";
import { decryptRecordRow } from "../util/decrypt-record";
import { timed } from "../util/perf";
import { useRevision } from "../util/use-revision";
import { decryptVaults, sameVaultInfos, type VaultInfo } from "../vaults/vault-info";
import { SessionContext } from "./SessionProvider";
import { useStore } from "./StoreProvider";

export type RecordsContextValue = {
  /** Keeps its identity until a record is added, changed or dropped: a sync that brought nothing
   * new reruns no memo, filter or effect keyed on it. */
  records: DecryptedRecord[];
  getRecord: (id: string) => DecryptedRecord | undefined;
  ready: boolean;
  refreshRecord: (id: string) => Promise<void>;
  /** Re-read every local record, e.g. after an import wrote many at once. */
  reload: () => Promise<void>;
  /** Bumps whenever the local records were re-read (a local write or a sync). */
  revision: number;
  /** The vaults whose keys are loaded, decrypted (`decryptVaults`): re-read with the records. */
  vaults: VaultInfo[];
};

const RecordsContext = createContext<RecordsContextValue | null>(null);

export function useRecordsContext() {
  const ctx = useContext(RecordsContext);
  if (!ctx) throw new Error("useRecordsContext must be used within RecordsProvider");
  return ctx;
}

// The version too: a sync can renumber a pending local version without touching its ciphertext.
// The nonce stands in for the ciphertext: every encryption draws a fresh one, and keeping
// the whole ciphertext here would hold a second copy of every record in memory.
function buildFingerprint(record: EncryptedRecordSchema): string {
  return `${record.vaultId}|${record.version}|${record.encryptionNonce}`;
}

const NO_RECORDS: DecryptedRecord[] = [];

/** The decrypted records, each with the fingerprint of the row it was decrypted from. */
class DecryptedRecordCache {
  readonly #records = new Map<string, DecryptedRecord>();
  readonly #fingerprints = new Map<string, string>();

  /** The rows that are new or changed since their decryption, and the ids of every live row. */
  stale(rows: readonly LocalRecordVersion[]): {
    toDecrypt: LocalRecordVersion[];
    live: Set<string>;
  } {
    const live = new Set<string>();
    const toDecrypt: LocalRecordVersion[] = [];
    for (const row of rows) {
      if (row.deleted_at) continue;
      live.add(row.recordId);
      if (this.#fingerprints.get(row.recordId) !== buildFingerprint(row)) toDecrypt.push(row);
    }
    return { toDecrypt, live };
  }

  set(row: EncryptedRecordSchema, record: DecryptedRecord) {
    this.#records.set(record.recordId, record);
    this.#fingerprints.set(row.recordId, buildFingerprint(row));
  }

  delete(id: string) {
    this.#records.delete(id);
    this.#fingerprints.delete(id);
  }

  /** Drops every record not in `live`; whether any went. */
  keepOnly(live: ReadonlySet<string>): boolean {
    const gone = [...this.#records.keys()].filter((id) => !live.has(id));
    for (const id of gone) this.delete(id);
    return gone.length > 0;
  }

  values(): DecryptedRecord[] {
    return Array.from(this.#records.values());
  }
}

/**
 * Decrypts `rows` into `cache`. One that fails (wrong key, tampered) is left out and retried on
 * the next run, instead of hiding every other record. Resolves whether a record changed, `null`
 * when `stillCurrent` turned false meanwhile.
 */
async function decryptInto(
  cache: DecryptedRecordCache,
  rows: LocalRecordVersion[],
  stillCurrent: () => boolean,
): Promise<boolean | null> {
  if (rows.length === 0) return false;
  const results = await timed(`decrypt ${rows.length} records`, () =>
    Promise.allSettled(rows.map((row) => decryptRecordRow(row))),
  );
  if (!stillCurrent()) return null;

  let failed = 0;
  results.forEach((result, i) => {
    if (result.status === "rejected") failed++;
    else cache.set(rows[i]!, result.value);
  });
  if (failed > 0) logError(`${failed} record(s) could not be decrypted and are hidden`);
  return failed < rows.length;
}

/** The decrypted records of `vault` while it is unlocked, re-read by `decryptAll`. */
function useDecryptedRecords(vault: Vault | null, vaultUnlocked: boolean) {
  const cacheRef = useRef(new DecryptedRecordCache());
  const runningRef = useRef<Promise<void> | null>(null);
  // Bumped when the decrypted records are dropped: a run queued before must not write them back.
  const generationRef = useRef(0);
  const unlockedRef = useRef(vaultUnlocked);

  const { revision, bump: bumpRevision } = useRevision();
  const [records, setRecords] = useState<DecryptedRecord[]>(NO_RECORDS);
  const [ready, setReady] = useState(false);
  const [vaults, setVaults] = useState<VaultInfo[]>([]);

  const runDecryptAll = useCallback(
    async (generation: number) => {
      const current = () => generation === generationRef.current;
      if (!vault || !unlockedRef.current || !current()) return;
      // The vault list with the records: a sync that changed one may change the other.
      const [vaultRows, encrypted] = await Promise.all([vault.getVaults(), vault.getAllLatest()]);
      if (!current()) return;
      // The same list keeps its identity: every `useVaults` consumer would re-render on each sync.
      const nextVaults = decryptVaults(vaultRows);
      setVaults((known) => (sameVaultInfos(known, nextVaults) ? known : nextVaults));

      const cache = cacheRef.current;
      const { toDecrypt, live } = cache.stale(encrypted);
      const decrypted = await decryptInto(cache, toDecrypt, current);
      if (decrypted === null) return;
      const dropped = cache.keepOnly(live);
      if (decrypted || dropped) setRecords(cache.values());
      bumpRevision();
      setReady(true);
    },
    [vault, bumpRevision],
  );

  // Serialize runs: the initial-unlock and on-sync effects can both fire before
  // either writes fingerprints, which would race into decrypting everything
  // twice. Chaining lets the second run see the first run's fingerprints and
  // no-op, so the fingerprint dedup actually applies. Run regardless of whether
  // the previous run resolved or rejected, so one failure doesn't stall the chain.
  const decryptAll = useCallback(() => {
    const generation = generationRef.current;
    const runOnce = () => runDecryptAll(generation);
    const prev = runningRef.current ?? Promise.resolve();
    const run = prev.then(runOnce, runOnce);
    runningRef.current = run;
    void run.finally(() => {
      if (runningRef.current === run) runningRef.current = null;
    });
    return run;
  }, [runDecryptAll]);

  // A lock or another profile: nothing decrypted before may stay in memory or show.
  useEffect(() => {
    generationRef.current++;
    unlockedRef.current = vaultUnlocked;
    cacheRef.current = new DecryptedRecordCache();
    setRecords(NO_RECORDS);
    setVaults([]);
    setReady(false);
    bumpRevision();
    if (vaultUnlocked) void decryptAll();
    return () => {
      if (vault) forgetPasswordRatings(vault);
    };
  }, [vaultUnlocked, vault, decryptAll, bumpRevision]);

  const refreshRecord = useCallback(
    async (id: string) => {
      if (!vault || !unlockedRef.current) return;
      const generation = generationRef.current;
      const encrypted = await vault.getByRecordId(id);
      if (generation !== generationRef.current) return;
      const decrypted =
        encrypted && !encrypted.deleted_at ? await decryptRecordRow(encrypted) : undefined;
      if (generation !== generationRef.current) return;

      if (encrypted && decrypted) cacheRef.current.set(encrypted, decrypted);
      else cacheRef.current.delete(id);
      setRecords(cacheRef.current.values());
      bumpRevision();
    },
    [vault, bumpRevision],
  );

  return { records, ready, vaults, revision, decryptAll, refreshRecord };
}

type DecryptedRecordsProviderProps = {
  children: ReactNode;
};

export function RecordsProvider({ children }: DecryptedRecordsProviderProps) {
  const { vaultUnlocked } = useContext(SessionContext);
  const { vault, syncManager } = useStore();
  const { records, ready, vaults, revision, decryptAll, refreshRecord } = useDecryptedRecords(
    vault,
    vaultUnlocked,
  );

  useEffect(() => {
    if (!vaultUnlocked || !syncManager) return;
    return syncManager.onSync(() => void decryptAll());
  }, [vaultUnlocked, syncManager, decryptAll]);

  // Flows that switch profiles (create, restore, demo) call it after awaiting: it must reach the vault open now.
  const latestDecryptAll = useRef(decryptAll);
  useEffect(() => {
    latestDecryptAll.current = decryptAll;
  }, [decryptAll]);
  const reload = useCallback(() => latestDecryptAll.current(), []);
  // Gated in render too: the render where the lock lands comes before the effect that drops the cache.
  const recordsById = useMemo(
    () => new Map(records.map((record) => [record.recordId, record])),
    [records],
  );
  const getRecord = useCallback(
    (id: string) => (vaultUnlocked ? recordsById.get(id) : undefined),
    [recordsById, vaultUnlocked],
  );

  const value = useMemo<RecordsContextValue>(
    () => ({
      records: vaultUnlocked ? records : NO_RECORDS,
      getRecord,
      ready: ready && vaultUnlocked,
      refreshRecord,
      reload,
      revision,
      vaults,
    }),
    [vaultUnlocked, records, getRecord, ready, refreshRecord, reload, revision, vaults],
  );

  return <RecordsContext value={value}>{children}</RecordsContext>;
}
