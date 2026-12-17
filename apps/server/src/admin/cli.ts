import { parseArgs } from "node:util";
import { emailSchema } from "@repo/schema";
import { loggableError } from "../util/loggable-error";
import { createInvite, listInvites, revokeInvite } from "../util/redis-utils";
import {
  type AdminLog,
  countUsers,
  deleteUser,
  disableUser,
  enableUser,
  findUserByEmail,
  listUsers,
  type UserSummary,
} from "./users";

type AdminIo = { out: (line: string) => void; err: (line: string) => void };

/** Exit codes: done, refused or not found, bad usage. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const ADMIN_USAGE = `Usage: admin.ts <command>

Users (an email is never printed):
  users count                     Total, verified and disabled accounts
  users list                      One line per account
  users find --email <addr>       The account of this email, or "not found"
  users disable <id>              Block the account and sign out every session
  users enable <id>               Lift the block
  users delete <id> [--force]     Delete the account for good. --force first makes another
                                  member owner of each shared vault the user alone owns

Invites (an account is created by its owner, from an invite):
  invite create [--email <addr>] [--ttl <hours>] [--url <base>]
                                  --email: only this email can register with it
                                  --ttl: hours until it expires (default 24)
                                  --url: web app base URL for the printed link
                                         (default: the first $CORS_ORIGIN)
  invite list                     Open invites: id, email bound or not, expiry
  invite revoke <id>              Delete an open invite`;

/**
 * A pino-shaped JSON line (level, time, msg) per entry, so the lines read like the server's.
 * Errors go through `loggableError`.
 */
export function jsonLog(write: (line: string) => void): AdminLog {
  const entry = (level: number) => (obj: object, msg: string) => {
    const { err, ...rest } = obj as { err?: unknown };
    write(
      JSON.stringify({
        level,
        time: Date.now(),
        source: "admin-cli",
        ...rest,
        ...(err !== undefined && { err: loggableError(err) }),
        msg,
      }),
    );
  };
  return { info: entry(30), error: entry(50) };
}

class UsageError extends Error {}

function parse<T extends Record<string, { type: "string" | "boolean" }>>(
  args: string[],
  options: T,
  positionals: number,
) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  if (parsed.positionals.length !== positionals) throw new UsageError("wrong number of arguments");
  return parsed;
}

function iso(ms: number | Date): string {
  return new Date(ms).toISOString();
}

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((row) => row[col]!.length)));
  return rows.map((row) =>
    row
      .map((cell, col) => cell.padEnd(widths[col]!))
      .join("  ")
      .trimEnd(),
  );
}

function userTable(users: UserSummary[]): string[] {
  return table([
    ["ID", "CREATED", "VERIFIED", "DISABLED", "LAST ACTIVITY", "VAULTS"],
    ...users.map((user) => [
      user.userId,
      iso(user.createdAt),
      user.emailVerified ? "yes" : "no",
      user.disabledAt ? iso(user.disabledAt) : "no",
      user.lastActivity === null ? "–" : iso(user.lastActivity),
      String(user.vaults),
    ]),
  ]);
}

type Command = (args: string[], io: AdminIo, log: AdminLog) => Promise<number>;

function parseEmail(value: unknown): string {
  const email = emailSchema.safeParse(value);
  if (!email.success) throw new UsageError("--email needs a valid address");
  return email.data;
}

function noUser(io: AdminIo, userId: string): number {
  io.err(`no user ${userId}`);
  return EXIT_FAILED;
}

async function usersCount(args: string[], io: AdminIo): Promise<number> {
  parse(args, {}, 0);
  const { total, verified, disabled } = await countUsers();
  io.out(`total: ${total}`);
  io.out(`verified: ${verified}`);
  io.out(`disabled: ${disabled}`);
  return EXIT_OK;
}

async function usersList(args: string[], io: AdminIo): Promise<number> {
  parse(args, {}, 0);
  for (const line of userTable(await listUsers())) io.out(line);
  return EXIT_OK;
}

async function usersFind(args: string[], io: AdminIo): Promise<number> {
  const { values } = parse(args, { email: { type: "string" } }, 0);
  const user = await findUserByEmail(parseEmail(values.email));
  if (!user) {
    io.out("not found");
    return EXIT_FAILED;
  }
  for (const line of userTable([user])) io.out(line);
  return EXIT_OK;
}

async function usersDisable(args: string[], io: AdminIo, log: AdminLog): Promise<number> {
  const [userId] = parse(args, {}, 1).positionals as [string];
  const result = await disableUser(userId, log);
  if (result === "not_found") return noUser(io, userId);
  io.out(
    result === "done"
      ? `disabled ${userId}; every session signed out`
      : `${userId} was already disabled; every session signed out again`,
  );
  return EXIT_OK;
}

