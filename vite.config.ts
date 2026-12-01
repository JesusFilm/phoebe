import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: [
      "src/**/*.test.ts",
      "bootstrap/**/*.test.ts",
      "kinds/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    setupFiles: ["./src/test-setup.ts"],
  },
  lint: {
    ignorePatterns: ["templates/**", "src/migrations/vendor/**"],
    jsPlugins: ["./scripts/lint/no-comments.ts"],
    rules: { "phoebe/no-comments": "error", "typescript/no-explicit-any": "error" },
    overrides: [
      {
        files: ["apps/console/**"],
        plugins: ["react"],
        rules: { "react-hooks/exhaustive-deps": "error" },
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {
    ignorePatterns: [
      ".agents/skills/**/*.md",
      "templates/**",
      "src/migrations/vendor/**",
      "CHANGELOG.md",
    ],
  },
});
