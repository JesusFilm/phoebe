import { describe, expect, test } from "vite-plus/test";
import type { CommandRunner, DeploymentCompose } from "../../../src/deployment-compose.ts";
import { BridgeRefusal } from "./channels.ts";
import { pausedExecArgs, readContainerPaused, runContainerPausedVerb } from "./paused-run.ts";

const DEPLOYMENT: DeploymentCompose = {
  deploymentDir: "/repos/youtube-studio",
  composeFile: "/repos/youtube-studio/container/compose.yml",
  containerDir: "/repos/youtube-studio/container",
  envFile: "/repos/youtube-studio/.env",
};

function compose(result: { code?: number; stdout?: string; stderr?: string }): {
  runner: CommandRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    runner: (spec) => {
      calls.push([...spec.args]);
      return Promise.resolve({
        code: result.code ?? 0,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      });
    },
  };
}

const ROW = {
  questionId: "q_1",
  tenant: "JesusFilm/phoebe",
  pipeline: "work",
  kind: "issues",
  unit: "issue:42",
  target: { type: "issue", number: 42, title: "Fix it", url: "https://github.com/x/y/issues/42" },
  question: "Which way?",
  choices: ["Left", "Right"],
  allowFreeform: true,
  askedAt: "2026-12-18T10:00:00.000Z",
  expiresAt: "2026-12-25T10:00:00.000Z",
  questionIndex: 1,
  maxQuestionsPerUnit: 3,
};

describe("pausedExecArgs", () => {
  test("asks the running service with --json, the id and answer after --", () => {
    expect(pausedExecArgs({ verb: "list" })).toEqual([
      "exec",
      "-T",
      "phoebe",
      "phoebe",
      "paused",
      "--json",
    ]);
    expect(pausedExecArgs({ verb: "answer", questionId: "q_1", text: "-1 is fine" })).toEqual([
      "exec",
      "-T",
      "phoebe",
      "phoebe",
      "answer",
      "--json",
      "--",
      "q_1",
      "-1 is fine",
    ]);
    expect(pausedExecArgs({ verb: "cancel", questionId: "q_1" })).toEqual([
      "exec",
      "-T",
      "phoebe",
      "phoebe",
      "cancel-paused",
      "--json",
      "--",
      "q_1",
    ]);
  });
});

describe("readContainerPaused", () => {
  test("reads the list the verb printed", async () => {
    const { runner, calls } = compose({ stdout: JSON.stringify({ paused: [ROW] }, null, 2) });
    expect(await readContainerPaused({ deployment: DEPLOYMENT, runner })).toEqual({
      paused: [ROW],
    });
    expect(calls[0]).toContain("paused");
  });

  test("a container too old to know the verb is null, not an error", async () => {
    const { runner } = compose({
      code: 1,
      stderr: "Unknown command `paused` for `phoebe` (phoebe-agent v0.18.0). Known commands: …",
    });
    expect(await readContainerPaused({ deployment: DEPLOYMENT, runner })).toBeNull();
  });

  test("any other failure is refused with the first thing the container said", async () => {
    const { runner } = compose({
      code: 1,
      stderr: "[phoebe] the bootstrapper did not answer within 45 s\nmore\n",
    });
    await expect(readContainerPaused({ deployment: DEPLOYMENT, runner })).rejects.toEqual(
      new BridgeRefusal({
        code: "unknown",
        message: "the bootstrapper did not answer within 45 s",
      }),
    );
  });

  test("JSON that is not a list is refused", async () => {
    const { runner } = compose({ stdout: JSON.stringify({ outcome: "answered" }) });
    await expect(readContainerPaused({ deployment: DEPLOYMENT, runner })).rejects.toBeInstanceOf(
      BridgeRefusal,
    );
  });
});

describe("runContainerPausedVerb", () => {
  test("an answer reads the outcome the verb printed", async () => {
    const answered = {
      outcome: "answered",
      questionId: "q_1",
      detail: "answer recorded",
      tenant: "JesusFilm/phoebe",
      pipeline: "work",
    };
    const { runner, calls } = compose({ stdout: JSON.stringify(answered) });
    expect(
      await runContainerPausedVerb({
        deployment: DEPLOYMENT,
        ask: { verb: "answer", questionId: "q_1", text: "2" },
        runner,
      }),
    ).toEqual(answered);
    expect(calls[0]?.slice(-3)).toEqual(["--", "q_1", "2"]);
  });

  test("a conflict exits 1 and is still an answer, winner and all", async () => {
    const conflict = {
      outcome: "conflict",
      questionId: "q_1",
      detail: "already answered on GitHub",
      winner: {
        commentId: 7,
        url: "https://github.com/x/y/issues/42#issuecomment-7",
        author: "octocat",
        createdAt: "2026-12-18T10:05:00.000Z",
        body: "Left",
      },
    };
    const { runner } = compose({ code: 1, stdout: JSON.stringify(conflict) });
    expect(
      await runContainerPausedVerb({
        deployment: DEPLOYMENT,
        ask: { verb: "answer", questionId: "q_1", text: "Right" },
        runner,
      }),
    ).toEqual(conflict);
  });

  test("a cancel on a container too old to know the verb is null", async () => {
    const { runner } = compose({
      code: 1,
      stderr: "Unknown command `cancel-paused` for `phoebe`.",
    });
    expect(
      await runContainerPausedVerb({
        deployment: DEPLOYMENT,
        ask: { verb: "cancel", questionId: "q_1" },
        runner,
      }),
    ).toBeNull();
  });
});
