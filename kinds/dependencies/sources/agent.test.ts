import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import type { Candidate } from "../candidate.ts";
import { bundleKey } from "../fingerprint.ts";
import { groupCandidates } from "../grouping.ts";
import {
  CANDIDATES_FILE,
  agentUpdateType,
  CLAIMED_FILE,
  DEPENDENCY_DETECT_PROMPT_FILE,
  parseAgentCandidates,
  runAgentSource,
  type AgentSourceCtx,
} from "./agent.ts";

const gradle: Candidate = {
  manager: "gradle",
  package: "com.squareup.okhttp3:okhttp",
  current: "4.12.0",
  target: "5.1.0",
  updateType: "major",
  publishedAt: "2025-07-07T00:00:00.000Z",
  depType: "prod",
  workspace: "android/app/build.gradle",
  advisories: [],
  peers: [],
  repositoryUrl: "https://github.com/square/okhttp",
};

const docker: Candidate = {
  manager: "dockerfile",
  package: "node",
  current: "22.11.0-bookworm",
  target: "22.20.0-bookworm",
  updateType: "minor",
  depType: "prod",
  workspace: "Dockerfile",
  advisories: [{ id: "CVE-2025-0001", severity: "high", fixedIn: "22.12.0-bookworm" }],
  peers: [],
};

type Harness = {
  ctx: AgentSourceCtx;
  scratch: string;
  files: Map<string, string>;
  logged: string[];
  promptArgs: Record<string, string> | undefined;
};

function harness(
  opts: {
    writes?: string;
    throws?: Error;
    unreadable?: Error;
    checkout?: Record<string, string>;
  } = {},
): Harness {
  const scratch = "/not-in-the-engine/scratch";
  const checkout = "/not-in-the-engine/checkout";
  const files = new Map(
    Object.entries(opts.checkout ?? {}).map(([path, text]) => [join(checkout, path), text]),
  );
  const logged: string[] = [];
  let promptArgs: Record<string, string> | undefined;
  const ctx: AgentSourceCtx = {
    log: (line) => logged.push(line),
    workspace: { mode: "readonly", dir: checkout, scratch },
    execution: {
      files: {
        read: async (path) => {
          if (opts.unreadable !== undefined) throw opts.unreadable;
          const text = files.get(path);
          return text === undefined ? null : Buffer.from(text);
        },
        write: async (path, data) => void files.set(path, Buffer.from(data).toString("utf8")),
        list: () => Promise.reject(new Error("unused")),
        remove: () => Promise.reject(new Error("unused")),
      },
    },
    agent: {
      run: async (runOpts) => {
        promptArgs = runOpts?.promptArgs;
        if (opts.throws !== undefined) throw opts.throws;
        if (opts.writes !== undefined) files.set(join(scratch, CANDIDATES_FILE), opts.writes);
      },
      prWorkflow: async () => {
        throw new Error("unused");
      },
      issueWorkflow: async () => {
        throw new Error("unused");
      },
      recordRun: () => {},
      cleanMerge: () => Promise.resolve("failed"),
      withCheckout: () => Promise.reject(new Error("unused")),
      regradePr: () => {},
    },
  };
  return {
    ctx,
    scratch,
    files,
    logged,
    get promptArgs() {
      return promptArgs;
    },
  };
}

