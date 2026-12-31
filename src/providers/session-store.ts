import { createHash } from "node:crypto";
import { join } from "node:path";
import type { OpenExecution } from "../execution-backend.ts";
import { loginFilePath } from "./login-files.ts";
import { linkFolder, linkMissingFile } from "./run-links.ts";

/**
 * Point a provider CLI's session state at `dir`, a fixed path on the data
 * volume, so a paused unit's session survives a container recreate. `env` is
 * the environment the run already has; the store returns what to add to it. The
 * folder is opened through `execution`, and so are the processes that link the
 * CLI's own folders to it, since those links lead outside the unit's folders.
 * `name` tells one pipeline's or unit's sessions from another's where a CLI files
 * them by name. It is `dir` unless `dir` is not the same on every run.
 */
export type SessionStore = (
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  execution: OpenExecution,
  name?: string,
) => Promise<Record<string, string>>;

/** The project name Claude Code files one session store's transcripts under, whatever the run's cwd. */
export function claudeSessionProject(name: string): string {
  return `phoebe-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Claude Code keeps its own config dir, so the login it refreshes and the
 * tenant's settings stay where every other run reads them. Only this session
 * dir's transcript folder is linked onto the data volume.
 */
export const claudeSessionStore: SessionStore = async (dir, env, execution, name = dir) => {
  const project = claudeSessionProject(name);
  await execution.openFolder({ dir });
  const home = nonEmpty(env["HOME"]);
  const configDir =
    nonEmpty(env["CLAUDE_CONFIG_DIR"]) ?? (home !== undefined ? join(home, ".claude") : undefined);
  const named: Record<string, string> = { CLAUDE_CODE_PROJECT_DIR_NAME: project };
  if (configDir === undefined) return { ...named, CLAUDE_CONFIG_DIR: dir };
  try {
    await linkFolder(
      { start: execution.start, cwd: dir, env },
      join(dir, "projects", project),
      join(configDir, "projects", project),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot keep the agent's sessions on the data volume: ${reason}`, {
      cause: error,
    });
  }
  return named;
};

export const codexSessionStore: SessionStore = async (dir, env, execution) => {
  await execution.openFolder({ dir });
  const home = nonEmpty(env["HOME"]);
  if (home !== undefined) {
    await linkMissingFile(
      { start: execution.start, cwd: dir, env },
      join(home, ".codex", "auth.json"),
      join(dir, "auth.json"),
    );
  }
  return { CODEX_HOME: dir };
};

/** The variable Pi reads its session folder from. */
export const PI_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

export const piSessionStore: SessionStore = async (dir, _env, execution) => {
  await execution.openFolder({ dir });
  return { [PI_SESSION_DIR_ENV]: dir };
};

/**
 * OpenCode keeps every session in one SQLite file in its data folder. The
 * folder is found through `XDG_DATA_HOME`, which would also move the data of
 * every tool the agent runs, the package manager's store included, so only the
 * file is named: `OPENCODE_DB` is read by OpenCode alone.
 */
export const opencodeSessionStore: SessionStore = async (dir, _env, execution) => {
  await execution.openFolder({ dir });
  return { OPENCODE_DB: join(dir, "opencode.db") };
};

/**
 * Grok keeps its sessions under `GROK_HOME`, which is also where it looks for
 * its login file. Every refresh replaces the refresh token, so all runs have to
 * read and write the one file under `HOME`: `GROK_AUTH_PATH` names it, and it is
 * neither copied nor linked.
 */
export const grokSessionStore: SessionStore = async (dir, env, execution) => {
  await execution.openFolder({ dir });
  const loginFile = loginFilePath("grok", env["HOME"]);
  return { GROK_HOME: dir, ...(loginFile === null ? {} : { GROK_AUTH_PATH: loginFile }) };
};
