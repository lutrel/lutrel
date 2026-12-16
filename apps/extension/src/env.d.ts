interface ImportMetaEnv {
  /** The server's tRPC URL, absolute (set by scripts/build.ts from EXTENSION_SERVER_URL). */
  readonly VITE_SERVER_URL: string;
  /** The web app's origin (EXTENSION_WEB_URL), whose host is the biometric rpId; "" without one. */
  readonly VITE_WEB_ORIGIN: string;
  readonly VITE_BROWSER: "chrome" | "firefox";
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
