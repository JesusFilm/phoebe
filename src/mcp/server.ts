import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  capToolText,
  checkToolArguments,
  isUnitToolPause,
  redactToolArguments,
  UNIT_TOOL_WRITE_TIMEOUT_MS,
  UnitToolRefusal,
  type ServedUnitTool,
  type UnitToolContext,
  type UnitToolPause,
} from "./unit-tool.ts";

/** The env var each agent run reads its bearer token from. */
export const MCP_TOKEN_ENV = "PHOEBE_MCP_TOKEN";

/** The server name every CLI sees, and so the tool namespace (`mcp__phoebe__…`). */
export const MCP_SERVER_NAME = "phoebe";

/** The protocol revisions this server speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

const MCP_PATH = "/mcp";
const MAX_REQUEST_BYTES = 1024 * 1024;

/** The parts of {@link UnitToolContext} fixed for a whole run. */
export type UnitToolSessionContext = Omit<UnitToolContext, "signal" | "log">;

/** One agent run's view of the server: its token and the tools bound to it. */
export type McpSession = {
  /** The bearer token the run authenticates with. Dead once `close` is called. */
  readonly token: string;
  readonly url: string;
  /** Whether a tool that `endsRun` or paused has locked the token against further calls. */
  readonly locked: boolean;
  /** Revoke the token and abort any call still in flight. Safe to call twice. */
  close(): void;
};

/** How a session records the pause that the tool named `tool` asked for. */
export type PauseRecorder = (
  pause: UnitToolPause["pause"],
  tool: string,
  ctx: UnitToolContext,
) => Promise<string>;

/** One pipeline's engine-hosted MCP server. */
export type McpHost = {
  /** `http://127.0.0.1:<port>/mcp`. */
  readonly url: string;
  openSession(opts: {
    tools: readonly ServedUnitTool[];
    context: UnitToolSessionContext;
    /** Where the run's tool calls are logged, already carrying the unit's prefix. */
    log: (line: string) => void;
    /**
     * Records the pause a tool's handler returned and gives the text the agent
     * reads back. A throw fails the call and leaves the run going. Without it,
     * no tool in the session can pause.
     */
    pause?: PauseRecorder;
    /** Called once, when a tool that `endsRun` or pauses succeeds and locks the token. */
    onRunEnding?: () => void;
  }): McpSession;
  close(): Promise<void>;
};

type Session = {
  readonly tools: ReadonlyMap<string, ServedUnitTool>;
  readonly context: UnitToolSessionContext;
  readonly log: (line: string) => void;
  readonly abort: AbortController;
  readonly pause: PauseRecorder;
  readonly onRunEnding: () => void;
  locked: boolean;
  endingReserved: boolean;
};

type JsonRpcId = string | number | null;
type JsonRpcRequest = { jsonrpc?: unknown; id?: JsonRpcId; method?: unknown; params?: unknown };
type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };

type ToolResult = { content: [{ type: "text"; text: string }]; isError?: true };

const SECRET_TEXT_RE =
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})/g;

const RUN_STOPPING =
  "This run is stopping to wait for a human answer and takes no more tool calls. End your turn.";

/** `text` with anything shaped like a GitHub or provider token replaced. */
export function redactSecretText(text: string): string {
  return text.replace(SECRET_TEXT_RE, "[redacted]");
}

function textResult(text: string, isError = false): ToolResult {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

function isLoopbackOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const { hostname } = new URL(origin);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const text = JSON.stringify(body);
  res
    .writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    })
    .end(text);
}

function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  runSignal: AbortSignal,
): Promise<T> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([deadline.signal, runSignal]);
  return new Promise<T>((resolve, reject) => {
    const onRunEnd = (): void => {
      clearTimeout(timer);
      reject(new Error("the agent run ended"));
    };
    if (runSignal.aborted) {
      reject(new Error("the agent run ended"));
      return;
    }
    const timer = setTimeout(() => {
      runSignal.removeEventListener("abort", onRunEnd);
      deadline.abort();
      reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    runSignal.addEventListener("abort", onRunEnd, { once: true });
    work(signal)
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        runSignal.removeEventListener("abort", onRunEnd);
      });
  });
}

