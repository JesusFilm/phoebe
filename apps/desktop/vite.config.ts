import { readFileSync } from "node:fs";
import { defineConfig } from "vite-plus";

const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

const ENTRIES = { main: "src/main.ts", preload: "src/preload.ts" };

export default defineConfig(({ mode }) => {
  const entry = mode === "preload" ? "preload" : "main";
  return {
    build: {
      target: "node22",
      outDir: "dist",
      emptyOutDir: entry === "main",
      lib: {
        entry: { [entry]: ENTRIES[entry] },
        formats: [entry === "preload" ? "cjs" : "es"],
        fileName: () => `${entry}.${entry === "preload" ? "cjs" : "mjs"}`,
      },
      rollupOptions: {
        external: ["electron", "electron-updater", /^node:/],
      },
    },

    define: { __COMPANION_VERSION__: JSON.stringify(version) },

    test: {
      include: ["src/**/*.test.ts"],
    },
  };
});
