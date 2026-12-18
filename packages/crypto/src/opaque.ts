import { getOpaqueConfig, type MemoryHardFn, OpaqueID } from "@cloudflare/opaque-ts";
import { opaqueArgon2 } from "./util/opaque-argon2";

/** The one OPAQUE suite of server and clients; a change breaks every registration (ADR 0002). */
export const opaqueConfig = getOpaqueConfig(OpaqueID.OPAQUE_P384);

/**
 * `opaqueKsf` on the calling thread, for code outside a client bundle (dev seed, server tests);
 * clients use `@repo/crypto/services/opaque-ksf`.
 */
export const opaqueKsfInThread: MemoryHardFn = { name: "argon2id", harden: opaqueArgon2 };
