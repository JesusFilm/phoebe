import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { PausedListResponse, PausedVerbResponse } from "./contracts/remote-protocol.ts";
import type { CommandResult, CommandRunner } from "./deployment-compose.ts";
import {
  formatPausedAnswer,
  parsePausedAnswer,
  parsePausedArgs,
  pausedDropAsk,
  pausedExecArgv,
  runPausedCli,
} from "./paused-command.ts";

afterEach(() => {
  process.exitCode = undefined;
});

const random = () => Buffer.from("0123456789ab");

const LIST: PausedListResponse = {
  paused: [
    {
      questionId: "q42",
      tenant: "acme/widget",
      pipeline: "work",
      kind: "issues",
      unit: "issue:42",
      target: {
        type: "issue",
        number: 42,
        title: "Add the widget",
        url: "https://github.com/acme/widget/issues/42",
      },
      question: "REST or gRPC?",
      context: "The client speaks both.",
      choices: ["REST", "gRPC"],
      allowFreeform: false,
      askedAt: "2026-12-17T10:00:00.000Z",
      expiresAt: "2026-12-24T10:00:00.000Z",
      questionIndex: 1,
      maxQuestionsPerUnit: 3,
    },
  ],
};

describe("parsePausedArgs", () => {
  test("each verb takes what it names, and --json", () => {
    expect(parsePausedArgs("paused", ["--json"])).toEqual({
      verb: "paused",
      help: false,
      json: true,
      questionId: null,
      text: null,
    });
    expect(parsePausedArgs("answer", ["q42", "REST", "please"])).toMatchObject({
      questionId: "q42",
      text: "REST please",
    });
    expect(parsePausedArgs("answer", ["--", "q42", "--json is a fine answer"])).toMatchObject({
      json: false,
      questionId: "q42",
      text: "--json is a fine answer",
    });
    expect(parsePausedArgs("cancel-paused", ["q42"])).toMatchObject({ questionId: "q42" });
    expect(parsePausedArgs("answer", ["-h"]).help).toBe(true);
  });

  test("refuses a missing or extra argument and an unknown flag", () => {
    expect(() => parsePausedArgs("paused", ["q42"])).toThrow("`phoebe paused` takes no arguments");
    expect(() => parsePausedArgs("answer", ["q42"])).toThrow(
      "`phoebe answer` takes a question id and the answer",
    );
    expect(() => parsePausedArgs("cancel-paused", [])).toThrow(
      "`phoebe cancel-paused` takes a question id",
    );
    expect(() => parsePausedArgs("answer", ["--tenant", "x", "q42", "a"])).toThrow(
      "Unknown flag `--tenant` for `phoebe answer`",
    );
  });

  test("the in-container argv keeps the answer whole, past a literal --", () => {
    expect(
      pausedExecArgv(parsePausedArgs("answer", ["--json", "--", "q42", "-1 is fine"])),
    ).toEqual(["exec", "-T", "phoebe", "phoebe", "answer", "--json", "--", "q42", "-1 is fine"]);
    expect(pausedExecArgv(parsePausedArgs("paused", []))).toEqual([
      "exec",
      "-T",
      "phoebe",
      "phoebe",
      "paused",
    ]);
  });

  test("the drop ask names the verb the bootstrapper runs", () => {
    expect(pausedDropAsk(parsePausedArgs("paused", []))).toEqual({ verb: "list" });
    expect(pausedDropAsk(parsePausedArgs("answer", ["q42", "REST"]))).toEqual({
      verb: "answer",
      questionId: "q42",
      text: "REST",
    });
    expect(pausedDropAsk(parsePausedArgs("cancel-paused", ["q42"]))).toEqual({
      verb: "cancel",
      questionId: "q42",
    });
  });
});

