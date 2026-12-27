import { describe, expect, test } from "vite-plus/test";
import {
  createPausedVerbServer,
  PAUSED_VERB,
  PAUSED_VERB_REPLY,
  parsePausedVerbReply,
  parsePausedVerbRequest,
} from "./paused-verbs.ts";
import type { ParentChannel } from "./slot-client.ts";

function channel() {
  const listeners = new Set<(message: unknown) => void>();
  const sent: unknown[] = [];
  const parent: ParentChannel = {
    send: (message, callback) => {
      sent.push(message);
      callback?.(null);
    },
    on: (_event, listener) => {
      listeners.add(listener);
    },
    off: (_event, listener) => {
      listeners.delete(listener);
    },
  };
  const deliver = (message: unknown): void => {
    for (const listener of listeners) listener(message);
  };
  return { parent, sent, deliver, listeners };
}

const ANSWER = {
  type: PAUSED_VERB,
  requestId: "r1",
  ask: { verb: "answer", questionId: "q1", text: "REST", by: "device:laptop" },
};

describe("the messages", () => {
  test("an ask is read back whole, and anything else on the channel is not one", () => {
    expect(parsePausedVerbRequest(ANSWER)).toEqual({ requestId: "r1", ask: ANSWER.ask });
    expect(
      parsePausedVerbRequest({
        type: PAUSED_VERB,
        requestId: "r2",
        ask: { verb: "cancel", questionId: "q1", by: "shell", text: "ignored" },
      }),
    ).toEqual({ requestId: "r2", ask: { verb: "cancel", questionId: "q1", by: "shell" } });
    const agent = { ...ANSWER, ask: { ...ANSWER.ask, agentSession: "laptop" } };
    expect(parsePausedVerbRequest(agent)?.ask).toEqual(agent.ask);
    for (const message of [
      { type: "wake" },
      { ...ANSWER, requestId: "" },
      { ...ANSWER, ask: { ...ANSWER.ask, questionId: "" } },
      { ...ANSWER, ask: { verb: "answer", questionId: "q1", by: "shell" } },
      { ...ANSWER, ask: { ...ANSWER.ask, verb: "delete" } },
      null,
    ]) {
      expect(parsePausedVerbRequest(message)).toBeNull();
    }
  });

  test("a reply needs a known outcome and a detail", () => {
    const reply = {
      type: PAUSED_VERB_REPLY,
      requestId: "r1",
      result: { outcome: "answered", detail: "recorded" },
    };
    expect(parsePausedVerbReply(reply)).toEqual({ requestId: "r1", result: reply.result });
    expect(parsePausedVerbReply({ ...reply, result: { outcome: "won", detail: "" } })).toBeNull();
    expect(parsePausedVerbReply({ ...reply, result: { outcome: "answered" } })).toBeNull();
    expect(parsePausedVerbReply(ANSWER)).toBeNull();
  });
});

describe("the engine's server", () => {
  test("answers each ask on the same channel with what the handler returns", () => {
    const c = channel();
    const server = createPausedVerbServer(c.parent, { log: () => {} })!;
    const seen: unknown[] = [];
    server.serve((ask) => {
      seen.push(ask);
      return { outcome: "answered", detail: "recorded" };
    });
    c.deliver(ANSWER);
    c.deliver({ type: "wake" });
    expect(seen).toEqual([ANSWER.ask]);
    expect(c.sent).toEqual([
      {
        type: PAUSED_VERB_REPLY,
        requestId: "r1",
        result: { outcome: "answered", detail: "recorded" },
      },
    ]);
  });

  test("with no handler yet, or one that throws, the ask is answered unavailable", () => {
    const c = channel();
    const server = createPausedVerbServer(c.parent, { log: () => {} })!;
    c.deliver(ANSWER);
    const unset = server.serve(() => {
      throw new Error("the state dir is gone");
    });
    c.deliver({ ...ANSWER, requestId: "r2" });
    unset();
    c.deliver({ ...ANSWER, requestId: "r3" });
    expect(c.sent).toEqual([
      {
        type: PAUSED_VERB_REPLY,
        requestId: "r1",
        result: { outcome: "unavailable", detail: "the pipeline is still starting" },
      },
      {
        type: PAUSED_VERB_REPLY,
        requestId: "r2",
        result: { outcome: "unavailable", detail: "the state dir is gone" },
      },
      {
        type: PAUSED_VERB_REPLY,
        requestId: "r3",
        result: { outcome: "unavailable", detail: "the pipeline is still starting" },
      },
    ]);
  });

  test("is null with no channel, and dispose stops listening", () => {
    expect(createPausedVerbServer({}, { log: () => {} })).toBeNull();
    const c = channel();
    const server = createPausedVerbServer(c.parent, { log: () => {} })!;
    expect(c.listeners.size).toBe(1);
    server.dispose();
    expect(c.listeners.size).toBe(0);
  });
});
