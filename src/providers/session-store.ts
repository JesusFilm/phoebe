import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * Point a provider CLI's session state at `dir`, a fixed path on the data
 * volume, so a paused unit's session survives a container recreate. Returns
 * the env the run takes. A login file the CLI would have read from `home` is
 * linked into `dir`, since moving the CLI's state directory moves where it
 * looks for its login too.
 */
export type SessionStore = (dir: string, home: string | undefined) => Record<string, string>;

/** The project name Claude Code files every transcript under, whatever the run's cwd. */
export const CLAUDE_SESSION_PROJECT = "phoebe";

function linkLogin(home: string | undefined, from: readonly string[], to: string): void {
  if (home === undefined || home === "") return;
  const source = join(home, ...from);
  if (!existsSync(source)) return;
  try {
    lstatSync(to);
    return;
  } catch {}
  try {
    symlinkSync(source, to);
  } catch {}
}

export const claudeSessionStore: SessionStore = (dir, home) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  linkLogin(home, [".claude", ".credentials.json"], join(dir, ".credentials.json"));
  return { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_PROJECT_DIR_NAME: CLAUDE_SESSION_PROJECT };
};

export const codexSessionStore: SessionStore = (dir, home) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  linkLogin(home, [".codex", "auth.json"], join(dir, "auth.json"));
  return { CODEX_HOME: dir };
};
