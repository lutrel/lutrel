import type { DesktopApi, StoredPairing } from "./desktop";

const DATABASE = "lutrel-desktop";
const STORE = "pairing";
const KEY = "pairing";

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const open = indexedDB.open(DATABASE, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE);
  const db = await done(open);
  try {
    return await done(run(db.transaction(STORE, mode).objectStore(STORE)));
  } finally {
    db.close();
  }
}

/**
 * The desktop pairing in IndexedDB of the extension's origin: unlike `storage.local`, content
 * scripts can't read it (they get the page's origin). See apps/extension/CLAUDE.md, Desktop app.
 */
export const pairingStore: DesktopApi["pairing"] = {
  get: () => withStore("readonly", (store) => store.get(KEY)),
  set: async (pairing: StoredPairing) => {
    await withStore("readwrite", (store) => store.put(pairing, KEY));
  },
  remove: async () => {
    await withStore("readwrite", (store) => store.delete(KEY));
  },
};
