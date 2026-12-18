import { opaqueConfig } from "@repo/crypto";

/** Fresh OPAQUE server secrets, base64, as `env.ts` takes them. */
export async function generateOpaqueSecrets() {
  const oprfSeed = crypto.getRandomValues(new Uint8Array(opaqueConfig.hash.Nh));
  const ake = await opaqueConfig.ake.generateAuthKeyPair();
  return {
    OPAQUE_OPRF_SEED: Buffer.from(oprfSeed).toString("base64"),
    OPAQUE_AKE_PRIVATE_KEY: Buffer.from(Uint8Array.from(ake.private_key)).toString("base64"),
  };
}
