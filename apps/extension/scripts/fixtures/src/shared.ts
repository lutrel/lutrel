/** Reached from every entry so the builds emit real code, shared chunks and page scripts. */
export function mark(entry: string): void {
  (globalThis as Record<string, unknown>).lutrelFixture = `fixture:${entry}`;
}
