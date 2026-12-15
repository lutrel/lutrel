import type { Plugin } from "vite";

/** Fails a production build whose chunks contain one of `names`: dev-only code that escaped dead-code elimination. */
export function forbidInBundle(names: string[]): Plugin {
  let production = false;
  return {
    name: "forbid-in-bundle",
    apply: "build",
    configResolved(config) {
      production = config.isProduction;
    },
    generateBundle(_, bundle) {
      if (!production) return;
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const found = names.filter((name) => output.code.includes(name));
        if (found.length > 0) {
          this.error(
            `${output.fileName} contains ${found.join(", ")}: dev-only code in a production build`,
          );
        }
      }
    },
  };
}
