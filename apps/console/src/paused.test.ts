import { describe, expect, test } from "vite-plus/test";
import { createRemoteClient } from "./remote-client.ts";
import {
  answerText,
  byUrgency,
  deploymentKeyOf,
  focusOf,
  localPaused,
  pausedDeployments,
  targetLabel,
  timeLeft,
  waitingTotal,
  type PausedDeployment,
  type PausedItem,
} from "./paused.ts";
import {
  ago,
  bridge,
  cell,
  install,
  localReport,
  NOW,
  pausedRow,
  remote,
  report,
  stored,
  type BridgeAnswers,
} from "./test-fixture.ts";

function withPaused(...counts: number[]) {
  return report({
    fleet: {
      tenants: [],
      cells: counts.map((count, i) =>
        cell({
          id: `/repos/x#p${i}`,
          pipeline: `p${i}`,
          paused: { count, oldestAskedAt: ago(60), newestAskedAt: ago(30) },
        }),
      ),
      updatedAt: ago(10),
    },
  });
}

const LOCAL: PausedDeployment = {
  key: "local:/repos/x",
  name: "x",
  arm: { kind: "local", dir: "/repos/x" },
  waiting: 2,
  askedStamp: "",
  operate: true,
};

const PROD: PausedDeployment = {
  key: "remote:dep_PROD",
  name: "prod",
  arm: { kind: "remote", deploymentId: "dep_PROD" },
  waiting: 1,
  askedStamp: "",
  operate: true,
};

function item(
  deployment: PausedDeployment,
  overrides: Parameters<typeof pausedRow>[0],
): PausedItem {
  return { deployment, row: pausedRow(overrides) };
}

describe("pausedDeployments", () => {
  test("sums each deployment's per-cell paused counts, locals first", () => {
    const deployments = pausedDeployments(
      [install({ dir: "/repos/x", name: "x" })],
      { "/repos/x": localReport({ install: "/repos/x", report: stored(withPaused(2, 1, 0)) }) },
      [remote({ deploymentId: "dep_PROD", name: "prod", lastReport: stored(withPaused(4)) })],
    );

    expect(deployments.map((d) => [d.key, d.name, d.waiting, d.operate])).toEqual([
      ["local:/repos/x", "x", 3, true],
      ["remote:dep_PROD", "prod", 4, true],
    ]);
    expect(waitingTotal(deployments)).toBe(7);
  });

  test("a read-only pairing may look but not operate", () => {
    const [only] = pausedDeployments([], {}, [remote({ scopes: ["read"] })]);
    expect(only?.operate).toBe(false);
  });

  test("a report from before the paused block, or no report at all, counts nothing", () => {
    const deployments = pausedDeployments(
      [install({ dir: "/repos/a" }), install({ dir: "/repos/b" })],
      { "/repos/a": localReport({ install: "/repos/a", report: stored(report()) }) },
      [remote({ lastReport: null })],
    );
    expect(deployments.map((d) => d.waiting)).toEqual([0, 0, 0]);
  });

  test("a paired deployment that is also a folder here is listed once, as the folder", () => {
    const deployments = pausedDeployments(
      [install({ dir: "/repos/x" })],
      {},
      [remote({ deploymentId: "dep_X" })],
      { dep_X: install({ dir: "/repos/x" }) },
    );
    expect(deployments.map((d) => d.key)).toEqual(["local:/repos/x"]);
  });
});

describe("deploymentKeyOf", () => {
  test("an alert's subject names the deployment the inbox lists it under", () => {
    expect(deploymentKeyOf({ arm: "local", install: "/repos/x" }, {})).toBe("local:/repos/x");
    expect(deploymentKeyOf({ arm: "remote", deploymentId: "dep_P" }, {})).toBe("remote:dep_P");
    expect(
      deploymentKeyOf(
        { arm: "remote", deploymentId: "dep_X" },
        { dep_X: install({ dir: "/repos/x" }) },
      ),
    ).toBe("local:/repos/x");
    expect(deploymentKeyOf(null, {})).toBeNull();
  });
});

describe("byUrgency and timeLeft", () => {
  test("the question that lapses first comes first", () => {
    const later = item(LOCAL, { questionId: "later", expiresAt: "2026-09-20T12:00:00.000Z" });
    const sooner = item(PROD, { questionId: "sooner", expiresAt: "2026-09-18T15:00:00.000Z" });
    expect(byUrgency([later, sooner]).map((i) => i.row.questionId)).toEqual(["sooner", "later"]);
  });

  test("under six hours left is urgent; a lapsed question is too", () => {
    expect(timeLeft("2026-09-18T15:00:00.000Z", NOW)).toEqual({ text: "3 h left", urgent: true });
    expect(timeLeft("2026-09-19T12:00:00.000Z", NOW)).toEqual({ text: "24 h left", urgent: false });
    expect(timeLeft("2026-09-25T12:00:00.000Z", NOW)).toEqual({ text: "7 d left", urgent: false });
    expect(timeLeft("2026-09-18T11:00:00.000Z", NOW)).toEqual({ text: "lapsed", urgent: true });
  });
});

