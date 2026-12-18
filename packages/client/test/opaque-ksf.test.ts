import {
  KE2,
  OpaqueClient,
  OpaqueServer,
  RegistrationRequest,
  RegistrationResponse,
} from "@cloudflare/opaque-ts";
import { OPAQUE_SERVER_IDENTITY, opaqueConfig, opaqueKsfInThread } from "@repo/crypto";
import { opaqueKsf } from "@repo/crypto/services/opaque-ksf";
import { opaqueMessageSchema } from "@repo/schema";
import { describe, expect, it } from "vitest";
import { bytesToB64 } from "../src/opaque";

const EMAIL = "alice@example.com";
const PASSWORD = "correct horse battery staple";

async function newServer() {
  const ake = await opaqueConfig.ake.generateAuthKeyPair();
  const oprfSeed = Array.from(crypto.getRandomValues(new Uint8Array(opaqueConfig.hash.Nh)));
  return new OpaqueServer(opaqueConfig, oprfSeed, ake, OPAQUE_SERVER_IDENTITY);
}

/** A registration with `opaqueKsf`, every message as base64 the way it travels. */
async function register(server: OpaqueServer) {
  const client = new OpaqueClient(opaqueConfig, opaqueKsf);
  const request = await client.registerInit(PASSWORD);
  if (request instanceof Error) throw request;
  const requestB64 = bytesToB64(request.serialize());
  const response = await server.registerInit(
    RegistrationRequest.deserialize(opaqueConfig, request.serialize()),
    EMAIL,
  );
  if (response instanceof Error) throw response;
  const registered = await client.registerFinish(
    RegistrationResponse.deserialize(opaqueConfig, response.serialize()),
    OPAQUE_SERVER_IDENTITY,
    EMAIL,
  );
  if (registered instanceof Error) throw registered;
  const messages = [
    requestB64,
    bytesToB64(response.serialize()),
    bytesToB64(registered.record.serialize()),
  ];
  return { registered, messages };
}

async function login(
  server: OpaqueServer,
  record: Parameters<OpaqueServer["authInit"]>[1],
  password: string,
) {
  const client = new OpaqueClient(opaqueConfig, opaqueKsf);
  const ke1 = await client.authInit(password);
  if (ke1 instanceof Error) throw ke1;
  const init = await server.authInit(ke1, record, EMAIL, EMAIL);
  if (init instanceof Error) throw init;
  const finished = await client.authFinish(
    KE2.deserialize(opaqueConfig, init.ke2.serialize()),
    OPAQUE_SERVER_IDENTITY,
    EMAIL,
  );
  return { finished, messages: [bytesToB64(ke1.serialize()), bytesToB64(init.ke2.serialize())] };
}

describe("opaqueKsf", () => {
  it("hardens as the in-thread KSF does", { timeout: 30_000 }, async () => {
    const input = crypto.getRandomValues(new Uint8Array(opaqueConfig.hash.Nh));
    expect(await opaqueKsf.harden(input)).toEqual(await opaqueKsfInThread.harden(input));
  });

  it("registers and logs in on P-384, every message within opaqueMessageSchema", {
    timeout: 30_000,
  }, async () => {
    const server = await newServer();
    const { registered, messages } = await register(server);

    const { finished, messages: loginMessages } = await login(server, registered.record, PASSWORD);
    if (finished instanceof Error) throw finished;

    expect(finished.export_key).toEqual(registered.export_key);
    expect(finished.session_key).toHaveLength(opaqueConfig.hash.Nh);
    for (const message of [...messages, ...loginMessages, bytesToB64(finished.ke3.serialize())]) {
      expect(opaqueMessageSchema.safeParse(message).success).toBe(true);
    }
  });

  it("refuses a wrong password", { timeout: 30_000 }, async () => {
    const server = await newServer();
    const { registered } = await register(server);
    const { finished } = await login(server, registered.record, "wrong horse battery staple");
    expect(finished).toBeInstanceOf(Error);
  });
});
