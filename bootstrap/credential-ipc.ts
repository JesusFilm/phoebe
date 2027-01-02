import {
  CREDENTIAL_ANSWER,
  CREDENTIAL_BLOCKED,
  CREDENTIAL_REQUEST,
} from "../src/credential-client.ts";
import { isSet } from "./credential-arm.ts";
import type { MintedToken } from "./github-app.ts";

/** The subset of a child process this handler needs — injectable for tests. */
export type CredentialChild = {
  on(event: "message", listener: (message: unknown) => void): unknown;
  send?(message: unknown, callback?: (error: Error | null) => void): void;
};

/**
 * The App arm's mint, bound to one tenant. Answers a token with at least
 * `minLifeMs` left, or the newest there is when no token can last that long.
 * Rejects when a mint fails.
 */
export type MintFn = (minLifeMs: number) => Promise<MintedToken>;

/**
 * A fresh installation token lasts 60 minutes. Beyond that boundary no token
 * can cover the budget, so mint and warn rather than blocking.
 */
export const TOKEN_LIFETIME_MS = 60 * 60 * 1000;

/**
 * Extra headroom added to the budget when asking for a token: the gap
 * between "supervisor hands over a token" and "child first uses it" is at most
 * a few seconds, but a 2-minute pad keeps the check conservative.
 */
export const CACHE_MARGIN_MS = 2 * 60 * 1000;

function messageType(message: unknown): unknown {
  return typeof message === "object" && message !== null
    ? (message as { type?: unknown }).type
    : undefined;
}

/**
 * Wire one child's credential requests to its tenant's token. Call once at
 * spawn; idempotent per child.
 *
 * On the PAT arm (`readPatToken` yields a token, or `mint` is null) the handler
 * answers with the tenant's current explicit token — the live `.env` read that
 * lands a rotation in place (#205) — or with a null token when there is none,
 * which the child reads as "keep what you have".
 *
 * On the App arm the handler asks `mint` for a token that lasts
 * `budgetMs + CACHE_MARGIN_MS`. A failure is logged (without the token value)
 * and answered with CREDENTIAL_BLOCKED, so the child skips that cycle's work
 * unit and asks again on the next. A budget that no 60-minute token can cover is
 * warned about once per pipeline, and the newest token is still handed over.
 *
 * A mint can outlive the child that asked, so an answer that cannot be sent is
 * dropped.
 */
export function attachCredentialHandler(opts: {
  pipelineId: string;
  child: CredentialChild;
  mint: MintFn | null;
  readPatToken?: () => string | null;
  warnedOverBudget: Set<string>;
  now?: () => number;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}): void {
  const { pipelineId, child, mint, warnedOverBudget } = opts;
  const now = opts.now ?? (() => Date.now());
  const warnLog = opts.warn ?? ((m) => console.warn(m));
  const errorLog = opts.error ?? ((m) => console.error(m));
  const answer = (message: unknown): void => child.send?.(message, () => {});

  child.on("message", async (message) => {
    if (messageType(message) !== CREDENTIAL_REQUEST) return;
    const raw = message as { budgetMs?: unknown };
    if (typeof raw.budgetMs !== "number") return;
    const budgetMs = raw.budgetMs;

    const pat = opts.readPatToken?.() ?? null;
    if (isSet(pat)) {
      answer({ type: CREDENTIAL_ANSWER, token: pat });
      return;
    }

    if (!mint) {
      answer({ type: CREDENTIAL_ANSWER, token: null });
      return;
    }

    let minted: MintedToken;
    try {
      minted = await mint(budgetMs + CACHE_MARGIN_MS);
    } catch {
      errorLog(`[phoebe:${pipelineId}] Credential refresh failed`);
      answer({ type: CREDENTIAL_BLOCKED });
      return;
    }

    if (budgetMs > TOKEN_LIFETIME_MS && !warnedOverBudget.has(pipelineId)) {
      warnedOverBudget.add(pipelineId);
      const remainingMs = minted.expiresAt - now();
      warnLog(
        `[phoebe:${pipelineId}] Run budget ${Math.round(budgetMs / 60_000)}min exceeds the ` +
          `60min installation token ceiling — handing over the freshest token available ` +
          `(expires in ~${Math.round(remainingMs / 60_000)}min). ` +
          `Lower PHOEBE_RUN_TIMEOUT_MS to 48min or less to stay within a single token's lifetime.`,
      );
    }

    answer({ type: CREDENTIAL_ANSWER, token: minted.token });
  });
}
