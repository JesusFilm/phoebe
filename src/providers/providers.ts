import { acpProvider } from "./acp-driver.ts";
import type { AgentEvent, Provider } from "./types.ts";
import type { ProviderName } from "../config-schema.ts";
import { cliProvider, type CliCommandRequest, type CliDriver } from "./cli-runner.ts";
import { claudeCredentialProxy, codexCredentialProxy } from "./credential-proxy.ts";
import { injectClaudeMcp, injectCodexMcp, injectCursorMcp } from "./mcp-injection.ts";
import { meterAcpUsage, meterClaudeUsage, meterCodexUsage, meterCursorUsage } from "./usage.ts";
import { claudeSessionStore, codexSessionStore, opencodeSessionStore } from "./session-store.ts";

const TOOL_ARG_FIELDS: Record<string, string> = {
  Bash: "command",
  WebSearch: "query",
  WebFetch: "url",
  Agent: "description",
};

const mcpStatusOf = (obj: Record<string, unknown>): AgentEvent[] => {
  const servers = obj["mcp_servers"];
  if (!Array.isArray(servers)) return [];
  return [
    {
      type: "mcp_status",
      servers: servers
        .filter(
          (server): server is { name: string; status: string } =>
            typeof server === "object" &&
            server !== null &&
            typeof (server as { name?: unknown }).name === "string" &&
            typeof (server as { status?: unknown }).status === "string",
        )
        .map(({ name, status }) => ({ name, status })),
    },
  ];
};

const parseSharedStreamLine = (line: string): AgentEvent[] => {
  if (!line.startsWith("{")) return [];
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (
      obj["type"] === "system" &&
      obj["subtype"] === "init" &&
      typeof obj["session_id"] === "string"
    ) {
      return [{ type: "session", sessionId: obj["session_id"] }];
    }
    const message = obj["message"] as { content?: unknown } | undefined;
    if (obj["type"] === "assistant" && Array.isArray(message?.content)) {
      const events: AgentEvent[] = [];
      const texts: string[] = [];
      for (const block of message.content as Array<{
        type: string;
        text?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>) {
        if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        } else if (
          block.type === "tool_use" &&
          typeof block.name === "string" &&
          block.input !== undefined
        ) {
          const argField = TOOL_ARG_FIELDS[block.name];
          if (argField === undefined) continue;
          const argValue = block.input[argField];
          if (typeof argValue !== "string") continue;
          if (texts.length > 0) {
            events.push({ type: "text", text: texts.join("") });
            texts.length = 0;
          }
          events.push({ type: "tool_call", name: block.name, args: argValue });
        }
      }
      if (texts.length > 0) {
        events.push({ type: "text", text: texts.join("") });
      }
      return events;
    }
    if (obj["type"] === "result" && typeof obj["result"] === "string") {
      return [{ type: "result", result: obj["result"] }];
    }
  } catch {}
  return [];
};

const parseClaudeStreamLine = (line: string): AgentEvent[] => {
  if (!line.startsWith("{")) return parseSharedStreamLine(line);
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (obj["type"] === "system" && obj["subtype"] === "init") {
      return [...parseSharedStreamLine(line), ...mcpStatusOf(obj)];
    }
  } catch {}
  return parseSharedStreamLine(line);
};

const parseCursorStreamLine = (line: string): AgentEvent[] => {
  if (!line.startsWith("{")) return [];
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (obj["type"] !== "tool_call" || obj["subtype"] !== "started") {
    return parseSharedStreamLine(line);
  }
  const toolCall = obj["tool_call"];
  if (!toolCall || typeof toolCall !== "object") return [];
  const tc = toolCall as Record<string, unknown>;

  const readToolCall = tc["readToolCall"] as { args?: { path?: unknown } } | undefined;
  if (readToolCall?.args && typeof readToolCall.args.path === "string") {
    return [{ type: "tool_call", name: "Read", args: readToolCall.args.path }];
  }
  const writeToolCall = tc["writeToolCall"] as { args?: { path?: unknown } } | undefined;
  if (writeToolCall?.args && typeof writeToolCall.args.path === "string") {
    return [{ type: "tool_call", name: "Write", args: writeToolCall.args.path }];
  }
  const fn = tc["function"] as { name?: unknown; arguments?: unknown } | undefined;
  if (fn && typeof fn.name === "string") {
    const rawArgs = typeof fn.arguments === "string" ? fn.arguments : "";
    if (rawArgs) {
      try {
        const parsedArgs = JSON.parse(rawArgs) as Record<string, unknown>;
        if (typeof parsedArgs["command"] === "string") {
          return [{ type: "tool_call", name: "Bash", args: parsedArgs["command"] }];
        }
      } catch {}
      return [{ type: "tool_call", name: fn.name, args: rawArgs }];
    }
    return [{ type: "tool_call", name: fn.name, args: "" }];
  }
  return [];
};

const extractErrorMessage = (obj: Record<string, unknown>): string | undefined => {
  const err = obj["error"];
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null) {
    const e = err as { message?: unknown; data?: { message?: unknown } };
    if (typeof e.message === "string") return e.message;
    if (typeof e.data?.message === "string") return e.data.message;
  }
  if (typeof obj["message"] === "string") return obj["message"];
  return undefined;
};