describe("runAgentSource", () => {
  test("a valid file comes back as candidates, with the claimed manifests handed to the agent", async () => {
    const h = harness({ writes: JSON.stringify([gradle, docker]) });
    const result = await runAgentSource(h.ctx, {
      claimed: ["pnpm-workspace.yaml", "package.json", "package.json"],
    });
    expect(result).toEqual({ ok: true, candidates: [gradle, docker] });
    expect(h.promptArgs).toEqual({
      SCRATCH_DIR: h.scratch,
      CLAIMED_JSON: join(h.scratch, CLAIMED_FILE),
      CANDIDATES_JSON: join(h.scratch, CANDIDATES_FILE),
    });
    expect(JSON.parse(h.files.get(join(h.scratch, CLAIMED_FILE)) ?? "")).toEqual([
      "package.json",
      "pnpm-workspace.yaml",
    ]);
    expect(h.logged).toEqual([]);
  });

  test("two malformed records are dropped, counted in one log line, and the rest stand", async () => {
    const noTarget = { ...gradle, target: "" };
    const badSeverity = {
      ...docker,
      advisories: [{ id: "CVE-2025-0002", severity: "severe", fixedIn: null }],
    };
    const h = harness({ writes: JSON.stringify([noTarget, gradle, badSeverity, docker]) });
    const result = await runAgentSource(h.ctx, { claimed: [] });
    expect(result).toEqual({ ok: true, candidates: [gradle, docker], partial: true });
    expect(h.logged).toEqual([
      "agent source: kept 2 record(s), dropped 2 (record 0: target must be a non-empty string; " +
        "record 2: advisory severity must be one of low, moderate, high, critical).",
    ]);
  });

  test("a missing file is a failed source, not a throw", async () => {
    const h = harness();
    const result = await runAgentSource(h.ctx, { claimed: [] });
    expect(result).toEqual({
      ok: false,
      problem: `the agent left no ${CANDIDATES_FILE} in ${h.scratch}`,
    });
  });

  test("a failed agent run is a failed source", async () => {
    const h = harness({ throws: new Error("every provider failed") });
    expect(await runAgentSource(h.ctx, { claimed: [] })).toEqual({
      ok: false,
      problem: "the agent run failed: every provider failed",
    });
  });

  test("a file the unit may not read is a failed source", async () => {
    const h = harness({ unreadable: new Error("outside the unit's own folders") });
    expect(await runAgentSource(h.ctx, { claimed: [] })).toEqual({
      ok: false,
      problem: `${CANDIDATES_FILE} could not be read: outside the unit's own folders`,
    });
  });

  test("a file that is not a JSON array is a failed source", async () => {
    const h = harness({ writes: JSON.stringify({ candidates: [gradle] }) });
    expect(await runAgentSource(h.ctx, { claimed: [] })).toEqual({
      ok: false,
      problem: `${CANDIDATES_FILE} is not a JSON array`,
    });
  });
});

