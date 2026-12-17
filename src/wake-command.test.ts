import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  formatWakeAnswer,
  parseWakeAnswer,
  parseWakeArgs,
  runWakeCli,
  runWakeInContainer,
  wakeExecArgv,
} from "./wake-command.ts";

afterEach(() => {
  process.exitCode = undefined;
});

const NONE = { help: false, json: false, tenant: null, pipeline: null };
const random = () => Buffer.from("0123456789ab");

describe("parseWakeArgs", () => {
  test("takes --tenant, --pipeline and --json, spaced or inline", () => {
    expect(parseWakeArgs([])).toEqual(NONE);
    expect(parseWakeArgs(["--tenant", "acme/widget", "--pipeline=reviews", "--json"])).toEqual({
      help: false,
      json: true,
      tenant: "acme/widget",
      pipeline: "reviews",
    });
    expect(parseWakeArgs(["-h"]).help).toBe(true);
  });

  test("refuses an unknown flag, a bare argument and a missing value", () => {
    expect(() => parseWakeArgs(["--kind", "issues"])).toThrow(
      "Unknown flag `--kind` for `phoebe wake`",
    );
    expect(() => parseWakeArgs(["acme/widget"])).toThrow("Unknown argument `acme/widget`");
    expect(() => parseWakeArgs(["--pipeline"])).toThrow("`--pipeline` needs a value");
    expect(() => parseWakeArgs(["--tenant", "--json"])).toThrow("`--tenant` needs a value");
  });
});

describe("wakeExecArgv", () => {
  test("rebuilds the flags for the in-container run", () => {
    expect(
      wakeExecArgv({ help: false, json: true, tenant: "acme/widget", pipeline: "work" }),
    ).toEqual([
      "exec",
      "-T",
      "phoebe",
      "phoebe",
      "wake",
      "--tenant=acme/widget",
      "--pipeline=work",
      "--json",
    ]);
    expect(wakeExecArgv(NONE)).toEqual(["exec", "-T", "phoebe", "phoebe", "wake"]);
  });
});

describe("in the container", () => {
  const woken = {
    outcome: "woken" as const,
    targets: [{ tenant: "acme/widget", pipeline: "work" }],
    detail: "woke acme/widget:work; each starts its next pass now.",
  };

  test("drops the ask through the file drop and prints the bootstrapper's answer", async () => {
    const asked: Array<{ nonce: string; content: string }> = [];
    const out: string[] = [];
    await runWakeCli(["--tenant", "acme/widget"], {
      inContainer: true,
      random,
      ask: async (nonce, content) => {
        asked.push({ nonce, content });
        return { kind: "ok", detail: JSON.stringify(woken) };
      },
      stdout: (text) => out.push(text),
    });
    expect(asked).toEqual([
      {
        nonce: random().toString("base64url"),
        content: JSON.stringify({ tenant: "acme/widget", pipeline: null }),
      },
    ]);
    expect(out.join("")).toBe(
      "[phoebe] woken: woke acme/widget:work; each starts its next pass now.\n",
    );
    expect(process.exitCode).toBeUndefined();
  });

  test("--json prints the answer as POST /api/wake returns it", async () => {
    const out: string[] = [];
    await runWakeCli(["--json"], {
      inContainer: true,
      random,
      ask: async () => ({ kind: "ok", detail: JSON.stringify(woken) }),
      stdout: (text) => out.push(text),
    });
    expect(JSON.parse(out.join(""))).toEqual(woken);
  });

  test("a noop exits 0 and a refusal exits 1, each with the reason", async () => {
    const out: string[] = [];
    await runWakeCli([], {
      inContainer: true,
      random,
      ask: async () => ({
        kind: "ok",
        detail: JSON.stringify({
          outcome: "noop",
          targets: [],
          detail: "the fleet is stopped (by shell at 2026-12-17T11:00:00.000Z).",
        }),
      }),
      stdout: (text) => out.push(text),
    });
    expect(process.exitCode).toBeUndefined();
    await runWakeCli(["--tenant", "acme/nope"], {
      inContainer: true,
      random,
      ask: async () => ({
        kind: "ok",
        detail: JSON.stringify({
          outcome: "refused",
          targets: [],
          detail: "acme/nope is not a tenant here.",
        }),
      }),
      stdout: (text) => out.push(text),
    });
    expect(process.exitCode).toBe(1);
    expect(out).toEqual([
      "[phoebe] nothing to wake: the fleet is stopped (by shell at 2026-12-17T11:00:00.000Z).\n",
      "[phoebe] wake refused: acme/nope is not a tenant here.\n",
    ]);
  });

  test("a malformed drop file's refusal comes back as a refused answer", async () => {
    expect(
      await runWakeInContainer(NONE, {
        random,
        ask: async () => ({ kind: "refused", detail: "the drop file is not a wake request" }),
      }),
    ).toEqual({ outcome: "refused", targets: [], detail: "the drop file is not a wake request" });
  });

  test("no answer, or no drop to ask through, says the bootstrapper is not listening", async () => {
    await expect(
      runWakeInContainer(NONE, { random, ask: async () => ({ kind: "unanswered" }) }),
    ).rejects.toThrow("the bootstrapper did not answer within 10 s");
    await expect(
      runWakeInContainer(NONE, {
        random,
        ask: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    ).rejects.toThrow("the bootstrapper did not answer within 10 s");
  });
});

describe("parseWakeAnswer and formatWakeAnswer", () => {
  test("read only a wake answer", () => {
    expect(parseWakeAnswer("not json")).toBeNull();
    expect(parseWakeAnswer(JSON.stringify({ outcome: "started", targets: [] }))).toBeNull();
    expect(parseWakeAnswer(JSON.stringify({ outcome: "noop" }))).toBeNull();
    expect(parseWakeAnswer(JSON.stringify({ outcome: "noop", targets: [] }))).toEqual({
      outcome: "noop",
      targets: [],
    });
    expect(formatWakeAnswer({ outcome: "noop", targets: [] })).toBe("[phoebe] nothing to wake:\n");
  });
});