describe("targetLabel and answerText", () => {
  test("an issue is #n, a pull request PR #n, an unknown target its unit ref", () => {
    expect(targetLabel(pausedRow())).toBe("#42");
    expect(
      targetLabel(
        pausedRow({ target: { type: "pr", number: 7, title: null, url: "https://x/pull/7" } }),
      ),
    ).toBe("PR #7");
    expect(targetLabel(pausedRow({ target: null, unit: "issue:9" }))).toBe("issue:9");
  });

  test("text of the operator's own wins; a choice is sent as its number", () => {
    expect(answerText({ choice: 1, freeform: "" })).toBe("2");
    expect(answerText({ choice: 1, freeform: "  my own  " })).toBe("my own");
    expect(answerText({ choice: null, freeform: "   " })).toBeNull();
  });
});

describe("focusOf", () => {
  const old = item(LOCAL, { questionId: "old", pipeline: "work", askedAt: ago(7200) });
  const fresh = item(LOCAL, { questionId: "fresh", pipeline: "work", askedAt: ago(60) });
  const research = item(LOCAL, { questionId: "research", pipeline: "research", askedAt: ago(30) });
  const elsewhere = item(PROD, { questionId: "elsewhere", askedAt: ago(10) });
  const all = [old, fresh, research, elsewhere];

  test("the question asked at the alert's since, on its pipeline", () => {
    expect(
      focusOf(all, { deployment: LOCAL.key, pipeline: "/repos/x/phoebe/work", since: ago(7200) })
        ?.row.questionId,
    ).toBe("old");
  });

  test("else the newest on that pipeline, else the newest on the deployment", () => {
    expect(
      focusOf(all, { deployment: LOCAL.key, pipeline: "/repos/x/phoebe/work", since: null })?.row
        .questionId,
    ).toBe("fresh");
    expect(
      focusOf(all, { deployment: LOCAL.key, pipeline: "/repos/x/phoebe/sweep", since: null })?.row
        .questionId,
    ).toBe("research");
  });

  test("a deployment the inbox does not list falls back to every card", () => {
    expect(
      focusOf(all, { deployment: "remote:dep_GONE", pipeline: null, since: null })?.row.questionId,
    ).toBe("elsewhere");
    expect(focusOf([], { deployment: null, pipeline: null, since: null })).toBeNull();
  });
});

describe("the sources", () => {
  test("a local install lists, answers and cancels through the bridge", async () => {
    const asks: NonNullable<BridgeAnswers["pausedAsks"]> = [];
    const source = localPaused(
      bridge({ paused: { "/repos/x": [pausedRow()] }, pausedAsks: asks }),
      "/repos/x",
    );

    expect(await source.list()).toEqual({ kind: "list", rows: [pausedRow()] });
    expect((await source.answer("q_1", "2")).outcome).toBe("answered");
    expect((await source.cancel("q_1")).outcome).toBe("cancelled");
    expect(asks).toEqual([
      { dir: "/repos/x", verb: "answer", questionId: "q_1", text: "2" },
      { dir: "/repos/x", verb: "cancel", questionId: "q_1" },
    ]);
  });

  test("a local install too old for the verbs is too old, and its answer unavailable", async () => {
    const source = localPaused(
      bridge({ paused: { "/repos/x": null }, pausedAnswer: () => null }),
      "/repos/x",
    );
    expect(await source.list()).toEqual({ kind: "too-old" });
    expect((await source.answer("q_1", "yes")).outcome).toBe("unavailable");
  });

  test("a remote's 409 is an answer that names the winning reply", async () => {
    const winner = {
      commentId: 9,
      url: "https://github.com/x/y/issues/42#issuecomment-9",
      author: "octocat",
      createdAt: ago(20),
      body: "Left",
    };
    const requests: NonNullable<BridgeAnswers["remoteRequests"]> = [];
    const client = createRemoteClient(
      bridge({
        remoteRequests: requests,
        remoteRequest: (_id, passthrough) =>
          Promise.resolve(
            passthrough.method === "GET"
              ? { status: 200, body: { paused: [pausedRow()] } }
              : {
                  status: 409,
                  body: { outcome: "conflict", questionId: "q 1", detail: "already", winner },
                },
          ),
      }),
      "dep_PROD",
    );

    expect(await client.paused.list()).toEqual({ kind: "list", rows: [pausedRow()] });
    const answer = await client.paused.answer("q 1", "Right");
    expect(answer.outcome).toBe("conflict");
    expect(answer.winner).toEqual(winner);
    expect(requests.map((r) => [r.method, r.path, r.body])).toEqual([
      ["GET", "/api/paused", undefined],
      ["POST", "/api/paused/q%201/answer", { text: "Right" }],
    ]);
  });

  test("a remote from before the routes is too old; a read-only session is refused", async () => {
    const old = createRemoteClient(bridge(), "dep_OLD");
    expect(await old.paused.list()).toEqual({ kind: "too-old" });
    expect((await old.paused.cancel("q_1")).outcome).toBe("unavailable");

    const reader = createRemoteClient(
      bridge({
        remoteRequest: () => Promise.resolve({ status: 403, body: { error: "forbidden" } }),
      }),
      "dep_READ",
    );
    await expect(reader.paused.answer("q_1", "2")).rejects.toThrow(/operate/);
  });
});