async function callTool(session: Session, params: unknown): Promise<ToolResult | null> {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const tool = typeof p.name === "string" ? session.tools.get(p.name) : undefined;
  if (tool === undefined) return null;
  const args = (p.arguments ?? {}) as Record<string, unknown>;
  const { log } = session;
  log(`[mcp] ${tool.name} ${redactToolArguments(args)}`);
  if (session.locked || (tool.endsRun === true && session.endingReserved)) {
    log(`[mcp] ${tool.name} refused: the run is stopping`);
    return textResult(RUN_STOPPING, true);
  }
  const problems = checkToolArguments(args, tool.inputSchema);
  if (problems.length > 0) {
    const text = capToolText(`Invalid arguments: ${problems.join("; ")}.`);
    log(`[mcp] ${tool.name} refused: ${text}`);
    return textResult(text, true);
  }
  const startedAt = Date.now();
  let ending = tool.endsRun === true;
  if (ending) session.endingReserved = true;
  try {
    const text = await withDeadline(
      async (signal) => {
        const ctx: UnitToolContext = { ...session.context, signal, log };
        const result = await tool.handler(args, ctx);
        if (!isUnitToolPause(result)) return result;
        signal.throwIfAborted();
        if (session.locked || session.endingReserved) throw new UnitToolRefusal(RUN_STOPPING);
        ending = true;
        session.endingReserved = true;
        return session.pause(result.pause, tool.name, ctx);
      },
      tool.timeoutMs ?? UNIT_TOOL_WRITE_TIMEOUT_MS,
      session.abort.signal,
    );
    const capped = capToolText(String(text), tool.truncate ?? "head");
    log(`[mcp] ${tool.name} ok (${Buffer.byteLength(capped)} bytes, ${Date.now() - startedAt}ms)`);
    if (ending && !session.locked) {
      session.locked = true;
      log(`[mcp] ${tool.name} ended the run: no further tool calls are taken`);
      session.onRunEnding();
    }
    return textResult(capped);
  } catch (error) {
    const message = redactSecretText(error instanceof Error ? error.message : String(error));
    if (ending) session.endingReserved = false;
    const verdict = error instanceof UnitToolRefusal ? "refused" : "failed";
    log(`[mcp] ${tool.name} ${verdict}: ${message}`);
    return textResult(capToolText(`${tool.name} ${verdict}: ${message}`), true);
  }
}

async function handleMessage(
  session: Session,
  message: JsonRpcRequest,
): Promise<JsonRpcResponse | null> {
  const id = message.id ?? null;
  const isNotification = message.id === undefined;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return isNotification
      ? null
      : { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request" } };
  }
  if (isNotification) return null;
  switch (message.method) {
    case "initialize": {
      const requested = (message.params as { protocolVersion?: unknown } | undefined)
        ?.protocolVersion;
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: "1" },
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [...session.tools.values()].map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        },
      };
    case "tools/call": {
      const result = await callTool(session, message.params);
      if (result === null) {
        const name = (message.params as { name?: unknown } | undefined)?.name;
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${String(name)}` },
        };
      }
      return { jsonrpc: "2.0", id, result };
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      };
  }
}

/**
 * Start one pipeline's MCP server: Streamable HTTP over `node:http`, bound to
 * `127.0.0.1` on a port the OS picks. Every request needs a bearer token one
 * live {@link McpSession} holds; anything else is `401`. The server answers
 * with plain JSON and opens no SSE stream, which the transport allows.
 */
export async function startMcpServer(): Promise<McpHost> {
  const sessions = new Map<string, Session>();

  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "").split("?")[0];
      if (path !== MCP_PATH) {
        send(res, 404);
        return;
      }
      if (!isLoopbackOrigin(req.headers.origin)) {
        send(res, 403);
        return;
      }
      const token = bearerOf(req);
      const session = token === null ? undefined : sessions.get(token);
      if (session === undefined) {
        res.setHeader("www-authenticate", 'Bearer realm="phoebe"');
        send(res, 401);
        return;
      }
      if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        send(res, 405);
        return;
      }
      const body = await readBody(req);
      if (body === null) {
        send(res, 413);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        send(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      const batch = Array.isArray(parsed);
      const messages = (batch ? parsed : [parsed]) as JsonRpcRequest[];
      const responses = (
        await Promise.all(messages.map((message) => handleMessage(session, message)))
      ).filter((response): response is JsonRpcResponse => response !== null);
      if (responses.length === 0) send(res, 202);
      else send(res, 200, batch ? responses : responses[0]);
    })().catch(() => {
      if (!res.headersSent) send(res, 500);
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${MCP_PATH}`;

  return {
    url,
    openSession({ tools, context, log, pause, onRunEnding }) {
      const token = randomBytes(32).toString("base64url");
      const session: Session = {
        tools: new Map(tools.map((tool) => [tool.name, tool])),
        context,
        log,
        abort: new AbortController(),
        pause:
          pause ?? (() => Promise.reject(new UnitToolRefusal("this run cannot pause its unit"))),
        onRunEnding: onRunEnding ?? (() => {}),
        locked: false,
        endingReserved: false,
      };
      sessions.set(token, session);
      return {
        token,
        url,
        get locked() {
          return session.locked;
        },
        close() {
          sessions.delete(token);
          session.abort.abort();
        },
      };
    },
    close() {
      for (const session of sessions.values()) session.abort.abort();
      sessions.clear();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
