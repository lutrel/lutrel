import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  PRODUCT_LINE,
  PRODUCT_NAME,
  PRODUCT_SUMMARY,
  TAGLINE,
} from "../packages/ui-shared/src/copy.ts";

// Files that can't import the copy: static HTML and JSON, served or rendered as they are.
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function metaTags(html) {
  return Object.fromEntries(
    [...html.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]*)"/g)].map(
      ([, key, content]) => [key, content],
    ),
  );
}

const elementText = (html, tag) => html.match(new RegExp(`<${tag}[^>]*>([^<]*)</`))?.[1];

for (const page of ["apps/web/index.html", "apps/landing/index.html"]) {
  test(`${page} has the product copy in its title, description and link previews`, () => {
    const html = read(page);
    const meta = metaTags(html);
    assert.equal(elementText(html, "title"), PRODUCT_LINE);
    assert.equal(meta.description, PRODUCT_SUMMARY);
    assert.equal(meta["og:site_name"], PRODUCT_NAME);
    assert.equal(meta["og:title"], PRODUCT_LINE);
    assert.equal(meta["og:description"], PRODUCT_SUMMARY);
    assert.equal(meta["og:image:alt"], `${PRODUCT_LINE}. Try the demo.`);
    assert.equal(meta["twitter:title"], PRODUCT_LINE);
    assert.equal(meta["twitter:description"], PRODUCT_SUMMARY);
  });
}

test("the landing page's hero and structured data have the product copy", () => {
  const html = read("apps/landing/index.html");
  assert.equal(elementText(html, "h1"), `${TAGLINE}.`);
  assert.equal(html.match(/<p class="lede">([^<]*)</)?.[1], PRODUCT_SUMMARY);
  const data = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]*)</)?.[1] ?? "");
  assert.equal(data.name, PRODUCT_NAME);
  assert.equal(data.description, PRODUCT_SUMMARY);
});

test("the web app manifest has the product copy", () => {
  const manifest = JSON.parse(read("apps/web/public/manifest.webmanifest"));
  assert.equal(manifest.name, PRODUCT_NAME);
  assert.equal(manifest.description, PRODUCT_SUMMARY);
});

test("the link preview image is rendered with the tagline", () => {
  const html = read("apps/web/brand/og-image.html");
  assert.equal(html.match(/<span class="name">([^<]*)</)?.[1], PRODUCT_NAME);
  assert.equal(elementText(html, "h1"), `${TAGLINE}.`);
});
