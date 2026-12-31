import { describe, expect, test } from "vite-plus/test";
import { hasBlockedMarker } from "../../src/blocked.ts";
import { asPrNumber } from "../../src/branded.ts";
import {
  ISSUE,
  MARKER,
  pushedFile,
  work,
  world,
  type Turn,
  type World,
} from "../../src/issue-run-harness.ts";
import { emptyUnitToolOutcome, sharedUnitTools } from "../../src/mcp/shared-tools.ts";
import type { UnitToolGitHub } from "../../src/mcp/unit-github.ts";
import type { UnitToolContext } from "../../src/mcp/unit-tool.ts";
import { hasLiveVerdict, VERDICT_MARKER } from "../dependency-security/verdict.ts";
import { parseDropped } from "./dropped.ts";

const TITLE = "Phoebe: update npm production dependencies (react)";
const DROPPED = "## Dropped\n\n- `vite@8.0.0`: the config API changed";

const bump =
  (labels?: string[]): Turn =>
  async (run) => {
    run.commit({ "package.json": "{}\n" }, "bump");
    await run.call("set_pr_description", {
      title: TITLE,
      body: `Closes #${ISSUE}\n\nBumps react.\n\n${DROPPED}`,
      ...(labels !== undefined ? { labels } : {}),
    });
  };

async function workTicket(w: World, turn: Turn, labelFails = false) {
  const titles: string[] = [];
  const result = await work(w, [turn], {
    dependencies: true,
    github: {
      createPullRequest: (pr) => {
        titles.push(pr.title);
        Object.assign(w.pr, { head: pr.head, base: pr.base, body: pr.body });
        return asPrNumber(70);
      },
      retitlePr: (_pr, title) => void titles.push(title),
      ...(labelFails
        ? {
            addUnitLabel: () => {
              throw new Error("label not found");
            },
          }
        : {}),
    },
  });
  return { ...result, titles };
}

describe("a dependency ticket's run", () => {
  test("holds no GitHub token, and the engine pushes, opens the PR and links it", async () => {
    const w = world();
    const { runs, titles, writes } = await workTicket(w, bump(["skip-changeset"]));
    expect(runs[0]!.env).not.toHaveProperty("GH_TOKEN");
    expect(runs[0]!.tools).toEqual(
      expect.arrayContaining(["set_pr_description", "comment_on_unit", "mark_blocked"]),
    );
    expect(pushedFile(w, "package.json")).toBe("{}");
    expect(titles).toEqual([TITLE]);
    expect(w.pr.body).toBe(`Closes #${ISSUE}\n\nBumps react.\n\n${DROPPED}\n\n${MARKER}`);
    expect(parseDropped(w.pr.body!)).toMatchObject([{ package: "vite", version: "8.0.0" }]);
    expect(w.pr.labels).toEqual(["skip-changeset"]);
    expect(writes).toContain("comment Addressed by Phoebe: #70");
  });

  test("a label GitHub refuses is logged, and the ticket is still linked", async () => {
    const { log, record, writes } = await workTicket(world(), bump(["skip-changeset"]), true);
    expect(log).toContain('Could not label PR #70 "skip-changeset": label not found');
    expect(writes).toContain("comment Addressed by Phoebe: #70");
    expect(record.outcome).toBe("completed");
  });

  test("a later run on an open PR rewrites its body, keeps the marker last and adds the label", async () => {
    const w = world();
    await workTicket(w, bump());
    expect(w.pr.labels).toEqual([]);
    await workTicket(w, async (run) => {
      await run.call("set_pr_description", {
        title: TITLE,
        body: "Second pass.",
        labels: ["skip-changeset"],
      });
    });
    expect(w.pr.body).toBe(`Closes #${ISSUE}\n\nSecond pass.\n\n${MARKER}`);
    expect(w.pr.labels).toEqual(["skip-changeset"]);
  });
});

describe("the comment `mark_blocked` posts for a dependency ticket", () => {
  const postedFor = async (reason: string): Promise<string> => {
    const posted: string[] = [];
    const target = { objectType: "issue", id: ISSUE } as const;
    const github = {
      postComment: async (_number: number, body: string) => void posted.push(body),
    } as Partial<UnitToolGitHub> as UnitToolGitHub;
    const tools = sharedUnitTools({ github, target, outcome: emptyUnitToolOutcome() });
    const ctx = { target, signal: new AbortController().signal } as UnitToolContext;
    await tools.find((tool) => tool.name === "mark_blocked")!.handler({ reason }, ctx);
    return posted[0]!;
  };

  test("keeps a Dropped section the detector can read", async () => {
    const comment = await postedFor(DROPPED);
    expect(parseDropped(comment)).toMatchObject([{ package: "vite", version: "8.0.0" }]);
    expect(hasBlockedMarker(comment)).toBe(true);
  });

  test("keeps a not-affected verdict the detector can read", async () => {
    const comment = await postedFor(`## Verdict\n\nNot affected.\n\n${VERDICT_MARKER}`);
    expect(hasLiveVerdict([comment])).toBe(true);
    expect(hasBlockedMarker(comment)).toBe(true);
  });
});
