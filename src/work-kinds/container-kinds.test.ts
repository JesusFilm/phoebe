import { describe, expect, test } from "vite-plus/test";
import {
  CATALOG_KIND_PREFIX,
  resolveConfig,
  WORK_KIND_NAMES,
  type PhoebeUserConfig,
} from "../config-schema.ts";
import { runEngine } from "../main.ts";
import { enumerateScheduledKinds } from "../pipeline-enumerate.ts";
import { containerKindProblems } from "./container-kinds.ts";
import type { AnyWorkKindDefinition } from "./definition.ts";
import { createWorkKindRegistry } from "./load-custom.ts";
import type { WorkKindRegistry } from "./registry.ts";

const container = { dockerfile: "Dockerfile" };

const tenant = (overrides: Partial<PhoebeUserConfig>) =>
  resolveConfig({
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    ...overrides,
  });

const kind = (declared: Partial<AnyWorkKindDefinition> = {}): AnyWorkKindDefinition => ({
  name: "mine",
  oneShotEligible: true,
  promptFile: "prompts/issues-prompt.md",
  workspace: "worktree",
  report: { noun: "thing(s)", describe: () => "a thing" },
  fetch: () => Promise.resolve([]),
  select: () => ({ unit: null, skipped: [], total: 0 }),
  run: () => Promise.resolve(),
  ...declared,
});

const problems = (config: ReturnType<typeof tenant>, registry: WorkKindRegistry): string[] =>
  containerKindProblems(
    [...registry].map(([name, { definition }]) => ({ name, definition, config })),
  );

const problemsWith = async (overrides: Partial<PhoebeUserConfig>): Promise<string[]> => {
  const config = tenant(overrides);
  return problems(config, await createWorkKindRegistry(config, import.meta.dirname));
};

const shippedProblems = async (name: string, block: { path: string }): Promise<string[]> => {
  const config = tenant({ container, pipelines: { apart: { kinds: { [name]: block } } } });
  const scheduled = await enumerateScheduledKinds(config, import.meta.dirname);
  expect(scheduled.map(({ kind: scheduledName }) => scheduledName)).toContain(name);
  return containerKindProblems(
    scheduled.map(({ kind: scheduledName, ...rest }) => ({ name: scheduledName, ...rest })),
  );
};

describe("kinds of a tenant with a container of its own (#1305)", () => {
  test("every built-in kind may run there", async () => {
    expect(await problemsWith({ container })).toEqual([]);
  });

  test("an undeclared kind is refused, naming the calls and the setting", async () => {
    const [problem, ...others] = await problemsWith({ container, workKinds: { mine: kind() } });
    expect(others).toEqual([]);
    expect(problem).toMatch(/^kinds\.mine .*`ctx\.execution`.*`usesExecutionBackend: true`/);
    expect(
      await problemsWith({ container, workKinds: { mine: kind({ usesExecutionBackend: true }) } }),
    ).toEqual([]);
  });

  test("a declared kind whose agents hold a GitHub token is still refused", async () => {
    const mine = kind({ usesExecutionBackend: true, legacyAgentGitHubToken: true });
    const [problem, ...others] = await problemsWith({ container, workKinds: { mine } });
    expect(others).toEqual([]);
    expect(problem).toMatch(/unit tools and remove `legacyAgentGitHubToken` from its definition/);
  });

  test.each([
    ["observer", "kinds/observer"],
    ["dependency-updates", "kinds/dependency-updates"],
    ["dependency-security", "kinds/dependency-security"],
    ["dependencies", "kinds/dependencies-work"],
    ["plan", "kinds/plan"],
    ["flaky-tests", "kinds/flaky-tests"],
    ["doc-updates", "kinds/doc-updates"],
    ["skill-updates", "kinds/skill-updates"],
    ["sentry", "kinds/sentry", { org: "acme", project: 123 }],
  ])("the shipped %s kind may run there", async (name, path, options?: object) => {
    const block = { path: `${CATALOG_KIND_PREFIX}${path}`, ...options };
    expect(await shippedProblems(name, block)).toEqual([]);
  });

  test("the shipped bench kind is refused, and the fix is to turn it off", async () => {
    const block = { path: `${CATALOG_KIND_PREFIX}kinds/bench`, suite: "bench.json" };
    const [problem, ...others] = await shippedProblems("bench", block);
    expect(others).toEqual([]);
    expect(problem).toContain("kinds.bench does not set `usesExecutionBackend`");
    expect(problem).toContain("Set `disabled: true` in its block, or remove `container`.");
  });

  test("a shipped kind whose agents hold a GitHub token is refused the same way", () => {
    const path = `${CATALOG_KIND_PREFIX}kinds/mine`;
    const config = tenant({ container, workKinds: { mine: { path } } });
    const definition = kind({ usesExecutionBackend: true, legacyAgentGitHubToken: true });
    const [problem, ...others] = containerKindProblems([{ name: "mine", definition, config }]);
    expect(others).toEqual([]);
    expect(problem).toContain("kinds.mine sets `legacyAgentGitHubToken`");
    expect(problem).toContain("Set `disabled: true` in its block, or remove `container`.");
  });

  test("a module that replaces a built-in has to declare it too", () => {
    const config = tenant({ container, workKinds: { checks: { path: "./checks.ts" } } });
    const registry: WorkKindRegistry = new Map([
      ["checks", { definition: kind({ name: "checks" }), options: undefined }],
    ]);
    expect(problems(config, registry)).toEqual([expect.stringMatching(/^kinds\.checks /)]);
  });

  test("without a `container` block nothing is refused", async () => {
    expect(
      await problemsWith({ workKinds: { mine: kind({ legacyAgentGitHubToken: true }) } }),
    ).toEqual([]);
  });

  test("the engine does not start with such a kind scheduled", async () => {
    const config = tenant({
      container,
      workKinds: {
        mine: kind(),
        ...Object.fromEntries(WORK_KIND_NAMES.map((name) => [name, { disabled: true }])),
      },
      workOrder: ["mine"],
    });
    const registry = await createWorkKindRegistry(config, import.meta.dirname);
    await expect(runEngine(config, ["--dry-run", "--run-once"], registry)).rejects.toThrow(
      /Tenant acme\/widget pipeline work sets `container`.*\n {2}kinds\.mine /,
    );
  });
});
