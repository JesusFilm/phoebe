import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { readConfigDir } from "../bootstrap/config-dir.ts";
import { governingConfigFor, TENANT_CONFIG_FILE, tenantForDir } from "../bootstrap/tenants.ts";
import { DEFAULT_PIPELINE_NAME, resolveConfig } from "./config-schema.ts";
import { selectPipeline } from "./pipeline.ts";
import { loadUserConfig } from "./load-config.ts";
import { assertPromptFilesExist as assertPromptFilesExistRaw } from "./prompt.ts";
import { buildRegistry } from "./work-kinds/registry.ts";

function assertPromptFilesExist(
  config: ReturnType<typeof resolveConfig>,
  runtimeRoot: string,
): void {
  const registry = buildRegistry(config);
  assertPromptFilesExistRaw({
    repoSlug: config.repoSlug,
    runtimeRoot,
    kinds: config.workOrder.map((kind) => ({
      name: kind,
      promptFile: registry.get(kind)!.definition.promptFile,
    })),
  });
}

const repoRoot = join(import.meta.dirname, "..");
const SHIPPED_PROMPTS = join(repoRoot, "prompts");

const DEPLOYMENT_DIRS = [".", ".phoebe"] as const;

async function deploymentAt(dirRelPath: string): Promise<{
  configPath: string;
  config: ReturnType<typeof resolveConfig>;
  runtimeRoot: string;
}> {
  const dir = resolve(repoRoot, dirRelPath);
  const rootConfigPath = join(dir, TENANT_CONFIG_FILE);
  const root = (await loadUserConfig(rootConfigPath)) as unknown as Record<string, unknown>;
  const tenant = tenantForDir(
    dir,
    null,
    readConfigDir(root),
    governingConfigFor(rootConfigPath, root),
  );
  const user = await loadUserConfig(tenant.configPath);
  return {
    configPath: tenant.configPath,
    config: selectPipeline(resolveConfig(user), DEFAULT_PIPELINE_NAME),
    runtimeRoot: dirname(tenant.envPath),
  };
}

describe.each(DEPLOYMENT_DIRS)("the deployment at %s", (dirRelPath) => {
  test("has every prompt path present at its runtime root", async () => {
    const { config, runtimeRoot } = await deploymentAt(dirRelPath);

    expect(() => assertPromptFilesExist(config, runtimeRoot)).not.toThrow();
  });

  test("points every prompt kind at the shipped prompts/, not a private copy", async () => {
    const { config, runtimeRoot } = await deploymentAt(dirRelPath);

    for (const [kind, promptPath] of Object.entries(config.promptFiles)) {
      expect(dirname(resolve(runtimeRoot, promptPath)), `${dirRelPath} → ${kind}`).toBe(
        SHIPPED_PROMPTS,
      );
    }
  });
});

test("no deployment keeps its own prompts/ tree to drift", async () => {
  for (const dirRelPath of DEPLOYMENT_DIRS) {
    const { runtimeRoot } = await deploymentAt(dirRelPath);
    if (runtimeRoot === repoRoot) continue;
    expect(
      existsSync(join(runtimeRoot, "prompts")),
      `${dirRelPath} grew a private prompts/ copy`,
    ).toBe(false);
  }
});

test("every deployment of this repo runs on the same phoebe.config.ts (#663)", async () => {
  const configs = await Promise.all(
    DEPLOYMENT_DIRS.map(async (dirRelPath) => (await deploymentAt(dirRelPath)).configPath),
  );

  expect(new Set(configs)).toEqual(new Set([join(repoRoot, ".phoebe", TENANT_CONFIG_FILE)]));
});
