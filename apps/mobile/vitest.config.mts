import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    // No React Native renderer: a test mocks the native modules and renders to the DOM.
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    execArgv: ["--no-experimental-webstorage"],
    maxWorkers: 4,
  },
});
