import { Writable } from "node:stream";
import { format } from "node:util";
import {
  formatSecretKey,
  generateSecretKey,
  genKey,
  parseSecretKey,
  type SecretKey,
  unwrapVaultKey,
} from "@repo/crypto";
import { db, keysTable, usersTable } from "@repo/db";
import type { ErrorReportPayload } from "@repo/schema";
import { toBase64 } from "@repo/util";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { sql } from "drizzle-orm";
import fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeAccountSecretKey,
  type PasswordChangeTRPCClient,
} from "../../../../packages/client/src/account/change-password";
import {
  encodeSetupCode,
  parseSetupCode,
} from "../../../../packages/client/src/account/setup-code";
import { createErrorReport } from "../../../../packages/client/src/errors/error-report";
import { buildErrorReportPayload } from "../../../../packages/client/src/errors/error-report-payload";
import {
  type LoginSessionFn,
  loginUser,
  type PasswordLoginTRPCClient,
} from "../../../../packages/client/src/login";
import { type RecoveryTRPCClient, recoverAccount } from "../../../../packages/client/src/recover";
import {
  type RegistrationTRPCClient,
  registerNewUser,
} from "../../../../packages/client/src/register";
import { secretsStore } from "../../../../packages/store/src/secrets-store";
import { logRedact, logSerializers } from "../../src/log-options";
import { redis } from "../../src/redis";
import { appRouter } from "../../src/router";
import {
  createCallerFactory,
  INTERNAL_ERROR_MESSAGE,
  publicProcedure,
  router,
} from "../../src/trpc";
import { createTrpcOptions } from "../../src/trpc-options";
import { truncateAll } from "../setup/db-helpers";
import { type HttpRequest, httpTrpcClient } from "../setup/http-client";
import { buildTestContext } from "../setup/test-context";
import { loginAndGetAuthKey } from "./_helpers";

const createCaller = createCallerFactory(appRouter);

type CapturedCall = { path: string; input: unknown };

/** The client calls of a register + login: records every (path, input) it sends, then forwards. */
function captureClient(): {
  trpc: RegistrationTRPCClient & PasswordLoginTRPCClient;
  captured: CapturedCall[];
} {
  const captured: CapturedCall[] = [];
  const caller = createCaller(buildTestContext(undefined));

  function record<I, O>(path: string, call: (input: I) => Promise<O>) {
    return {
      mutate: async (input: I) => {
        captured.push({ path, input });
        return await call(input);
      },
    };
  }

  const trpc = {
    register: {
      startRegistration: record("register.startRegistration", caller.register.startRegistration),
      finishRegistration: record("register.finishRegistration", caller.register.finishRegistration),
    },
    login: {
      startLogin: record("login.startLogin", caller.login.startLogin),
      finishLogin: record("login.finishLogin", caller.login.finishLogin),
      verifySecondFactor: record("login.verifySecondFactor", caller.login.verifySecondFactor),
    },
  };

  return { trpc, captured };
}

async function sessionValues() {
  const keys = await redis.keys("session:*");
  expect(keys.length).toBeGreaterThan(0);
  return await Promise.all(keys.map((key) => redis.get(key)));
}

beforeEach(async () => {
  await truncateAll();
  await redis.flushall();
});

/** A real HTTP server with the production logging setup, its log lines collected. */
async function listen() {
  const logLines: string[] = [];
  const app = fastify({
    logger: {
      level: "trace",
      redact: logRedact,
      serializers: logSerializers,
      stream: new Writable({
        write(chunk, _encoding, done) {
          logLines.push(String(chunk));
          done();
        },
      }),
    },
  });
  await app.register(fastifyTRPCPlugin, { trpcOptions: createTrpcOptions(app.log) });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  return { app, url, logLines };
}

/** The calls of the flows below. */
type AppClient = RegistrationTRPCClient &
  PasswordChangeTRPCClient &
  RecoveryTRPCClient & {
    clientError: { send: { mutate: (report: ErrorReportPayload) => Promise<unknown> } };
  };

