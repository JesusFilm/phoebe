import { describe, expect, test, vi } from "vite-plus/test";
import {
  CREDENTIAL_ANSWER,
  CREDENTIAL_BLOCKED,
  CREDENTIAL_REQUEST,
} from "../src/credential-client.ts";
import {
  attachCredentialHandler,
  CACHE_MARGIN_MS,
  TOKEN_LIFETIME_MS,
  type CredentialChild,
  type MintFn,
} from "./credential-ipc.ts";
import type { MintedToken } from "./github-app.ts";

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function fakeChild(): CredentialChild & {
  emitMessage: (m: unknown) => void;
  sent: unknown[];
} {
  const messageListeners: Array<(m: unknown) => void> = [];
  const sent: unknown[] = [];
  return {
    on: (_event, listener) => {
      messageListeners.push(listener as (m: unknown) => void);
    },
    send: (message) => sent.push(message),
    emitMessage: (m) => messageListeners.forEach((l) => l(m)),
    sent,
  };
}

function makeMint(overrides: Partial<MintedToken> = {}): MintFn {
  return async () => ({
    token: "ghs_freshtoken",
    expiresAt: Date.now() + TOKEN_LIFETIME_MS,
    ...overrides,
  });
}

describe("attachCredentialHandler", () => {
  test("PAT arm: answers CREDENTIAL_ANSWER with null token", async () => {
    const child = fakeChild();
    attachCredentialHandler({
      pipelineId: "acme/widget",
      child,
      mint: null,
      warnedOverBudget: new Set(),
    });

    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
    await tick();
    expect(child.sent).toEqual([{ type: CREDENTIAL_ANSWER, token: null }]);
  });

  test("App arm: asks for a token that outlasts the budget and answers with it", async () => {
    const child = fakeChild();
    const mint = vi.fn(makeMint({ token: "ghs_minted" }));
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint,
      warnedOverBudget: new Set(),
    });

    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
    await tick();
    expect(mint.mock.calls).toEqual([[120_000 + CACHE_MARGIN_MS]]);
    expect(child.sent).toEqual([{ type: CREDENTIAL_ANSWER, token: "ghs_minted" }]);
  });

  test("App arm: mint failure → sends CREDENTIAL_BLOCKED and logs fixed message (no token)", async () => {
    const child = fakeChild();
    const errorMessages: string[] = [];
    const mint: MintFn = async () => {
      throw new Error("ghs_SECRETVALUE GitHub API 503");
    };
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint,
      warnedOverBudget: new Set(),
      error: (msg) => errorMessages.push(msg),
    });

    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
    await tick();
    expect(child.sent).toEqual([{ type: CREDENTIAL_BLOCKED }]);
    expect(errorMessages).toHaveLength(1);
    const logMsg = errorMessages[0]!;
    expect(logMsg).toContain("Credential refresh failed");
    expect(logMsg).not.toContain("ghs_");
    expect(logMsg).not.toContain("GitHub API 503");
  });

  test("App arm: an answer that outlives its child is sent with a callback, so nothing throws", async () => {
    const callbacks: unknown[] = [];
    const child = fakeChild();
    child.send = (_message, callback) => callbacks.push(callback);
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint: makeMint(),
      warnedOverBudget: new Set(),
    });

    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
    await tick();
    expect(callbacks).toEqual([expect.any(Function)]);
  });

  test("warns once per pipeline when budget exceeds the 60-minute token ceiling", async () => {
    const child = fakeChild();
    const warnings: string[] = [];
    const warnedOverBudget = new Set<string>();
    const mint = makeMint({ token: "ghs_big" });
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint,
      warnedOverBudget,
      warn: (msg) => warnings.push(msg),
    });

    const bigBudget = TOKEN_LIFETIME_MS + 1;
    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: bigBudget });
    await tick();
    expect(warnings).toHaveLength(1);
    const msg = warnings[0]!;
    expect(msg).toContain("60min installation token ceiling");
    expect(msg).not.toContain("ghs_");
  });

  test("only warns once per pipeline across multiple over-budget requests", async () => {
    const child = fakeChild();
    const warnings: string[] = [];
    const warnedOverBudget = new Set<string>();

    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint: async () => ({
        token: "ghs_big",
        expiresAt: Date.now() + 5_000,
      }),
      warnedOverBudget,
      warn: (msg) => warnings.push(msg),
    });

    const bigBudget = TOKEN_LIFETIME_MS + 1;
    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: bigBudget });
    await tick();
    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: bigBudget });
    await tick();
    expect(warnings).toHaveLength(1);
  });

  test("does not warn when budget is within the 60-minute ceiling", async () => {
    const child = fakeChild();
    const warnings: string[] = [];
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint: makeMint(),
      warnedOverBudget: new Set(),
      warn: (msg) => warnings.push(msg),
    });

    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 55 * 60_000 });
    await tick();
    expect(warnings).toHaveLength(0);
  });

  describe("readPatToken", () => {
    test("answers with the live PAT and never mints", async () => {
      const child = fakeChild();
      const mint = vi.fn(makeMint());
      attachCredentialHandler({
        pipelineId: "acme/widget",
        child,
        mint,
        readPatToken: () => "ghp_rotated",
        warnedOverBudget: new Set(),
      });

      child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await tick();
      expect(child.sent).toEqual([{ type: CREDENTIAL_ANSWER, token: "ghp_rotated" }]);
      expect(mint).not.toHaveBeenCalled();
    });

    test("re-reads per request — a rotation between requests answers the new token", async () => {
      const child = fakeChild();
      let token = "ghp_before";
      attachCredentialHandler({
        pipelineId: "acme/widget",
        child,
        mint: null,
        readPatToken: () => token,
        warnedOverBudget: new Set(),
      });

      child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await tick();
      token = "ghp_after";
      child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await tick();
      expect(child.sent).toEqual([
        { type: CREDENTIAL_ANSWER, token: "ghp_before" },
        { type: CREDENTIAL_ANSWER, token: "ghp_after" },
      ]);
    });

    test("a null read falls through to the mint path (App arm)", async () => {
      const child = fakeChild();
      const mint = vi.fn(makeMint({ token: "ghs_minted" }));
      attachCredentialHandler({
        pipelineId: "acme/repo",
        child,
        mint,
        readPatToken: () => null,
        warnedOverBudget: new Set(),
      });

      child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await tick();
      expect(mint).toHaveBeenCalledOnce();
      expect(child.sent).toEqual([{ type: CREDENTIAL_ANSWER, token: "ghs_minted" }]);
    });

    test("a null read with no mint answers the null no-op", async () => {
      const child = fakeChild();
      attachCredentialHandler({
        pipelineId: "acme/widget",
        child,
        mint: null,
        readPatToken: () => null,
        warnedOverBudget: new Set(),
      });

      child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await tick();
      expect(child.sent).toEqual([{ type: CREDENTIAL_ANSWER, token: null }]);
    });

    test("an empty or whitespace-only read is treated as absent", async () => {
      const child = fakeChild();
      attachCredentialHandler({
        pipelineId: "acme/widget",
        child,
        mint: null,
        readPatToken: () => "  ",
        warnedOverBudget: new Set(),
      });

      child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: 120_000 });
      await tick();
      expect(child.sent).toEqual([{ type: CREDENTIAL_ANSWER, token: null }]);
    });
  });

  test("ignores unrelated IPC messages", async () => {
    const child = fakeChild();
    const mint = vi.fn(makeMint());
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint,
      warnedOverBudget: new Set(),
    });

    child.emitMessage({ type: "phoebe:slot:acquire" });
    child.emitMessage("just a string");
    child.emitMessage(null);
    await tick();
    expect(mint).not.toHaveBeenCalled();
    expect(child.sent).toHaveLength(0);
  });

  test("ignores a CREDENTIAL_REQUEST with a non-numeric budgetMs", async () => {
    const child = fakeChild();
    const mint = vi.fn(makeMint());
    attachCredentialHandler({
      pipelineId: "acme/repo",
      child,
      mint,
      warnedOverBudget: new Set(),
    });

    child.emitMessage({ type: CREDENTIAL_REQUEST, budgetMs: "not-a-number" });
    child.emitMessage({ type: CREDENTIAL_REQUEST });
    await tick();
    expect(mint).not.toHaveBeenCalled();
    expect(child.sent).toHaveLength(0);
  });
});
