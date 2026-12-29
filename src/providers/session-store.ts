import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { loginFilePath } from "./login-files.ts";

/**
 * Point a provider CLI's session state at `dir`, a fixed path on the data
 * volume, so a paused unit's session survives a container recreate. `env` is
 * the environment the run already has; the store returns what to add to it.
 */
export type SessionStore = (
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
) => Record<string, string>;

/** The project name Claude Code files one session dir's transcripts under, whatever the run's cwd. */
export function claudeSessionProject(dir: string): string {
  return `phoebe-${createHash("sha256").update(dir).digest("hex").slice(0, 16)}`;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

function linkTarget(link: string): string | null {
  try {
    return lstatSync(link).isSymbolicLink() ? readlinkSync(link) : link;
  } catch {
    return null;
  }
}

function pointLinkAt(link: string, target: string): void {
  const current = linkTarget(link);
  if (current === target) return;
  if (current === link) {
    throw new Error(`Cannot keep the agent's sessions on the data volume: ${link} is not a link.`);
  }
  if (current !== null) unlinkSync(link);
  mkdirSync(dirname(link), { recursive: true });
  try {
    symlinkSync(target, link);
  } catch (error) {
    if (linkTarget(link) !== target) throw error;
  }
}

/**
 * Claude Code keeps its own config dir, so the login it refreshes and the
 * tenant's settings stay where every other run reads them. Only this session
 * dir's transcript folder is linked onto the data volume.
 */
export const claudeSessionStore: SessionStore = (dir, env) => {
  const project = claudeSessionProject(dir);
  const transcripts = join(dir, "projects", project);
  mkdirSync(transcripts, { recursive: true, mode: 0o700 });
  const home = nonEmpty(env["HOME"]);
  const configDir =
    nonEmpty(env["CLAUDE_CONFIG_DIR"]) ?? (home !== undefined ? join(home, ".claude") : undefined);
  const named: Record<string, string> = { CLAUDE_CODE_PROJECT_DIR_NAME: project };
  if (configDir === undefined) return { ...named, CLAUDE_CONFIG_DIR: dir };
  pointLinkAt(join(configDir, "projects", project), transcripts);
  return named;
};

export const codexSessionStore: SessionStore = (dir, env) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const home = nonEmpty(env["HOME"]);
  if (home !== undefined) {
    const source = join(home, ".codex", "auth.json");
    const login = join(dir, "auth.json");
    if (existsSync(source) && linkTarget(login) === null) {
      try {
        symlinkSync(source, login);
      } catch {}
    }
  }
  return { CODEX_HOME: dir };
};

/** The variable Pi reads its session folder from. */
export const PI_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

export const piSessionStore: SessionStore = (dir) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { [PI_SESSION_DIR_ENV]: dir };
};

/**
 * OpenCode keeps every session in one SQLite file in its data folder. The
 * folder is found through `XDG_DATA_HOME`, which would also move the data of
 * every tool the agent runs, the package manager's store included, so only the
 * file is named: `OPENCODE_DB` is read by OpenCode alone.
 */
export const opencodeSessionStore: SessionStore = (dir) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { OPENCODE_DB: join(dir, "opencode.db") };
};

/**
 * Grok keeps its sessions under `GROK_HOME`, which is also where it looks for
 * its login file. Every refresh replaces the refresh token, so all runs have to
 * read and write the one file under `HOME`: `GROK_AUTH_PATH` names it, and it is
 * neither copied nor linked.
 */
export const grokSessionStore: SessionStore = (dir, env) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const loginFile = loginFilePath("grok", env["HOME"]);
  return { GROK_HOME: dir, ...(loginFile === null ? {} : { GROK_AUTH_PATH: loginFile }) };
};
