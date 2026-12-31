import { describe, expect, test } from "vite-plus/test";
import {
  GITHUB_RELAY_DEFAULTS,
  readGithubRelayLeniently,
  CONFIG_DEFAULTS,
  DEFAULT_PROMPT_FILE_BY_KIND,
  PROMPT_FILE_KEY_BY_KIND,
  PROVIDER_NAMES,
  builtInKindPath,
  deprecatedPipelineAliases,
  readDeploymentField,
  readDeploymentHostKnobs,
  readReportingField,
  readRemoteField,
  readRemoteLeniently,
  readWakeLeniently,
  resolveConfig,
  resolveRemote,
  validateRemoteField,
  validateUserConfig,
  validateWakeField,
  WAKE_DEFAULTS,
  pathEntryOptions,
  workKindOverride,
  type PhoebeUserConfig,
  NOTICE_DEFAULTS,
  noticeEnvKeys,
} from "./config-schema.ts";
import { catalogueEnvNames, workKindEnvVar } from "./settings-catalogue.ts";

function minimalUserConfig(overrides: Partial<PhoebeUserConfig> = {}): PhoebeUserConfig {
  return {
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    ...overrides,
  };
}

describe("validateUserConfig", () => {
  test("accepts a minimal five-field config", () => {
    expect(() => validateUserConfig(minimalUserConfig())).not.toThrow();
  });

  test.each([
    ["repoSlug"],
    ["repoUrl"],
    ["installCommand"],
    ["checkCommand"],
    ["testCommand"],
  ] as const)("rejects when %s is missing", (key) => {
    const config = { ...minimalUserConfig() } as Record<string, unknown>;
    delete config[key];
    expect(() => validateUserConfig(config as PhoebeUserConfig)).toThrow(
      new RegExp(`missing required field.*${key}`, "i"),
    );
  });

  test("rejects blank required strings the same as missing ones", () => {
    expect(() => validateUserConfig(minimalUserConfig({ repoSlug: "   " }))).toThrow(/repoSlug/);
  });

  test("lists every missing required field in one error", () => {
    const config = {
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
    } as PhoebeUserConfig;
    expect(() => validateUserConfig(config)).toThrow(/installCommand.*checkCommand.*testCommand/);
  });

  test("rejects a blockedByPattern that is not a valid regex", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ blockedByPattern: "Blocked by [" })),
    ).toThrow(/blockedByPattern/);
  });

  test("rejects a blockedByPattern that is valid but has no capture group", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ blockedByPattern: String.raw`Blocked by #\d+` })),
    ).toThrow(/capture group 1/);
  });

  test("rejects a blockedByPattern whose only groups are non-capturing", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ blockedByPattern: String.raw`(?:Blocked by )#\d+` })),
    ).toThrow(/capture group 1/);
  });

  test("rejects a partOfPattern that is not a valid regex", () => {
    expect(() => validateUserConfig(minimalUserConfig({ partOfPattern: "Part of [" }))).toThrow(
      /partOfPattern/,
    );
  });

  test("rejects a partOfPattern with no capture group", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ partOfPattern: String.raw`Part of #\d+` })),
    ).toThrow(/capture group 1/);
  });

  test("pauseAnswerAuthors takes a list of handles and refuses anything else", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ pauseAnswerAuthors: ["octocat", "@hubot"] })),
    ).not.toThrow();
    for (const bad of ["octocat", [""], [42]]) {
      expect(() =>
        validateUserConfig(
          minimalUserConfig({ pauseAnswerAuthors: bad as unknown as readonly string[] }),
        ),
      ).toThrow(/pauseAnswerAuthors/);
    }
  });

  test("accepts a pattern that uses non-capturing groups plus a real capture group", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ blockedByPattern: String.raw`(?:Blocked by|Depends on)\s+#(\d+)` }),
      ),
    ).not.toThrow();
  });

  test("accepts a workspace block with omitted depth (bootstrap defaults to 1)", () => {
    expect(() => validateUserConfig(minimalUserConfig({ workspace: {} }))).not.toThrow();
  });

  test("accepts a workspace block with an integer depth ≥ 1", () => {
    expect(() => validateUserConfig(minimalUserConfig({ workspace: { depth: 1 } }))).not.toThrow();
    expect(() => validateUserConfig(minimalUserConfig({ workspace: { depth: 3 } }))).not.toThrow();
  });

  test("workspace-root config (workspace block, no tenant fields) does not throw", () => {
    expect(() => validateUserConfig({ workspace: { depth: 1 } } as PhoebeUserConfig)).not.toThrow();
  });

  test("rejects workspace.depth < 1", () => {
    expect(() => validateUserConfig(minimalUserConfig({ workspace: { depth: 0 } }))).toThrow(
      /workspace\.depth.*integer ≥ 1/i,
    );
    expect(() => validateUserConfig(minimalUserConfig({ workspace: { depth: -1 } }))).toThrow(
      /workspace\.depth/i,
    );
  });

  test("rejects non-integer workspace.depth", () => {
    expect(() => validateUserConfig(minimalUserConfig({ workspace: { depth: 1.5 } }))).toThrow(
      /workspace\.depth/i,
    );
  });

  test("accepts an explicitly declared fleet", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ workspace: { tenants: ["widget", "gadget"] } })),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(minimalUserConfig({ workspace: { tenants: [] } })),
    ).not.toThrow();
  });

  test("engine-side validation shares the bootstrapper's tenants rules", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ workspace: { tenants: ["apps/*"] } })),
    ).toThrow(/glob/i);
    expect(() =>
      validateUserConfig(minimalUserConfig({ workspace: { tenants: ["apps", "apps/web"] } })),
    ).toThrow(/nested/i);
  });

  test("rejects a workspace block declaring both arms", () => {
    expect(() =>
      validateUserConfig(
        // @ts-expect-error the WorkspaceField union rejects both arms at compile
        minimalUserConfig({ workspace: { depth: 1, tenants: ["widget"] } }),
      ),
    ).toThrow(/exactly one of/i);
  });

  test("accepts a well-formed workKinds block (#300)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            reviews: { provider: "claude", model: "claude-haiku-4-5", effort: "low" },
            issues: { effort: "high" },
          },
        }),
      ),
    ).not.toThrow();
  });

  test("accepts effort: null as an explicit clear in a workKinds block (#335)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: { reviews: { model: "claude-haiku-4-5", effort: null } },
        }),
      ),
    ).not.toThrow();
  });

  test("accepts a workKinds block for a kind absent from workOrder — allowed and inert", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workOrder: ["issues"],
          workKinds: { reviews: { effort: "low" } },
        }),
      ),
    ).not.toThrow();
  });

  test("rejects an unknown workKinds kind key", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workKinds: { review: { effort: "low" } } as unknown as never }),
      ),
    ).toThrow(/unknown work kind "review"/i);
  });

  test("rejects an unknown workKinds provider value", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workKinds: { reviews: { provider: "gemini" } } as unknown as never }),
      ),
    ).toThrow(/workKinds\.reviews\.provider/);
  });

  test("rejects an unknown knob inside a workKinds block", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workKinds: { reviews: { timeout: 5000 } } as unknown as never }),
      ),
    ).toThrow(/unknown knob "timeout"/i);
  });

  test("rejects a non-object workKinds block", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workKinds: { reviews: "claude" } as unknown as never }),
      ),
    ).toThrow(/workKinds\.reviews/);
  });

  const inlineKind = { name: "nudge", fetch: () => {} } as unknown as never;

  test("accepts the three custom-entry arms directly under workKinds", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            inline: inlineKind,
            pathed: "./kinds/pathed.ts",
            wrapped: { path: "../kinds/wrapped.ts", staleDays: 7 },
          },
        }),
      ),
    ).not.toThrow();
  });

  test("a wrapper entry carries the tuning knobs beside module and options", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            nudge: { path: "./kinds/nudge.ts", model: "claude-haiku-4-5", effort: "low" },
          },
        }),
      ),
    ).not.toThrow();
  });

  test("wrapper knob values are validated like a built-in block's", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            nudge: { path: "./kinds/nudge.ts", provider: "gemini" } as unknown as never,
          },
        }),
      ),
    ).toThrow(/workKinds\.nudge\.provider/);
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            nudge: { path: "./kinds/nudge.ts", runTimeoutMs: -1 } as unknown as never,
          },
        }),
      ),
    ).toThrow(/workKinds\.nudge\.runTimeoutMs/);
  });

  test("a knob-only block under an unknown key rejects as a mistyped tuning block", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workKinds: { nudgee: { effort: "low" } } as unknown as never }),
      ),
    ).toThrow(/unknown work kind "nudgee".*issues/s);
  });

  test("a built-in accepts a replacement module: path-string sugar or the path knob", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ workKinds: { issues: "./kinds/my-issues.ts" } })),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            issues: { path: "./kinds/my-issues.ts", max: 3, effort: "low" },
          },
        }),
      ),
    ).not.toThrow();
  });

  test("a built-in's replacement path must not be a bare specifier", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ workKinds: { issues: "some-package/kind" } })),
    ).toThrow(/bare specifier/);
  });

  test("a built-in's extra field without a module is an error — nothing would read it", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: { issues: { max: 3 } } as unknown as never,
        }),
      ),
    ).toThrow(/unknown knob "max".*only read by a replacement/s);
  });

  test("the retired module spelling is a tombstone on any path block", () => {
    for (const kinds of [
      { issues: { module: "./kinds/my-issues.ts" } },
      { nudge: { module: "./kinds/nudge.ts", staleDays: 7 } },
    ]) {
      expect(() =>
        validateUserConfig(minimalUserConfig({ workKinds: kinds as unknown as never })),
      ).toThrow(/declares `module`.*named `path`.*phoebe migrate/s);
    }
  });

  test("the retired options wrapper is a tombstone on any module block", () => {
    for (const kinds of [
      { issues: { path: "./kinds/my-issues.ts", options: { max: 3 } } },
      { nudge: { path: "./kinds/nudge.ts", options: { max: 3 } } },
    ]) {
      expect(() =>
        validateUserConfig(minimalUserConfig({ workKinds: kinds as unknown as never })),
      ).toThrow(/declares `options`.*root fields.*phoebe migrate/s);
    }
  });

  test("workKindOverride picks the same knobs off every object entry", () => {
    const kinds = {
      issues: { path: "./kinds/my-issues.ts", max: 3, effort: "low" },
      nudge: { path: "./kinds/nudge.ts", model: "composer-mini" },
      pathed: "./kinds/pathed.ts",
    };
    expect(workKindOverride(kinds, "issues")).toEqual({ effort: "low" });
    expect(workKindOverride(kinds, "nudge")).toEqual({ model: "composer-mini" });
    expect(workKindOverride(kinds, "pathed")).toBeUndefined();
  });

  test("builtInKindPath reads the string sugar and the path knob, nothing else", () => {
    expect(builtInKindPath({ issues: "./kinds/my-issues.ts" }, "issues")).toEqual({
      path: "./kinds/my-issues.ts",
    });
    expect(
      builtInKindPath(
        { issues: { path: "./kinds/my-issues.ts", max: 3, effort: "low" } },
        "issues",
      ),
    ).toEqual({ path: "./kinds/my-issues.ts", options: { max: 3 } });
    expect(builtInKindPath({ issues: { effort: "low" } }, "issues")).toBeUndefined();
    expect(builtInKindPath(undefined, "issues")).toBeUndefined();
  });

  test("the retired custom block is a tombstone pointing at the flattening", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: { custom: { nudge: "./kinds/nudge.ts" } } as unknown as never,
        }),
      ),
    ).toThrow(/`workKinds\.custom` was retired.*phoebe migrate/s);
  });

  test("rejects an illegal custom kind name", () => {
    for (const bad of ["Nudge", "1nudge", "nudge_thing", "x".repeat(33)]) {
      expect(() =>
        validateUserConfig(
          minimalUserConfig({ workKinds: { [bad]: inlineKind } as unknown as never }),
        ),
      ).toThrow(/illegal kind/);
    }
  });

  test("rejects a bare-specifier module path, explaining the constraint", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ workKinds: { nudge: "some-package/kind" } })),
    ).toThrow(/bare specifier.*node_modules/s);
  });

  test("a module block's extra root fields are accepted as the kind's options", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: {
            nudge: { path: "./kinds/nudge.ts", staleDays: 7, channel: "C123" },
          },
        }),
      ),
    ).not.toThrow();
  });

  test("accepts a relative configDir", () => {
    expect(() => validateUserConfig(minimalUserConfig({ configDir: ".phoebe" }))).not.toThrow();
    expect(() =>
      validateUserConfig(minimalUserConfig({ configDir: "deploy/phoebe" })),
    ).not.toThrow();
  });

  test("rejects an absolute configDir", () => {
    expect(() => validateUserConfig(minimalUserConfig({ configDir: "/etc/phoebe" }))).toThrow(
      /configDir.*absolute/i,
    );
  });

  test("rejects a `..`-escaping or empty configDir", () => {
    expect(() => validateUserConfig(minimalUserConfig({ configDir: "../sibling" }))).toThrow(
      /configDir/i,
    );
    expect(() => validateUserConfig(minimalUserConfig({ configDir: "" }))).toThrow(/configDir/i);
  });

  test("accepts a well-formed gitIdentity (#199)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ gitIdentity: { name: "Widget Bot", email: "widget@acme.dev" } }),
      ),
    ).not.toThrow();
  });

  test("rejects a half-declared or malformed gitIdentity (#199)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ gitIdentity: { name: "Widget Bot" } as unknown as never }),
      ),
    ).toThrow(/gitIdentity/i);
    expect(() =>
      validateUserConfig(minimalUserConfig({ gitIdentity: { name: "Bot", email: "nope" } })),
    ).toThrow(/gitIdentity/i);
  });

  test("accepts a well-formed deployment block (#260)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          deployment: {
            startCommand: "systemctl start phoebe",
            stopCommand: "systemctl stop phoebe",
          },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          deployment: {
            startCommand: "podman compose up -d",
            stopCommand: "podman compose stop -t 3600",
            stopNowCommand: "podman compose stop -t 5",
          },
        }),
      ),
    ).not.toThrow();
  });

  test("rejects a deployment block missing or blanking startCommand / stopCommand (#260)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          deployment: { stopCommand: "systemctl stop phoebe" } as unknown as never,
        }),
      ),
    ).toThrow(/deployment.*startCommand/i);
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          deployment: { startCommand: "systemctl start phoebe", stopCommand: "   " },
        }),
      ),
    ).toThrow(/deployment.*stopCommand/i);
    expect(() =>
      validateUserConfig(minimalUserConfig({ deployment: {} as unknown as never })),
    ).toThrow(/deployment.*startCommand.*stopCommand/i);
  });

  test("accepts a deployment block carrying only host knobs (#530)", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ deployment: { slotCap: 2, slotFloorBudget: 0 } })),
    ).not.toThrow();
    expect(readDeploymentField({ deployment: { slotCap: 2 } })).toBeUndefined();
  });

  test("accepts limits for tenants' containers, on their own or beside the knobs (#1320)", () => {
    const containers = { memory: "8g", cpus: 4, tenants: { "service-a": { memory: "1.5GB" } } };
    for (const deployment of [{ containers }, { slotCap: 2, containers }]) {
      expect(() => validateUserConfig(minimalUserConfig({ deployment }))).not.toThrow();
      expect(readDeploymentField({ deployment })).toBeUndefined();
    }
  });

  test.each([
    ["8g", /`deployment\.containers` must be an object/],
    [{ memory: "8" }, /containers\.memory` must be a number with `m` or `g`.*got "8"/],
    [{ memory: 8 }, /containers\.memory` must be a number with `m` or `g`/],
    [{ memory: "5m" }, /at least 6m/],
    [{ cpus: 0 }, /containers\.cpus` must be a number of CPUs, at least 0\.01/],
    [{ cpus: "4" }, /containers\.cpus` must be a number of CPUs/],
    [{ swap: "1g" }, /names unknown field "swap".*`memory`, `cpus`, `tenants`/],
    [{ tenants: ["service-a"] }, /containers\.tenants` must be an object/],
    [{ tenants: { "service-a": { memory: "lots" } } }, /tenants\.service-a\.memory`/],
    [{ tenants: { "service-a": { tenants: {} } } }, /unknown field "tenants"/],
  ])("rejects limits outside their shape: %j (#1320)", (containers, message) => {
    const deployment = { containers } as unknown as { slotCap: number };
    expect(() => validateUserConfig(minimalUserConfig({ deployment }))).toThrow(message);
  });

  test("a tenant's own container block cannot name a limit (#1320)", () => {
    const container = { dockerfile: "Dockerfile", memory: "64g" };
    expect(() => validateUserConfig(minimalUserConfig({ container }))).toThrow(
      /`container\.memory` cannot be set.*`deployment\.containers` of the root config/,
    );
  });

  test("rejects a host knob outside its shape (#530)", () => {
    expect(() => validateUserConfig(minimalUserConfig({ deployment: { slotCap: 0 } }))).toThrow(
      /deployment\.slotCap.*must be an integer ≥ 1/,
    );
    expect(() =>
      validateUserConfig(minimalUserConfig({ deployment: { slotFloorBudget: -1 } })),
    ).toThrow(/deployment\.slotFloorBudget.*must be an integer ≥ 0/);
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ deployment: { reconcileIntervalMs: "fast" as unknown as number } }),
      ),
    ).toThrow(/deployment\.reconcileIntervalMs.*must be a number ≥ 1/);
  });

  test("readDeploymentHostKnobs ignores a value it cannot use (#530)", () => {
    expect(readDeploymentHostKnobs({ deployment: { slotCap: 3, slotFloorBudget: 0 } })).toEqual({
      slotCap: 3,
      slotFloorBudget: 0,
    });
    expect(readDeploymentHostKnobs({ deployment: { slotCap: 0, reconcileIntervalMs: 5 } })).toEqual(
      { reconcileIntervalMs: 5 },
    );
    expect(readDeploymentHostKnobs({})).toEqual({});
    expect(readDeploymentHostKnobs(null)).toEqual({});
  });

  test("rejects a deployment block whose stopNowCommand is present but blank (#260)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          deployment: {
            startCommand: "systemctl start phoebe",
            stopCommand: "systemctl stop phoebe",
            stopNowCommand: "",
          },
        }),
      ),
    ).toThrow(/deployment.*stopNowCommand/i);
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          deployment: {
            startCommand: "systemctl start phoebe",
            stopCommand: "systemctl stop phoebe",
            stopNowCommand: "   ",
          },
        }),
      ),
    ).toThrow(/deployment.*stopNowCommand/i);
  });

  test("rejects a deployment value that is not an object (#260)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ deployment: "systemctl start phoebe" as unknown as never }),
      ),
    ).toThrow(/deployment.*must be an object/i);
  });
});

