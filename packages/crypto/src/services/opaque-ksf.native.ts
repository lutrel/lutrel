// Native Argon2id on binary input: react-native-argon2 takes only string passwords, and @noble
// would take far too long on Hermes. Same params, byte-identical (packages/crypto/CLAUDE.md, OPAQUE KSF).
import { argon2 } from "react-native-quick-crypto";
import { OPAQUE_KSF_PARAMS, OPAQUE_KSF_SALT_BYTES } from "../util/opaque-argon2";

export interface OpaqueKsf {
  readonly name: string;
  readonly harden: (input: Uint8Array) => Promise<Uint8Array>;
}

export const opaqueKsf: OpaqueKsf = {
  name: "argon2id",
  harden: (input) =>
    new Promise((resolve, reject) => {
      argon2(
        "argon2id",
        {
          message: input,
          nonce: new Uint8Array(OPAQUE_KSF_SALT_BYTES),
          parallelism: OPAQUE_KSF_PARAMS.p,
          tagLength: OPAQUE_KSF_PARAMS.dkLen,
          memory: OPAQUE_KSF_PARAMS.m,
          passes: OPAQUE_KSF_PARAMS.t,
        },
        (err, out) => (err ? reject(err) : resolve(Uint8Array.from(out))),
      );
    }),
};
