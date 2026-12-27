import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { DeploymentReport } from "../src/contracts/deployment.ts";
import type { WakeResponse } from "../src/contracts/remote-protocol.ts";
import { derivePaths } from "../src/paths.ts";
import { writePausedState, type PausedUnitState } from "../src/paused-unit.ts";
import {
  PAUSED_VERB,
  PAUSED_VERB_REPLY,
  type PausedVerbAsk,
  type PausedVerbResult,
} from "../src/paused-verbs.ts";
import { askDrop, watchDrop, type DropWatcherDeps } from "./file-drop.ts";
import {
  createPausedRouter,
  parsePausedAnswerBody,
  parsePausedDropFile,
  pausedAckDir,
  pausedDropDir,
  summarizePaused,
  watchPausedDrop,
  type PausedRouter,
} from "./paused.ts";
import type { SupervisedPipeline } from "./pipelines.ts";
import type { WakeAsk } from "./wake.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-paused-"));
  dirs.push(dir);
  return dir;
}

function pipelineOf(slug: string, name: string): SupervisedPipeline {
  const tenantId = `/workspace/${slug}`;
  return {
    id: `${tenantId}#${name}`,
    tenant: {
      id: tenantId,
      slug,
      dir: tenantId,
      configPath: `${tenantId}/phoebe.config.ts`,
      envPath: `${tenantId}/.env`,
      gitIdentity: null,
    },
    pipeline: {
      name,
      disabled: false,
      priority: 0,
      concurrency: 1,
      needsClone: true,
      env: [],
      kinds: ["issues"],
      fingerprint: "fp",
    },
    enumerated: true,
    siblingEnv: [],
  };
}

function reportOf(pipelines: readonly SupervisedPipeline[]): DeploymentReport {
  return {
    fleet: {
      cells: pipelines.map((pipeline) => ({
        id: pipeline.id,
        tenant: { id: pipeline.tenant.id, slug: pipeline.tenant.slug, path: pipeline.tenant.dir },
        pipeline: pipeline.pipeline.name,
        source: "enumerated",
      })),
    },
  } as unknown as DeploymentReport;
}

class EngineChild extends EventEmitter {
  asks: PausedVerbAsk[] = [];
  readonly reply: (ask: PausedVerbAsk) => PausedVerbResult | null;
  constructor(reply: (ask: PausedVerbAsk) => PausedVerbResult | null) {
    super();
    this.reply = reply;
  }
  send(message: unknown, callback?: (error: Error | null) => void): void {
    callback?.(null);
    const { type, requestId, ask } = message as {
      type: string;
      requestId: string;
      ask: PausedVerbAsk;
    };
    if (type !== PAUSED_VERB) return;
    this.asks.push(ask);
    const result = this.reply(ask);
    if (result === null) return;
    queueMicrotask(() => this.emit("message", { type: PAUSED_VERB_REPLY, requestId, result }));
  }
}

function stateOf(
  pipeline: string,
  id: string,
  overrides: Partial<PausedUnitState> = {},
): PausedUnitState {
  return {
    v: 1,
    pipeline,
    unit: { kind: "issues", id: `issue:${id}` },
    payload: { ref: `issue:${id}` },
    target: { objectType: "issue", id: Number(id) },
    baseBranch: "main",
    baseSha: null,
    checkpoint: null,
    question: {
      id: `q${id}`,
      question: "REST or gRPC?",
      context: null,
      choices: ["REST", "gRPC"],
      allowFreeform: true,
    },
    askedAt: "2026-12-17T10:00:00.000Z",
    questionCount: 1,
    provider: "claude",
    model: "claude-sonnet-5-5",
    sessionId: "sess",
    priorUsageTotals: null,
    channel: {},
    answer: null,
    ...overrides,
  };
}

const WOKEN: WakeResponse = {
  outcome: "woken",
  targets: [{ tenant: "acme/widget", pipeline: "work" }],
  detail: "woke acme/widget:work; each starts its next pass now.",
};