describe("resolveConfig", () => {
  test("prScope takes a prefix list, and a kind block takes its own (#655)", () => {
    const resolved = resolveConfig(
      minimalUserConfig({
        prScope: ["renovate/"],
        pipelines: { work: { kinds: { checks: { prScope: [] } } } },
      }),
    );
    expect(resolved.prScope).toEqual(["renovate/"]);
    expect(workKindOverride(resolved.pipelines["work"]!.kinds, "checks")?.prScope).toEqual([]);
    expect(workKindOverride(resolved.pipelines["work"]!.kinds, "conflicts")?.prScope).toBe(
      undefined,
    );
  });

  test("a tenant prScope that is neither spelling is rejected (#655)", () => {
    expect(() => resolveConfig(minimalUserConfig({ prScope: "renovate/" } as never))).toThrow(
      /`prScope` must be "phoebe", "all", or an array of branch prefixes/,
    );
  });

  test("a prScope entry that is the empty string is rejected, since it would admit every branch (#655)", () => {
    expect(() => resolveConfig(minimalUserConfig({ prScope: [""] } as never))).toThrow(
      /`prScope` must be "phoebe", "all", or an array of branch prefixes/,
    );
  });

  test("a prScope entry holding whitespace is rejected, since no branch name can match it", () => {
    for (const prScope of [["  "], [" renovate/"], ["renovate/ "]]) {
      expect(() => resolveConfig(minimalUserConfig({ prScope } as never))).toThrow(
        /`prScope` must be "phoebe", "all", or an array of branch prefixes, each non-empty and free of whitespace/,
      );
    }
  });

  test("fills every optional field from CONFIG_DEFAULTS", () => {
    const resolved = resolveConfig(minimalUserConfig());
    expect(resolved.defaultBranch).toBe(CONFIG_DEFAULTS.defaultBranch);
    expect(resolved.branchPrefix).toBe(CONFIG_DEFAULTS.branchPrefix);
    expect(resolved.readyLabel).toBe(CONFIG_DEFAULTS.readyLabel);
    expect(resolved.researchLabel).toBe(CONFIG_DEFAULTS.researchLabel);
    expect(resolved.processingLabel).toBe(CONFIG_DEFAULTS.processingLabel);
    expect(resolved.mergedLabel).toBe(CONFIG_DEFAULTS.mergedLabel);
    expect(resolved.featureLabel).toBe(CONFIG_DEFAULTS.featureLabel);
    expect(resolved.featureBranchCatchUp).toBe(CONFIG_DEFAULTS.featureBranchCatchUp);
    expect(resolved.readyCommand).toBe(CONFIG_DEFAULTS.readyCommand);
    expect(resolved.blockedByPattern).toBe(CONFIG_DEFAULTS.blockedByPattern);
    expect(resolved.partOfPattern).toBe(CONFIG_DEFAULTS.partOfPattern);
    expect(resolved.reviewsSuccessHeading).toBe(CONFIG_DEFAULTS.reviewsSuccessHeading);
    expect(resolved.prScope).toBe(CONFIG_DEFAULTS.prScope);
    expect(resolved.draftPrs).toBe(CONFIG_DEFAULTS.draftPrs);
    expect(resolved.prOptOutLabel).toBe(CONFIG_DEFAULTS.prOptOutLabel);
    expect(resolved.workOrder).toEqual(CONFIG_DEFAULTS.workOrder);
    expect(resolved.defaultProvider).toBe(CONFIG_DEFAULTS.defaultProvider);
    expect(resolved.runTimeoutMs).toBe(CONFIG_DEFAULTS.runTimeoutMs);
    expect(resolved.maxUnproductiveRuns).toBe(CONFIG_DEFAULTS.maxUnproductiveRuns);
  });

  test("run-protection knobs carry sane shipped defaults", () => {
    expect(CONFIG_DEFAULTS.runTimeoutMs).toBe(2_700_000);
    expect(CONFIG_DEFAULTS.maxUnproductiveRuns).toBe(3);
    const resolved = resolveConfig(
      minimalUserConfig({ runTimeoutMs: 60_000, maxUnproductiveRuns: 5 }),
    );
    expect(resolved.runTimeoutMs).toBe(60_000);
    expect(resolved.maxUnproductiveRuns).toBe(5);
  });

  test("maxUnitTimeouts is a deprecated alias for maxUnproductiveRuns", () => {
    const resolved = resolveConfig(minimalUserConfig({ maxUnitTimeouts: 7 }));
    expect(resolved.maxUnproductiveRuns).toBe(7);
  });

  test("maxUnproductiveRuns takes precedence over deprecated maxUnitTimeouts", () => {
    const resolved = resolveConfig(
      minimalUserConfig({ maxUnproductiveRuns: 4, maxUnitTimeouts: 9 }),
    );
    expect(resolved.maxUnproductiveRuns).toBe(4);
  });

  test("creditIssueAuthor defaults on and can be switched off (#198)", () => {
    expect(CONFIG_DEFAULTS.creditIssueAuthor).toBe(true);
    expect(resolveConfig(minimalUserConfig()).creditIssueAuthor).toBe(true);
    expect(resolveConfig(minimalUserConfig({ creditIssueAuthor: false })).creditIssueAuthor).toBe(
      false,
    );
  });

  test("mergedLabel defaults to merged-to-feature and is overridable (#449)", () => {
    expect(CONFIG_DEFAULTS.mergedLabel).toBe("merged-to-feature");
    expect(resolveConfig(minimalUserConfig()).mergedLabel).toBe("merged-to-feature");
    expect(resolveConfig(minimalUserConfig({ mergedLabel: "landed" })).mergedLabel).toBe("landed");
  });

  test("featureLabel defaults to phoebe:feature and is overridable (#341)", () => {
    expect(CONFIG_DEFAULTS.featureLabel).toBe("phoebe:feature");
    expect(resolveConfig(minimalUserConfig()).featureLabel).toBe("phoebe:feature");
    expect(resolveConfig(minimalUserConfig({ featureLabel: "epic" })).featureLabel).toBe("epic");
  });

  test("featureBranchCatchUp defaults on and can be switched off (#341)", () => {
    expect(CONFIG_DEFAULTS.featureBranchCatchUp).toBe(true);
    expect(resolveConfig(minimalUserConfig()).featureBranchCatchUp).toBe(true);
    expect(
      resolveConfig(minimalUserConfig({ featureBranchCatchUp: false })).featureBranchCatchUp,
    ).toBe(false);
  });

  test("legacyAgentGitHubToken defaults off and turns on only for true (#1140)", () => {
    expect(CONFIG_DEFAULTS.legacyAgentGitHubToken).toBe(false);
    expect(resolveConfig(minimalUserConfig()).legacyAgentGitHubToken).toBe(false);
    expect(
      resolveConfig(minimalUserConfig({ legacyAgentGitHubToken: true })).legacyAgentGitHubToken,
    ).toBe(true);
  });

  test("clearErrorsOnStart defaults off and can be switched on", () => {
    expect(CONFIG_DEFAULTS.clearErrorsOnStart).toBe(false);
    expect(resolveConfig(minimalUserConfig()).clearErrorsOnStart).toBe(false);
    expect(resolveConfig(minimalUserConfig({ clearErrorsOnStart: true })).clearErrorsOnStart).toBe(
      true,
    );
  });

  test("disabled defaults false and can be switched on (#202)", () => {
    expect(CONFIG_DEFAULTS.disabled).toBe(false);
    expect(resolveConfig(minimalUserConfig()).disabled).toBe(false);
    expect(resolveConfig(minimalUserConfig({ disabled: true })).disabled).toBe(true);
  });

  test("preserves the caller's required-field values verbatim", () => {
    const resolved = resolveConfig(minimalUserConfig());
    expect(resolved.repoSlug).toBe("acme/widget");
    expect(resolved.repoUrl).toBe("https://github.com/acme/widget.git");
    expect(resolved.installCommand).toBe("npm ci");
    expect(resolved.checkCommand).toBe("npm run check");
    expect(resolved.testCommand).toBe("npm test");
  });

  test("caller overrides shadow the defaults", () => {
    const resolved = resolveConfig(
      minimalUserConfig({
        defaultBranch: "trunk",
        readyLabel: "green-light",
        readyCommand: "pnpm ready",
      }),
    );
    expect(resolved.defaultBranch).toBe("trunk");
    expect(resolved.readyLabel).toBe("green-light");
    expect(resolved.readyCommand).toBe("pnpm ready");
  });

  test("shallow-merges nested records: promptFiles overrides one at a time", () => {
    const resolved = resolveConfig(
      minimalUserConfig({ promptFiles: { issue: "custom/issue.md" } }),
    );
    expect(resolved.promptFiles.issue).toBe("custom/issue.md");
    expect(resolved.promptFiles.reviews).toBe(CONFIG_DEFAULTS.promptFiles.reviews);
    expect(resolved.promptFiles.conflict).toBe(CONFIG_DEFAULTS.promptFiles.conflict);
    expect(resolved.promptFiles.checks).toBe(CONFIG_DEFAULTS.promptFiles.checks);
    expect(resolved.promptFiles.research).toBe(CONFIG_DEFAULTS.promptFiles.research);
  });

  test("shallow-merges provider defaults: one model override leaves the others", () => {
    const resolved = resolveConfig(
      minimalUserConfig({ defaultModels: { claude: "claude-opus-4-7" } }),
    );
    expect(resolved.defaultModels.claude).toBe("claude-opus-4-7");
    expect(resolved.defaultModels.cursor).toBe(CONFIG_DEFAULTS.defaultModels.cursor);
    expect(resolved.defaultModels.codex).toBe(CONFIG_DEFAULTS.defaultModels.codex);
  });

  test("effort defaults to unset per provider, and merges the same way", () => {
    const bare = resolveConfig(minimalUserConfig());
    for (const provider of PROVIDER_NAMES) {
      expect(bare.defaultEfforts[provider]).toBeUndefined();
    }
    const resolved = resolveConfig(minimalUserConfig({ defaultEfforts: { claude: "low" } }));
    expect(resolved.defaultEfforts.claude).toBe("low");
    expect(resolved.defaultEfforts.cursor).toBeUndefined();
  });

  test("workKinds defaults to empty and passes user blocks through (#300)", () => {
    expect(resolveConfig(minimalUserConfig()).workKinds).toEqual({});
    const resolved = resolveConfig(
      minimalUserConfig({ workKinds: { reviews: { provider: "claude", effort: "low" } } }),
    );
    expect(resolved.workKinds.reviews).toEqual({ provider: "claude", effort: "low" });
    expect(resolved.workKinds.issues).toBeUndefined();
  });

  test("shallow-merges provider env vars the same way", () => {
    const resolved = resolveConfig(minimalUserConfig({ providerEnv: { cursor: "MY_CURSOR_KEY" } }));
    expect(resolved.providerEnv.cursor).toBe("MY_CURSOR_KEY");
    expect(resolved.providerEnv.claude).toBe(CONFIG_DEFAULTS.providerEnv.claude);
  });

  test("derives per-tenant paths from the slug under the default data base", () => {
    const resolved = resolveConfig(minimalUserConfig());
    expect(resolved.paths.repoDir).toBe("/data/repos/acme/widget/repo");
    expect(resolved.paths.worktreesDir).toBe("/data/repos/acme/widget/worktrees");
    expect(resolved.paths.stateDir).toBe("/data/repos/acme/widget/state");
  });

  test("threads a custom data base into the derived paths", () => {
    const resolved = resolveConfig(minimalUserConfig(), { dataBase: "/srv/phoebe" });
    expect(resolved.paths.repoDir).toBe("/srv/phoebe/acme/widget/repo");
    expect(resolved.paths.worktreesDir).toBe("/srv/phoebe/acme/widget/worktrees");
    expect(resolved.paths.stateDir).toBe("/srv/phoebe/acme/widget/state");
  });

  test("defaults name a model and env var for every declared provider", () => {
    for (const provider of PROVIDER_NAMES) {
      expect(CONFIG_DEFAULTS.defaultModels[provider]).toBeTruthy();
      expect(CONFIG_DEFAULTS.providerEnv[provider]).toBeTruthy();
    }
  });

  test("default partOfPattern compiles and captures the parent issue number", () => {
    const match = new RegExp(CONFIG_DEFAULTS.partOfPattern, "i").exec("Part of #341.");
    expect(Number(match?.[1])).toBe(341);
  });

  test("default blockedByPattern compiles and captures the issue number", () => {
    const pattern = new RegExp(CONFIG_DEFAULTS.blockedByPattern, "gi");
    const matches = [..."Blocked by #42\nblocked by  #7".matchAll(pattern)].map((m) =>
      Number(m[1]),
    );
    expect(matches).toEqual([42, 7]);
  });

  test("round-trips a config carrying bootstrapper-only engine + workspace fields", () => {
    const user: PhoebeUserConfig = minimalUserConfig({
      engine: { source: "github", ref: "v0.1.0" },
      workspace: { depth: 2 },
    });
    const resolved = resolveConfig(user);
    expect(resolved.repoSlug).toBe("acme/widget");
    expect(resolved.defaultBranch).toBe(CONFIG_DEFAULTS.defaultBranch);
    expect(resolved.paths.repoDir).toBe("/data/repos/acme/widget/repo");
  });

  test("drops bootstrapper-only engine, workspace, configDir, gitIdentity, and deployment from the engine-facing shape", () => {
    const resolved = resolveConfig(
      minimalUserConfig({
        engine: { source: "local" },
        workspace: { depth: 2 },
        configDir: ".phoebe",
        gitIdentity: { name: "Widget Bot", email: "widget@acme.dev" },
        deployment: {
          startCommand: "systemctl start phoebe",
          stopCommand: "systemctl stop phoebe",
        },
      }),
    );
    expect(resolved).not.toHaveProperty("engine");
    expect(resolved).not.toHaveProperty("workspace");
    expect(resolved).not.toHaveProperty("configDir");
    expect(resolved).not.toHaveProperty("gitIdentity");
    expect(resolved).not.toHaveProperty("deployment");
    expect(Object.keys(resolved).sort()).not.toContain("engine");
    expect(Object.keys(resolved).sort()).not.toContain("workspace");
    expect(Object.keys(resolved).sort()).not.toContain("configDir");
    expect(Object.keys(resolved).sort()).not.toContain("gitIdentity");
    expect(Object.keys(resolved).sort()).not.toContain("deployment");
  });
});

