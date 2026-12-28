import { describe, expect, test } from "vite-plus/test";
import {
  registeredKindNames,
  resolveConfig,
  WORK_KIND_NAMES,
  type PhoebeUserConfig,
} from "../config-schema.ts";
import type { AnyWorkKindDefinition } from "./definition.ts";
import { buildRegistry } from "./registry.ts";
import { validateWorkKindDefinition } from "./validate.ts";

function testConfig(overrides: Partial<PhoebeUserConfig> = {}) {
  return resolveConfig({
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    ...overrides,
  });
}

function customDefinition(name: string): AnyWorkKindDefinition {
  return {
    name,
    oneShotEligible: true,
    promptFile: "prompts/custom.md",
    workspace: "worktree",
    report: { noun: "thing(s)", describe: (unit: { ref: string }) => unit.ref },
    fetch: () => Promise.resolve([]),
    select: () => ({ unit: null, skipped: [], total: 0 }),
    run: () => Promise.resolve(),
  };
}

describe("buildRegistry", () => {
  test("registers exactly the built-in names, pinned to WORK_KIND_NAMES", () => {
    const registry = buildRegistry(testConfig());
    expect([...registry.keys()].sort()).toEqual([...WORK_KIND_NAMES].sort());
  });

  test("built-in definitions bake this tenant's config in", () => {
    const registry = buildRegistry(
      testConfig({
        readyLabel: "needs-robot",
        promptFiles: { issue: "prompts/my-issues.md" },
      }),
    );
    const issues = registry.get("issues")!.definition;
    expect(issues.report.noun).toBe("needs-robot issue(s)");
    expect(issues.promptFile).toBe("prompts/my-issues.md");
  });

  test("the built-ins declare what their units are", () => {
    const registry = buildRegistry(testConfig());
    const unitKeys = Object.fromEntries(
      [...registry].map(([name, { definition }]) => [name, definition.unitKey]),
    );
    expect(unitKeys).toEqual({
      conflicts: "pr",
      checks: "pr",
      reviews: "pr",
      issues: "issue",
      research: "issue",
    });
  });

  test("the issue producers declare the queue label they list", () => {
    const config = testConfig();
    const registry = buildRegistry(config);
    expect(registry.get("issues")?.definition.unitLabel).toBe(config.readyLabel);
    expect(registry.get("research")?.definition.unitLabel).toBe(config.researchLabel);
  });

  test("a custom kind registers beside the built-ins, carrying its options", () => {
    const options = { channel: "C123" };
    const registry = buildRegistry(testConfig(), [
      { name: "nudge", definition: customDefinition("nudge"), options },
    ]);
    expect(registry.get("nudge")?.definition.report.noun).toBe("thing(s)");
    expect(registry.get("nudge")?.options).toBe(options);
    expect(registry.get("issues")?.options).toBeUndefined();
  });

  test("a loaded kind bearing a built-in name replaces that built-in (#465)", () => {
    const replacement = customDefinition("issues");
    const registry = buildRegistry(testConfig(), [
      { name: "issues", definition: replacement, options: { staleDays: 7 } },
    ]);
    expect(registry.get("issues")?.definition.report.noun).toBe(replacement.report.noun);
    expect(registry.get("issues")?.options).toEqual({ staleDays: 7 });
    expect(registry.has("conflicts")).toBe(true);
  });

  test("registers in the order registeredKindNames gives, replacements in their built-in's slot", () => {
    const customs = ["nudge", "issues", "zap"].map((name) => ({
      name,
      definition: customDefinition(name),
      options: undefined,
    }));
    const registry = buildRegistry(testConfig(), customs);
    expect([...registry.keys()]).toEqual(registeredKindNames(["nudge", "issues", "zap"]));
    expect([...registry.keys()]).toEqual([...WORK_KIND_NAMES, "nudge", "zap"]);
  });

  test("a replacement whose definition names another kind is a boot error", () => {
    expect(() =>
      buildRegistry(testConfig(), [
        { name: "issues", definition: customDefinition("nudge"), options: undefined },
      ]),
    ).toThrow(/kinds\.issues: its definition names itself "nudge", not "issues"/);
  });

  test("a definition whose name differs from its declaration key is a boot error", () => {
    expect(() =>
      buildRegistry(testConfig(), [
        { name: "nudge", definition: customDefinition("other"), options: undefined },
      ]),
    ).toThrow(/must match its declaration key/);
  });

  test("custom definitions are validated with a config-path voice", () => {
    const broken = { ...customDefinition("nudge"), run: "not a function" };
    expect(() =>
      buildRegistry(testConfig(), [
        {
          name: "nudge",
          definition: broken as unknown as AnyWorkKindDefinition,
          options: undefined,
        },
      ]),
    ).toThrow(/kinds\.nudge: .*`run` must be a function/);
  });
});

