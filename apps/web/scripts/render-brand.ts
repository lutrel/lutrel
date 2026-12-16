/**
 * Renders the brand sources (../brand, public/favicon.svg) to every app's icons and link-preview images.
 * Not part of the build — run after changing a source and commit the output:
 *
 *   pnpm --filter web brand:render
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "@playwright/test";
import { FONT_FACES } from "@repo/ui/lib/fonts";
import { BRAND_GLYPH } from "@repo/ui-shared/brand-glyph";

const webRoot = path.resolve(import.meta.dirname, "..");
const brand = (file: string) => path.join(webRoot, "brand", file);
const pub = (file: string) => path.join(webRoot, "public", file);
const app = (file: string) => path.join(webRoot, "..", file);
const mobile = (file: string) => app(`mobile/assets/images/${file}`);

const uiRequire = createRequire(path.resolve(webRoot, "../../packages/ui/package.json"));
const fontFace = (family: string, { pkg, file }: { pkg: string; file: string }) => {
  const dir = path.dirname(uiRequire.resolve(pkg));
  const data = readFileSync(path.join(dir, "files", `${file}.woff2`)).toString("base64");
  return `@font-face{font-family:"${family}";font-weight:100 900;src:url(data:font/woff2;base64,${data}) format("woff2")}`;
};
const fonts = fontFace("Display", FONT_FACES.display);

const svgPage = (svgFile: string) =>
  `<style>*{margin:0}html,body{width:100%;height:100%;overflow:hidden;background:transparent}img{display:block;width:100%;height:100%}</style>` +
  `<img src="data:image/svg+xml;base64,${readFileSync(svgFile).toString("base64")}">`;

type Target = { out: string; size: [number, number]; html: string };

const square = (out: string, size: number, svgFile: string): Target => ({
  out,
  size: [size, size],
  html: svgPage(svgFile),
});

// Rounded tile with transparent corners.
const tile = pub("favicon.svg");
// Opaque full-bleed square: iOS and Android mask it themselves.
const fullBleed = brand("icon-full-bleed.svg");

const monochrome =
  `<style>*{margin:0}svg{display:block;width:100%;height:100%;padding:22%;box-sizing:border-box}</style>` +
  `<svg viewBox="${BRAND_GLYPH.viewBox}" fill="#fff"><path d="${BRAND_GLYPH.path}"/></svg>`;

const targets: Target[] = [
  {
    out: pub("og-image.png"),
    size: [1200, 630],
    html: readFileSync(brand("og-image.html"), "utf8").replace(
      "</head>",
      `<style>${fonts}</style></head>`,
    ),
  },
  square(pub("favicon-32.png"), 32, tile),
  square(pub("icon-192.png"), 192, tile),
  square(pub("icon-512.png"), 512, tile),
  square(pub("apple-touch-icon.png"), 180, fullBleed),
  square(pub("icon-maskable-512.png"), 512, fullBleed),
  square(mobile("icon.png"), 1024, fullBleed),
  square(mobile("splash-icon.png"), 1024, tile),
  square(mobile("favicon.png"), 48, tile),
  square(mobile("android-icon-foreground.png"), 1024, brand("icon-android-foreground.svg")),
  { out: mobile("android-icon-monochrome.png"), size: [432, 432], html: monochrome },
  ...[16, 32, 48, 128].map((size) => square(app(`extension/icons/${size}.png`), size, tile)),
];

mkdirSync(app("extension/icons"), { recursive: true });
const browser = await chromium.launch();
try {
  for (const { out, size, html } of targets) {
    const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
    await page.setContent(html, { waitUntil: "load" });
    // String form: this tsconfig has no DOM lib.
    await page.evaluate("document.fonts.ready");
    await page.screenshot({ path: out, omitBackground: true });
    await page.close();
    console.log(`${path.relative(app("."), out)} (${size[0]}×${size[1]})`);
  }
} finally {
  await browser.close();
}

copyFileSync(tile, app("landing/favicon.svg"));
copyFileSync(pub("og-image.png"), app("landing/og-image.png"));