describe("the pipelines block (#415)", () => {
  test("a legal block resolves with per-pipeline defaults filled", () => {
    const resolved = resolveConfig(
      minimalUserConfig({ pipelines: { intake: { order: ["research"] } } }),
    );
    expect(resolved.pipelines["intake"]).toEqual({
      order: ["research"],
      kinds: {},
      concurrency: 1,
      disabled: false,
      priority: 0,
    });
  });

  test("the work pipeline exists whether or not it is declared", () => {
    expect(Object.keys(resolveConfig(minimalUserConfig()).pipelines)).toEqual(["work"]);
  });

  test("a pipeline name outside the kind-name charset is rejected", () => {
    for (const name of ["in#take", "Intake", "1intake", "-intake"]) {
      expect(() => validateUserConfig(minimalUserConfig({ pipelines: { [name]: {} } }))).toThrow(
        /names illegal pipeline/,
      );
    }
  });

  test("a workspace root may not declare pipelines", () => {
    expect(() =>
      validateUserConfig({ workspace: { depth: 1 }, pipelines: { intake: {} } } as never),
    ).toThrow(/declares `pipelines` on a workspace root/);
  });

  test("an unknown knob is a boot error, not an inert key", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ pipelines: { work: { concurency: 2 } } } as never)),
    ).toThrow(/names unknown knob "concurency"/);
  });

  test("the scalar knobs are type-checked", () => {
    const reject = (pipeline: unknown, pattern: RegExp) =>
      expect(() =>
        validateUserConfig(minimalUserConfig({ pipelines: { work: pipeline } } as never)),
      ).toThrow(pattern);
    reject({ concurrency: 0 }, /concurrency must be a positive number/);
    reject({ pollIntervalMs: "15000" }, /pollIntervalMs must be a positive number/);
    reject({ priority: 1.5 }, /priority must be an integer/);
    reject({ disabled: "yes" }, /disabled must be a boolean/);
    reject({ order: "checks" }, /order must be an array of kind names/);
  });

  test("a pipeline's kinds block is validated under its own config path", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ pipelines: { intake: { kinds: { bogus: {} } } } } as never),
      ),
    ).toThrow(/`pipelines.intake.kinds` names unknown work kind "bogus"/);
  });
});

