import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { resolveConfig, type PhoebeUserConfig } from "./config-schema.ts";
import {
  enumerateDeclaredEnv,
  enumeratePipelines,
  parsePipelinesArgs,
} from "./pipeline-enumerate.ts";

function userConfig(overrides: Partial<PhoebeUserConfig> = {}): PhoebeUserConfig {
  return {
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    ...overrides,
  };
}

async function enumerate(overrides: Partial<PhoebeUserConfig> = {}, configDir = process.cwd()) {
  return await enumeratePipelines(
    resolveConfig(userConfig(overrides), { dataBase: "/tmp/phoebe-test" }),
    configDir,
  );
}

function kindModule(source: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-enumerate-"));
  const path = join(dir, "nudge.ts");
  writeFileSync(path, source);
  return { dir, path };
}

const SCRATCH_KIND_SOURCE = `export default {
  name: "nudge",
  oneShotEligible: true,
  promptFile: "prompts/custom.md",
  workspace: "scratch",
  report: { noun: "nudge(s)", describe: (unit) => unit.ref },
  fetch: () => Promise.resolve([]),
  select: () => ({ unit: null, skipped: [], total: 0 }),
  run: () => Promise.resolve(),
};
`;

describe("enumeratePipelines", () => {
  test("a config with no pipelines block enumerates one work pipeline", async () => {
    const pipelines = await enumerate();
    expect(pipelines).toHaveLength(1);
    expect(pipelines[0]).toMatchObject({
      name: "work",
      disabled: false,
      priority: 0,
      concurrency: 1,
      needsClone: true,
    });
    expect(pipelines[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  test("two declared pipelines enumerate with distinct fingerprints", async () => {
    const pipelines = await enumerate({
      pipelines: {
        work: { order: ["conflicts", "checks"] },
        intake: { pollIntervalMs: 15_000 },
      },
    });
    expect(pipelines.map((pipeline) => pipeline.name)).toEqual(["work", "intake"]);
    expect(pipelines[0]?.fingerprint).not.toBe(pipelines[1]?.fingerprint);
  });

  test("the hot knobs never move a fingerprint, at the pipeline or its kinds", async () => {
    const pipelines = {
      work: { order: ["conflicts"] },
      intake: { pollIntervalMs: 15_000, kinds: { checks: { model: "sonnet" } } },
    };
    const before = await enumerate({ pipelines });
    const after = await enumerate({
      pipelines: {
        ...pipelines,
        intake: {
          ...pipelines.intake,
          disabled: true,
          priority: 5,
          kinds: { checks: { model: "sonnet", disabled: true } },
        },
      },
    });
    expect(after.map((pipeline) => pipeline.fingerprint)).toEqual(
      before.map((pipeline) => pipeline.fingerprint),
    );
    expect(after[1]).toMatchObject({ name: "intake", disabled: true, priority: 5 });
  });

  test("spend limits never move a fingerprint, and both levels arrive (#990)", async () => {
    const before = await enumerate({ pipelines: { work: {}, intake: {} } });
    const after = await enumerate({
      spend: { ceiling: { usd24h: 20 } },
      pipelines: { work: {}, intake: { spend: { warn: { tokens7d: 1e6 } } } },
    });
    expect(after.map((pipeline) => pipeline.fingerprint)).toEqual(
      before.map((pipeline) => pipeline.fingerprint),
    );
    expect(after[0]).toMatchObject({ name: "work", tenantSpend: { ceiling: { usd24h: 20 } } });
    expect(after[0]).not.toHaveProperty("spend");
    expect(after[1]).toMatchObject({
      name: "intake",
      spend: { warn: { tokens7d: 1e6 } },
      tenantSpend: { ceiling: { usd24h: 20 } },
    });
    expect(before[0]).not.toHaveProperty("tenantSpend");
  });

  test("a cold knob moves only its own pipeline's fingerprint", async () => {
    const before = await enumerate({
      pipelines: { work: { order: ["conflicts"] }, intake: { pollIntervalMs: 15_000 } },
    });
    const after = await enumerate({
      pipelines: { work: { order: ["conflicts"] }, intake: { pollIntervalMs: 30_000 } },
    });
    expect(after[0]?.fingerprint).toBe(before[0]?.fingerprint);
    expect(after[1]?.fingerprint).not.toBe(before[1]?.fingerprint);
  });

  test("two pipelines tuned identically still differ, because the name is in the digest", async () => {
    const pipelines = await enumerate({
      pipelines: { work: { concurrency: 2 }, intake: { concurrency: 2 } },
    });
    expect(pipelines[0]?.fingerprint).not.toBe(pipelines[1]?.fingerprint);
  });

  test("an edited inline kind moves the fingerprint of the pipeline that declares it", async () => {
    const inline = (run: () => Promise<void>) => ({
      pipelines: {
        intake: {
          kinds: {
            nudge: {
              name: "nudge",
              oneShotEligible: true,
              promptFile: "prompts/custom.md",
              workspace: "scratch" as const,
              report: { noun: "nudge(s)", describe: (unit: { ref: string }) => unit.ref },
              fetch: () => Promise.resolve([]),
              select: () => ({ unit: null, skipped: [], total: 0 }),
              run,
            },
          },
        },
      },
    });
    const before = await enumerate(inline(() => Promise.resolve()));
    const after = await enumerate(
      inline(async () => {
        await Promise.resolve("an edited body");
      }),
    );
    expect(after[1]?.fingerprint).not.toBe(before[1]?.fingerprint);
  });

  test("a pipeline whose kinds all want the repo needs a clone", async () => {
    const pipelines = await enumerate({ pipelines: { work: {}, intake: { order: [] } } });
    expect(pipelines[0]?.needsClone).toBe(true);
  });

  test("a pipeline owning only a scratch kind needs no clone", async () => {
    const { dir } = kindModule(SCRATCH_KIND_SOURCE);
    const pipelines = await enumerate(
      {
        pipelines: {
          work: { order: ["conflicts", "checks", "reviews", "issues", "research"] },
          intake: { kinds: { nudge: "./nudge.ts" } },
        },
      },
      dir,
    );
    expect(pipelines[1]).toMatchObject({ name: "intake", needsClone: false });
  });

  test("each pipeline names the kinds it schedules, a disabled one left out (#937)", async () => {
    const pipelines = await enumerate({
      pipelines: {
        work: { order: ["conflicts", "checks"], kinds: { checks: { disabled: true } } },
        intake: { order: ["reviews"] },
      },
    });
    expect(pipelines.map((pipeline) => [pipeline.name, pipeline.kinds])).toEqual([
      ["work", ["conflicts", "issues", "research"]],
      ["intake", ["reviews"]],
    ]);
  });

  test("a disabled worktree kind still keeps its pipeline's clone", async () => {
    const { dir } = kindModule(SCRATCH_KIND_SOURCE);
    const pipelines = await enumerate(
      {
        pipelines: {
          work: { order: ["conflicts", "reviews", "issues", "research"] },
          intake: {
            order: ["checks"],
            kinds: { checks: { disabled: true }, nudge: "./nudge.ts" },
          },
        },
      },
      dir,
    );
    expect(pipelines[1]).toMatchObject({ name: "intake", needsClone: true });
  });

  test("a kind module that throws on load surfaces as an enumerate failure", async () => {
    const { dir } = kindModule(`throw new Error("prompts/nudge.md is missing");\n`);
    await expect(
      enumerate({ pipelines: { intake: { kinds: { nudge: "./nudge.ts" } } } }, dir),
    ).rejects.toThrow(/prompts\/nudge.md is missing/);
  });
});

const DECLARING_KIND_SOURCE = `export default {
  name: "nudge",
  oneShotEligible: true,
  promptFile: "prompts/custom.md",
  workspace: "scratch",
  requiredEnv: ["SLACK_BOT_TOKEN"],
  agentEnv: ["SLACK_BOT_TOKEN"],
  report: { noun: "nudge(s)", describe: (unit) => unit.ref },
  fetch: () => Promise.resolve([]),
  select: () => ({ unit: null, skipped: [], total: 0 }),
  run: () => Promise.resolve(),
};
`;

describe("the per-pipeline `env` (#425)", () => {
  test("a pipeline whose kinds declare nothing reports no keys", async () => {
    const pipelines = await enumerate();
    expect(pipelines[0]?.env).toEqual([]);
  });

  test("every pipeline reports the notice block's variables, so none loses them (#1200)", async () => {
    const { dir } = kindModule(DECLARING_KIND_SOURCE);
    const pipelines = await enumerate(
      { notice: {}, pipelines: { intake: { kinds: { nudge: "./nudge.ts" } } } },
      dir,
    );
    const notice = ["PHOEBE_NOTICE_URL", "PHOEBE_NOTICE_SECRET"];
    expect(pipelines.find((pipeline) => pipeline.name === "intake")?.env).toEqual([
      "SLACK_BOT_TOKEN",
      ...notice,
    ]);
    expect(pipelines.find((pipeline) => pipeline.name === "work")?.env).toEqual(notice);
    expect(pipelines.map((pipeline) => pipeline.noticeEnv)).toEqual([notice, notice]);
  });

  test("an edit to the notice events moves every pipeline, a hot edit beside it or not", async () => {
    const { dir } = kindModule(DECLARING_KIND_SOURCE);
    const enumerated = (event: string, priority: number) =>
      enumerate(
        {
          notice: { events: [event] },
          pipelines: { intake: { priority, kinds: { nudge: "./nudge.ts" } } },
        } as Partial<PhoebeUserConfig>,
        dir,
      );
    const before = await enumerated("paused", 0);
    const after = await enumerated("blocked", 5);
    expect(after.map(({ name }) => name)).toEqual(before.map(({ name }) => name));
    for (const [index, { fingerprint }] of after.entries()) {
      expect(fingerprint).not.toBe(before[index]?.fingerprint);
    }
  });

  test("setting `container` moves every pipeline, a hot edit beside it or not (#1307)", async () => {
    const { dir } = kindModule(DECLARING_KIND_SOURCE);
    const enumerated = (extra: Partial<PhoebeUserConfig>, priority: number) =>
      enumerate(
        { ...extra, pipelines: { intake: { priority, kinds: { nudge: "./nudge.ts" } } } },
        dir,
      );
    const before = await enumerated({}, 0);
    const after = await enumerated({ container: { dockerfile: "Dockerfile" } }, 5);
    expect(after).toHaveLength(2);
    for (const [index, { fingerprint }] of after.entries()) {
      expect(fingerprint).not.toBe(before[index]?.fingerprint);
    }
  });

  test("the declaring pipeline reports the key and its sibling does not", async () => {
    const { dir } = kindModule(DECLARING_KIND_SOURCE);
    const pipelines = await enumerate(
      { pipelines: { intake: { kinds: { nudge: "./nudge.ts" } } } },
      dir,
    );
    expect(pipelines.find((pipeline) => pipeline.name === "intake")?.env).toEqual([
      "SLACK_BOT_TOKEN",
    ]);
    expect(pipelines.find((pipeline) => pipeline.name === "work")?.env).toEqual([]);
  });

  test("a kind switched off contributes no key — `env` is the reach of live work", async () => {
    const { dir } = kindModule(DECLARING_KIND_SOURCE);
    const pipelines = await enumerate(
      {
        pipelines: {
          intake: { kinds: { nudge: { path: "./nudge.ts", disabled: true } } },
        },
      },
      dir,
    );
    expect(pipelines.find((pipeline) => pipeline.name === "intake")?.env).toEqual([]);
  });
});

describe("the per-pipeline `wakeEvents`", () => {
  const declaring = (wakeEvents: string): string =>
    SCRATCH_KIND_SOURCE.replace(
      'workspace: "scratch",',
      `workspace: "scratch",\n  wakeEvents: ${wakeEvents},`,
    );
  const intakeOf = async (source: string, kinds: Record<string, unknown> = {}) => {
    const { dir } = kindModule(source);
    const pipelines = await enumerate(
      {
        pipelines: { intake: { kinds: { nudge: "./nudge.ts", ...kinds } } },
      } as Partial<PhoebeUserConfig>,
      dir,
    );
    return pipelines.find((pipeline) => pipeline.name === "intake");
  };

  test("the built-in kinds wake on the events they always have", async () => {
    const [work] = await enumerate();
    expect(work?.wakeEvents).toEqual([
      "check_suite",
      "issue_comment",
      "issues",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
      "workflow_run",
    ]);
  });

  test("a kind's own events are the pipeline's, and an empty list is kept", async () => {
    expect((await intakeOf(declaring('["push", "issues"]')))?.wakeEvents).toEqual([
      "issues",
      "push",
    ]);
    expect((await intakeOf(declaring("[]")))?.wakeEvents).toEqual([]);
  });

  test("a kind that declares none leaves the pipeline waking on every event", async () => {
    expect(await intakeOf(SCRATCH_KIND_SOURCE)).not.toHaveProperty("wakeEvents");
  });

  test("two kinds pool their events, and one that wants every event wins", async () => {
    const dependencies = "phoebe-agent/kinds/dependencies-work";
    expect((await intakeOf(declaring('["push"]'), { dependencies }))?.wakeEvents).toEqual([
      "issue_comment",
      "issues",
      "push",
    ]);
    expect(await intakeOf(SCRATCH_KIND_SOURCE, { dependencies })).not.toHaveProperty("wakeEvents");
  });

  test("a kind switched off adds no events", async () => {
    const pipeline = await intakeOf(declaring("[]"), {
      dependencies: { path: "phoebe-agent/kinds/dependencies-work", disabled: true },
    });
    expect(pipeline?.wakeEvents).toEqual([]);
  });

  test.each([
    ["bench", ["pull_request"]],
    ["dependencies-work", ["issue_comment", "issues"]],
    ["dependency-security", []],
    ["dependency-updates", []],
    ["doc-updates", []],
    ["flaky-tests", []],
    ["observer", []],
    ["plan", ["issue_comment", "issues"]],
    ["sentry", []],
    ["skill-updates", []],
  ])("the catalog's %s wakes on %j", async (folder, wakeEvents) => {
    const name = folder === "dependencies-work" ? "dependencies" : folder;
    const required: Record<string, object> = {
      bench: { suite: "bench/suite.json" },
      sentry: { org: "acme", project: 1 },
    };
    const pipelines = await enumerate({
      pipelines: {
        extra: { kinds: { [name]: { path: `phoebe-agent/kinds/${folder}`, ...required[folder] } } },
      },
    } as Partial<PhoebeUserConfig>);
    expect(pipelines.find((pipeline) => pipeline.name === "extra")?.wakeEvents).toEqual(wakeEvents);
  });

  test("every kind in the catalog says which events wake it", () => {
    const silent = readdirSync("kinds").filter((folder) => {
      const index = join("kinds", folder, "index.ts");
      return existsSync(index) && !readFileSync(index, "utf8").includes("wakeEvents: [");
    });
    expect(silent).toEqual([]);
  });

  test.each(['"issues"', "[1]", '["Issues"]', '["issues.opened"]'])(
    "a kind whose `wakeEvents` is %s is refused",
    async (value) => {
      await expect(intakeOf(declaring(value))).rejects.toThrow(/`wakeEvents`/);
    },
  );
});

describe("enumerateDeclaredEnv", () => {
  test("attributes each declared key to the pipeline and kind that named it", async () => {
    const { dir } = kindModule(DECLARING_KIND_SOURCE);
    const declarations = await enumerateDeclaredEnv(
      resolveConfig(userConfig({ pipelines: { intake: { kinds: { nudge: "./nudge.ts" } } } }), {
        dataBase: "/tmp/phoebe-test",
      }),
      dir,
    );
    expect(declarations).toEqual([
      { pipeline: "intake", kind: "nudge", keys: ["SLACK_BOT_TOKEN"] },
    ]);
  });
});

describe("the tenant faults enumeration reports", () => {
  test("a kind claimed by two pipelines is fatal before any pipeline is enumerated", () => {
    expect(() =>
      resolveConfig(
        userConfig({
          pipelines: { work: { order: ["checks"] }, intake: { order: ["checks"] } },
        }),
        { dataBase: "/tmp/phoebe-test" },
      ),
    ).toThrow(/claimed by both `pipelines.work` and `pipelines.intake`/);
  });
});

describe("parsePipelinesArgs", () => {
  test("reads both --config spellings", () => {
    expect(parsePipelinesArgs(["--config", "/t/phoebe.config.ts"]).configPath).toBe(
      "/t/phoebe.config.ts",
    );
    expect(parsePipelinesArgs(["--config=/t/phoebe.config.ts"]).configPath).toBe(
      "/t/phoebe.config.ts",
    );
    expect(parsePipelinesArgs(["-c", "/t/phoebe.config.ts"]).configPath).toBe(
      "/t/phoebe.config.ts",
    );
  });

  test("--probe asks about the engine and wants no config", () => {
    expect(parsePipelinesArgs(["--probe"])).toEqual({
      configPath: undefined,
      probe: true,
      help: false,
    });
  });

  test("an unknown argument is rejected rather than ignored", () => {
    expect(() => parsePipelinesArgs(["--pipeline", "intake"])).toThrow(/Unknown argument/);
    expect(() => parsePipelinesArgs(["--config"])).toThrow(/requires a path argument/);
  });
});

describe("the observer's `bench` option", () => {
  const observe = (options: Record<string, unknown>) => ({
    kinds: { observer: { path: "phoebe-agent/kinds/observer", ...options } },
  });
  const bench = {
    kinds: { bench: { path: "phoebe-agent/kinds/bench", suite: "bench/suite.json" } },
  };

  test("enumerates when a pipeline declares the bench kind", async () => {
    const pipelines = await enumerate({ pipelines: { observe: observe({ bench: true }), bench } });
    expect(pipelines.map((pipeline) => pipeline.name)).toContain("observe");
  });

  test("fails when no pipeline declares the bench kind", async () => {
    await expect(enumerate({ pipelines: { observe: observe({ bench: true }) } })).rejects.toThrow(
      "`bench: true` needs a pipeline that declares the `bench` kind",
    );
  });

  test("fails in issue mode", async () => {
    await expect(
      enumerate({ pipelines: { observe: observe({ bench: true, mode: "issues" }), bench } }),
    ).rejects.toThrow('`bench: true` needs `mode: "pr"`');
  });
});