function harness(opts: { replyWithinMs?: number } = {}) {
  const dataBase = tmp();
  const work = pipelineOf("acme/widget", "work");
  const other = pipelineOf("acme/gadget", "triage");
  const stateDir = (slug: string) => derivePaths(slug, dataBase).stateDir;
  const wakes: WakeAsk[] = [];
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  let changes = 0;
  const router = createPausedRouter({
    dataBase,
    report: () => reportOf([work, other]),
    wake: (ask) => {
      wakes.push(ask);
      return WOKEN;
    },
    onChange: () => {
      changes += 1;
    },
    newId: () => `r${timers.length + 1}`,
    setTimer: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    ...(opts.replyWithinMs !== undefined ? { replyWithinMs: opts.replyWithinMs } : {}),
  });
  return {
    router,
    dataBase,
    work,
    other,
    wakes,
    timers,
    changes: () => changes,
    write: (slug: string, state: PausedUnitState) => writePausedState(stateDir(slug), state),
  };
}

describe("the list", () => {
  test("every waiting unit across tenants and pipelines, oldest first, answered ones left out", () => {
    const h = harness();
    h.write(
      "acme/widget",
      stateOf("work", "42", {
        askedAt: "2026-12-17T11:00:00.000Z",
        targetTitle: "Add the widget",
        expiresAt: "2026-12-18T11:00:00.000Z",
        maxQuestionsPerUnit: 5,
        questionCount: 2,
        question: {
          id: "q42",
          question: "Which port?",
          context: "The old one is taken.",
          choices: [],
          allowFreeform: true,
        },
      }),
    );
    h.write("acme/gadget", stateOf("triage", "7", { target: { objectType: "pr", id: 7 } }));
    h.write(
      "acme/widget",
      stateOf("work", "9", {
        answer: { text: "REST", answeredAt: "2026-12-17T12:00:00.000Z", by: "octo" },
      }),
    );

    expect(h.router.list()).toEqual({
      paused: [
        {
          questionId: "q7",
          tenant: "acme/gadget",
          pipeline: "triage",
          kind: "issues",
          unit: "issue:7",
          target: {
            type: "pr",
            number: 7,
            title: null,
            url: "https://github.com/acme/gadget/pull/7",
          },
          question: "REST or gRPC?",
          choices: ["REST", "gRPC"],
          allowFreeform: true,
          askedAt: "2026-12-17T10:00:00.000Z",
          expiresAt: "2026-12-24T10:00:00.000Z",
          questionIndex: 1,
          maxQuestionsPerUnit: 3,
        },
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
          question: "Which port?",
          context: "The old one is taken.",
          choices: [],
          allowFreeform: true,
          askedAt: "2026-12-17T11:00:00.000Z",
          expiresAt: "2026-12-18T11:00:00.000Z",
          questionIndex: 2,
          maxQuestionsPerUnit: 5,
        },
      ],
    });
  });

  test("a question a kind's own tool asked is listed as an ask_human one is", () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    const [asked] = h.router.list().paused;
    h.write(
      "acme/widget",
      stateOf("work", "42", { kindPause: { tool: "propose_plan", data: { revision: 2 } } }),
    );
    expect(h.router.list().paused).toEqual([asked]);
  });

  test("a cell's summary counts only the units still waiting", () => {
    expect(
      summarizePaused([
        stateOf("work", "1", { askedAt: "2026-12-17T11:00:00.000Z" }),
        stateOf("work", "2", { askedAt: "2026-12-17T09:00:00.000Z" }),
        stateOf("work", "3", {
          askedAt: "2026-12-17T08:00:00.000Z",
          answer: { text: "x", answeredAt: "2026-12-17T12:00:00.000Z", by: null },
        }),
      ]),
    ).toEqual({
      count: 2,
      oldestAskedAt: "2026-12-17T09:00:00.000Z",
      newestAskedAt: "2026-12-17T11:00:00.000Z",
    });
    expect(summarizePaused([])).toEqual({ count: 0, oldestAskedAt: null, newestAskedAt: null });
  });
});