describe("validateWorkKindDefinition", () => {
  test("a definition's stepUps are checked, naming the kind and the entry (#1170)", () => {
    const define = (stepUps: unknown) => ({ ...customDefinition("nudge"), stepUps });
    expect(() =>
      validateWorkKindDefinition(define([{ effort: "high" }]), "kinds.nudge"),
    ).not.toThrow();
    expect(() => validateWorkKindDefinition(define("opus"), "kinds.nudge")).toThrow(
      /kinds\.nudge: the definition's `stepUps` must be a list/,
    );
    expect(() => validateWorkKindDefinition(define([{}, { max: 1 }]), "kinds.nudge")).toThrow(
      /kinds\.nudge: the definition's `stepUps\[1\]` names unknown field "max"/,
    );
  });

  test("only an issue-keyed definition takes preReview (#1182)", () => {
    const define = (preReview: unknown, keyed = true) => ({
      ...customDefinition("nudge"),
      ...(keyed ? { unitKey: "issue", unitLabel: "nudges" } : {}),
      preReview,
    });
    expect(() => validateWorkKindDefinition(define(true), "kinds.nudge")).not.toThrow();
    expect(() => validateWorkKindDefinition(define("codex"), "kinds.nudge")).toThrow(
      /kinds\.nudge: the definition's `preReview` must be a boolean or an object/,
    );
    expect(() => validateWorkKindDefinition(define(true, false), "kinds.nudge")).toThrow(
      /kinds\.nudge: the nudge kind cannot take `preReview`/,
    );
  });

  test("a config block's preReview is held to the same rule (#1182)", () => {
    const build = (unit: object) =>
      buildRegistry(testConfig({ workKinds: { nudge: { path: "./nudge.ts", preReview: true } } }), [
        {
          name: "nudge",
          definition: { ...customDefinition("nudge"), ...unit } as AnyWorkKindDefinition,
          options: undefined,
        },
      ]);
    expect(() => build({ unitKey: "issue", unitLabel: "nudges" })).not.toThrow();
    expect(() => build({ unitKey: "pr" })).toThrow(
      /kinds\.nudge: the nudge kind cannot take `preReview`/,
    );
  });

  test("accepts a complete definition", () => {
    expect(() => validateWorkKindDefinition(customDefinition("ok"), "at")).not.toThrow();
  });

  test.each(["scratch", "readonly"])("accepts the %s workspace mode", (mode) => {
    const definition = { ...customDefinition("ok"), workspace: mode };
    expect(() => validateWorkKindDefinition(definition, "at")).not.toThrow();
  });

  test.each(["pr", "none"])("accepts the %s unit key", (unitKey) => {
    const definition = { ...customDefinition("ok"), unitKey };
    expect(() => validateWorkKindDefinition(definition, "at")).not.toThrow();
  });

  test("accepts the issue unit key with its queue label", () => {
    const definition = { ...customDefinition("ok"), unitKey: "issue", unitLabel: "phoebe:deps" };
    expect(() => validateWorkKindDefinition(definition, "at")).not.toThrow();
  });

  test.each([
    ["missing", {}],
    ["blank", { unitLabel: "  " }],
    ["not a string", { unitLabel: 3 }],
  ])("refuses the issue unit key with its queue label %s", (_, extra) => {
    const definition = { ...customDefinition("ok"), unitKey: "issue", ...extra };
    expect(() => validateWorkKindDefinition(definition, "at")).toThrow(
      /`unitLabel` must be a non-empty string when `unitKey` is "issue"/,
    );
  });

  test.each([["pr"], [undefined]])("refuses a queue label beside unit key %s", (unitKey) => {
    const definition = {
      ...customDefinition("ok"),
      ...(unitKey === undefined ? {} : { unitKey }),
      unitLabel: "phoebe:deps",
    };
    expect(() => validateWorkKindDefinition(definition, "at")).toThrow(
      /`unitLabel` is only read when `unitKey` is "issue"/,
    );
  });

  test.each([
    ["name", { name: "" }, /`name` must be a non-empty string/],
    ["oneShotEligible", { oneShotEligible: "yes" }, /`oneShotEligible` must be a boolean/],
    ["promptFile", { promptFile: "  " }, /`promptFile` must be a non-empty path/],
    ["workspace", { workspace: "none" }, /`workspace` must be one of: worktree, scratch, readonly/],
    ["unitKey", { unitKey: "issues" }, /`unitKey` must be one of: issue, pr, none/],
    ["model", { model: 3 }, /`model` must be a string/],
    ["report", { report: null }, /`report` must be an object/],
    ["fetch", { fetch: undefined }, /`fetch` must be a function/],
    ["select", { select: 7 }, /`select` must be a function/],
  ])("rejects a bad %s", (_field, patch, message) => {
    const candidate = { ...customDefinition("x"), ...patch };
    expect(() => validateWorkKindDefinition(candidate, "workKinds.custom.x")).toThrow(message);
    expect(() => validateWorkKindDefinition(candidate, "workKinds.custom.x")).toThrow(
      /^workKinds\.custom\.x:/,
    );
  });

  test("rejects a report without a describe function", () => {
    const candidate = { ...customDefinition("x"), report: { noun: "thing(s)" } };
    expect(() => validateWorkKindDefinition(candidate, "at")).toThrow(
      /`report\.describe` must be a function/,
    );
  });

  test("rejects an onAnswer that is not a function", () => {
    const candidate = { ...customDefinition("x"), onAnswer: "resume" };
    expect(() => validateWorkKindDefinition(candidate, "at")).toThrow(
      /`onAnswer` must be a function/,
    );
  });

  test("accepts plain JSON Schema unit tools and refuses one that shadows a shared tool", () => {
    const tool = {
      name: "post_digest",
      description: "Post the digest.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      handler: () => "posted",
    };
    expect(() =>
      validateWorkKindDefinition({ ...customDefinition("x"), mcpTools: [tool] }, "at"),
    ).not.toThrow();
    expect(() =>
      validateWorkKindDefinition(
        { ...customDefinition("x"), mcpTools: [{ ...tool, name: "mark_blocked" }] },
        "workKinds.custom.x",
      ),
    ).toThrow(/^workKinds\.custom\.x: mcpTools\[0\]\.name "mark_blocked" is already taken/);
  });
});

