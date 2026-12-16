/** A change worth a rebuild: not under node_modules, a build output or cache, and not a test. */
export function isSourceChange(file: string | null): boolean {
  if (file === null) return true;
  if (/(^|[\\/])(node_modules|dist|\.turbo|coverage)([\\/]|$)/.test(file)) return false;
  return !/\.test\.tsx?$/.test(file);
}

/**
 * Runs `run` once per burst of triggers: `delayMs` after the last one, never two at a time, and
 * once more after a run that a trigger arrived during. `run` must not throw.
 */
export function coalesce(run: () => Promise<void>, delayMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;

  async function drain(): Promise<void> {
    running = true;
    while (pending) {
      pending = false;
      await run();
    }
    running = false;
  }

  return () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = true;
      if (!running) void drain();
    }, delayMs);
  };
}