describe("deprecated pipeline aliases (#415)", () => {
  test("workOrder and pipelines.work.order together is an error naming both", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workOrder: ["checks"], pipelines: { work: { order: ["checks"] } } }),
      ),
    ).toThrow(/declares both `workOrder` and `pipelines.work.order`/);
  });

  test("workKinds and pipelines.work.kinds together is an error naming both", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ workKinds: { checks: {} }, pipelines: { work: { kinds: {} } } }),
      ),
    ).toThrow(/declares both `workKinds` and `pipelines.work.kinds`/);
  });

  test("promptFiles collides only on the key the kind block re-points", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          promptFiles: { issue: "a.md" },
          pipelines: { work: { kinds: { issues: { promptFile: "b.md" } } } },
        }),
      ),
    ).toThrow(/declares both `promptFiles.issue` and `pipelines.work.kinds.issues.promptFile`/);
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          promptFiles: { reviews: "a.md" },
          pipelines: { work: { kinds: { issues: { promptFile: "b.md" } } } },
        }),
      ),
    ).not.toThrow();
  });

  test("reports which superseded fields a config still uses", () => {
    expect(deprecatedPipelineAliases(minimalUserConfig())).toEqual([]);
    expect(
      deprecatedPipelineAliases(
        minimalUserConfig({ workOrder: ["checks"], promptFiles: { issue: "a.md" } }),
      ),
    ).toEqual(["workOrder", "promptFiles"]);
  });
});

