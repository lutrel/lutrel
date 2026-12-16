import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const caddyfile = read("Caddyfile");
const compose = read("docker-compose.prod.yml");

/** Top-level Caddyfile blocks by their head line (":8080", "(security_headers)"), bodies unparsed. */
function blocks(text) {
  const found = new Map();
  let head;
  let depth = 0;
  let body = [];
  for (const line of text.split("\n")) {
    const opens = (line.match(/{/g) ?? []).length;
    const closes = (line.match(/}/g) ?? []).length;
    if (depth === 0 && opens > 0) {
      head = line.replace("{", "").trim();
      body = [];
    } else if (depth > 0 && depth + opens - closes > 0) {
      body.push(line);
    }
    depth += opens - closes;
    if (depth === 0 && head !== undefined) {
      found.set(head, body.join("\n"));
      head = undefined;
    }
  }
  return found;
}

function webLabels() {
  const web = compose.split(/^ {2}server:$/m)[0];
  return Object.fromEntries(
    [...web.matchAll(/^ {6}(caddy[^:]*): (.*)$/gm)].map(([, key, value]) => [key, value.trim()]),
  );
}

test("the app and the landing page send the same security headers", () => {
  const sites = blocks(caddyfile);
  assert.match(sites.get("(security_headers)") ?? "", /Content-Security-Policy /);
  for (const site of [":8080", ":8081"]) {
    assert.ok(sites.has(site), `no ${site} site`);
    assert.match(sites.get(site), /^\s*import security_headers$/m, `${site} lacks the headers`);
  }
  assert.equal(caddyfile.match(/Content-Security-Policy /g)?.length, 1);
});

test("the landing site serves apps/landing as baked into the web image", () => {
  assert.match(blocks(caddyfile).get(":8081"), /^\s*root \* \/landing$/m);
  assert.match(read("Dockerfile.web"), /^COPY apps\/landing \/landing$/m);
});

test("the old hosts' /sw.js is the kill-switch worker, baked into the web image", () => {
  assert.match(blocks(caddyfile).get(":8082"), /^\s*root \* \/legacy-host$/m);
  assert.match(read("Dockerfile.web"), /^COPY infra\/legacy-host \/legacy-host$/m);
  assert.match(read("infra/legacy-host/sw.js"), /registration\.unregister\(\)/);
});

test("the host proxy routes the app, the landing page and the old host", () => {
  const labels = webLabels();
  assert.match(labels.caddy_0, /^\$\{PUBLIC_HOSTNAME:\?/);
  assert.equal(labels["caddy_0.reverse_proxy"], '"{{upstreams 8080}}"');
  assert.match(labels.caddy_1, /^\$\{LANDING_HOSTNAMES:\?/);
  assert.equal(labels["caddy_1.reverse_proxy"], '"{{upstreams 8081}}"');
  assert.match(labels.caddy_2, /^\$\{LEGACY_HOSTNAMES:\?/);
  assert.equal(labels["caddy_2.handle_0"], "/sw.js");
  assert.equal(labels["caddy_2.handle_0.reverse_proxy"], '"{{upstreams 8082}}"');
  assert.equal(labels["caddy_2.handle_1.redir"], '"https://${PUBLIC_HOSTNAME}{uri} permanent"');
  for (const site of ["caddy_0", "caddy_1", "caddy_2"]) {
    assert.equal(labels[`${site}.header.Strict-Transport-Security`], '"max-age=31536000"');
  }
});
