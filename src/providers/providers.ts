import { acpProvider } from "./acp-driver.ts";
import type { AgentEvent, Provider } from "./types.ts";
import type { ProviderName } from "../config-schema.ts";
import { cliProvider, type CliCommandRequest, type CliDriver } from "./cli-runner.ts";
import { claudeCredentialProxy, codexCredentialProxy } from "./credential-proxy.ts";
import { injectClaudeMcp, injectCodexMcp, injectCursorMcp, injectPiMcp } from "./mcp-injection.ts";
import {
  GROK_MCP_CALLER,
  meterAcpUsage,
  meterClaudeUsage,
  meterCodexUsage,
  meterCursorUsage,
  meterGrokUsage,
  meterPiUsage,
  nothingRepeated,
} from "./usage.ts";
import { OPENCODE_ENV, readOpencodeSessionUsage } from "./opencode-export.ts";
import {
  claudeSessionStore,
  codexSessionStore,
  grokSessionStore,
  opencodeSessionStore,
  piSessionStore,
} from "./session-store.ts";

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

const piTextOf = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  return (content as Array<{ type?: unknown; text?: unknown } | null>)
    .map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("");
};

const PI_TOOL_ARG_FIELDS = ["command", "path", "pattern"] as const;

const piToolArg = (args: unknown): string => {
  if (typeof args !== "object" || args === null) return "";
  const values = args as Record<string, unknown>;
  for (const field of PI_TOOL_ARG_FIELDS) {
    const value = values[field];
    if (typeof value === "string") return value;
  }
  return "";
};

const parsePiStreamLine = (line: string): AgentEvent[] => {
  if (!line.startsWith("{")) return [];
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (obj["type"] === "session" && typeof obj["id"] === "string") {
    return [{ type: "session", sessionId: obj["id"] }];
  }
  if (obj["type"] === "tool_execution_start" && typeof obj["toolName"] === "string") {
    return [{ type: "tool_call", name: obj["toolName"], args: piToolArg(obj["args"]) }];
  }
  const message = obj["message"] as
    | { role?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown }
    | null
    | undefined;
  if (obj["type"] !== "message_end" || message?.role !== "assistant") return [];
  const text = piTextOf(message.content);
  const events: AgentEvent[] = text === "" ? [] : [{ type: "text", text }];
  events.push({ type: "result", result: text });
  if (message.stopReason === "error") {
    const reason = message.errorMessage;
    events.push({
      type: "failed",
      message:
        typeof reason === "string" && reason !== ""
          ? reason
          : "Pi's last message ended in an error it did not describe.",
    });
  }
  return events;
};

const ARGV_PROMPT_MAX_BYTES = 120 * 1024;

function assertPromptFitsArgv(cli: string, prompt: string): void {
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes <= ARGV_PROMPT_MAX_BYTES) return;
  throw new Error(
    `${cli} prompt is ${bytes} bytes (max ${ARGV_PROMPT_MAX_BYTES}). Phoebe passes the ${cli} CLI its prompt as an argv argument; shorten the prompt or use another provider.`,
  );
}

const cursorDriver: CliDriver = {
  buildCommand({ prompt, model }) {
    assertPromptFitsArgv("Cursor", prompt);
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

const piPromptNotReadAsAFile = (prompt: string): string =>
  prompt.startsWith("@") ? `\n${prompt}` : prompt;

const piArgv = (
  { prompt, model, effort }: CliCommandRequest,
  session: readonly string[],
): string[] => {
  assertPromptFitsArgv("Pi", prompt);
  return [
    "pi",
    "-p",
    "--mode",
    "json",
    "--no-approve",
    "--model",
    model,
    ...(effort === undefined ? [] : ["--thinking", effort]),
    ...session,
    "--",
    piPromptNotReadAsAFile(prompt),
  ];
};

const piDriver: CliDriver = {
  buildCommand: (request) => ({ argv: piArgv(request, []) }),
  buildResumeCommand: (request) => ({ argv: piArgv(request, ["--session", request.sessionId]) }),
  parseStreamLine: parsePiStreamLine,
  injectMcp: injectPiMcp,
  alwaysStaged: true,
};

/**
 * The CLI invocation and stream parsing behind each provider driven by a CLI.
 * A provider on another transport has no entry.
 */
export const CLI_DRIVERS = {
  cursor: cursorDriver,
  claude: claudeDriver,
  codex: codexDriver,
  pi: piDriver,
} satisfies Partial<Record<ProviderName, CliDriver>>;

const GROK_RULES =
  "Before you do anything else, read AGENTS.md at the root of the repository if it exists, and follow it.";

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
  pi: cliProvider({
    name: "pi",
    capabilities: {
      mcpInjection: "temp-home",
      sessionResume: true,
      credentialProxy: false,
      effortFlag: true,
    },
    driver: piDriver,
    meterUsage: meterPiUsage,
    persistSessions: piSessionStore,
    repeatedOnResume: nothingRepeated,
  }),
  opencode: acpProvider({
    name: "opencode",
    args: ["acp"],
    env: OPENCODE_ENV,
    capabilities: {
      mcpInjection: "acp",
      sessionResume: true,
      credentialProxy: false,
      effortFlag: true,
    },
    meterUsage: meterAcpUsage,
    persistSessions: opencodeSessionStore,
    readSessionUsage: readOpencodeSessionUsage,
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
  grok: acpProvider({
    name: "grok",
    args: ["agent", "--always-approve", "--no-leader", "stdio"],
    env: { GROK_DISABLE_AUTOUPDATER: "1" },
    sessionMeta: { rules: GROK_RULES },
    mcpCaller: GROK_MCP_CALLER,
    capabilities: {
      mcpInjection: "acp",
      sessionResume: true,
      credentialProxy: false,
      effortFlag: true,
    },
    meterUsage: meterGrokUsage,
    persistSessions: grokSessionStore,
    repeatedOnResume: nothingRepeated,
  }),
};
