import { type Argon2Params, argon2Async } from "../util/argon2-impl";
import { opaqueArgon2 } from "../util/opaque-argon2";
import { serveOffThread } from "../util/worker-client";

export type KdfRequest =
  | {
      type: "derive";
      password: string | Uint8Array;
      salt: ArrayBuffer;
      params: Argon2Params;
    }
  | { type: "opaque-ksf"; input: ArrayBuffer };

async function run(msg: KdfRequest): Promise<Uint8Array> {
  if (msg.type === "opaque-ksf") return opaqueArgon2(new Uint8Array(msg.input));
  const { variant = "argon2id", ...opts } = msg.params;
  return argon2Async(variant, msg.password, new Uint8Array(msg.salt), opts);
}

// Argon2id for the password KEK and OPAQUE's KSF: both too slow for the main thread.
serveOffThread<KdfRequest>(async (msg) => {
  const key = (await run(msg)).buffer as ArrayBuffer;
  return { result: key, transfer: [key] };
}, "Key derivation failed");