describe("work-kind tuning knobs widened by #415", () => {
  test("promptFile, runTimeoutMs and disabled are accepted", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          workKinds: { issues: { promptFile: "p/x.md", runTimeoutMs: 60_000, disabled: true } },
        }),
      ),
    ).not.toThrow();
  });

  test("each is type-checked", () => {
    const reject = (block: unknown, pattern: RegExp) =>
      expect(() =>
        validateUserConfig(minimalUserConfig({ workKinds: { issues: block } } as never)),
      ).toThrow(pattern);
    reject({ promptFile: "  " }, /promptFile` must be a path string/);
    reject({ runTimeoutMs: -1 }, /runTimeoutMs` must be a positive number/);
    reject({ disabled: "true" }, /disabled` must be a boolean/);
  });

  test("prScope is a knob a janitor's block may carry (#655)", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          pipelines: { work: { kinds: { checks: { prScope: ["renovate/"] } } } },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ pipelines: { work: { kinds: { checks: { prScope: "all" } } } } }),
      ),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          pipelines: { work: { kinds: { checks: { prScope: ["renovate/", 7] } } } },
        } as never),
      ),
    ).toThrow(/pipelines\.work\.kinds\.checks\.prScope` must be "phoebe", "all", or an array/);
  });
});

describe("a kind's step-ups (#1170)", () => {
  const withStepUps = (kind: string, stepUps: unknown) =>
    minimalUserConfig({
      pipelines: {
        work: {
          kinds: {
            [kind]: kind === "issues" ? { stepUps } : { path: "./kinds/nudge.ts", stepUps },
          },
        },
      },
    } as never);

  test("a list of entries holding any of provider, model and effort is accepted", () => {
    const stepUps = [{ model: "claude-opus-5-6" }, { provider: "codex", effort: null }, {}];
    for (const kind of ["issues", "nudge"]) {
      expect(() => validateUserConfig(withStepUps(kind, stepUps))).not.toThrow();
    }
  });

  test("a malformed list is rejected, naming the kind and the entry", () => {
    const reject = (stepUps: unknown, pattern: RegExp) =>
      expect(() => validateUserConfig(withStepUps("issues", stepUps))).toThrow(pattern);
    reject({ model: "m" }, /`pipelines\.work\.kinds\.issues\.stepUps` must be a list/);
    reject([{}, "claude-opus-5-6"], /kinds\.issues\.stepUps\[1\]` must be an object/);
    reject(
      [{}, { promptFile: "p.md" }],
      /kinds\.issues\.stepUps\[1\]` names unknown field "promptFile"/,
    );
    reject(
      [{ provider: "gemini" }],
      /kinds\.issues\.stepUps\[0\]\.provider` must be one of .*"gemini"/,
    );
    reject([{ model: 4 }], /kinds\.issues\.stepUps\[0\]\.model` must be a string/);
    reject([{ effort: 4 }], /kinds\.issues\.stepUps\[0\]\.effort` must be a string or null/);
    expect(() => validateUserConfig(withStepUps("nudge", "opus"))).toThrow(
      /kinds\.nudge\.stepUps` must be a list/,
    );
  });

  test("stepUps is a reserved name, never one of a kind's options", () => {
    const block = { path: "./kinds/nudge.ts", staleDays: 7, stepUps: [{ effort: "high" }] };
    expect(pathEntryOptions(block)).toEqual({ staleDays: 7 });
    expect(workKindOverride({ nudge: block }, "nudge")).toEqual({ stepUps: [{ effort: "high" }] });
  });
});