const parseCodexStreamLine = (line: string): AgentEvent[] => {
  if (!line.startsWith("{")) return [];
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (obj["type"] === "thread.started" && typeof obj["thread_id"] === "string") {
      return [{ type: "session", sessionId: obj["thread_id"] }];
    }
    const item = obj["item"] as { type?: string; text?: unknown; command?: unknown } | undefined;
    if (
      obj["type"] === "item.completed" &&
      item?.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      return [
        { type: "text", text: item.text },
        { type: "result", result: item.text },
      ];
    }
    if (
      obj["type"] === "item.started" &&
      item?.type === "command_execution" &&
      typeof item.command === "string"
    ) {
      return [{ type: "tool_call", name: "Bash", args: item.command }];
    }
    if (obj["type"] === "error") {
      const msg = extractErrorMessage(obj);
      return msg ? [{ type: "result", result: msg }] : [];
    }
  } catch {}
  return [];
};

const CURSOR_PROMPT_MAX_BYTES = 120 * 1024;

const cursorDriver: CliDriver = {
  buildCommand({ prompt, model }) {
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > CURSOR_PROMPT_MAX_BYTES) {
      throw new Error(
        `Cursor prompt is ${bytes} bytes (max ${CURSOR_PROMPT_MAX_BYTES}). The Cursor CLI only accepts the prompt as an argv argument; shorten the prompt or use another provider.`,
      );
    }
    return {
      argv: [
        "agent",
        "--print",
        "--output-format",
        "stream-json",
        "--model",
        model,
        "--force",
        prompt,
      ],
    };
  },
  parseStreamLine: parseCursorStreamLine,
  injectMcp: injectCursorMcp,
};

const claudeArgv = (
  { model, effort, mcpArgs }: CliCommandRequest,
  session: readonly string[],
): string[] => [
  "claude",
  "--print",
  "--verbose",
  "--dangerously-skip-permissions",
  "--output-format",
  "stream-json",
  "--model",
  model,
  ...(effort === undefined ? [] : ["--effort", effort]),
  ...(mcpArgs ?? []),
  ...session,
  "-p",
  "-",
];

const claudeDriver: CliDriver = {
  buildCommand: (request) => ({ argv: claudeArgv(request, []), stdin: request.prompt }),
  buildResumeCommand: (request) => ({
    argv: claudeArgv(request, ["--resume", request.sessionId]),
    stdin: request.prompt,
  }),
  parseStreamLine: parseClaudeStreamLine,
  injectMcp: injectClaudeMcp,
};

const codexArgv = ({ model, proxyArgs = [], mcpArgs }: CliCommandRequest): string[] => [
  "codex",
  "exec",
  ...proxyArgs,
  "--json",
  "--dangerously-bypass-approvals-and-sandbox",
  "-m",
  model,
  ...(mcpArgs ?? []),
];

const codexDriver: CliDriver = {
  buildCommand: (request) => ({ argv: codexArgv(request), stdin: request.prompt }),
  buildResumeCommand: (request) => ({
    argv: [...codexArgv(request), "--cd", request.cwd, "resume", request.sessionId, "-"],
    stdin: request.prompt,
  }),
  parseStreamLine: parseCodexStreamLine,
  injectMcp: (servers) => injectCodexMcp(servers),
};

/**
 * The CLI invocation and stream parsing behind each provider driven by a CLI.
 * A provider on another transport has no entry.
 */
export const CLI_DRIVERS = {
  cursor: cursorDriver,
  claude: claudeDriver,
  codex: codexDriver,
} satisfies Partial<Record<ProviderName, CliDriver>>;

export const PROVIDERS: Record<ProviderName, Provider> = {
  cursor: cliProvider({
    name: "cursor",
    capabilities: {
      mcpInjection: "temp-home",
      sessionResume: false,
      credentialProxy: false,
      effortFlag: false,
    },
    driver: cursorDriver,
    meterUsage: meterCursorUsage,
  }),
  claude: cliProvider({
    name: "claude",
    capabilities: {
      mcpInjection: "strict",
      sessionResume: true,
      credentialProxy: true,
      effortFlag: true,
    },
    driver: claudeDriver,
    meterUsage: meterClaudeUsage,
    credentialProxy: claudeCredentialProxy,
    persistSessions: claudeSessionStore,
  }),
  codex: cliProvider({
    name: "codex",
    capabilities: {
      mcpInjection: "strict",
      sessionResume: true,
      credentialProxy: true,
      effortFlag: false,
    },
    driver: codexDriver,
    meterUsage: meterCodexUsage,
    credentialProxy: codexCredentialProxy,
    persistSessions: codexSessionStore,
  }),
  opencode: acpProvider({
    name: "opencode",
    args: ["acp"],
    env: { OPENCODE_DISABLE_AUTOUPDATE: "1" },
    capabilities: {
      mcpInjection: "acp",
      sessionResume: true,
      credentialProxy: false,
      effortFlag: true,
    },
    meterUsage: meterAcpUsage,
    persistSessions: opencodeSessionStore,
  }),
  antigravity: acpProvider({
    name: "antigravity",
    args: ["acp"],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    authMethod: "gemini-api-key",
    errorPrefix: "⚠ agent executor error:",
    capabilities: {
      mcpInjection: "acp",
      sessionResume: false,
      credentialProxy: false,
      effortFlag: true,
    },
    meterUsage: meterAcpUsage,
  }),
};
