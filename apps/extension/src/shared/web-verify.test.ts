import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseSums, RELEASE_REPO, SUMS_ASSET, verifyWebApp } from "./web-verify";

const WEB = "https://vault.example.com";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const sums = (index: string, sw: string) =>
  `${sha(index)}  index.html\n${sha("x")}  assets/a.js\n${sha(sw)}  sw.js\n`;

type Routes = Record<string, () => Response>;

function fetcher(routes: Routes): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const route = routes[url];
    if (!route) throw new TypeError(`no route ${url}`);
    return route();
  }) as typeof fetch;
}

const release = (tag: string) => ({
  tag_name: tag,
  draft: false,
  assets: [
    {
      name: SUMS_ASSET,
      browser_download_url: `https://github.com/o/r/releases/download/${tag}/${SUMS_ASSET}`,
    },
  ],
});
const sumsUrl = (tag: string) => `https://github.com/o/r/releases/download/${tag}/${SUMS_ASSET}`;
const LIST = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=20`;
const text =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status });

function routes(
  served: { index: string; sw: string },
  releases: unknown,
  bodies: Record<string, string>,
): Routes {
  return {
    [`${WEB}/`]: text(served.index),
    [`${WEB}/sw.js`]: text(served.sw),
    [LIST]: () => Response.json(releases),
    ...Object.fromEntries(Object.entries(bodies).map(([tag, body]) => [sumsUrl(tag), text(body)])),
  };
}

describe("verifyWebApp", () => {
  it("verifies when index.html and sw.js equal the newest release's", async () => {
    const check = await verifyWebApp(
      WEB,
      fetcher(
        routes({ index: "I2", sw: "S2" }, [release("v2"), release("v1")], {
          v2: sums("I2", "S2"),
          v1: sums("I1", "S1"),
        }),
      ),
    );
    expect(check).toEqual({ status: "verified", tag: "v2" });
  });

  it("accepts the release before the newest, which may not be deployed yet", async () => {
    const check = await verifyWebApp(
      WEB,
      fetcher(
        routes({ index: "I1", sw: "S1" }, [release("v2"), release("v1")], {
          v2: sums("I2", "S2"),
          v1: sums("I1", "S1"),
        }),
      ),
    );
    expect(check).toEqual({ status: "verified", tag: "v1" });
  });

  it("mismatches when only sw.js differs", async () => {
    const check = await verifyWebApp(
      WEB,
      fetcher(routes({ index: "I2", sw: "evil" }, [release("v2")], { v2: sums("I2", "S2") })),
    );
    expect(check.status).toBe("mismatch");
  });

  it("mismatches on a 4xx from the web host", async () => {
    const r = routes({ index: "I2", sw: "S2" }, [release("v2")], { v2: sums("I2", "S2") });
    r[`${WEB}/sw.js`] = text("nope", 404);
    expect((await verifyWebApp(WEB, fetcher(r))).status).toBe("mismatch");
  });

  it("is unavailable, not a mismatch, when nothing could be compared", async () => {
    const r = routes({ index: "I2", sw: "S2" }, [release("v2")], { v2: sums("I2", "S2") });
    r[`${WEB}/`] = text("down", 503);
    expect((await verifyWebApp(WEB, fetcher(r))).status).toBe("unavailable");

    const noWeb = routes({ index: "I2", sw: "S2" }, [release("v2")], {});
    expect((await verifyWebApp(WEB, fetcher(noWeb))).status).toBe("unavailable");

    const github = routes({ index: "I2", sw: "S2" }, [], {});
    github[LIST] = text("limit", 403);
    expect((await verifyWebApp(WEB, fetcher(github))).status).toBe("unavailable");
  });

  it("ignores drafts and releases without the sums, and sums not hosted on GitHub", async () => {
    const evil = {
      ...release("v9"),
      assets: [{ name: SUMS_ASSET, browser_download_url: "https://evil.example/s" }],
    };
    const check = await verifyWebApp(
      WEB,
      fetcher(
        routes(
          { index: "I2", sw: "S2" },
          [{ ...release("v3"), draft: true }, { tag_name: "v4", assets: [] }, evil, release("v2")],
          {
            v2: sums("I2", "S2"),
          },
        ),
      ),
    );
    expect(check).toEqual({ status: "verified", tag: "v2" });
  });
});

describe("parseSums", () => {
  it("reads digest and path per line", () => {
    expect(parseSums(`${sha("a")}  index.html\ngarbage\n`)).toEqual(
      new Map([["index.html", sha("a")]]),
    );
  });
});
