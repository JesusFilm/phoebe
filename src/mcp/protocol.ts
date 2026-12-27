import type { UnitToolInputSchema } from "./unit-tool.ts";

/** The name Phoebe's MCP servers give themselves, and so an agent run's tool namespace (`mcp__phoebe__…`). */
export const MCP_SERVER_NAME = "phoebe";

/** The protocol revisions Phoebe's MCP servers speak, newest first. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

/** One tool as `tools/list` shows it. */
export type McpToolListing = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: UnitToolInputSchema;
};

/** What a `tools/call` answers with. */
export type ToolResult = { content: [{ type: "text"; text: string }]; isError?: true };

/** The tools one caller is served, and how a call to one is carried out. */
export type McpToolSurface = {
  readonly tools: readonly McpToolListing[];
  /** Carry out a call, or null for a name that is no tool. */
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult | null>;
};

/** An HTTP status and the JSON to send with it, or no body. */
export type McpHttpAnswer = { status: number; body?: unknown };

type JsonRpcId = string | number | null;
type JsonRpcRequest = { jsonrpc?: unknown; id?: JsonRpcId; method?: unknown; params?: unknown };
type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };

/** A tool result holding one piece of text. */
export function textResult(text: string, isError = false): ToolResult {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

async function answerMessage(
  surface: McpToolSurface,
  message: unknown,
): Promise<JsonRpcResponse | null> {
  if (typeof message !== "object" || message === null) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  }
  const request = message as JsonRpcRequest;
  if (request.id === undefined) return null;
  const { id } = request;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request" } };
  }
  switch (request.method) {
    case "initialize": {
      const requested = (request.params as { protocolVersion?: unknown } | undefined)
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
          tools: surface.tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        },
      };
    case "tools/call": {
      const params = (request.params ?? {}) as { name?: unknown; arguments?: unknown };
      const result =
        typeof params.name === "string"
          ? await surface.callTool(params.name, (params.arguments ?? {}) as Record<string, unknown>)
          : null;
      if (result === null) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${String(params.name)}` },
        };
      }
      return { jsonrpc: "2.0", id, result };
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${request.method}` },
      };
  }
}

/**
 * Answer the body of one Streamable HTTP POST: a JSON-RPC message or a batch.
 * The answer is plain JSON. No SSE stream is opened, which the transport
 * allows.
 */
export async function answerMcpPost(surface: McpToolSurface, text: string): Promise<McpHttpAnswer> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      status: 400,
      body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    };
  }
  const batch = Array.isArray(parsed);
  const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const responses = (
    await Promise.all(messages.map((message) => answerMessage(surface, message)))
  ).filter((response): response is JsonRpcResponse => response !== null);
  if (responses.length === 0) return { status: 202 };
  return { status: 200, body: batch ? responses : responses[0] };
}
