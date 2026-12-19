import { createServer } from "node:http";
import { SITE, SITE_PORT } from "./paths.ts";

const LOGIN_FORM = `<form method="post" action="/signed-in">
  <label>Username <input name="username" autocomplete="username"></label>
  <label>Password <input name="password" type="password" autocomplete="current-password"></label>
  <button type="submit">Sign in</button>
</form>`;

// No script, and frame-src names only the fixture origins: the extension's frames load only if
// the browser exempts them from the page's CSP.
const CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "form-action 'self'",
  `frame-src 'self' ${SITE.crossOrigin}`,
  `frame-ancestors 'self' ${SITE.origin}`,
].join("; ");

// The passkey page runs its one inline script; nothing else differs from CSP.
const PASSKEY_CSP = `${CSP}; script-src 'unsafe-inline'`;

/**
 * Creates a discoverable passkey on a click (`?algs=<alg>,…` COSE preference, default -7; `?exclude=<id>`).
 * The other button signs in; `?allow=<id>` allows only that credential.
 */
const PASSKEY_SCRIPT = `<script>
const out = document.getElementById("result");
const params = new URLSearchParams(location.search);
const exclude = params.get("exclude");
const allow = params.get("allow");
const algs = (params.get("algs") ?? "-7").split(",").map(Number);
const bytes = (b64url) => Uint8Array.from(atob(b64url.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
document.getElementById("create").addEventListener("click", async () => {
  try {
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { name: "Fixture shop" },
      user: { id: new TextEncoder().encode("alice-1"), name: "alice", displayName: "Alice" },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: algs.map((alg) => ({ type: "public-key", alg })),
      authenticatorSelection: { residentKey: "required" },
      excludeCredentials: exclude ? [{ type: "public-key", id: bytes(exclude) }] : [],
    } });
    out.textContent = "created " + credential.id + " " + credential.response.getPublicKeyAlgorithm();
  } catch (e) {
    out.textContent = "error " + e.name;
  }
});
document.getElementById("get").addEventListener("click", async () => {
  try {
    const credential = await navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: allow ? [{ type: "public-key", id: bytes(allow) }] : [],
    } });
    const user = new TextDecoder().decode(credential.response.userHandle);
    out.textContent = "signed-in " + credential.id + " " + user;
  } catch (e) {
    out.textContent = "error " + e.name;
  }
});
</script>`;

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

function render(method: string | undefined, url: URL): string | undefined {
  if (url.pathname === "/login") return page("Sign in", LOGIN_FORM);
  if (url.pathname === "/passkey")
    return page(
      "Passkey",
      `<button id="create" type="button">Create passkey</button><button id="get" type="button">Sign in with passkey</button><output id="result"></output>${PASSKEY_SCRIPT}`,
    );
  if (url.pathname === "/signed-in" && method === "POST")
    return page("Signed in", "<h1>Signed in</h1>");
  if (url.pathname !== "/framed") return undefined;
  const src = url.searchParams.get("src") ?? "/login";
  const width = Number(url.searchParams.get("width") ?? 640);
  const height = Number(url.searchParams.get("height") ?? 480);
  return page(
    "Framed sign-in",
    `<h1>Shop</h1><iframe id="login" name="login" title="Login" src="${encodeURI(src)}" width="${width}" height="${height}"></iframe>`,
  );
}

/**
 * Serves the fixture pages on `SITE_PORT`; resolves a function that stops it.
 * `/framed?src=<url>&width=&height=` frames `src` into a top page; `/passkey` makes and uses a passkey.
 */
export async function startSite(): Promise<() => Promise<void>> {
  const server = createServer((req, res) => {
    const html = render(req.method, new URL(req.url ?? "/", SITE.origin));
    // Read a form post to its end before answering it.
    req.resume();
    req.on("end", () => {
      if (!html) res.writeHead(404).end();
      else
        res
          .writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": req.url?.startsWith("/passkey") ? PASSKEY_CSP : CSP,
          })
          .end(html);
    });
  });
  await new Promise<void>((resolve) => server.listen(SITE_PORT, resolve));
  return () => new Promise((resolve) => server.close(() => resolve()));
}