describe("a kind's pre-review (#1182)", () => {
  const withPreReview = (kind: string, preReview: unknown) =>
    minimalUserConfig({
      pipelines: {
        work: {
          kinds: {
            [kind]: kind === "nudge" ? { path: "./kinds/nudge.ts", preReview } : { preReview },
          },
        },
      },
    } as never);

  test("a boolean, or an object of any of its fields, is accepted", () => {
    const full = { provider: "codex", model: "m", effort: null, promptFile: "p.md" };
    for (const preReview of [true, false, {}, full]) {
      for (const kind of ["issues", "research", "nudge"]) {
        expect(() => validateUserConfig(withPreReview(kind, preReview))).not.toThrow();
      }
    }
  });

  test("anything else is rejected, naming the kind and the field", () => {
    const reject = (preReview: unknown, pattern: RegExp) =>
      expect(() => validateUserConfig(withPreReview("issues", preReview))).toThrow(pattern);
    reject("codex", /`pipelines\.work\.kinds\.issues\.preReview` must be a boolean or an object/);
    reject([], /kinds\.issues\.preReview` must be a boolean or an object/);
    reject(null, /kinds\.issues\.preReview` must be a boolean or an object/);
    reject({ severity: "high" }, /kinds\.issues\.preReview` names unknown field "severity"/);
    reject({ provider: "gemini" }, /kinds\.issues\.preReview\.provider` must be one of .*"gemini"/);
    reject({ model: 4 }, /kinds\.issues\.preReview\.model` must be a string/);
    reject({ effort: 4 }, /kinds\.issues\.preReview\.effort` must be a string or null/);
    reject({ promptFile: " " }, /kinds\.issues\.preReview\.promptFile` must be a path string/);
  });

  test.each(["conflicts", "checks", "reviews"])("%s takes none", (kind) => {
    expect(() => validateUserConfig(withPreReview(kind, true))).toThrow(
      new RegExp(`kinds\\.${kind}\\.preReview\` cannot be set: the ${kind} kind`),
    );
  });
});

describe("the built-in kinds' default prompt paths (#419)", () => {
  test("every kind has one, and it is what the deprecated promptFiles block defaults to", () => {
    for (const [kind, key] of Object.entries(PROMPT_FILE_KEY_BY_KIND)) {
      const fromKind =
        DEFAULT_PROMPT_FILE_BY_KIND[kind as keyof typeof DEFAULT_PROMPT_FILE_BY_KIND];
      expect(fromKind, `default prompt path for "${kind}"`).toBe(CONFIG_DEFAULTS.promptFiles[key]);
    }
    expect(Object.keys(DEFAULT_PROMPT_FILE_BY_KIND).sort()).toEqual(
      Object.keys(PROMPT_FILE_KEY_BY_KIND).sort(),
    );
  });

  test("a kind reads its path through the resolved config, migrated or not", () => {
    const declared = resolveConfig(
      minimalUserConfig({
        pipelines: { work: { kinds: { issues: { promptFile: "p/mine.md" } } } },
      }),
    );
    expect(declared.pipelines["work"]!.kinds["issues"]).toEqual({ promptFile: "p/mine.md" });
    expect(resolveConfig(minimalUserConfig()).promptFiles.issue).toBe(
      DEFAULT_PROMPT_FILE_BY_KIND.issues,
    );
  });
});

describe("reporting field (#474)", () => {
  const resolve = resolveConfig;
  const base = {
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
  };

  test("a well-formed block validates, is read back, and never reaches the resolved config", () => {
    const user = {
      ...base,
      reporting: { maintainers: true, dsn: "https://k@h/1", includeRef: false },
    };
    expect(readReportingField(user)).toEqual(user.reporting);
    expect("reporting" in resolve(user)).toBe(false);
    expect(readReportingField({ ...base, reporting: undefined })).toBeUndefined();
  });

  test.each([
    [{ maintainer: true }, 'names unknown field "maintainer"'],
    [{ maintainers: "yes" }, "`reporting.maintainers` must be a boolean"],
    [{ includeRef: 1 }, "`reporting.includeRef` must be a boolean"],
    [{ dsn: "" }, "`reporting.dsn` must be a non-empty DSN string"],
    ["on", "`reporting` must be an object"],
  ])("rejects %j at resolve time", (reporting, message) => {
    expect(() => resolve({ ...base, reporting } as never)).toThrow(message);
  });
});

