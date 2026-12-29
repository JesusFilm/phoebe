import { describe, expect, test } from "vite-plus/test";
import type { PhoebeUserConfig } from "./config-schema.ts";
import { resolveConfig } from "./config-schema.ts";
import { selectPreReviewer, selectProviderForKind, workKindEnvVar } from "./provider-selection.ts";

const BASE_USER: PhoebeUserConfig = {
  repoSlug: "octo/repo",
  repoUrl: "https://github.com/octo/repo.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
};

function selectionConfig(overrides: Partial<PhoebeUserConfig> = {}) {
  return resolveConfig({ ...BASE_USER, ...overrides });
}

describe("the env var naming scheme", () => {
  test("uppercases the kind between the prefix and the knob", () => {
    expect(workKindEnvVar("reviews", "MODEL")).toBe("PHOEBE_REVIEWS_MODEL");
    expect(workKindEnvVar("conflicts", "AGENT")).toBe("PHOEBE_CONFLICTS_AGENT");
    expect(workKindEnvVar("issues", "EFFORT")).toBe("PHOEBE_ISSUES_EFFORT");
  });
});

describe("pi is accepted wherever a provider is named", () => {
  const onPi = { provider: "pi", model: "anthropic/claude-sonnet-5-6", effort: undefined };

  test.each([
    ["defaultProvider", { defaultProvider: "pi" as const }, {}],
    ["a kind's provider", { workKinds: { issues: { provider: "pi" as const } } }, {}],
    ["PHOEBE_AGENT", {}, { PHOEBE_AGENT: "pi" }],
  ])("through %s", (_where, overrides, env) => {
    const config = selectionConfig(overrides);
    expect(selectProviderForKind({ kind: "issues", env, config })).toEqual(onPi);
  });
});

describe("with no overrides anywhere", () => {
  test("every kind runs on the repo defaults", () => {
    const config = selectionConfig();
    const picked = selectProviderForKind({ kind: "issues", env: {}, config });
    expect(picked).toEqual({
      provider: config.defaultProvider,
      model: config.defaultModels[config.defaultProvider],
      effort: undefined,
    });
  });

  test("a configured default effort is picked up", () => {
    const config = selectionConfig({ defaultEfforts: { claude: "high" } });
    const picked = selectProviderForKind({ kind: "checks", env: {}, config });
    expect(picked.effort).toBe("high");
  });
});

describe("the global env vars (unchanged behavior)", () => {
  test("PHOEBE_AGENT flips the provider and its model default follows", () => {
    const config = selectionConfig();
    const picked = selectProviderForKind({
      kind: "issues",
      env: { PHOEBE_AGENT: "claude" },
      config,
    });
    expect(picked.provider).toBe("claude");
    expect(picked.model).toBe(config.defaultModels.claude);
  });

  test("PHOEBE_MODEL and PHOEBE_EFFORT override the defaults", () => {
    const config = selectionConfig();
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_MODEL: "some-model", PHOEBE_EFFORT: "low" },
      config,
    });
    expect(picked.model).toBe("some-model");
    expect(picked.effort).toBe("low");
  });

  test("an unknown PHOEBE_AGENT throws, naming the variable", () => {
    const config = selectionConfig();
    expect(() =>
      selectProviderForKind({ kind: "issues", env: { PHOEBE_AGENT: "gemini" }, config }),
    ).toThrow(/PHOEBE_AGENT "gemini"/);
  });

  test("empty strings read as unset (compose's :-  passthrough)", () => {
    const config = selectionConfig();
    const picked = selectProviderForKind({
      kind: "issues",
      env: { PHOEBE_AGENT: "", PHOEBE_MODEL: "", PHOEBE_EFFORT: "" },
      config,
    });
    expect(picked.provider).toBe(config.defaultProvider);
    expect(picked.model).toBe(config.defaultModels[config.defaultProvider]);
    expect(picked.effort).toBeUndefined();
  });
});

