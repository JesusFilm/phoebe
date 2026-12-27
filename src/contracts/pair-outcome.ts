import type { RemoteScope, SessionRow } from "./remote-protocol.ts";

/**
 * A minted pairing code and the link built on it. The code is here and in no
 * other place a run writes: the shell printer puts it on stdout, the install
 * tab's "pair this companion" spends it without showing it, and every streamed
 * line says "code minted".
 */
export type PairOutcome = {
  /** `https://<node>.ts.net[:port]/pair#code=XXXX-XXXX-XXXX`. */
  url: string;
  /** `XXXX-XXXX-XXXX`, for typing into a companion. */
  code: string;
  /** ISO; five minutes from the mint. */
  expiresAt: string;
  scopes: RemoteScope[];
  deploymentId: string;
};

/** An MCP server entry in the JSON shape agent clients read their servers from. */
export type McpServerEntry = {
  mcpServers: Record<string, { type: "http"; url: string; headers: { Authorization: string } }>;
};

/**
 * The session `phoebe pair --mcp` made for an agent client. The token is here
 * and nowhere else: the deployment keeps its hash.
 */
export type AgentSessionOutcome = {
  /** The deployment's MCP endpoint, `https://<node>.ts.net[:port]/mcp`. */
  url: string;
  token: string;
  sessionId: string;
  label: string;
  scopes: RemoteScope[];
  /** ISO; 30 days from now. */
  expiresAt: string;
  deploymentId: string;
  /** The entry to paste into the client's MCP configuration, token included. */
  serverEntry: McpServerEntry;
};

/** What `phoebe sessions` answers: the rows after the action, and how many went. */
export type SessionsOutcome = {
  sessions: SessionRow[];
  /** How many rows a revoke removed; zero for a list. */
  revoked: number;
  /** When the rows were read, so a renderer can say which are expired. */
  at: string;
};
