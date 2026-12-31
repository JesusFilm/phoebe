import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { CONFIG_DEFAULTS, PROVIDER_NAMES } from "./config-schema.ts";
import { config } from "./resolved-config.ts";

const srcDir = join(import.meta.dirname, ".");
const promptsDir = join(import.meta.dirname, "..", "prompts");

const CONFIG_LAYER_FILES = new Set([
  "config-schema.ts",
  "resolved-config.ts",
  "load-config.ts",
  "test-setup.ts",
]);

function walkSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkSourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

function engineBodyFiles(): string[] {
  return walkSourceFiles(srcDir).filter((file) => !CONFIG_LAYER_FILES.has(basename(file)));
}

function defaultPromptFiles(): string[] {
  return readdirSync(promptsDir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(promptsDir, name));
}

function shippedDefaultFiles(): string[] {
  return [...walkSourceFiles(srcDir), ...defaultPromptFiles()];
}

describe("config seam", () => {
  const repoSpecificPatterns = [
    {
      name: "youtube",
      pattern: /\byoutube\b/i,
      bare: "see youtube docs",
      inWord: "youtuber channel",
    },
    { name: "JesusFilm", pattern: /\bjesusfilm\b/i, bare: "jesusfilm org", inWord: "jesusfilmxyz" },
    { name: "vp CLI", pattern: /\bvp\b/i, bare: "run vp check", inWord: "viewport meta" },
  ] as const;

  test("shipped defaults (engine source + default prompts) are repo-agnostic", () => {
    for (const file of shippedDefaultFiles()) {
      const source = readFileSync(file, "utf8");
      for (const { name, pattern } of repoSpecificPatterns) {
        expect(
          pattern.test(source),
          `${file} must not contain a ${name} reference (${String(pattern)})`,
        ).toBe(false);
      }
    }
  });

  test.each(repoSpecificPatterns)(
    "$name: bare word trips the guard, in-word occurrence does not",
    ({ pattern, bare, inWord }) => {
      expect(pattern.test(bare)).toBe(true);
      expect(pattern.test(inWord)).toBe(false);
    },
  );

  const repoLiterals = [config.repoSlug, config.repoUrl, config.readyLabel, config.branchPrefix];

  const PATH_LITERALS = [
    "/.well-known/phoebe/deployment",
    "/var/run/phoebe/api.sock",
    "/etc/phoebe/.env",
    "refs/phoebe/paused",
    "refs/phoebe/blockers",
    "refs/phoebe/base",
    "refs/phoebe/clones",
  ];

  test("engine body never mentions the config's repo-specific literals", () => {
    for (const file of engineBodyFiles()) {
      let source = readFileSync(file, "utf8");
      for (const path of PATH_LITERALS) source = source.replaceAll(path, "");
      for (const literal of repoLiterals) {
        expect(source, `${file} must not contain "${literal}"`).not.toContain(literal);
      }
    }
  });

  test("config provides a key env var and default model for every provider", () => {
    for (const provider of PROVIDER_NAMES) {
      expect(config.providerEnv[provider]).toBeTruthy();
      expect(config.defaultModels[provider]).toBeTruthy();
    }
  });

  test("engine defaults include every field the config layer knows about", () => {
    for (const key of Object.keys(CONFIG_DEFAULTS)) {
      expect(config[key as keyof typeof config]).toBeDefined();
    }
  });
});