describe("the `remote` block (map #690)", () => {
  test("both arms parse, and the host arm's ports are optional", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ remote: { tailscale: "sidecar" } })),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(minimalUserConfig({ remote: { tailscale: "host" } })),
    ).not.toThrow();
    expect(() =>
      validateUserConfig(
        minimalUserConfig({ remote: { tailscale: "host", port: 8443, httpsPort: 8443 } }),
      ),
    ).not.toThrow();
  });

  test("`port` and `httpsPort` are refused on the sidecar arm, naming serve.json", () => {
    expect(() =>
      validateRemoteField({ tailscale: "sidecar", port: 7463 } as unknown as never),
    ).toThrow(/remote\.port.*serve\.json/);
    expect(() =>
      validateRemoteField({ tailscale: "sidecar", httpsPort: 443 } as unknown as never),
    ).toThrow(/remote\.httpsPort.*serve\.json/);
  });

  test("an unknown arm, an unknown field and a bad port are each named", () => {
    expect(() => validateRemoteField({ tailscale: "funnel" } as unknown as never)).toThrow(
      /remote\.tailscale.*"sidecar".*"host"/,
    );
    expect(() => validateRemoteField({ tailscale: "host", url: "x" } as unknown as never)).toThrow(
      /unknown field "url"/,
    );
    expect(() => validateRemoteField({ tailscale: "host", port: 0 })).toThrow(
      /remote\.port.*1 and 65535/,
    );
    expect(() => validateRemoteField({ tailscale: "host", httpsPort: 44.3 })).toThrow(
      /remote\.httpsPort/,
    );
    expect(() => validateRemoteField("sidecar" as unknown as never)).toThrow(/must be an object/);
  });

  test("resolveConfig drops it — the engine never sees the block", () => {
    const resolved = resolveConfig(
      minimalUserConfig({ remote: { tailscale: "host", port: 9000 } }),
    );
    expect("remote" in resolved).toBe(false);
  });

  test("resolveRemote fills the host arm's defaults and leaves the sidecar bare", () => {
    expect(resolveRemote({ tailscale: "sidecar" })).toEqual({ arm: "sidecar" });
    expect(resolveRemote({ tailscale: "host" })).toEqual({
      arm: "host",
      port: 7463,
      httpsPort: 443,
    });
    expect(resolveRemote({ tailscale: "host", port: 9000, httpsPort: 8443 })).toEqual({
      arm: "host",
      port: 9000,
      httpsPort: 8443,
    });
  });

  test("readRemoteField is strict and readRemoteLeniently is not", () => {
    expect(readRemoteField({})).toBeUndefined();
    expect(readRemoteField({ remote: { tailscale: "sidecar" } })).toEqual({ tailscale: "sidecar" });
    expect(() => readRemoteField({ remote: { tailscale: "nope" } })).toThrow(/remote\.tailscale/);
    expect(readRemoteLeniently({ remote: { tailscale: "nope" } })).toBeUndefined();
    expect(readRemoteLeniently({ remote: { tailscale: "host" } })).toEqual({
      arm: "host",
      port: 7463,
      httpsPort: 443,
    });
    expect(readRemoteLeniently(null)).toBeUndefined();
  });
});

describe("the risk block (#1184)", () => {
  const risk = (block: unknown) => ({ ...minimalUserConfig(), risk: block }) as PhoebeUserConfig;

  test("is absent when undeclared, and fills what a declared one leaves out", () => {
    expect(resolveConfig(minimalUserConfig())).not.toHaveProperty("risk");
    expect(resolveConfig(risk({})).risk).toEqual({ high: [], low: [], lowMaxLines: 200 });
    const full = { high: ["src/**"], low: ["docs/**"], lowMaxLines: 50 };
    expect(resolveConfig(risk(full)).risk).toEqual(full);
  });

  test.each([
    [["src/**"], /`risk` must be an object/],
    [{ hihg: [] }, /`risk` names unknown field "hihg"/],
    [{ high: "src/**" }, /`risk\.high` must be a list/],
    [{ high: ["src/**", ""] }, /`risk\.high\[1\]` must be a non-empty glob pattern/],
    [{ low: [7] }, /`risk\.low\[0\]` must be a non-empty glob pattern/],
    [{ lowMaxLines: 0 }, /`risk\.lowMaxLines` must be a positive whole number/],
    [{ lowMaxLines: -5 }, /`risk\.lowMaxLines` must be a positive whole number/],
    [{ lowMaxLines: 1.5 }, /`risk\.lowMaxLines` must be a positive whole number/],
    [{ lowMaxLines: "200" }, /`risk\.lowMaxLines` must be a positive whole number/],
  ])("refuses %j", (block, message) => {
    expect(() => validateUserConfig(risk(block))).toThrow(message);
  });

  test("is refused on a workspace root", () => {
    expect(() =>
      validateUserConfig({
        workspace: { tenants: ["a"] },
        risk: {},
      } as unknown as PhoebeUserConfig),
    ).toThrow(/`risk` on a workspace root/);
  });
});

describe("the wake block (#1133)", () => {
  test("holds two optional whole-millisecond fields and nothing else", () => {
    expect(() =>
      validateUserConfig(minimalUserConfig({ wake: { debounceMs: 0, minIntervalMs: 10_000 } })),
    ).not.toThrow();
    expect(() => validateWakeField({ debounceMs: -1 })).toThrow(/wake\.debounceMs/);
    expect(() => validateWakeField({ minIntervalMs: 1.5 })).toThrow(/wake\.minIntervalMs/);
    expect(() => validateWakeField({ relay: {} } as never)).toThrow(/unknown field "relay"/);
    expect(() => validateWakeField([] as never)).toThrow(/must be an object/);
  });

  test("resolveConfig drops it, and boot reads it leniently with defaults filled", () => {
    expect("wake" in resolveConfig(minimalUserConfig({ wake: { debounceMs: 1_000 } }))).toBe(false);
    expect(WAKE_DEFAULTS).toEqual({ debounceMs: 3_000, minIntervalMs: 5_000 });
    expect(readWakeLeniently({})).toEqual(WAKE_DEFAULTS);
    expect(readWakeLeniently(null)).toEqual(WAKE_DEFAULTS);
    expect(readWakeLeniently({ wake: { debounceMs: 1_000 } })).toEqual({
      debounceMs: 1_000,
      minIntervalMs: 5_000,
    });
    expect(readWakeLeniently({ wake: { debounceMs: "soon" } })).toEqual(WAKE_DEFAULTS);
  });
});

