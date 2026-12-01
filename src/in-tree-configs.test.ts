import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { DEPRECATED_PIPELINE_ALIASES, deprecatedPipelineAliases } from "./config-schema.ts";
import { loadUserConfig } from "./load-config.ts";

const repoRoot = join(import.meta.dirname, "..");

const LOADABLE_CONFIGS = [
  "phoebe.config.ts",
  ".phoebe/phoebe.config.ts",
  "examples/solo/phoebe.config.ts",
  "examples/custom-kind/phoebe.config.ts",
  "examples/workspace/phoebe.config.ts",
  "examples/workspace/widget/phoebe.config.ts",
  "examples/workspace/gadget/phoebe.config.ts",
] as const;

const TEMPLATE_CONFIGS = ["templates/phoebe.config.ts", "templates/phoebe.config.workspace.ts"];

describe.each(LOADABLE_CONFIGS)("%s", (relPath) => {
  test("declares no deprecated top-level work fields", async () => {
    const user = await loadUserConfig(join(repoRoot, relPath));
    expect(deprecatedPipelineAliases(user)).toEqual([]);
  });
});

describe.each(TEMPLATE_CONFIGS)("%s", (relPath) => {
  test("scaffolds no deprecated top-level work fields", () => {
    const source = readFileSync(join(repoRoot, relPath), "utf8");
    for (const { alias } of DEPRECATED_PIPELINE_ALIASES) {
      expect(source, `${relPath} mentions ${alias}`).not.toContain(alias);
    }
  });
});
