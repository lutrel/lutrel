import { getOpaqueConfig, OpaqueID } from "@cloudflare/opaque-ts";

/** Fresh OPAQUE server secrets, base64, as `env.ts` takes them. */
export async function generateOpaqueSecrets() {
  const cfg = getOpaqueConfig(OpaqueID.OPAQUE_P256);
  const oprfSeed = crypto.getRandomValues(new Uint8Array(cfg.hash.Nh));
  const ake = await cfg.ake.generateAuthKeyPair();
  return {
    OPAQUE_OPRF_SEED: Buffer.from(oprfSeed).toString("base64"),
    OPAQUE_AKE_PRIVATE_KEY: Buffer.from(Uint8Array.from(ake.private_key)).toString("base64"),
  };
}
