const pending = new Set<Promise<unknown>>();

/**
 * For work an answer must not wait for: keeps it findable. `work` handles its own failure,
 * a rejection ends here unreported.
 */
export function inBackground(work: Promise<unknown>): void {
  pending.add(work);
  const done = () => pending.delete(work);
  void work.then(done, done);
}

/** Resolves once no background work is left (tests, before the next one wipes the tables). */
export async function backgroundSettled(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled(pending);
}
