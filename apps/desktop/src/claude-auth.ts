import type { ClaudeAuthFacts, ClaudeAuthState } from "phoebe-agent/contracts";

const CLAUDE_TAG =
  /^\[[^\]]+:([^\]:/]+\/[^\]:/]+):[^\]:]+\](?:\[[^\] ]+ [^\]]+\])?\[claude(?::stderr)?\]/;
const OLD_CLAUDE_TAG = /^\[([^\]:]+\/[^\]:]+)(?::[^\]:]+)?:claude(?::stderr)?\]/;

function claudeLine(line: string): { slug: string; said: string } | null {
  const tag = CLAUDE_TAG.exec(line);
  if (tag !== null) return { slug: tag[1]!, said: line.slice(tag[0].length).trim() };
  const old = OLD_CLAUDE_TAG.exec(line);
  if (old === null) return null;
  const said = line
    .slice(old[0].length)
    .replace(/^\[[^\]]*\]\s*/, "")
    .trim();
  return { slug: old[1]!, said };
}

const REFUSALS: { state: ClaudeAuthState; pattern: RegExp }[] = [
  {
    state: "subscription-lapsed",
    pattern: /subscription.*(expired|lapsed|inactive|ended)|no active subscription/i,
  },
  {
    state: "token-expired",
    pattern: /token (has )?expired|expired.*token|OAuth token.*(invalid|expired)/i,
  },
  {
    state: "invalid-key",
    pattern: /invalid api key|authentication_error|invalid authentication|401 unauthorized/i,
  },
  {
    state: "not-logged-in",
    pattern: /not logged in|please run \/login|run \/login|authentication required|sign in again/i,
  },
];

/**
 * What the log tail says about Claude Code on each tenant that ran it: the
 * last refusal, unless a later line of Claude's own output shows it running.
 */
export function readClaudeAuth(lines: readonly string[]): ClaudeAuthFacts[] {
  const byTenant = new Map<string, { state: ClaudeAuthState; text: string; recovered: boolean }>();
  for (const raw of lines) {
    const claude = claudeLine(raw.replace(/^\S+Z\s/, ""));
    if (claude === null) continue;
    const { slug, said } = claude;
    const refusal = REFUSALS.find(({ pattern }) => pattern.test(said));
    if (refusal !== undefined) {
      byTenant.set(slug, { state: refusal.state, text: said, recovered: false });
    } else {
      const held = byTenant.get(slug);
      if (held !== undefined && said !== "") held.recovered = true;
    }
  }
  return [...byTenant]
    .filter(([, held]) => !held.recovered)
    .map(([slug, held]) => ({ slug, state: held.state, text: held.text }));
}

/**
 * The command that opens a terminal with `claude setup-token` running in it,
 * on this machine. The flow is the CLI's own: a browser sign-in and a token
 * printed at the end, which the operator pastes back. Null where no terminal
 * is known to open.
 */
export function claudeLoginCommand(
  platform: string,
): { file: string; args: readonly string[] } | null {
  switch (platform) {
    case "win32":
      return {
        file: "cmd.exe",
        args: ["/c", "start", '"Sign in to Claude"', "cmd.exe", "/k", "claude setup-token"],
      };
    case "darwin":
      return {
        file: "osascript",
        args: [
          "-e",
          'tell application "Terminal" to do script "claude setup-token"',
          "-e",
          'tell application "Terminal" to activate',
        ],
      };
    case "linux":
      return {
        file: "x-terminal-emulator",
        args: ["-e", "sh", "-c", "claude setup-token; exec sh"],
      };
    default:
      return null;
  }
}

/** Whether a pasted value looks like the token `claude setup-token` prints. */
export function looksLikeClaudeToken(value: string): boolean {
  return /^sk-ant-oat\d\d-[A-Za-z0-9_-]{20,}$/.test(value.trim());
}
