import type { RemoteScope } from "../src/contracts/remote-protocol.ts";
import { parseScopes } from "./pairing-codes.ts";

/**
 * What `phoebe pair --mcp` leaves in the mint drop: a session to record for a
 * token the root process generated and only it holds.
 */
export type AgentSessionAsk = {
  /** `SHA-256(token)`, hex. */
  tokenHash: string;
  label: string;
  scopes: RemoteScope[];
};

/** What the bootstrapper acknowledges with once the session is on the volume. */
export type AgentSessionReceipt = { sessionId: string; label: string; expiresAt: string };

function recordOf(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Read one drop file's JSON back as an agent session to record, or null. */
export function parseAgentSessionAsk(raw: string): AgentSessionAsk | null {
  const record = recordOf(raw);
  if (record === null) return null;
  const { tokenHash, label } = record;
  if (typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) return null;
  if (typeof label !== "string" || label.trim() === "") return null;
  const scopes = parseScopes(record["scopes"]);
  return scopes === null ? null : { tokenHash, label, scopes };
}

/** Read the bootstrapper's acknowledgement back, or null. */
export function parseAgentSessionReceipt(raw: string): AgentSessionReceipt | null {
  const record = recordOf(raw);
  if (record === null) return null;
  const { sessionId, label, expiresAt } = record;
  if (typeof sessionId !== "string" || typeof label !== "string") return null;
  if (typeof expiresAt !== "string") return null;
  return { sessionId, label, expiresAt };
}