/** Every command the server sends Redis, so a value that was deleted again counts too. */
async function watchRedis() {
  const commands: string[] = [];
  const monitor = await redis.monitor();
  monitor.on("monitor", (_time: string, args: string[]) => commands.push(args.join(" ")));
  return {
    commands,
    /** Resolves once the monitor has seen everything sent before this call. */
    async stop() {
      const marker = crypto.randomUUID();
      await redis.echo(marker);
      await vi.waitFor(() => expect(commands.some((c) => c.includes(marker))).toBe(true));
      monitor.disconnect();
    },
  };
}

async function databaseRows() {
  const { rows } = (await db.execute(
    sql`select table_name as name from information_schema.tables where table_schema = 'public'`,
  )) as unknown as { rows: { name: string }[] };
  const tables = await Promise.all(
    rows.map(async ({ name }) => {
      const table = await db.execute(sql`select * from ${sql.identifier(name)}`);
      return [name, JSON.stringify(table)] as const;
    }),
  );
  return tables;
}

/** The ways a secret key could be written down. */
function secretKeyNeedles(label: string, key: SecretKey): [string, string][] {
  const canonical = Buffer.from(key).toString();
  const shown = formatSecretKey(key);
  return [
    [`${label} canonical`, canonical],
    [`${label} without prefix`, canonical.slice(2)],
    [`${label} as shown`, shown],
    [`${label} as shown, without prefix`, shown.slice(3)],
    [`${label} base64`, toBase64(key)],
    [`${label} hex`, Buffer.from(key).toString("hex")],
  ];
}

/** `<needle> in <place>` for every needle a haystack holds, whatever its case. */
function findLeaks(haystacks: [place: string, text: string][], needles: [string, string][]) {
  return haystacks.flatMap(([place, text]) => {
    const lower = text.toLowerCase();
    return needles
      .filter(([, needle]) => lower.includes(needle.toLowerCase()))
      .map(([label]) => `${label} in ${place}`);
  });
}

const attach: LoginSessionFn = (sessionId, sessionKey, authSalt) =>
  secretsStore.unlockSession(sessionId, sessionKey, authSalt);

/** The registration's key, the rotation's and the recovery's. */
type FlowKeys = [SecretKey, SecretKey, SecretKey];

/**
 * Registration, sign-in from a setup code, refused sign-ins, a rotation and a recovery, each with
 * its secret key. Resolves the refused sign-ins' errors.
 */
async function useEveryFlow(
  trpc: AppClient,
  email: string,
  [firstKey, rotatedKey, recoveredKey]: FlowKeys,
  setupCode: string,
  snapshot: (step: string) => Promise<void>,
): Promise<unknown[]> {
  const password = "correct-horse-battery-staple";
  const newPassword = "a brand new master password";
  await registerNewUser(trpc, email, password, genKey(), undefined, firstKey);
  await snapshot("registration");

  // A new device, set up from the code another one shows.
  const typed = parseSecretKey(parseSetupCode(setupCode)?.secretKey ?? "");
  if (!typed.ok) throw new Error("the setup code didn't parse");
  const { accountKey, userId } = await loginUser(
    trpc,
    attach,
    email,
    password,
    undefined,
    typed.secretKey,
  );
  if (!accountKey) throw new Error("the server's wrap didn't open");

  const failures: unknown[] = [];
  for (const key of [rotatedKey, undefined]) {
    failures.push(
      await loginUser(trpc, attach, email, password, undefined, key).catch((e: unknown) => e),
    );
  }
  expect(failures).toEqual([expect.any(Error), expect.any(Error)]);

  secretsStore.unlockWithAccountKey(accountKey.slice());
  const recoveryKey = genKey();
  await changeAccountSecretKey(trpc, attach, { email, userId }, password, {
    currentKey: firstKey,
    newKey: rotatedKey,
    recoveryKey,
  });
  await snapshot("rotation");
  secretsStore.lock();

  const rawRecoveryKey = toBase64(recoveryKey);
  await recoverAccount(trpc, email, rawRecoveryKey, newPassword, genKey(), recoveredKey);
  await loginUser(trpc, attach, email, newPassword, undefined, recoveredKey);
  await snapshot("recovery");
  return failures;
}