describe("a skill in skills-lock.json", () => {
  const target = "b".repeat(40);
  const lock = JSON.stringify({
    version: 1,
    skills: {
      impeccable: { source: "pbakaus/impeccable" },
      tdd: { source: "mattpocock/skills" },
      grilling: { source: "mattpocock/skills" },
    },
  });
  const skill = (name: string, overrides: Record<string, unknown> = {}) => ({
    manager: "skills",
    package: name,
    current: "a".repeat(40),
    target,
    depType: "prod",
    workspace: "skills-lock.json",
    ...overrides,
  });
  const scan = async (records: unknown[], checkout: Record<string, string>) => {
    const h = harness({ writes: JSON.stringify(records), checkout });
    const result = await runAgentSource(h.ctx, { claimed: [] });
    if (!result.ok) throw new Error(result.problem);
    return { candidates: result.candidates, logged: h.logged };
  };
  const names = (candidates: readonly Candidate[]) => candidates.map((c) => c.package);

  test("gets one package and one bundle key, named by its key or by its source", async () => {
    const keys = [];
    for (const name of ["impeccable", "pbakaus/impeccable"]) {
      const { candidates } = await scan([skill(name)], { "skills-lock.json": lock });
      expect(candidates).toMatchObject([
        { package: "pbakaus/impeccable", aliases: ["impeccable"] },
      ]);
      keys.push(...groupCandidates(candidates, "by-relation").map(bundleKey));
    }
    expect(keys).toEqual([
      "skills:relation:pbakaus/impeccable",
      "skills:relation:pbakaus/impeccable",
    ]);
  });

  test("gives one row when the agent lists it under both names, in either order", async () => {
    const both = [skill("impeccable"), skill("pbakaus/impeccable")];
    for (const records of [both, both.toReversed()]) {
      const { candidates } = await scan(records, { "skills-lock.json": lock });
      expect(names(candidates)).toEqual(["pbakaus/impeccable"]);
    }
  });

  test("shares one row with the others from its source at the same target", async () => {
    const pair = [skill("tdd", { depType: "dev" }), skill("grilling", { current: "c".repeat(40) })];
    for (const records of [pair, pair.toReversed()]) {
      const { candidates } = await scan(records, { "skills-lock.json": lock });
      expect(candidates).toMatchObject([
        { package: "mattpocock/skills", aliases: ["grilling", "tdd"], depType: "prod" },
      ]);
    }
  });

  test("keeps a row of its own at another target", async () => {
    const records = [skill("tdd"), skill("grilling", { target: "d".repeat(40) })];
    const { candidates } = await scan(records, { "skills-lock.json": lock });
    expect(names(candidates)).toEqual(["mattpocock/skills", "mattpocock/skills"]);
  });

  test("is looked up in the lockfile its record names", async () => {
    const nested = JSON.stringify({ skills: { tdd: { source: "acme/skills" } } });
    const { candidates } = await scan(
      [skill("tdd"), skill("tdd", { workspace: "apps/web/skills-lock.json" })],
      { "skills-lock.json": lock, "apps/web/skills-lock.json": nested },
    );
    expect(names(candidates)).toEqual(["mattpocock/skills", "acme/skills"]);
  });

  test("keeps the agent's name when the lock has no such entry", async () => {
    const { candidates } = await scan([skill("unknown"), skill("constructor")], {
      "skills-lock.json": lock,
    });
    expect(names(candidates)).toEqual(["unknown", "constructor"]);
    expect(candidates[0]).not.toHaveProperty("aliases");
  });

  test("keeps the agent's name when the lock cannot be read, and says so", async () => {
    const missing = await scan([skill("tdd")], {});
    expect(names(missing.candidates)).toEqual(["tdd"]);
    const broken = await scan([skill("tdd")], { "skills-lock.json": "{" });
    expect(names(broken.candidates)).toEqual(["tdd"]);
    expect(broken.logged).toHaveLength(1);
    expect(broken.logged[0]).toContain("agent source: could not read skills-lock.json");
  });

  test("leaves a package of the same name in another manifest alone", async () => {
    const elsewhere = { ...gradle, package: "impeccable" };
    const { candidates } = await scan([elsewhere, skill("impeccable")], {
      "skills-lock.json": lock,
    });
    expect(candidates[0]).toEqual(elsewhere);
    expect(names(candidates)).toEqual(["impeccable", "pbakaus/impeccable"]);
  });
});

describe("parseAgentCandidates", () => {
  test("null optional fields and absent lists read as left out and empty", () => {
    const { advisories: _a, peers: _p, ...bare } = docker;
    const record = {
      ...bare,
      publishedAt: null,
      repositoryUrl: null,
      advisories: [{ id: "CVE-2025-0001", severity: "high" }],
    };
    const parsed = parseAgentCandidates(JSON.stringify([record]));
    expect(parsed).toEqual({
      ok: true,
      candidates: [{ ...docker, advisories: [{ ...docker.advisories[0], fixedIn: null }] }],
      dropped: [],
      malformed: 0,
    });
  });

  test("a record for a manifest a native row claimed is dropped, since that row lists it", () => {
    const parsed = parseAgentCandidates(JSON.stringify([gradle, docker]), ["Dockerfile"]);
    expect(parsed).toEqual({
      ok: true,
      candidates: [gradle],
      dropped: ["record 1: Dockerfile is claimed by a native row"],
      malformed: 0,
    });
  });

  test("a record left to the native row that claims its manifest does not make the answer partial", async () => {
    const h = harness({ writes: JSON.stringify([gradle, docker]) });
    expect(await runAgentSource(h.ctx, { claimed: ["Dockerfile"] })).toEqual({
      ok: true,
      candidates: [gradle],
    });
  });

  test("an absolute workspace path drops the record", () => {
    const parsed = parseAgentCandidates(
      JSON.stringify([{ ...gradle, workspace: "/work/android/app/build.gradle" }]),
    );
    expect(parsed).toEqual({
      ok: true,
      candidates: [],
      dropped: ["record 0: workspace must be relative to the checkout"],
      malformed: 1,
    });
  });

  test("a depType outside the contract drops a record whose manifest has the split", () => {
    const parsed = parseAgentCandidates(JSON.stringify([{ ...gradle, depType: "runtime" }]));
    expect(parsed).toMatchObject({
      dropped: ["record 0: depType must be one of prod, dev, optional, peer"],
    });
  });

  test("text that is not JSON is a failure", () => {
    const parsed = parseAgentCandidates("here are the updates:");
    expect(parsed.ok).toBe(false);
  });
});

