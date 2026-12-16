import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build, type InlineConfig } from "vite";
import { type Browser, createManifest, ENTRY, needsOffscreen, webOrigin } from "./manifest.ts";
import { zipDirectory } from "./zip.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const DEV_SERVER_URL = "http://localhost:3000/trpc";

/** Chrome's service worker, or Firefox's event page, which hosts the vault itself. */
function backgroundEntry(browser: Browser, src: string): string {
  return path.join(
    src,
    needsOffscreen(browser) ? "background/index.ts" : "background/event-page.ts",
  );
}

function define(browser: Browser, { serverUrl, webUrl }: BuildOptions) {
  return {
    "import.meta.env.VITE_SERVER_URL": JSON.stringify(serverUrl),
    "import.meta.env.VITE_WEB_ORIGIN": JSON.stringify(webOrigin(webUrl) ?? ""),
    "import.meta.env.VITE_BROWSER": JSON.stringify(browser),
  };
}

function pagesConfig(
  browser: Browser,
  src: string,
  outDir: string,
  options: BuildOptions,
): InlineConfig {
  const input: Record<string, string> = {
    background: backgroundEntry(browser, src),
    popup: path.join(src, ENTRY.popup),
    menu: path.join(src, ENTRY.menu),
    save: path.join(src, ENTRY.save),
    passkey: path.join(src, ENTRY.passkey),
  };
  if (needsOffscreen(browser)) input.offscreen = path.join(src, ENTRY.offscreen);

  return {
    configFile: false,
    root: src,
    publicDir: false,
    logLevel: "warn",
    define: define(browser, options),
    // Only the popup, the menu and the prompts import CSS; the content script builds stay CSS-free.
    plugins: [tailwindcss()],
    // SQLocal's and the crypto workers are module workers.
    worker: { format: "es" },
    build: {
      outDir,
      emptyOutDir: true,
      // Extension pages load every chunk from the package itself; the preload polyfill only adds code.
      modulePreload: { polyfill: false },
      rolldownOptions: {
        input,
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
  };
}

// Content scripts are classic scripts in both browsers (no ES modules): each one self-contained IIFE.
function contentConfig(
  browser: Browser,
  src: string,
  outDir: string,
  options: BuildOptions,
  entry: { source: string; file: string },
): InlineConfig {
  return {
    configFile: false,
    root: src,
    publicDir: false,
    logLevel: "warn",
    define: define(browser, options),
    build: {
      outDir,
      emptyOutDir: false,
      rolldownOptions: {
        input: { content: path.join(src, entry.source) },
        output: { format: "iife", entryFileNames: entry.file },
      },
    },
  };
}

const STATIC_IMPORT = /\b(?:import|export)\s*(?:[\w$*{}\s,]*?\bfrom\s*)?["']([^"']+)["']/g;

/**
 * What in a built service worker (`entry` and every chunk it imports statically) Chrome would
 * reject or that would throw there: a dynamic `import()`, or a use of `document` (Vite's preload
 * helper). Empty when it's fine.
 */
export async function serviceWorkerProblems(outDir: string, entry: string): Promise<string[]> {
  const problems: string[] = [];
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const code = await readFile(path.join(outDir, file), "utf8");
    if (/\bimport\s*\(/.test(code)) problems.push(`${file}: dynamic import()`);
    if (/\bdocument\b/.test(code)) problems.push(`${file}: uses document`);
    for (const [, ref = ""] of code.matchAll(STATIC_IMPORT)) {
      const resolved = ref.startsWith("/")
        ? ref.slice(1)
        : path.posix.join(path.posix.dirname(file), ref);
      queue.push(path.posix.normalize(resolved));
    }
  }
  return problems;
}

export type BuildOptions = {
  version: string;
  /** The server's tRPC URL, absolute: the extension has no origin of its own to resolve it against. */
  serverUrl: string;
  /** The web app's URL (https): its host is the biometric unlock's rpId; none, no biometric unlock. */
  webUrl?: string;
  /** The entry tree (src/ by default; the bundle test passes a fixture tree with real imports). */
  src?: string;
};

/**
 * The version from package.json; the server URL from EXTENSION_SERVER_URL, else the local dev server;
 * the web app's URL from EXTENSION_WEB_URL, else none.
 */
export async function defaultBuildOptions(): Promise<BuildOptions> {
  const { version } = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")) as {
    version: string;
  };
  return {
    version,
    serverUrl: process.env.EXTENSION_SERVER_URL || DEV_SERVER_URL,
    webUrl: process.env.EXTENSION_WEB_URL || undefined,
  };
}

/** Builds the unpacked extension into distDir/<browser> and packs it as distDir/lutrel-<browser>.zip. */
export async function buildExtension(
  browser: Browser,
  distDir: string,
  options: BuildOptions,
): Promise<{ outDir: string; zipPath: string }> {
  const outDir = path.join(distDir, browser);
  const zipPath = path.join(distDir, `lutrel-${browser}.zip`);
  const { version, serverUrl, webUrl, src = SRC } = options;
  const manifest = createManifest(browser, version, serverUrl, webUrl);

  await mkdir(distDir, { recursive: true });
  await build(pagesConfig(browser, src, outDir, options));
  // The extension's content script, and the page-world WebAuthn wrapper (no extension APIs there).
  for (const entry of [
    { source: "content/index.ts", file: ENTRY.content },
    { source: "content/webauthn.ts", file: ENTRY.webauthn },
  ])
    await build(contentConfig(browser, src, outDir, options, entry));
  if (needsOffscreen(browser)) {
    const problems = await serviceWorkerProblems(outDir, ENTRY.background);
    if (problems.length > 0)
      throw new Error(`The ${browser} service worker can't load:\n${problems.join("\n")}`);
  }
  await cp(path.join(ROOT, "icons"), path.join(outDir, "icons"), { recursive: true });
  await writeFile(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await zipDirectory(outDir, zipPath);
  return { outDir, zipPath };
}
