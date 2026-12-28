import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { resolveConfig, type PhoebeUserConfig } from "../src/config-schema.ts";
import { enumeratePipelines } from "../src/pipeline-enumerate.ts";
import { soloPipelineFingerprint, workspacePipelineFingerprint } from "./boot.ts";
import { HOT_PIPELINE_FIELDS, type Pipeline, type SupervisedPipeline } from "./pipelines.ts";

type EditableField = Exclude<keyof Pipeline, "name" | "fingerprint">;

const ALL_BUILTINS_BUT_CHECKS = ["conflicts", "reviews", "issues", "research"];

const SCRATCH_KIND = (name: string, requiredEnv: readonly string[]) => `export default {
  name: ${JSON.stringify(name)},
  oneShotEligible: true,
  promptFile: "prompts/custom.md",
  workspace: "scratch",
  requiredEnv: ${JSON.stringify(requiredEnv)},
  agentEnv: ${JSON.stringify(requiredEnv)},
  report: { noun: "unit(s)", describe: (unit) => unit.ref },
  fetch: () => Promise.resolve([]),
  select: () => ({ unit: null, skipped: [], total: 0 }),
  run: () => Promise.resolve(),
};
`;

function tenantDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-hot-knobs-"));
  writeFileSync(join(dir, "nudge.ts"), SCRATCH_KIND("nudge", []));
  writeFileSync(join(dir, "ping.ts"), SCRATCH_KIND("ping", ["SLACK_BOT_TOKEN"]));
  writeFileSync(join(dir, "poke.ts"), SCRATCH_KIND("poke", []));
  writeFileSync(
    join(dir, "quiet.ts"),
    SCRATCH_KIND("nudge", []).replace(
      "oneShotEligible: true,",
      "oneShotEligible: true, wakeEvents: [],",
    ),
  );
  writeFileSync(join(dir, ".env"), "");
  return dir;
}

function userConfig(intake: Record<string, unknown>, spend?: PhoebeUserConfig["spend"]) {
  return {
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    ...(spend !== undefined ? { spend } : {}),
    pipelines: {
      work: { order: [...ALL_BUILTINS_BUT_CHECKS, "checks"] },
      intake: { kinds: { nudge: "./nudge.ts" }, ...intake },
    },
  } as PhoebeUserConfig;
}

const BASE = userConfig({});

const EDITS: Record<EditableField, PhoebeUserConfig> = {
  disabled: userConfig({ disabled: true }),
  priority: userConfig({ priority: 5 }),
  spend: userConfig({ spend: { warn: { tokens7d: 1e6 } } }),
  tenantSpend: userConfig({}, { ceiling: { usd24h: 20 } }),
  concurrency: userConfig({ concurrency: 2 }),
  needsClone: {
    ...BASE,
    pipelines: {
      work: { order: ALL_BUILTINS_BUT_CHECKS },
      intake: { order: ["checks"], kinds: { nudge: "./nudge.ts" } },
    },
  } as PhoebeUserConfig,
  env: userConfig({ kinds: { nudge: "./nudge.ts", ping: "./ping.ts" } }),
  noticeEnv: { ...BASE, notice: {} },
  kinds: userConfig({ kinds: { nudge: "./nudge.ts", poke: "./poke.ts" } }),
  wakeEvents: userConfig({ kinds: { nudge: "./quiet.ts" } }),
};

async function intakeOf(config: PhoebeUserConfig, dir: string): Promise<Pipeline> {
  const pipelines = await enumeratePipelines(
    resolveConfig(config, { dataBase: "/tmp/phoebe-test" }),
    dir,
  );
  const intake = pipelines.find((pipeline) => pipeline.name === "intake");
  if (intake === undefined) throw new Error("no intake pipeline enumerated");
  return intake;
}

function supervised(dir: string, pipeline: Pipeline): SupervisedPipeline {
  return {
    id: `${dir}#${pipeline.name}`,
    tenant: {
      id: dir,
      slug: null,
      dir,
      configPath: join(dir, "phoebe.config.ts"),
      envPath: join(dir, ".env"),
      gitIdentity: null,
    },
    pipeline,
    enumerated: true,
    siblingEnv: [],
  };
}

function fingerprints(dir: string, pipeline: Pipeline): (string | null)[] {
  const cell = supervised(dir, pipeline);
  return [
    pipeline.fingerprint,
    workspacePipelineFingerprint(cell, pipeline.fingerprint),
    soloPipelineFingerprint(cell, pipeline.fingerprint, {}),
  ];
}

describe("the hot knobs and the pipeline fingerprint split every field between them", () => {
  test.each(Object.keys(EDITS) as EditableField[])(
    "an edit to `%s` relaunches exactly when the field is cold",
    async (field) => {
      const dir = tenantDir();
      const before = await intakeOf(BASE, dir);
      const after = await intakeOf(EDITS[field], dir);
      expect(after[field]).not.toEqual(before[field]);

      const hot = (HOT_PIPELINE_FIELDS as readonly string[]).includes(field);
      const moved = fingerprints(dir, after).map(
        (fingerprint, index) => fingerprint !== fingerprints(dir, before)[index],
      );
      expect(moved).toEqual([!hot, !hot, !hot]);
    },
  );
});