describe("what the engine decides, not the agent", () => {
  const claude = {
    manager: "dockerfile",
    package: "@anthropic-ai/claude-code",
    current: "2.1.287",
    target: "2.1.325",
    depType: "prod",
    workspace: "templates/container/Dockerfile",
  };
  const only = (record: Record<string, unknown>): Candidate => {
    const parsed = parseAgentCandidates(JSON.stringify([record]));
    if (!parsed.ok || parsed.candidates.length !== 1) throw new Error(JSON.stringify(parsed));
    return parsed.candidates[0]!;
  };

  test("updateType comes from the versions, whatever the agent wrote or left out", () => {
    expect(only({ ...claude, updateType: "minor" }).updateType).toBe("patch");
    expect(only({ ...claude, updateType: "upgrade" }).updateType).toBe("patch");
    expect(only(claude).updateType).toBe("patch");
    expect(only({ ...claude, target: "2.2.0" }).updateType).toBe("minor");
    expect(only({ ...claude, target: "3.0.0" }).updateType).toBe("major");
  });

  test("a move between two digests is a digest update", () => {
    const a = `sha256:${"a".repeat(64)}`;
    const b = `sha256:${"b".repeat(64)}`;
    expect(agentUpdateType(a, b)).toBe("digest");
    expect(agentUpdateType("a".repeat(40), "b".repeat(40))).toBe("digest");
    expect(agentUpdateType("latest", b)).toBe("major");
  });

  test("a pin in a Dockerfile, a workflow file or a script is prod, whatever the agent wrote", () => {
    for (const workspace of [
      "Dockerfile",
      "templates/container/Dockerfile",
      "docker/app.Dockerfile",
      "Dockerfile.dev",
      "compose.yaml",
      ".github/workflows/ci.yml",
      ".github/actions/setup/action.yml",
      ".gitlab-ci.yml",
      "scripts/build-edit-substrate.sh",
    ]) {
      const record = { ...claude, manager: "npm", workspace, depType: "dev" };
      expect(only(record).depType, workspace).toBe("prod");
      const { depType: _d, ...noDepType } = record;
      expect(only(noDepType).depType, workspace).toBe("prod");
    }
    const dockerManager = { ...claude, workspace: "build.gradle", depType: "dev" };
    expect(only(dockerManager).depType).toBe("prod");
  });

  test("a manifest with the split keeps the section the agent reported", () => {
    expect(only({ ...gradle, depType: "dev" }).depType).toBe("dev");
    expect(
      only({ ...gradle, workspace: "composer.json", manager: "composer", depType: "dev" }),
    ).toMatchObject({ depType: "dev" });
  });

  test("one pin reported as prod and minor, then dev and patch, is the same candidate", () => {
    const renovate = {
      manager: "dockerfile",
      package: "renovate",
      current: "44.210.0",
      target: "44.239.1",
      workspace: "templates/container/Dockerfile",
    };
    const first = parseAgentCandidates(
      JSON.stringify([{ ...renovate, depType: "prod", updateType: "major" }]),
    );
    const next = parseAgentCandidates(
      JSON.stringify([{ ...renovate, depType: "dev", updateType: "patch" }]),
    );
    expect(first).toEqual(next);
    expect(first).toMatchObject({ candidates: [{ depType: "prod", updateType: "minor" }] });
  });
});

test("the detection prompt ships beside the kinds", () => {
  expect(existsSync(DEPENDENCY_DETECT_PROMPT_FILE)).toBe(true);
  const prompt = readFileSync(DEPENDENCY_DETECT_PROMPT_FILE, "utf8");
  expect(prompt).not.toContain(`"updateType"`);
  for (const placeholder of ["{{CLAIMED_JSON}}", "{{CANDIDATES_JSON}}", "{{SCRATCH_DIR}}"]) {
    expect(prompt).toContain(placeholder);
  }
});
