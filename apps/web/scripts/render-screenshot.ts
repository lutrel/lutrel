/**
 * Takes the README screenshot of the public demo (docs/images/*.png).
 * Not part of the build — run after a visible UI change and commit the output:
 *
 *   pnpm --filter web screenshot:render [url]
 *
 * `url` defaults to the public app; pass http://localhost:5173 for a local dev server.
 */
import path from "node:path";
import { chromium } from "@playwright/test";

const url = process.argv[2] ?? "https://pass.lutrel.com";
const out = path.resolve(import.meta.dirname, "../../../docs/images");

const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: "light",
  });
  const page = await context.newPage();
  await page.goto(new URL("/demo", url).href);
  // The demo route starts a demo by itself. Argon2 runs on demo creation, so give it room. Records appear once seeded.
  await page.getByText("Amazon").first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(1_500);
  await page.screenshot({ path: path.join(out, "vault.png") });
  console.log(`wrote ${path.join(out, "vault.png")}`);
} finally {
  await browser.close();
}