async function usersEnable(args: string[], io: AdminIo, log: AdminLog): Promise<number> {
  const [userId] = parse(args, {}, 1).positionals as [string];
  const result = await enableUser(userId, log);
  if (result === "not_found") return noUser(io, userId);
  io.out(result === "done" ? `enabled ${userId}` : `${userId} was not disabled`);
  return EXIT_OK;
}

async function usersDelete(args: string[], io: AdminIo, log: AdminLog): Promise<number> {
  const { values, positionals } = parse(args, { force: { type: "boolean" } }, 1);
  const userId = positionals[0]!;
  const result = await deleteUser(userId, { force: values.force === true }, log);
  if (result.status === "not_found") return noUser(io, userId);
  if (result.status === "sole_owner") {
    io.err(`refused: ${userId} is the only owner of shared vaults other members are in:`);
    for (const vaultId of result.vaultIds) io.err(`  ${vaultId}`);
    io.err("They hand them over in the app first, or run again with --force.");
    return EXIT_FAILED;
  }
  for (const { vaultId, newOwnerId } of result.handovers) {
    io.out(`vault ${vaultId}: ${newOwnerId} is owner now`);
  }
  io.out(`deleted ${userId}`);
  return EXIT_OK;
}

function inviteTtlHours(ttl: string | undefined): number {
  const ttlHours = Number(ttl ?? "24");
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new UsageError(`invalid --ttl: ${ttl}`);
  return ttlHours;
}

function inviteBaseUrl(url: string | undefined): string | undefined {
  return (url ?? process.env.CORS_ORIGIN?.split(",")[0])?.trim().replace(/\/+$/, "");
}

async function inviteCreate(args: string[], io: AdminIo, log: AdminLog): Promise<number> {
  const { values } = parse(
    args,
    { email: { type: "string" }, ttl: { type: "string" }, url: { type: "string" } },
    0,
  );
  const ttlHours = inviteTtlHours(values.ttl);
  const email = values.email === undefined ? undefined : parseEmail(values.email);
  const baseUrl = inviteBaseUrl(values.url);

  const { code, id, expiresAt } = await createInvite({ email }, Math.round(ttlHours * 60 * 60));
  log.info({ inviteId: id, emailBound: email !== undefined, expiresAt }, "admin.invite.created");
  io.out(baseUrl ? `${baseUrl}/create?invite=${code}` : `Invite code: ${code}`);
  io.out(
    `Invite ${id}: single use, expires ${iso(expiresAt)}${email ? ", only for the given email" : ""}`,
  );
  return EXIT_OK;
}

async function inviteList(args: string[], io: AdminIo): Promise<number> {
  parse(args, {}, 0);
  const invites = await listInvites();
  const rows = invites.map((open) => [
    open.id,
    open.email === undefined ? "any" : "bound",
    iso(open.expiresAt),
  ]);
  for (const line of table([["ID", "EMAIL", "EXPIRES"], ...rows])) io.out(line);
  return EXIT_OK;
}

async function inviteRevoke(args: string[], io: AdminIo, log: AdminLog): Promise<number> {
  const [id] = parse(args, {}, 1).positionals as [string];
  if (!(await revokeInvite(id))) {
    io.err(`no open invite ${id}`);
    return EXIT_FAILED;
  }
  log.info({ inviteId: id }, "admin.invite.revoked");
  io.out(`revoked ${id}`);
  return EXIT_OK;
}

const COMMANDS = new Map<string, Map<string, Command>>([
  [
    "users",
    new Map<string, Command>([
      ["count", usersCount],
      ["list", usersList],
      ["find", usersFind],
      ["disable", usersDisable],
      ["enable", usersEnable],
      ["delete", usersDelete],
    ]),
  ],
  [
    "invite",
    new Map<string, Command>([
      ["create", inviteCreate],
      ["list", inviteList],
      ["revoke", inviteRevoke],
    ]),
  ],
]);

function findCommand(group: string, command: string | undefined): Command {
  const commands = COMMANDS.get(group);
  if (!commands) throw new UsageError(`unknown command: ${group}`);
  const run = command === undefined ? undefined : commands.get(command);
  if (!run) throw new UsageError(`unknown command: ${group} ${command ?? ""}`);
  return run;
}

/** Run one admin command (`apps/server/scripts/admin.ts`); resolves the exit code. */
export async function runAdmin(argv: string[], io: AdminIo, log: AdminLog): Promise<number> {
  const [group, command, ...args] = argv;
  if (group === undefined || group === "help" || group === "--help" || group === "-h") {
    io.out(ADMIN_USAGE);
    return group === undefined ? EXIT_USAGE : EXIT_OK;
  }
  try {
    return await findCommand(group, command)(args, io, log);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.err(err.message);
    io.err(ADMIN_USAGE);
    return EXIT_USAGE;
  }
}