describe("wake.githubRelay (#1135)", () => {
  test("names two environment variables and nothing else", () => {
    expect(() =>
      validateUserConfig(
        minimalUserConfig({
          wake: { githubRelay: { urlEnv: "HOOK_URL", secretEnv: "HOOK_SECRET" } },
        }),
      ),
    ).not.toThrow();
    expect(() => validateWakeField({ githubRelay: {} })).not.toThrow();
    expect(() => validateWakeField({ githubRelay: { url: "https://x" } } as never)).toThrow(
      /unknown field "url"/,
    );
    expect(() => validateWakeField({ githubRelay: { secretEnv: "not a name" } })).toThrow(
      /wake\.githubRelay\.secretEnv/,
    );
    expect(() => validateWakeField({ githubRelay: { urlEnv: "" } })).toThrow(/urlEnv/);
    expect(() => validateWakeField({ githubRelay: "on" } as never)).toThrow(/must be an object/);
  });

  test("resolveConfig drops it, and boot reads it leniently with the default names", () => {
    expect("wake" in resolveConfig(minimalUserConfig({ wake: { githubRelay: {} } }))).toBe(false);
    expect(readGithubRelayLeniently({})).toBeNull();
    expect(readGithubRelayLeniently({ wake: { debounceMs: 1 } })).toBeNull();
    expect(readGithubRelayLeniently({ wake: { githubRelay: {} } })).toEqual(GITHUB_RELAY_DEFAULTS);
    expect(GITHUB_RELAY_DEFAULTS).toEqual({
      urlEnv: "PHOEBE_WEBHOOK_RELAY_URL",
      secretEnv: "PHOEBE_WEBHOOK_SECRET",
    });
    expect(readGithubRelayLeniently({ wake: { githubRelay: { secretEnv: "HOOK" } } })).toEqual({
      urlEnv: "PHOEBE_WEBHOOK_RELAY_URL",
      secretEnv: "HOOK",
    });
    expect(readGithubRelayLeniently({ wake: { githubRelay: { secretEnv: 1 } } })).toBeNull();
    expect(readWakeLeniently({ wake: { githubRelay: {} } })).toEqual(WAKE_DEFAULTS);
  });
});

describe("the notice block (#1200)", () => {
  const validate = (notice: unknown): void =>
    validateUserConfig(minimalUserConfig({ notice } as Partial<PhoebeUserConfig>));

  test("an empty block takes every default, and no block resolves to none", () => {
    expect(resolveConfig(minimalUserConfig({ notice: {} })).notice).toEqual(NOTICE_DEFAULTS);
    expect(resolveConfig(minimalUserConfig()).notice).toBeUndefined();
    expect(noticeEnvKeys(NOTICE_DEFAULTS)).toEqual(["PHOEBE_NOTICE_URL", "PHOEBE_NOTICE_SECRET"]);
    expect(noticeEnvKeys(undefined)).toEqual([]);
  });

  test("the names and the events can each be set", () => {
    const notice = {
      urlEnv: "ACME_HOOK",
      secretEnv: "ACME_HOOK_SECRET",
      events: ["paused"],
    } as const;
    expect(resolveConfig(minimalUserConfig({ notice })).notice).toEqual(notice);
  });

  test("an unknown event is refused by name", () => {
    expect(() => validate({ events: ["paused", "answered"] })).toThrow(/"answered"/);
    expect(() => validate({ events: "paused" })).toThrow(/events/);
  });

  test("a URL where a variable's name belongs is refused without being repeated", () => {
    let message = "";
    try {
      validate({ urlEnv: "https://hooks.example.test/url-path-token" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("urlEnv");
    expect(message).not.toContain("url-path-token");
  });

  test("a setting's name is refused, since `phoebe config` prints what it holds", () => {
    const settings = [...catalogueEnvNames(), workKindEnvVar("my-kind", "model")];
    for (const name of [...settings, "PHOEBE_DATA_DIR"]) {
      expect(() => validate({ secretEnv: name })).toThrow(`\`notice.secretEnv\` names ${name}`);
      expect(() => validate({ urlEnv: name })).toThrow(`\`notice.urlEnv\` names ${name}`);
    }
    validate({ urlEnv: "PHOEBE_NOTICE_URL", secretEnv: "PHOEBE_NOTICE_SECRET" });
  });

  test("an unknown field, one variable for both, and a workspace root are refused", () => {
    expect(() => validate({ url: "x" })).toThrow(/unknown field "url"/);
    expect(() => validate({ urlEnv: "ACME_HOOK", secretEnv: "ACME_HOOK" })).toThrow(/ACME_HOOK/);
    expect(() =>
      validateUserConfig({ workspace: { depth: 1 }, notice: {} } as unknown as PhoebeUserConfig),
    ).toThrow(/`notice` on a workspace root/);
  });
});

describe("the container block (#1307)", () => {
  const container = (block: unknown, rest: Partial<PhoebeUserConfig> = {}) =>
    ({ ...minimalUserConfig(rest), container: block }) as PhoebeUserConfig;
  const full = { dockerfile: "docker/dev.Dockerfile", target: "dev", group: "node" };

  test("is absent when undeclared, and resolves to what was declared", () => {
    expect(resolveConfig(minimalUserConfig())).not.toHaveProperty("container");
    expect(resolveConfig(container(full)).container).toEqual(full);
    const devcontainer = { devcontainer: ".devcontainer/devcontainer.json", group: "node" };
    for (const block of [{ dockerfile: "Dockerfile" }, devcontainer]) {
      expect(resolveConfig(container(block)).container).toEqual(block);
    }
  });

  test.each([
    ["Dockerfile", /`container` must be an object/],
    [null, /`container` must be an object/],
    [{}, /Set `container.dockerfile` or `container.devcontainer`/],
    [{ dockerfile: "Dockerfile", devcontainer: ".devcontainer.json" }, /Keep the one/],
    [{ devcontainer: "" }, /`container.devcontainer` must be a non-empty path/],
    [{ devcontainer: "../devcontainer.json" }, /must stay inside the repository/],
    [{ devcontainer: ".devcontainer/dev.json" }, /a file called devcontainer.json or/],
    [{ devcontainer: ".devcontainer.json", target: "dev" }, /`build.target` in .devcontainer.json/],
    [{ dockerfile: " " }, /`container.dockerfile` must be a non-empty path/],
    [{ dockerfile: "/etc/Dockerfile" }, /must be relative to the repository root/],
    [{ dockerfile: "../Dockerfile" }, /must stay inside the repository/],
    [{ dockerfile: "Dockerfile", target: "--push" }, /`container.target` must name a build stage/],
    [{ dockerfile: "Dockerfile", target: 1 }, /`container.target` must name a build stage/],
    [{ dockerfile: "Dockerfile", group: "" }, /`container.group` must name a group/],
    [{ dockerfile: "Dockerfile", image: "node" }, /`container` names unknown field "image"/],
  ])("refuses %j", (block, message) => {
    expect(() => resolveConfig(container(block))).toThrow(message);
  });

  test("is refused beside lifecycle commands, naming the ones to remove", () => {
    const deployment = { startCommand: "./up.sh", stopCommand: "./down.sh" };
    expect(() => resolveConfig(container(full, { deployment }))).toThrow(
      /Remove `startCommand`, `stopCommand` from `deployment`, or remove `container`/,
    );
  });

  test("is accepted beside the other deployment settings", () => {
    const deployment = { slotCap: 2, reconcileIntervalMs: 30_000 };
    expect(resolveConfig(container(full, { deployment })).container).toEqual(full);
  });

  test("is refused beside legacyAgentGitHubToken, naming the fix", () => {
    expect(() => resolveConfig(container(full, { legacyAgentGitHubToken: true }))).toThrow(
      /remove `legacyAgentGitHubToken`, or remove `container`/,
    );
    expect(resolveConfig(container(full, { legacyAgentGitHubToken: false })).container).toEqual(
      full,
    );
  });

  test("is refused on a workspace root", () => {
    expect(() =>
      validateUserConfig({ workspace: {}, container: full } as unknown as PhoebeUserConfig),
    ).toThrow(/`container` on a workspace root/);
  });
});