describe("answering", () => {
  test("the owning pipeline records it, and the router wakes that pipeline at once", async () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    const child = new EngineChild(() => ({
      outcome: "answered",
      detail: "answer to question q42 recorded and noted on issue #42",
    }));
    h.router.attach(h.work, child);

    const response = await h.router.answer({ questionId: "q42", text: "REST", by: "shell" });

    expect(child.asks).toEqual([{ verb: "answer", questionId: "q42", text: "REST", by: "shell" }]);
    expect(response).toEqual({
      outcome: "answered",
      questionId: "q42",
      tenant: "acme/widget",
      pipeline: "work",
      detail: "answer to question q42 recorded and noted on issue #42",
      wake: WOKEN,
    });
    expect(h.wakes).toEqual([{ tenant: "acme/widget", pipeline: "work", source: "answer" }]);
    expect(h.changes()).toBe(1);
    expect(h.timers[0]!.cancelled).toBe(true);
  });

  test("losing to a GitHub reply still wakes the pipeline, which resumes with that reply", async () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    const winner = {
      commentId: 9,
      url: "https://github.com/acme/widget/issues/42#issuecomment-9",
      author: "octo",
      createdAt: "2026-12-17T10:30:00.000Z",
      body: "gRPC",
    };
    h.router.attach(
      h.work,
      new EngineChild(() => ({ outcome: "conflict", detail: "octo answered first", winner })),
    );

    const response = await h.router.answer({ questionId: "q42", text: "REST", by: "shell" });

    expect(response).toMatchObject({ outcome: "conflict", winner, wake: WOKEN });
    expect(h.wakes).toHaveLength(1);
  });

  test("a question already answered is a conflict without asking anyone", async () => {
    const h = harness();
    h.write(
      "acme/widget",
      stateOf("work", "42", {
        answer: { text: "REST", answeredAt: "2026-12-17T12:00:00.000Z", by: "octo" },
      }),
    );
    const child = new EngineChild(() => null);
    h.router.attach(h.work, child);

    expect(await h.router.answer({ questionId: "q42", text: "gRPC", by: "shell" })).toEqual({
      outcome: "conflict",
      questionId: "q42",
      tenant: "acme/widget",
      pipeline: "work",
      detail: "question q42 was already answered by octo at 2026-12-17T12:00:00.000Z",
    });
    expect(child.asks).toEqual([]);
    expect(h.wakes).toEqual([]);
  });

  test("an unknown question is not found, and an empty answer is refused", async () => {
    const h = harness();
    expect(await h.router.answer({ questionId: "nope", text: "x", by: "shell" })).toEqual({
      outcome: "not-found",
      questionId: "nope",
      detail: "no unit waits on question nope",
    });
    expect(await h.router.answer({ questionId: "q42", text: "  ", by: "shell" })).toEqual({
      outcome: "refused",
      questionId: "q42",
      detail: "the answer is empty",
    });
  });

  test("a pipeline that is down, silent, or exits is unavailable, and nothing is woken", async () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    h.write("acme/gadget", stateOf("triage", "7"));
    expect(await h.router.answer({ questionId: "q42", text: "x", by: "shell" })).toMatchObject({
      outcome: "unavailable",
      detail: "acme/widget:work is not running, so its paused units cannot be changed now",
    });

    h.router.attach(h.work, new EngineChild(() => null));
    const silent = h.router.answer({ questionId: "q42", text: "x", by: "shell" });
    h.timers.at(-1)!.fn();
    expect(await silent).toMatchObject({
      outcome: "unavailable",
      detail: "acme/widget:work did not answer within 30 s",
    });

    const dying = new EngineChild(() => null);
    h.router.attach(h.other, dying);
    const lost = h.router.answer({ questionId: "q7", text: "x", by: "shell" });
    dying.emit("exit", 1, null);
    expect(await lost).toMatchObject({
      outcome: "unavailable",
      detail: "triage exited before it answered",
    });
    expect(h.wakes).toEqual([]);
  });
});

describe("cancelling", () => {
  test("goes to the owning pipeline, and wakes nothing", async () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    const child = new EngineChild(() => ({
      outcome: "cancelled",
      detail: "dropped the paused work on issues issue:42",
    }));
    h.router.attach(h.work, child);

    expect(await h.router.cancel({ questionId: "q42", by: "device:laptop" })).toEqual({
      outcome: "cancelled",
      questionId: "q42",
      tenant: "acme/widget",
      pipeline: "work",
      detail: "dropped the paused work on issues issue:42",
    });
    expect(child.asks).toEqual([{ verb: "cancel", questionId: "q42", by: "device:laptop" }]);
    expect(h.wakes).toEqual([]);
    expect(h.changes()).toBe(1);
  });

  test("an agent session's label reaches the pipeline with the ask (#1199)", async () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    const child = new EngineChild(() => ({ outcome: "answered", detail: "recorded" }));
    h.router.attach(h.work, child);
    const ask = { questionId: "q42", by: "device:laptop", agentSession: "laptop" };
    await h.router.answer({ ...ask, text: "REST" });
    await h.router.cancel(ask);
    expect(child.asks).toEqual([
      { verb: "answer", ...ask, text: "REST" },
      { verb: "cancel", ...ask },
    ]);
  });
});

