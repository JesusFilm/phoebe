import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentProvider } from "../contracts/agent-providers.ts";

const PROVIDER_PATHS: Record<AgentProvider["name"], readonly string[]> = {
  claude: [
    ".claude",
    ".claude.json",
    ".claude.json.backup",
    ".cache/claude",
    ".cache/claude-cli-nodejs",
    ".local/share/claude",
    ".local/state/claude",
  ],
  cursor: [".cursor", ".config/cursor", ".local/share/cursor-agent"],
  codex: [".codex"],
  pi: [".pi"],
  opencode: [
    ".opencode",
    ".config/opencode",
    ".cache/opencode",
    ".local/share/opencode",
    ".local/state/opencode",
  ],
  antigravity: [".gemini", ".antigravity"],
  grok: [".grok"],
};
const SHARED_BY_PROVIDERS = [".agents"];

const TEMPORARY_FOLDERS = ["/tmp", "/var/tmp", "/dev/shm"];

function letOwnerIn(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) return;
  chmodSync(path, 0o700);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) letOwnerIn(join(path, entry.name));
  }
}

function removeAll(path: string): void {
  letOwnerIn(path);
  rmSync(path, { recursive: true, force: true });
}

/** Remove all that is in a folder of this process's user, also what that user closed to itself. */
export function emptyFolder(folder: string): void {
  letOwnerIn(folder);
  for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true });
}

function ownEntries(folder: string, uid: number): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .map((name) => join(folder, name))
    .filter((path) => lstatSync(path, { throwIfNoEntry: false })?.uid === uid);
}

/** Where a unit's temporary files go: a folder of its own, which no other unit can read. */
export function temporaryFolderIn(home: string): string {
  return join(home, "tmp");
}

/**
 * Make the home this process's user has ready for its next unit. What the last
 * one left in providers' folders and in temporary folders goes, since a hook or
 * a login there would reach the next agent. The rest stays, package caches
 * included. Throws when something cannot be removed.
 */
export function readyHome(home: string): void {
  chmodSync(home, 0o700);
  for (const path of [...Object.values(PROVIDER_PATHS).flat(), ...SHARED_BY_PROVIDERS]) {
    removeAll(join(home, path));
  }
  const uid = process.getuid!();
  for (const folder of TEMPORARY_FOLDERS) ownEntries(folder, uid).forEach(removeAll);
  removeAll(temporaryFolderIn(home));
  mkdirSync(temporaryFolderIn(home), { mode: 0o700 });
}