describe("per-kind config blocks", () => {
  const config = selectionConfig({
    defaultProvider: "claude",
    workKinds: {
      reviews: { model: "claude-haiku-4-5", effort: "low" },
      issues: { effort: "high" },
    },
  });

  test("the named kind gets the block's knobs", () => {
    const picked = selectProviderForKind({ kind: "reviews", env: {}, config });
    expect(picked).toEqual({ provider: "claude", model: "claude-haiku-4-5", effort: "low" });
  });

  test("a block sets only what it names; the rest falls through", () => {
    const picked = selectProviderForKind({ kind: "issues", env: {}, config });
    expect(picked.model).toBe(config.defaultModels.claude);
    expect(picked.effort).toBe("high");
  });

  test("kinds without a block are untouched", () => {
    const picked = selectProviderForKind({ kind: "checks", env: {}, config });
    expect(picked).toEqual({
      provider: "claude",
      model: config.defaultModels.claude,
      effort: undefined,
    });
  });

  test("a block's provider knob flips the provider for that kind only", () => {
    const flipped = selectionConfig({
      workKinds: { research: { provider: "codex" } },
    });
    expect(selectProviderForKind({ kind: "research", env: {}, config: flipped }).provider).toBe(
      "codex",
    );
    expect(selectProviderForKind({ kind: "issues", env: {}, config: flipped }).provider).toBe(
      flipped.defaultProvider,
    );
  });
});

describe("per-kind env vars", () => {
  const config = selectionConfig({
    defaultProvider: "claude",
    workKinds: { reviews: { model: "claude-haiku-4-5", effort: "low" } },
  });

  test("outrank the kind's own config block", () => {
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_MODEL: "claude-opus-5", PHOEBE_REVIEWS_EFFORT: "max" },
      config,
    });
    expect(picked.model).toBe("claude-opus-5");
    expect(picked.effort).toBe("max");
  });

  test("scope to their own kind", () => {
    const picked = selectProviderForKind({
      kind: "issues",
      env: { PHOEBE_REVIEWS_MODEL: "claude-opus-5" },
      config,
    });
    expect(picked.model).toBe(config.defaultModels.claude);
  });

  test("PHOEBE_<KIND>_AGENT outranks everything, and an unknown value throws with its name", () => {
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_AGENT: "codex", PHOEBE_AGENT: "cursor" },
      config,
    });
    expect(picked.provider).toBe("codex");
    expect(() =>
      selectProviderForKind({ kind: "reviews", env: { PHOEBE_REVIEWS_AGENT: "gemini" }, config }),
    ).toThrow(/PHOEBE_REVIEWS_AGENT "gemini"/);
  });

  test("empty per-kind vars read as unset", () => {
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_MODEL: "", PHOEBE_REVIEWS_EFFORT: "", PHOEBE_REVIEWS_AGENT: "" },
      config,
    });
    expect(picked).toEqual({ provider: "claude", model: "claude-haiku-4-5", effort: "low" });
  });
});

describe("per-kind config vs global env", () => {
  test("a kind's block survives a blanket PHOEBE_MODEL", () => {
    const config = selectionConfig({
      defaultProvider: "claude",
      workKinds: { reviews: { model: "claude-haiku-4-5" } },
    });
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_MODEL: "claude-opus-5" },
      config,
    });
    expect(picked.model).toBe("claude-haiku-4-5");
  });

  test("a kind's provider knob survives a blanket PHOEBE_AGENT", () => {
    const config = selectionConfig({
      workKinds: { reviews: { provider: "claude", model: "claude-haiku-4-5" } },
    });
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_AGENT: "codex" },
      config,
    });
    expect(picked.provider).toBe("claude");
    expect(picked.model).toBe("claude-haiku-4-5");
  });
});

describe("opencode", () => {
  test("is taken from defaultProvider, a kind's provider and PHOEBE_AGENT, on its default model", () => {
    const picks = [
      { config: selectionConfig({ defaultProvider: "opencode" }), env: {} },
      { config: selectionConfig({ workKinds: { issues: { provider: "opencode" } } }), env: {} },
      { config: selectionConfig({}), env: { PHOEBE_AGENT: "opencode" } },
    ];
    for (const pick of picks) {
      expect(selectProviderForKind({ kind: "issues", ...pick })).toMatchObject({
        provider: "opencode",
        model: "anthropic/claude-sonnet-5-6",
      });
    }
  });
});

describe("antigravity", () => {
  test("is taken from defaultProvider, a kind's provider and PHOEBE_AGENT, on its default model", () => {
    const picks = [
      { config: selectionConfig({ defaultProvider: "antigravity" }), env: {} },
      { config: selectionConfig({ workKinds: { issues: { provider: "antigravity" } } }), env: {} },
      { config: selectionConfig({}), env: { PHOEBE_AGENT: "antigravity" } },
    ];
    for (const pick of picks) {
      expect(selectProviderForKind({ kind: "issues", ...pick })).toMatchObject({
        provider: "antigravity",
        model: "gemini-3.1-pro",
      });
    }
  });
});