describe("declared keys reach validation through registry assembly (#425)", () => {
  test("a custom kind naming a GH_APP_* key in agentEnv fails to register", () => {
    expect(() =>
      buildRegistry(testConfig(), [
        {
          name: "nudge",
          definition: {
            ...customDefinition("nudge"),
            requiredEnv: ["GH_APP_PRIVATE_KEY"],
            agentEnv: ["GH_APP_PRIVATE_KEY"],
          },
          options: undefined,
        },
      ]),
    ).toThrow(/reserved key `GH_APP_PRIVATE_KEY`/);
  });

  test("the tenant's own provider key name is reserved, not the shipped default", () => {
    const config = testConfig({ providerEnv: { cursor: "MY_CURSOR_KEY" } });
    const declaring = (key: string) => [
      {
        name: "nudge",
        definition: { ...customDefinition("nudge"), requiredEnv: [key] },
        options: undefined,
      },
    ];
    expect(() => buildRegistry(config, declaring("MY_CURSOR_KEY"))).toThrow(/MY_CURSOR_KEY/);
    expect(() => buildRegistry(config, declaring("CURSOR_API_KEY"))).not.toThrow();
  });

  test("a key two providers default to stays reserved while either still names it", () => {
    const config = testConfig({ providerEnv: { claude: "MY_CLAUDE_KEY" } });
    const definition = { ...customDefinition("nudge"), requiredEnv: ["ANTHROPIC_API_KEY"] };
    expect(() =>
      buildRegistry(config, [{ name: "nudge", definition, options: undefined }]),
    ).toThrow(/ANTHROPIC_API_KEY/);
  });

  test("a valid declaration registers and keeps both fields", () => {
    const registry = buildRegistry(testConfig(), [
      {
        name: "nudge",
        definition: {
          ...customDefinition("nudge"),
          requiredEnv: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
          agentEnv: ["SLACK_BOT_TOKEN"],
        },
        options: undefined,
      },
    ]);
    expect(registry.get("nudge")?.definition.agentEnv).toEqual(["SLACK_BOT_TOKEN"]);
  });
});
