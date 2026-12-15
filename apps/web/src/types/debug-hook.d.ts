import { DEBUG_GLOBAL } from "@/app/debug-global";
import type { LutrelDebug } from "@/app/debug-hook";

declare global {
  interface Window {
    /** Dev builds only: `app/debug-hook.ts`. */
    [DEBUG_GLOBAL]?: LutrelDebug;
  }
}