describe("in the container", () => {
  test("phoebe paused lists through the drop, readable and as the API's JSON", async () => {
    const asked: string[] = [];
    const out: string[] = [];
    const deps = {
      inContainer: true,
      random,
      ask: async (_nonce: string, content: string) => {
        asked.push(content);
        return { kind: "ok" as const, detail: JSON.stringify(LIST) };
      },
      stdout: (text: string) => out.push(text),
    };
    await runPausedCli("paused", [], deps);
    await runPausedCli("paused", ["--json"], deps);
    expect(asked).toEqual([`{"verb":"list"}`, `{"verb":"list"}`]);
    expect(out[0]).toBe(
      [
        "q42  acme/widget:work  issue #42 Add the widget",
        "  asked 2026-12-17T10:00:00.000Z (question 1 of 3), lapses 2026-12-24T10:00:00.000Z",
        "  REST or gRPC?",
        "  The client speaks both.",
        "  1. REST",
        "  2. gRPC",
        "  (answer with a choice's number)",
        "",
      ].join("\n"),
    );
    expect(JSON.parse(out[1]!)).toEqual(LIST);
    expect(process.exitCode).toBeUndefined();
  });

  test("an answer prints the outcome and the wake; a conflict names the winner and exits 1", async () => {
    const answered: PausedVerbResponse = {
      outcome: "answered",
      questionId: "q42",
      tenant: "acme/widget",
      pipeline: "work",
      detail: "answer to question q42 recorded and noted on issue #42",
      wake: {
        outcome: "woken",
        targets: [{ tenant: "acme/widget", pipeline: "work" }],
        detail: "woke acme/widget:work; each starts its next pass now.",
      },
    };
    const conflict: PausedVerbResponse = {
      outcome: "conflict",
      questionId: "q42",
      tenant: "acme/widget",
      pipeline: "work",
      detail: "octo answered question q42 on issue #42 first",
      winner: {
        commentId: 9,
        url: "https://github.com/acme/widget/issues/42#issuecomment-9",
        author: "octo",
        createdAt: "2026-12-17T10:30:00.000Z",
        body: "gRPC",
      },
    };
    const out: string[] = [];
    const asked: string[] = [];
    const answers = [answered, conflict];
    const deps = {
      inContainer: true,
      random,
      ask: async (_nonce: string, content: string) => {
        asked.push(content);
        return { kind: "ok" as const, detail: JSON.stringify(answers.shift()) };
      },
      stdout: (text: string) => out.push(text),
    };
    await runPausedCli("answer", ["q42", "REST"], deps);
    expect(process.exitCode).toBeUndefined();
    await runPausedCli("answer", ["q42", "REST"], deps);
    expect(process.exitCode).toBe(1);
    expect(asked[0]).toBe(`{"verb":"answer","questionId":"q42","text":"REST"}`);
    expect(out).toEqual([
      "[phoebe] answered (acme/widget:work): answer to question q42 recorded and noted on issue #42.\n" +
        "  wake woken: woke acme/widget:work; each starts its next pass now.\n",
      "[phoebe] conflict (acme/widget:work): octo answered question q42 on issue #42 first.\n" +
        "  octo replied at 2026-12-17T10:30:00.000Z: https://github.com/acme/widget/issues/42#issuecomment-9\n",
    ]);
  });

  test("cancel-paused drops a cancel ask; an unanswered drop says the bootstrapper is not listening", async () => {
    const asked: string[] = [];
    await runPausedCli("cancel-paused", ["q42", "--json"], {
      inContainer: true,
      random,
      ask: async (_nonce, content) => {
        asked.push(content);
        return {
          kind: "ok",
          detail: JSON.stringify({ outcome: "cancelled", questionId: "q42", detail: "dropped" }),
        };
      },
      stdout: () => {},
    });
    expect(asked).toEqual([`{"verb":"cancel","questionId":"q42"}`]);
    await expect(
      runPausedCli("cancel-paused", ["q42"], {
        inContainer: true,
        random,
        ask: async () => ({ kind: "unanswered" }),
      }),
    ).rejects.toThrow("the bootstrapper did not answer within 45 s");
  });

  test("reads only the answer its ask expects", () => {
    expect(parsePausedAnswer({ verb: "list" }, "nope")).toBeNull();
    expect(parsePausedAnswer({ verb: "list" }, `{"outcome":"answered"}`)).toBeNull();
    expect(parsePausedAnswer({ verb: "cancel", questionId: "q" }, `{"paused":[]}`)).toBeNull();
    expect(formatPausedAnswer({ kind: "list", list: { paused: [] } })).toBe(
      "[phoebe] no unit is waiting for an answer.\n",
    );
  });
});

describe("on the host", () => {
  test("execs itself in the running container, stdio passed through", async () => {
    const root = mkdtempSync(join(tmpdir(), "phoebe-paused-host-"));
    try {
      mkdirSync(join(root, "container"));
      writeFileSync(join(root, "container", "compose.yml"), "services: {}\n");
      const calls: Array<Parameters<CommandRunner>[0]> = [];
      const answers: CommandResult[] = [
        {
          code: 0,
          stdout: `${JSON.stringify({ Service: "phoebe", State: "running" })}\n`,
          stderr: "",
        },
        { code: 1, stdout: "", stderr: "" },
      ];
      const runner: CommandRunner = (spec) => {
        calls.push(spec);
        return Promise.resolve(answers.shift()!);
      };
      await runPausedCli("answer", ["q42", "REST"], {
        cwd: root,
        inContainer: false,
        dockerAvailable: true,
        runner,
      });
      expect(calls[1]!.inheritStdio).toBe(true);
      expect(calls[1]!.args.slice(3)).toEqual([
        "exec",
        "-T",
        "phoebe",
        "phoebe",
        "answer",
        "--",
        "q42",
        "REST",
      ]);
      expect(process.exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