describe("grok", () => {
  test("is taken from defaultProvider, a kind's provider and PHOEBE_AGENT, on its default model", () => {
    const picks = [
      { config: selectionConfig({ defaultProvider: "grok" }), env: {} },
      { config: selectionConfig({ workKinds: { issues: { provider: "grok" } } }), env: {} },
      { config: selectionConfig({}), env: { PHOEBE_AGENT: "grok" } },
    ];
    for (const pick of picks) {
      expect(selectProviderForKind({ kind: "issues", ...pick })).toMatchObject({
        provider: "grok",
        model: "grok-4.7",
      });
    }
  });
});

describe("effort: null — explicit clear (#335)", () => {
  test("null clears a defaultEfforts value for that kind", () => {
    const config = selectionConfig({
      defaultProvider: "claude",
      defaultEfforts: { claude: "low" },
      workKinds: { reviews: { model: "claude-haiku-4-5", effort: null } },
    });
    const picked = selectProviderForKind({ kind: "reviews", env: {}, config });
    expect(picked.effort).toBeUndefined();
    expect(selectProviderForKind({ kind: "issues", env: {}, config }).effort).toBe("low");
  });

  test("a per-kind env var still wins over a null block", () => {
    const config = selectionConfig({
      defaultProvider: "claude",
      defaultEfforts: { claude: "low" },
      workKinds: { reviews: { effort: null } },
    });
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_EFFORT: "max" },
      config,
    });
    expect(picked.effort).toBe("max");
  });

  test("null does not fall through to PHOEBE_EFFORT or defaultEfforts", () => {
    const config = selectionConfig({
      defaultProvider: "claude",
      defaultEfforts: { claude: "high" },
      workKinds: { reviews: { effort: null } },
    });
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_EFFORT: "medium" },
      config,
    });
    expect(picked.effort).toBeUndefined();
  });
});

describe("the provider-mismatch guard", () => {
  test("a providerless block goes silent when PHOEBE_AGENT flips the run away from defaultProvider", () => {
    const config = selectionConfig({
      defaultProvider: "claude",
      workKinds: { reviews: { model: "claude-haiku-4-5", effort: "low" } },
    });
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_AGENT: "cursor" },
      config,
    });
    expect(picked.provider).toBe("cursor");
    expect(picked.model).toBe(config.defaultModels.cursor);
    expect(picked.effort).toBeUndefined();
  });

  test("an explicitly-bound block goes silent when the per-kind env flips the provider", () => {
    const config = selectionConfig({
      workKinds: { checks: { provider: "claude", model: "claude-haiku-4-5", effort: "low" } },
    });
    const picked = selectProviderForKind({
      kind: "checks",
      env: { PHOEBE_CHECKS_AGENT: "cursor" },
      config,
    });
    expect(picked.provider).toBe("cursor");
    expect(picked.model).toBe(config.defaultModels.cursor);
    expect(picked.effort).toBeUndefined();
  });

  test("a silent block still lets the global env model through", () => {
    const config = selectionConfig({
      defaultProvider: "claude",
      workKinds: { reviews: { model: "claude-haiku-4-5" } },
    });
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_AGENT: "cursor", PHOEBE_MODEL: "composer-x" },
      config,
    });
    expect(picked.model).toBe("composer-x");
  });
});

describe("custom kind names", () => {
  test("hyphens map to underscores in the env var names", () => {
    expect(workKindEnvVar("stale-pr-nudger", "MODEL")).toBe("PHOEBE_STALE_PR_NUDGER_MODEL");
    expect(workKindEnvVar("my-kind", "AGENT")).toBe("PHOEBE_MY_KIND_AGENT");
  });

  test("wrapper knobs tune a custom kind like a built-in's block", () => {
    const config = selectionConfig({
      workKinds: {
        "my-kind": { path: "./kinds/my-kind.ts", model: "composer-mini" },
      },
    });
    const picked = selectProviderForKind({ kind: "my-kind", env: {}, config });
    expect(picked.model).toBe("composer-mini");
  });

  test("the per-kind env var outranks the custom kind's block", () => {
    const config = selectionConfig({
      workKinds: {
        "my-kind": { path: "./kinds/my-kind.ts", model: "composer-mini" },
      },
    });
    const picked = selectProviderForKind({
      kind: "my-kind",
      env: { PHOEBE_MY_KIND_MODEL: "composer-max" },
      config,
    });
    expect(picked.model).toBe("composer-max");
  });
});