/** Sends each error's report as the apps do; resolves the details a user could copy. */
async function reportErrors(trpc: AppClient, errors: unknown[]): Promise<string[]> {
  const app = { appVersion: "v1.2.3", platform: "web" } as const;
  const details: string[] = [];
  for (const err of errors) {
    details.push(createErrorReport(err, app).details);
    await trpc.clientError.send.mutate(
      buildErrorReportPayload(err, { ...app, os: "macos", route: "/settings/security" }),
    );
  }
  return details;
}

describe("no-secret-leak — the secret key and the setup code (ADR 0008)", () => {
  afterEach(() => {
    secretsStore.lock();
    vi.restoreAllMocks();
  });

  it("never reach a request, the database, Redis, a log or an error report", async () => {
    const email = "alice@example.com";
    const keys: FlowKeys = [generateSecretKey(), generateSecretKey(), generateSecretKey()];
    const [firstKey, rotatedKey, recoveredKey] = keys;
    const setupCodes = [firstKey, rotatedKey, recoveredKey].map((key) =>
      encodeSetupCode(email, key),
    );

    const consoleLines: string[] = [];
    for (const method of ["debug", "info", "log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        consoleLines.push(format(...args));
      });
    }

    const { app, url, logLines } = await listen();
    const watched = await watchRedis();
    const sent: HttpRequest[] = [];
    const stored: [string, string][] = [];
    const snapshot = async (step: string) => {
      for (const [table, rows] of await databaseRows()) {
        stored.push([`postgres ${table} after ${step}`, rows]);
      }
    };
    // Even an error whose message holds both, reported the way the apps report one.
    const tainted = new TypeError(`can't use ${formatSecretKey(firstKey)} from ${setupCodes[0]}`);

    try {
      const trpc = httpTrpcClient<AppClient>(url, sent);

      const failures = await useEveryFlow(trpc, email, keys, setupCodes[0] ?? "", snapshot);
      consoleLines.push(...(await reportErrors(trpc, [...failures, tainted])));

      await watched.stop();
      for (const value of await sessionValues()) stored.push(["redis session", value ?? ""]);
    } finally {
      await app.close();
    }

    const haystacks: [string, string][] = [
      ...sent.map(({ path, headers, body }): [string, string] => [
        `request ${path}`,
        `${headers} ${body}`,
      ]),
      ...stored,
      ...watched.commands.map((command): [string, string] => ["a Redis command", command]),
      ...logLines.map((line): [string, string] => ["the server log", line]),
      ...consoleLines.map((line): [string, string] => ["the console or copied details", line]),
    ];
    const needles = [
      ...secretKeyNeedles("first key", firstKey),
      ...secretKeyNeedles("rotated key", rotatedKey),
      ...secretKeyNeedles("recovered key", recoveredKey),
      // The body alone: the prefix is no secret.
      ...setupCodes.map((code, i): [string, string] => [
        `setup code ${i}`,
        code.slice(code.lastIndexOf(":") + 1),
      ]),
    ];

    // The haystacks hold what they should, and the search finds a key in one.
    expect(sent.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "register.finishRegistration",
        "login.finishLogin",
        "user.finishPasswordChange",
        "recovery.finishRecovery",
        "clientError.send",
      ]),
    );
    expect(logLines.join("")).toContain("client.error_report");
    expect(watched.commands.join("\n")).toContain("session:");
    expect(stored.map(([place]) => place)).toContain("postgres users after recovery");
    expect(
      findLeaks([["a planted line", formatSecretKey(firstKey).toLowerCase()]], needles),
    ).not.toEqual([]);

    expect(findLeaks(haystacks, needles)).toEqual([]);
  });
});

