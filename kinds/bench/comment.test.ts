import { describe, expect, test } from "vite-plus/test";
import type { BenchFixture, BenchTrial } from "../../src/contracts/bench.ts";
import type { BenchReport } from "../../src/contracts/bench-report.ts";
import type { AgentRunRecord } from "../../src/contracts/unit-record.ts";
import {
  medianTrialCost,
  renderBadSuiteComment,
  renderBenchComment,
  renderNoFixturesComment,
  renderNoSuiteComment,
  selectCommand,
  totalCost,
} from "./comment.ts";
import type { Side } from "./sides.ts";

function run(costUsd: number | null, costBasis: AgentRunRecord["costBasis"]): AgentRunRecord {
  return { costUsd, costBasis } as AgentRunRecord;
}

function trial(contender: string, runs: AgentRunRecord[]): BenchTrial {
  return { contender, agentRuns: runs, judgement: null } as unknown as BenchTrial;
}

describe("costs", () => {
  test("a median over trials that reported a cost, marked when it includes an estimate", () => {
    expect(medianTrialCost([trial("a", [run(1, "api")]), trial("a", [run(3, "api")])])).toBe(
      "$2.00",
    );
    expect(medianTrialCost([trial("a", [run(1, "subscription-estimate")])])).toBe("$1.00 est.");
    expect(medianTrialCost([trial("a", [run(null, null)])])).toBe("—");
  });

  test("the total keeps API spend and subscription estimates apart", () => {
    expect(
      totalCost([trial("a", [run(1, "api")]), trial("b", [run(0.5, "subscription-estimate")])]),
    ).toBe("$1.00 + $0.50 est.");
  });
});

const SIDE: Side = {
  sha: "f".repeat(40),
  settings: null,
  prompt: { text: "p", path: "prompts/issues-prompt.md", fromTree: true },
};

describe("renderBenchComment", () => {
  test("lists unstable fixtures and works with no settings read", () => {
    const report = {
      runId: "r",
      repeat: 1,
      judge: null,
      suite: { path: "s", selectedAt: "x", fixtures: [1, 2] },
      unstable: [{ issue: 2, pr: 20, gate: "test", exitCode: 1, baselinePassedAt: null }],
      contenders: [],
    } as unknown as BenchReport;
    const body = renderBenchComment({
      pr: { number: 5, headSha: "e".repeat(40) },
      runId: "r",
      report,
      trials: [],
      sides: {
        main: SIDE,
        pr: { ...SIDE, prompt: { ...SIDE.prompt, text: "q" } },
        guidance: { differs: [], behind: [] },
      },
      suiteSize: 2,
      notReplayed: [],
    });
    expect(body).toContain("1 fixture(s) unstable, not scored: #2 (test exited 1).");
    expect(body).toContain("| Settings | — | — |");
    expect(body).toContain("Total cost: —.");
    expect(body).toContain(
      "| Guidance | `AGENTS.md` and skills at `ffffffffffff` | same as main |",
    );
    expect(body).not.toContain("Guidance that differs");
    expect(body).not.toContain("behind the default branch");
    expect(body).not.toContain("not replayed");
  });
});

test("a suite with nothing left to replay names each fixture and why", () => {
  const body = renderNoFixturesComment("bench/suite.json", [
    { issue: { number: 3 }, pr: { number: 30 } } as unknown as BenchFixture,
  ]);
  expect(body).toContain("Bench did not run.");
  expect(body).toContain("their merged PRs changed `AGENTS.md`, a skill or");
  expect(body).toContain("#3 (PR #30).");
});

describe("selectCommand", () => {
  test("writes to the configured suite, creating its directory first", () => {
    expect(selectCommand("suite.json")).toBe("phoebe bench select > suite.json");
    expect(selectCommand("bench/suite.json")).toBe(
      "mkdir -p bench && phoebe bench select > bench/suite.json",
    );
    expect(selectCommand("my bench/custom.json")).toBe(
      "mkdir -p 'my bench' && phoebe bench select > 'my bench/custom.json'",
    );
  });

  test("both no-suite comments name the configured path", () => {
    expect(renderNoSuiteComment("bench/custom.json")).toContain("> bench/custom.json");
    expect(renderBadSuiteComment("bench/custom.json", "bad")).toContain("> bench/custom.json");
  });
});
