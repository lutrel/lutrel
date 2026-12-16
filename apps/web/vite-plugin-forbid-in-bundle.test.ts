import { describe, expect, it } from "vitest";
import { forbidInBundle } from "./vite-plugin-forbid-in-bundle";

type Output =
  | { type: "chunk"; fileName: string; code: string }
  | { type: "asset"; fileName: string };

function generate(isProduction: boolean, bundle: Record<string, Output>): string[] {
  const errors: string[] = [];
  const plugin = forbidInBundle(["lutrelDebug"]);
  (plugin.configResolved as (config: { isProduction: boolean }) => void)({ isProduction });
  const run = plugin.generateBundle as (this: unknown, options: unknown, bundle: unknown) => void;
  run.call({ error: (message: string) => errors.push(message) }, {}, bundle);
  return errors;
}

describe("forbidInBundle", () => {
  const leaked = {
    "index.js": { type: "chunk", fileName: "index.js", code: "window.lutrelDebug = hook;" },
    "style.css": { type: "asset", fileName: "style.css" },
  } satisfies Record<string, Output>;

  it("fails a production build whose chunk names a forbidden global", () => {
    expect(generate(true, leaked)).toEqual([
      "index.js contains lutrelDebug: dev-only code in a production build",
    ]);
  });

  it("passes a production build without it, and a development-mode build with it", () => {
    expect(
      generate(true, { "index.js": { type: "chunk", fileName: "index.js", code: "render()" } }),
    ).toEqual([]);
    expect(generate(false, leaked)).toEqual([]);
  });
});
