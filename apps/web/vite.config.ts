import { FONT_FACES } from "@repo/ui/lib/fonts";
import tailwindcss from "@tailwindcss/vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import react from "@vitejs/plugin-react";
import { visualizer } from "rollup-plugin-visualizer";
import sqlocal from "sqlocal/vite";
import { defineConfig, loadEnv, type UserConfig } from "vite";
import { webAlias } from "./alias";
import { DEBUG_GLOBAL } from "./src/app/debug-global";
import { ICON_ROUTE, ICON_UPSTREAM } from "./src/lib/icon-proxy";
import { buildIntegrity } from "./vite-plugin-build-integrity";
import { forbidInBundle } from "./vite-plugin-forbid-in-bundle";
import { preloadFonts } from "./vite-plugin-preload-fonts";
import { seo } from "./vite-plugin-seo";

// `--mode lan` (pnpm dev:host): serve over HTTPS so LAN devices get a secure
// context (crypto.subtle / randomUUID), and proxy the API through Vite so they
// never have to reach the server's localhost URL.
const LAN_API_PREFIX = "/api";

/** `pnpm --filter web analyze`: the bundle's treemap. */
function analyzePlugin() {
  if (!process.env.ANALYZE) return false;
  return visualizer({
    filename: process.env.ANALYZE_OUT ?? "stats.html",
    gzipSize: true,
    template: (process.env.ANALYZE_TEMPLATE as "treemap") ?? "treemap",
  });
}

function lanApiProxy(serverUrl: string | undefined) {
  return {
    define: {
      "import.meta.env.VITE_SERVER_URL": JSON.stringify(LAN_API_PREFIX),
    },
    server: {
      proxy: {
        [LAN_API_PREFIX]: {
          target: serverUrl,
          changeOrigin: true,
          rewrite: (p: string) => p.slice(LAN_API_PREFIX.length),
          // Same-origin from the browser's view; drop the LAN Origin so the
          // server's CORS allowlist doesn't flag proxied requests.
          configure: (proxy) => {
            proxy.on("proxyReq", (proxyReq) => proxyReq.removeHeader("origin"));
          },
        },
      },
    },
  } satisfies UserConfig;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd());
  const lan = mode === "lan";

  return {
    resolve: {
      dedupe: ["react", "react-dom"],
      alias: webAlias,
    },
    plugins: [
      react(),
      tailwindcss(),
      seo(env.VITE_SITE_URL),
      preloadFonts([FONT_FACES.sans.file, FONT_FACES.display.file]),
      buildIntegrity(),
      forbidInBundle([DEBUG_GLOBAL]),
      lan && basicSsl(),
      sqlocal({ coi: false }),
      analyzePlugin(),
      {
        // WebKit has no COEP credentialless: only require-corp makes it cross-origin isolated.
        name: "coi-headers",
        configureServer(server) {
          server.middlewares.use((_, res, next) => {
            res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
            res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
            next();
          });
        },
      },
      {
        // The Caddyfile's /icons/<host>.ico route, so website icons load under require-corp in dev.
        name: "website-icon-proxy",
        config: () => ({
          server: {
            proxy: {
              [ICON_ROUTE]: {
                target: ICON_UPSTREAM,
                changeOrigin: true,
                rewrite: (path: string) => path.replace(new RegExp(ICON_ROUTE), "/ip3/$1.ico"),
                configure: (proxy) => {
                  proxy.on("proxyReq", (proxyReq) => {
                    for (const name of ["cookie", "authorization", "referer", "origin"])
                      proxyReq.removeHeader(name);
                  });
                },
              },
            },
          },
        }),
      },
    ],
    optimizeDeps: {
      exclude: ["@sqlite.org/sqlite-wasm"],
    },
    worker: {
      format: "es" as const,
    },
    ...(lan && lanApiProxy(env.VITE_SERVER_URL)),
  };
});