describe("no-secret-leak — real client code, real server (in-process)", () => {
  it("password, recoveryKey, accountKey, export key and vault keys never reach the server", async () => {
    const email = "alice@example.com";
    const password = "correct-horse-battery-staple-DO-NOT-LEAK-XYZ";

    const { trpc, captured } = captureClient();

    const recoveryKey = genKey();
    await registerNewUser(trpc, email, password, recoveryKey);

    const unlock = await loginUser(trpc, async () => {}, email, password);

    expect(captured.length).toBeGreaterThan(0);

    // Recover the plaintext keys the way the client does after login, so the
    // captured traffic can be searched for them.
    const { accountKey } = unlock;
    if (!accountKey) throw new Error("the server's wrap didn't open");
    // The client wiped its own; a registration's export key is the same at every login.
    const { exportKey } = await loginAndGetAuthKey(email, password);
    const vaultKeys = unlock.vaultKeys.map((wrap) => unwrapVaultKey(accountKey, wrap));
    expect(vaultKeys).toHaveLength(1);

    const secrets: [label: string, bytes: Uint8Array][] = [
      ["recoveryKey", recoveryKey],
      ["accountKey", accountKey],
      ["exportKey", exportKey],
      ...vaultKeys.map((key, i): [string, Uint8Array] => [`vaultKey[${i}]`, key]),
    ];

    // What it stores counts as reached, too.
    const stored = [
      { path: "postgres keys", input: await db.select().from(keysTable) },
      { path: "postgres users", input: await db.select().from(usersTable) },
      { path: "redis sessions", input: await sessionValues() },
    ];
    for (const call of [...captured, ...stored]) {
      const serialized = JSON.stringify(call.input);
      expect(serialized.includes("passwordKek"), `device wrap leaked in ${call.path}`).toBe(false);
      expect(serialized.includes(password), `password plaintext leaked in ${call.path}`).toBe(
        false,
      );
      for (const [label, bytes] of secrets) {
        const hex = Buffer.from(bytes).toString("hex");
        expect(serialized.includes(hex), `${label} (hex) leaked in ${call.path}`).toBe(false);
        expect(
          serialized.includes(toBase64(bytes)),
          `${label} (base64) leaked in ${call.path}`,
        ).toBe(false);
      }
    }
  });
});

describe("no-secret-leak — a failed query", () => {
  it("answers and logs it without the SQL or its params", async () => {
    const param = "query-param-DO-NOT-LEAK-XYZ";
    const failingRouter = router({
      failingQuery: publicProcedure.query(() => db.execute(sql`select ${param}::int`)),
    });

    const logLines: string[] = [];
    const app = fastify({
      logger: {
        redact: logRedact,
        serializers: logSerializers,
        stream: new Writable({
          write(chunk, _encoding, done) {
            logLines.push(String(chunk));
            done();
          },
        }),
      },
    });
    const trpcOptions = { ...createTrpcOptions(app.log), router: failingRouter };
    await app.register(fastifyTRPCPlugin, {
      trpcOptions: trpcOptions as unknown as ReturnType<typeof createTrpcOptions>,
    });

    try {
      const res = await app.inject({ method: "GET", url: "/failingQuery" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: { message: INTERNAL_ERROR_MESSAGE } });
      expect(res.body).not.toContain(param);
      expect(res.body.toLowerCase()).not.toContain("select");

      const errorLog = logLines.find((line) => line.includes("trpc.error"));
      expect(errorLog).toBeDefined();
      expect(errorLog).not.toContain(param);
      expect(errorLog?.toLowerCase()).not.toContain("select");
      // invalid_text_representation, from the driver error in the cause chain
      expect(errorLog).toContain("22P02");
    } finally {
      await app.close();
    }
  });
});
