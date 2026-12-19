import { KE2, OpaqueClient, RegistrationResponse } from "@cloudflare/opaque-ts";
import {
  opaqueConfig as config,
  deriveOpaquePassword,
  normalizeEmail,
  OPAQUE_SERVER_IDENTITY,
  opaqueKsfInThread,
  wipe,
} from "@repo/crypto";
import { fromBase64, toBase64 } from "@repo/util";

function bytesToB64(bytes: number[]): string {
  return toBase64(Uint8Array.from(bytes));
}

function b64ToBytes(s: string): number[] {
  return Array.from(fromBase64(s));
}

/** What the client hands opaque-ts: `deriveOpaquePassword`, never the password itself. */
async function opaqueInputFor(password: string, email: string): Promise<string> {
  const opaquePassword = await deriveOpaquePassword(password, email);
  try {
    return toBase64(opaquePassword);
  } finally {
    wipe(opaquePassword);
  }
}

type StartedRegistration = {
  registrationRequest: string;
  finish: (
    registrationResponse: string,
  ) => Promise<{ registrationRecord: string; exportKey: Uint8Array }>;
};

export async function clientStartRegistration(
  password: string,
  email: string,
): Promise<StartedRegistration> {
  const client = new OpaqueClient(config, opaqueKsfInThread);
  const req = await client.registerInit(await opaqueInputFor(password, email));
  if (req instanceof Error) throw req;

  return {
    registrationRequest: bytesToB64(req.serialize()),
    finish: async (registrationResponse) => {
      const resp = RegistrationResponse.deserialize(config, b64ToBytes(registrationResponse));
      const finished = await client.registerFinish(
        resp,
        OPAQUE_SERVER_IDENTITY,
        normalizeEmail(email),
      );
      if (finished instanceof Error) throw finished;
      return {
        registrationRecord: bytesToB64(finished.record.serialize()),
        exportKey: Uint8Array.from(finished.export_key),
      };
    },
  };
}

type StartedLogin = {
  startLoginRequest: string;
  finish: (
    loginResponse: string,
  ) => Promise<{ finishLoginRequest: string; sessionKey: string; exportKey: Uint8Array } | null>;
};

export async function clientStartLogin(password: string, email: string): Promise<StartedLogin> {
  const client = new OpaqueClient(config, opaqueKsfInThread);
  const ke1 = await client.authInit(await opaqueInputFor(password, email));
  if (ke1 instanceof Error) throw ke1;

  return {
    startLoginRequest: bytesToB64(ke1.serialize()),
    finish: async (loginResponse) => {
      const ke2 = KE2.deserialize(config, b64ToBytes(loginResponse));
      const finished = await client.authFinish(ke2, OPAQUE_SERVER_IDENTITY, normalizeEmail(email));
      // Wrong-password failures may be client-detected here — surface as null so
      // callers can treat client- and server-side rejection symmetrically.
      if (finished instanceof Error) return null;
      const { ke3, session_key, export_key } = finished;
      return {
        finishLoginRequest: bytesToB64(ke3.serialize()),
        sessionKey: bytesToB64(session_key),
        exportKey: Uint8Array.from(export_key),
      };
    },
  };
}
