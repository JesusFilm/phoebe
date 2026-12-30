import { join } from "node:path";
import { OutsideUnitError } from "../execution-backend.ts";
import type { McpInjection, McpStage } from "./cli-runner.ts";
import { linkCursorHome } from "./run-links.ts";
import { PI_SESSION_DIR_ENV } from "./session-store.ts";
import type { McpServer } from "./types.ts";

/** How long a CLI waits for the MCP server to start, in seconds. */
export const MCP_STARTUP_TIMEOUT_SEC = 30;

/** How long a CLI waits on one MCP tool call, in seconds. */
export const MCP_TOOL_TIMEOUT_SEC = 60;

/** The token an HTTP server's `bearerTokenEnvVar` names, or null when it names none. */
export function bearerToken(
  server: McpServer & { transport: "http" },
  stage: Pick<McpStage, "env">,
): string | null {
  if (server.bearerTokenEnvVar === undefined) return null;
  const token = stage.env[server.bearerTokenEnvVar];
  if (token === undefined || token === "") {
    throw new Error(
      `MCP server "${server.name}" names ${server.bearerTokenEnvVar} for its token, but the run's env does not set it.`,
    );
  }
  return token;
}

function jsonConfigEntry(
  server: McpServer,
  stage: McpStage,
  httpType: "http" | undefined,
): Record<string, unknown> {
  if (server.transport === "stdio") {
    return {
      ...(httpType !== undefined ? { type: "stdio" } : {}),
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? {},
    };
  }
  const token = bearerToken(server, stage);
  return {
    ...(httpType !== undefined ? { type: httpType } : {}),
    url: server.url,
    ...(token !== null ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  };
}

async function writeJson(stage: McpStage, path: string, value: unknown): Promise<void> {
  await stage.execution.files.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Claude Code: a config file passed with `--mcp-config`, and
 * `--strict-mcp-config` so no `.mcp.json` or user server loads beside it. The
 * token is written into the file rather than left as `${VAR}`: Claude expands
 * credential-named variables to empty in a remote server's headers.
 */
export async function injectClaudeMcp(
  servers: readonly McpServer[],
  stage: McpStage,
): Promise<McpInjection> {
  const file = join(stage.dir, "mcp.json");
  await writeJson(stage, file, {
    mcpServers: Object.fromEntries(
      servers.map((server) => [server.name, jsonConfigEntry(server, stage, "http")]),
    ),
  });
  return {
    args: ["--strict-mcp-config", "--mcp-config", file],
    env: {
      MCP_TIMEOUT: String(MCP_STARTUP_TIMEOUT_SEC * 1000),
      MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_SEC * 1000),
    },
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlInlineTable(record: Readonly<Record<string, string>>): string {
  return `{${Object.entries(record)
    .map(([key, value]) => `${tomlString(key)}=${tomlString(value)}`)
    .join(",")}}`;
}

/**
 * Codex: `-c mcp_servers.<name>.*` overrides with `required = true`, so a
 * server that fails to start ends the run, and `--ignore-user-config` so no
 * server from `$CODEX_HOME/config.toml` loads. `--trust` is never passed,
 * which keeps a repository's own `.codex/` unloaded.
 */
export function injectCodexMcp(servers: readonly McpServer[]): McpInjection {
  const args: string[] = ["--ignore-user-config"];
  const set = (name: string, key: string, toml: string): void => {
    args.push("-c", `mcp_servers.${name}.${key}=${toml}`);
  };
  for (const server of servers) {
    if (server.transport === "http") {
      set(server.name, "url", tomlString(server.url));
      if (server.bearerTokenEnvVar !== undefined) {
        set(server.name, "bearer_token_env_var", tomlString(server.bearerTokenEnvVar));
      }
    } else {
      set(server.name, "command", tomlString(server.command));
      set(server.name, "args", JSON.stringify(server.args ?? []));
      if (server.env !== undefined) set(server.name, "env", tomlInlineTable(server.env));
    }
    set(server.name, "required", "true");
    set(server.name, "startup_timeout_sec", String(MCP_STARTUP_TIMEOUT_SEC));
    set(server.name, "tool_timeout_sec", String(MCP_TOOL_TIMEOUT_SEC));
  }
  return { args };
}

async function hasOwnCursorServers(stage: McpStage): Promise<boolean> {
  await stage.execution.openFolder({ dir: stage.cwd });
  try {
    const entries = await stage.execution.files.list(join(stage.cwd, ".cursor"));
    return entries.some(({ name }) => name === "mcp.json");
  } catch (error) {
    if (error instanceof OutsideUnitError) return true;
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return false;
    throw error;
  }
}

/**
 * Cursor: it has no per-run MCP flag and reads `~/.cursor/mcp.json`, so the
 * run gets a temp `HOME`. Everything in the real `HOME` is linked into it
 * except `.cursor/mcp.json`, which is written fresh, so git config, caches
 * and Cursor's own settings still resolve. A repository's own
 * `.cursor/mcp.json` is not shut out; the run is warned about it.
 */
export async function injectCursorMcp(
  servers: readonly McpServer[],
  stage: McpStage,
): Promise<McpInjection> {
  const { start } = stage.execution;
  const realHome = stage.env["HOME"];
  if (realHome !== undefined && realHome !== "") {
    await linkCursorHome({ start, cwd: stage.dir, env: stage.env }, realHome, stage.dir);
  }
  await writeJson(stage, join(stage.dir, ".cursor", "mcp.json"), {
    mcpServers: Object.fromEntries(
      servers.map((server) => [server.name, jsonConfigEntry(server, stage, undefined)]),
    ),
  });
  const warnings = (await hasOwnCursorServers(stage))
    ? [
        "This repository has its own .cursor/mcp.json. Cursor has no flag to ignore it, so its servers may load beside Phoebe's.",
      ]
    : [];
  return { args: [], env: { HOME: stage.dir }, warnings };
}

function piConfigEntry(server: McpServer, stage: McpStage): Record<string, unknown> {
  if (server.transport === "stdio") {
    return {
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? {},
      exposure: "direct",
    };
  }
  return {
    url: server.url,
    ...(bearerToken(server, stage) !== null
      ? { headers: { Authorization: `Bearer \${${server.bearerTokenEnvVar}}` } }
      : {}),
    exposure: "direct",
  };
}

/**
 * Pi: a config folder of the run's own, named by `PI_CODING_AGENT_DIR`, whose
 * `mcp.json` is the only file in it when Pi starts. Pi fills the token in from
 * its environment, so the file holds the variable's name. `direct` declares
 * each tool to the model; Pi's default would leave them to its script runner.
 *
 * Sessions the engine does not keep go in the same folder. Pi reads a
 * repository's `sessionDir` setting even when it is told not to trust the
 * repository, and the variable outranks that setting.
 */
export async function injectPiMcp(
  servers: readonly McpServer[],
  stage: McpStage,
): Promise<McpInjection> {
  await writeJson(stage, join(stage.dir, "mcp.json"), {
    mcpServers: Object.fromEntries(
      servers.map((server) => [server.name, piConfigEntry(server, stage)]),
    ),
  });
  return {
    args: [],
    env: {
      PI_CODING_AGENT_DIR: stage.dir,
      [PI_SESSION_DIR_ENV]: stage.env[PI_SESSION_DIR_ENV] ?? join(stage.dir, "sessions"),
    },
  };
}
