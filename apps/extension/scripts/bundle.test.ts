import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExtension, serviceWorkerProblems } from "./bundle.ts";
import { BROWSERS, ENTRY, needsOffscreen } from "./manifest.ts";
import { readZip } from "./read-zip.ts";

// Every fixture entry imports one shared module, so the builds emit real code, chunks and page scripts.
const FIXTURE_SRC = path.join(import.meta.dirname, "fixtures/src");

let distDir: string;

beforeAll(async () => {
  distDir = await mkdtemp(path.join(tmpdir(), "lutrel-extension-"));
});

afterAll(async () => {
  await rm(distDir, { recursive: true, force: true });
});

describe.each(BROWSERS)("buildExtension(%s)", (browser) => {
  let files: Map<string, string>;

  beforeAll(async () => {
    const { zipPath } = await buildExtension(browser, distDir, {
      version: "0.0.1",
      serverUrl: "https://pass.example.com/trpc",
      src: FIXTURE_SRC,
    });
    files = readZip(await readFile(zipPath));
  });

  it("packs every file the manifest names", () => {
    const manifest = JSON.parse(files.get("manifest.json") ?? "null");
    const background = manifest.background.service_worker ?? manifest.background.scripts[0];
    const named = [
      background,
      manifest.action.default_popup,
      ...manifest.content_scripts.flatMap((script: { js: string[] }) => script.js),
      ...manifest.web_accessible_resources[0].resources,
    ];
    for (const name of named) expect(files.has(name), name).toBe(true);
  });

  it("builds the offscreen document only where the background has no DOM", () => {
    expect(files.has(ENTRY.offscreen)).toBe(needsOffscreen(browser));
  });

  it("emits each content script (the extension's, the page-world wrapper) as one self-contained IIFE", () => {
    for (const [file, name] of [
      [ENTRY.content, "content"],
      [ENTRY.webauthn, "webauthn"],
    ] as const) {
      const content = files.get(file) ?? "";
      expect(content, file).toMatch(/^\(function\b/);
      expect(content, file).toContain("fixture:");
      expect(content, file).toContain(name);
      expect(content, file).not.toMatch(/\b(import|export)\b/);
    }
  });

  it("links pages only to files inside the package", () => {
    const pages = [...files.keys()].filter((name) => name.endsWith(".html"));
    expect(pages).toContain(ENTRY.popup);
    expect(pages).toContain(ENTRY.menu);
    expect(pages).toContain(ENTRY.save);
    expect(pages).toContain(ENTRY.passkey);
    for (const page of pages) {
      const html = files.get(page) ?? "";
      const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, ref = ""]) => ref);
      expect(refs.filter((ref) => ref.endsWith(".js")).length, page).toBeGreaterThan(0);
      expect(refs.filter((ref) => ref.startsWith("/chunks/")).length, page).toBeGreaterThan(0);
      for (const ref of refs) {
        expect(ref, page).toMatch(/^\//);
        expect(files.has(ref.slice(1)), `${page} -> ${ref}`).toBe(true);
      }
    }
  });
});

describe("serviceWorkerProblems", () => {
  async function tree(files: Record<string, string>) {
    const dir = await mkdtemp(path.join(tmpdir(), "lutrel-sw-"));
    for (const [name, code] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), code);
    }
    return dir;
  }

  it("passes a worker whose static imports stay clear of import() and document", async () => {
    const dir = await tree({
      "background.js": 'import{a as b}from"./chunks/a.js";import"./chunks/b.js";b();',
      "chunks/a.js": "export function a(){}",
      "chunks/b.js": "globalThis.x=1;",
    });
    expect(await serviceWorkerProblems(dir, "background.js")).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it("finds a dynamic import() or a document use in a chunk the worker imports", async () => {
    const dir = await tree({
      "background.js": 'import{a}from"./chunks/a.js";a();',
      "chunks/a.js": 'export{p as a}from"./p.js";',
      "chunks/p.js": 'export const p=()=>import("./lazy.js").then(()=>document.head);',
      "chunks/lazy.js": "",
    });
    expect(await serviceWorkerProblems(dir, "background.js")).toEqual([
      "chunks/p.js: dynamic import()",
      "chunks/p.js: uses document",
    ]);
    await rm(dir, { recursive: true, force: true });
  });
});