describe("the parsers", () => {
  test("the drop file names a verb and what it needs", () => {
    expect(parsePausedDropFile(`{"verb":"list"}`)).toEqual({ verb: "list" });
    expect(parsePausedDropFile(`{"verb":"answer","questionId":"q1","text":"REST"}`)).toEqual({
      verb: "answer",
      questionId: "q1",
      text: "REST",
    });
    expect(parsePausedDropFile(`{"verb":"cancel","questionId":"q1"}`)).toEqual({
      verb: "cancel",
      questionId: "q1",
    });
    for (const raw of [
      "nope",
      `{"verb":"answer","questionId":"q1"}`,
      `{"verb":"cancel"}`,
      `{"verb":"delete","questionId":"q1"}`,
      "[]",
    ]) {
      expect(parsePausedDropFile(raw)).toBeNull();
    }
  });

  test("an answer body is a text string and nothing else", () => {
    expect(parsePausedAnswerBody({ text: "REST" })).toEqual({ text: "REST" });
    expect(parsePausedAnswerBody({ text: "REST", by: "x" })).toBeNull();
    expect(parsePausedAnswerBody({ text: 1 })).toBeNull();
    expect(parsePausedAnswerBody(null)).toBeNull();
  });
});

describe("the drop", () => {
  function dropWith(router: PausedRouter) {
    const dataBase = tmp();
    let deps!: DropWatcherDeps;
    const watcher = watchPausedDrop({
      dataBase,
      router,
      watch: (given) => {
        deps = given;
        return watchDrop({
          ...given,
          fs: { watch: () => null },
          setInterval: () => ({ clear: () => {} }),
        });
      },
    });
    return { dataBase, watcher, deps: () => deps };
  }

  test("each verb is acknowledged with the answer the API gives, said by the shell", async () => {
    const h = harness();
    h.write("acme/widget", stateOf("work", "42"));
    const child = new EngineChild((ask) =>
      ask.verb === "answer"
        ? { outcome: "answered", detail: "recorded" }
        : { outcome: "cancelled", detail: "dropped" },
    );
    h.router.attach(h.work, child);
    const drop = dropWith(h.router);
    expect(drop.deps().dir).toBe(pausedDropDir(drop.dataBase));
    expect(drop.deps().ackDir).toBe(pausedAckDir(drop.dataBase));

    const ask = (nonce: string, body: unknown) => {
      const asked = askDrop(nonce, JSON.stringify(body), {
        dir: pausedDropDir(drop.dataBase),
        ackDir: pausedAckDir(drop.dataBase),
        waitMs: 1_000,
        pollMs: 5,
      });
      drop.watcher.scan();
      return asked;
    };

    const listed = await ask("n1", { verb: "list" });
    expect(listed.kind).toBe("ok");
    expect(JSON.parse((listed as { detail: string }).detail).paused).toHaveLength(1);

    const answered = await ask("n2", { verb: "answer", questionId: "q42", text: "REST" });
    expect(JSON.parse((answered as { detail: string }).detail)).toMatchObject({
      outcome: "answered",
      wake: WOKEN,
    });
    const cancelled = await ask("n3", { verb: "cancel", questionId: "q42" });
    expect(JSON.parse((cancelled as { detail: string }).detail).outcome).toBe("cancelled");
    expect(child.asks.map((asked) => asked.by)).toEqual(["shell", "shell"]);

    const refused = await ask("n4", { verb: "nope" });
    expect(refused).toEqual({
      kind: "refused",
      detail: "the drop file is not a paused-unit request",
    });
    drop.watcher.stop();
  });
});