describe("definition-level defaults (#303)", () => {
  test("sit above the repo defaults when nothing else speaks", () => {
    const config = selectionConfig();
    const picked = selectProviderForKind({
      kind: "my-kind",
      env: {},
      config,
      definitionDefaults: { model: "composer-lite", effort: "low" },
    });
    expect(picked.model).toBe("composer-lite");
    expect(picked.effort).toBe("low");
  });

  test("lose to the wrapper's knobs and to the global env", () => {
    const config = selectionConfig({
      workKinds: { "my-kind": { path: "./k.ts", model: "from-block" } },
    });
    expect(
      selectProviderForKind({
        kind: "my-kind",
        env: {},
        config,
        definitionDefaults: { model: "from-definition" },
      }).model,
    ).toBe("from-block");
    expect(
      selectProviderForKind({
        kind: "other-kind",
        env: { PHOEBE_MODEL: "from-global-env" },
        config: selectionConfig(),
        definitionDefaults: { model: "from-definition" },
      }).model,
    ).toBe("from-global-env");
  });

  test("go silent when an env flip moved the run off the default provider", () => {
    const config = selectionConfig();
    const picked = selectProviderForKind({
      kind: "my-kind",
      env: { PHOEBE_AGENT: "cursor" },
      config,
      definitionDefaults: { model: "claude-specific-model" },
    });
    expect(picked.provider).toBe("cursor");
    expect(picked.model).toBe(config.defaultModels.cursor);
  });
});

describe("the catalogued names", () => {
  test("PHOEBE_<KIND>_PROVIDER is the canonical per-kind provider name", () => {
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_PROVIDER: "codex" },
      config: selectionConfig(),
    });
    expect(picked.provider).toBe("codex");
  });

  test("PHOEBE_<KIND>_AGENT is a permanent alias of it", () => {
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_AGENT: "codex" },
      config: selectionConfig(),
    });
    expect(picked.provider).toBe("codex");
  });

  test("the canonical name wins when both are set", () => {
    const picked = selectProviderForKind({
      kind: "reviews",
      env: { PHOEBE_REVIEWS_PROVIDER: "codex", PHOEBE_REVIEWS_AGENT: "claude" },
      config: selectionConfig(),
    });
    expect(picked.provider).toBe("codex");
  });

  test("an unknown value is reported against the name the operator set", () => {
    expect(() =>
      selectProviderForKind({
        kind: "reviews",
        env: { PHOEBE_REVIEWS_PROVIDER: "gemini" },
        config: selectionConfig(),
      }),
    ).toThrow(/PHOEBE_REVIEWS_PROVIDER "gemini"/);
  });

  test("PHOEBE_DEFAULT_PROVIDER addresses the global leaf PHOEBE_AGENT does", () => {
    const picked = selectProviderForKind({
      kind: "issues",
      env: { PHOEBE_DEFAULT_PROVIDER: "claude" },
      config: selectionConfig(),
    });
    expect(picked.provider).toBe("claude");
  });
});

describe("the global model and effort leaves", () => {
  test("model is used for whichever provider the run lands on", () => {
    const config = selectionConfig({ model: "from-the-file" });
    expect(selectProviderForKind({ kind: "issues", env: {}, config }).model).toBe("from-the-file");
    expect(
      selectProviderForKind({ kind: "issues", env: { PHOEBE_AGENT: "claude" }, config }).model,
    ).toBe("from-the-file");
  });

  test("PHOEBE_MODEL beats the file leaf; a kind's block beats both", () => {
    const config = selectionConfig({
      model: "from-the-file",
      workKinds: { reviews: { model: "from-the-block" } },
    });
    expect(
      selectProviderForKind({ kind: "issues", env: { PHOEBE_MODEL: "from-env" }, config }).model,
    ).toBe("from-env");
    expect(
      selectProviderForKind({ kind: "reviews", env: { PHOEBE_MODEL: "from-env" }, config }).model,
    ).toBe("from-the-block");
  });

  test("effort resolves on the same ladder, above defaultEfforts", () => {
    const config = selectionConfig({ effort: "medium", defaultEfforts: { cursor: "low" } });
    expect(selectProviderForKind({ kind: "checks", env: {}, config }).effort).toBe("medium");
    expect(
      selectProviderForKind({ kind: "checks", env: { PHOEBE_EFFORT: "max" }, config }).effort,
    ).toBe("max");
  });

  test("a kind block's explicit clear still wins over the global leaf", () => {
    const config = selectionConfig({ effort: "medium", workKinds: { checks: { effort: null } } });
    expect(selectProviderForKind({ kind: "checks", env: {}, config }).effort).toBeUndefined();
  });
});

