import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../infra/deploy/remote-deploy.sh", import.meta.url));

// Stands in for docker on PATH: logs every call, answers the deploy's probes from FAKE_* variables.
const fakeDocker = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  *"ps -q postgres"*) [ "$FAKE_RUNNING" = yes ] && echo 0123abcd ;;
  *pg_dump*) echo "-- dump" ;;
  *PG_VERSION*) [ "$FAKE_CLUSTER" = yes ] && echo yes ;;
  *psql*) cat > /dev/null; echo "$FAKE_TABLES" ;;
esac
exit 0
`;

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deploy({ previousTag, running = true, cluster = true, tables = 12 }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-deploy-"));
  dirs.push(dir);
  writeFileSync(join(dir, "docker"), fakeDocker);
  chmodSync(join(dir, "docker"), 0o755);
  writeFileSync(join(dir, ".env.production"), "POSTGRES_APP_PASSWORD=secret\n");
  if (previousTag) writeFileSync(join(dir, ".deployed-tag"), `${previousTag}\n`);
  const log = join(dir, "docker.log");
  writeFileSync(log, "");
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      DEPLOY_PATH: dir,
      IMAGE_TAG: "2.0.0",
      FAKE_LOG: log,
      FAKE_RUNNING: running ? "yes" : "no",
      FAKE_CLUSTER: cluster ? "yes" : "no",
      FAKE_TABLES: String(tables),
    },
  });
  const calls = readFileSync(log, "utf8");
  const tagFile = join(dir, ".deployed-tag");
  const deployedTag = existsSync(tagFile) ? readFileSync(tagFile, "utf8").trim() : undefined;
  return { ...result, calls, deployedTag };
}

const startsDatabase = (calls) => /up -d --wait --wait-timeout 180 postgres/.test(calls);
const migrates = (calls) => /run --rm migrate/.test(calls);
const startsStack = (calls) => /up -d --remove-orphans/.test(calls);

test("a release over an empty data volume stops before it touches the running database", () => {
  const run = deploy({ previousTag: "1.9.0", cluster: false });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Postgres data volume holds no database/);
  assert.match(run.stderr, /docs\/ops\/deploy\.md/);
  assert.match(run.stderr, /server and web of 1\.9\.0 keep running/);
  assert.equal(startsDatabase(run.calls), false);
  assert.equal(migrates(run.calls), false);
  assert.equal(startsStack(run.calls), false);
  assert.equal(run.deployedTag, "1.9.0");
});

test("a release over a database without tables stops before migrate", () => {
  const run = deploy({ previousTag: "1.9.0", tables: 0 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /holds no tables/);
  assert.equal(migrates(run.calls), false);
  assert.equal(startsStack(run.calls), false);
  assert.equal(run.deployedTag, "1.9.0");
});

test("a release over the existing database deploys", () => {
  const run = deploy({ previousTag: "1.9.0" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(migrates(run.calls));
  assert.ok(startsStack(run.calls));
  assert.equal(run.deployedTag, "2.0.0");
});

test("the first deploy on a fresh host migrates the empty database", () => {
  const run = deploy({ running: false, cluster: false, tables: 0 });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(migrates(run.calls));
  assert.ok(startsStack(run.calls));
  assert.equal(run.deployedTag, "2.0.0");
});
