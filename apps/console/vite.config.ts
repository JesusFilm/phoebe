import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type PluginOption } from "vite-plus";

export default defineConfig({
  base: "./",
  plugins: [tailwindcss() as unknown as PluginOption],
  resolve: {
    alias: { "~": fileURLToPath(new URL("./src", import.meta.url)) },
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 5273,
    strictPort: true,
  },
  build: {
    outDir: "../../console",
    emptyOutDir: true,
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