describe("step-ups after bad runs", () => {
  const EXAMPLE = selectionConfig({
    workKinds: {
      issues: {
        model: "claude-sonnet-5-6",
        stepUps: [{ model: "claude-opus-5-6" }, { model: "claude-opus-5-6", effort: "high" }],
      },
    },
  });
  const after = (
    badRuns: number | undefined,
    config: ReturnType<typeof selectionConfig>,
    env: NodeJS.ProcessEnv = {},
  ) =>
    selectProviderForKind({
      kind: "issues",
      env,
      config,
      ...(badRuns !== undefined ? { badRuns } : {}),
    });

  test("the first run uses the block, and each bad run in a row moves one entry on", () => {
    const first = { provider: "claude", model: "claude-sonnet-5-6", effort: undefined };
    expect(after(undefined, EXAMPLE)).toEqual(first);
    expect(after(0, EXAMPLE)).toEqual(first);
    expect(after(0, EXAMPLE)).not.toHaveProperty("stepUp");
    expect(after(1, EXAMPLE)).toEqual({
      provider: "claude",
      model: "claude-opus-5-6",
      effort: undefined,
      stepUp: 1,
    });
    expect(after(2, EXAMPLE)).toEqual({
      provider: "claude",
      model: "claude-opus-5-6",
      effort: "high",
      stepUp: 2,
    });
  });

  test("a run past the end of the list uses the last entry", () => {
    const config = selectionConfig({
      workKinds: { issues: { stepUps: [{ model: "claude-opus-5-6" }] } },
    });
    expect(after(2, config)).toMatchObject({ model: "claude-opus-5-6", stepUp: 1 });
    expect(after(3, config)).toMatchObject({ model: "claude-opus-5-6", stepUp: 1 });
  });

  test("an empty list never steps up", () => {
    const config = selectionConfig({ workKinds: { issues: { model: "m", stepUps: [] } } });
    expect(after(2, config)).toEqual({ provider: "claude", model: "m", effort: undefined });
  });

  test("a field an entry leaves out takes the block's value, never an earlier entry's", () => {
    const config = selectionConfig({
      workKinds: {
        issues: {
          model: "block-model",
          effort: "low",
          stepUps: [{ effort: "high" }, { model: "stronger" }, { effort: null }],
        },
      },
    });
    expect(after(1, config)).toMatchObject({ model: "block-model", effort: "high" });
    expect(after(2, config)).toMatchObject({ model: "stronger", effort: "low" });
    expect(after(3, config)).toMatchObject({ model: "block-model", effort: undefined });
  });

  test("an entry on another provider takes nothing from the block", () => {
    const config = selectionConfig({
      defaultEfforts: { codex: "medium" },
      workKinds: {
        issues: {
          model: "claude-sonnet-5-6",
          effort: "low",
          stepUps: [{ provider: "codex" }, { provider: "codex", model: "gpt-big", effort: "high" }],
        },
      },
    });
    expect(after(1, config)).toEqual({
      provider: "codex",
      model: config.defaultModels.codex,
      effort: "medium",
      stepUp: 1,
    });
    expect(after(2, config)).toEqual({
      provider: "codex",
      model: "gpt-big",
      effort: "high",
      stepUp: 2,
    });
  });

  test("an entry that names the block's own provider keeps the block's model", () => {
    const config = selectionConfig({
      workKinds: {
        issues: { model: "block-model", stepUps: [{ provider: "claude", effort: "high" }] },
      },
    });
    expect(after(1, config)).toMatchObject({ provider: "claude", model: "block-model" });
  });

  test("a per-kind env name pins its field on step-up runs too", () => {
    const pinned = { PHOEBE_ISSUES_MODEL: "pinned" };
    expect(after(0, EXAMPLE, pinned).model).toBe("pinned");
    expect(after(2, EXAMPLE, pinned)).toMatchObject({ model: "pinned", effort: "high" });
    expect(after(2, EXAMPLE, { PHOEBE_MODEL: "global" }).model).toBe("claude-opus-5-6");
  });

  test("an entry for a provider the env pins the kind away from leaves the block in charge", () => {
    const config = selectionConfig({
      workKinds: {
        issues: {
          model: "block-model",
          effort: "high",
          stepUps: [{ provider: "codex", model: "gpt-big" }, { model: "stronger" }],
        },
      },
    });
    const pinned = { PHOEBE_ISSUES_PROVIDER: "claude" };
    expect(after(1, config, pinned)).toEqual({
      provider: "claude",
      model: "block-model",
      effort: "high",
    });
    expect(after(2, config, pinned)).toMatchObject({ model: "stronger", stepUp: 2 });
    expect(after(2, config, { PHOEBE_ISSUES_PROVIDER: "codex" })).toEqual({
      provider: "codex",
      model: config.defaultModels.codex,
      effort: undefined,
    });
  });

  test("a definition with no block brings its own step-ups, and a block's list replaces them", () => {
    const definitionDefaults = {
      model: "definition-model",
      stepUps: [{ effort: "high" }, { model: "stronger" }],
    };
    const select = (badRuns: number, config = selectionConfig()) =>
      selectProviderForKind({ kind: "triage", env: {}, config, definitionDefaults, badRuns });
    expect(select(0)).toMatchObject({ model: "definition-model", effort: undefined });
    expect(select(1)).toMatchObject({ model: "definition-model", effort: "high", stepUp: 1 });
    expect(select(2)).toMatchObject({ model: "stronger", effort: undefined, stepUp: 2 });
    const overridden = selectionConfig({
      workKinds: { triage: { path: "./triage.ts", stepUps: [{ model: "from-the-block" }] } },
    });
    expect(select(2, overridden)).toMatchObject({ model: "from-the-block", stepUp: 1 });
  });
});

