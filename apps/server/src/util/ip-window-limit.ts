const MAX_TRACKED = 10_000;

/** Fixed window per key, in memory only: the keys are IPs and are never stored or logged. */
export function createWindowLimit(max: number, windowMs: number) {
  const windows = new Map<string, { count: number; resetAt: number }>();

  return (key: string, now = Date.now()): boolean => {
    let window = windows.get(key);
    if (!window || window.resetAt <= now) {
      if (windows.size >= MAX_TRACKED) {
        for (const [other, { resetAt }] of windows) if (resetAt <= now) windows.delete(other);
        if (windows.size >= MAX_TRACKED) return false;
      }
      window = { count: 0, resetAt: now + windowMs };
      windows.set(key, window);
    }
    window.count++;
    return window.count <= max;
  };
}