describe("what a pre-review runs on (#1182)", () => {
  const defaults = {
    defaultModels: { codex: "codex-default" },
    defaultEfforts: { claude: "medium" },
  };
  const pick = (
    issues: NonNullable<PhoebeUserConfig["workKinds"]>["issues"],
    env: NodeJS.ProcessEnv = {},
  ) =>
    selectPreReviewer({
      kind: "issues",
      env,
      config: selectionConfig({ ...defaults, workKinds: { issues } }),
    });

  test("nothing, unless it is on", () => {
    expect(pick({})).toBeNull();
    expect(pick({ preReview: false })).toBeNull();
  });

  test("the kind's own settings, with each field it names put over them", () => {
    const own = { provider: "claude", model: "kind", effort: "low" } as const;
    expect(pick({ ...own, preReview: true })).toEqual(own);
    expect(pick({ ...own, preReview: { model: "other" } })).toEqual({ ...own, model: "other" });
    expect(pick({ ...own, preReview: { effort: null, promptFile: "p.md" } })).toEqual({
      ...own,
      effort: undefined,
      promptFile: "p.md",
    });
  });

  test("another provider brings its own defaults, not the kind's model or effort", () => {
    const block = { model: "kind", effort: "low" };
    expect(pick({ ...block, preReview: { provider: "codex" } })).toEqual({
      provider: "codex",
      model: "codex-default",
      effort: undefined,
    });
    expect(pick({ ...block, preReview: { provider: "codex", model: "big" } })?.model).toBe("big");
  });

  test("a model set for the block's provider stays silent when the env moves the kind", () => {
    expect(
      pick({ preReview: { model: "claude-only" } }, { PHOEBE_ISSUES_PROVIDER: "codex" }),
    ).toMatchObject({ provider: "codex", model: "codex-default" });
  });

  test("a definition's own is used until the block says otherwise", () => {
    const from = (workKinds: PhoebeUserConfig["workKinds"]) =>
      selectPreReviewer({
        kind: "tickets",
        env: {},
        config: selectionConfig({ ...defaults, ...(workKinds !== undefined ? { workKinds } : {}) }),
        definitionDefaults: { preReview: { provider: "codex" } },
      });
    expect(from(undefined)?.provider).toBe("codex");
    expect(from({ tickets: { path: "./t.ts", preReview: false } })).toBeNull();
  });
});
