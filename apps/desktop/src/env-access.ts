import type { TenantEnvFacts } from "phoebe-agent/contracts";
import { defaultCommandRunner, type CommandRunner } from "../../../src/deployment-compose.ts";
import { wslLocationOf, wslRunner } from "./wsl.ts";

/** The user every tenant's engine child runs as inside the container. */
export const CONTAINER_UID = 10001;

const PROBE =
  'i=0; for f in "$@"; do ' +
  'if [ -e "$f" ]; then ' +
  "s=$(stat -c '%u %g %a' \"$f\" 2>/dev/null); " +
  `a=$(getfacl -cn "$f" 2>/dev/null | grep "^user:${CONTAINER_UID}:r" | grep -vc "#effective:-"); ` +
  'echo "$i|$s|$a"; ' +
  'else echo "$i|missing"; fi; ' +
  "i=$((i+1)); done";

const GRANT =
  `if setfacl -m u:${CONTAINER_UID}:r "$1" 2>/dev/null; then echo acl; ` +
  'elif chmod o+r "$1"; then echo mode; else echo failed; fi';

/** What one probe line says about one file. */
export function accessOf(line: string): TenantEnvFacts["access"] | null {
  const [, facts, acl] = line.trim().split("|");
  if (facts === undefined) return null;
  if (facts === "missing") return "missing";
  const [uid, gid, mode] = facts.split(" ");
  if (uid === undefined || gid === undefined || mode === undefined) return null;
  const bits = mode.padStart(3, "0").slice(-3);
  const owner = Number(bits[0]);
  const group = Number(bits[1]);
  const other = Number(bits[2]);
  if (Number.isNaN(owner) || Number.isNaN(group) || Number.isNaN(other)) return null;
  const readable =
    (Number(uid) === CONTAINER_UID && (owner & 4) !== 0) ||
    (Number(gid) === CONTAINER_UID && (group & 4) !== 0) ||
    (other & 4) !== 0 ||
    Number(acl ?? "0") > 0;
  return readable ? "readable" : "unreadable";
}

export type EnvAccessDeps = {
  runner?: CommandRunner;
  /** `process.platform`; a test hands in the one it is about. */
  platform?: string;
};

/**
 * Ask about every file at once, in one child. The answer is by path; a file the
 * probe could not speak for is left out, and so is every file on a filesystem
 * with no permissions to ask about.
 */
export async function probeEnvAccess(
  installDir: string,
  files: readonly string[],
  deps: EnvAccessDeps = {},
): Promise<Map<string, TenantEnvFacts["access"]>> {
  const answers = new Map<string, TenantEnvFacts["access"]>();
  const run = shellFor(installDir, deps);
  if (run === null || files.length === 0) return answers;
  try {
    const result = await run(["-c", PROBE, "sh", ...files]);
    for (const line of result.stdout.split("\n")) {
      const index = Number(line.split("|")[0]);
      const file = files[index];
      const access = accessOf(line);
      if (file !== undefined && access !== null && line.trim() !== "") answers.set(file, access);
    }
  } catch {}
  return answers;
}

/** How read access was given, or that it could not be. */
export type GrantOutcome = "acl" | "mode" | "failed";

/** Let the container's user read one file. */
export async function grantEnvAccess(
  installDir: string,
  file: string,
  deps: EnvAccessDeps = {},
): Promise<GrantOutcome> {
  const run = shellFor(installDir, deps);
  if (run === null) return "failed";
  try {
    const said = (await run(["-c", GRANT, "sh", file])).stdout.trim();
    return said === "acl" || said === "mode" ? said : "failed";
  } catch {
    return "failed";
  }
}

function shellFor(
  installDir: string,
  deps: EnvAccessDeps,
): ((args: string[]) => ReturnType<CommandRunner>) | null {
  const runner = deps.runner ?? defaultCommandRunner;
  const wsl = wslLocationOf(installDir);
  if (wsl !== null) {
    const inside = wslRunner(wsl, runner);
    return (args) => inside({ file: "sh", args });
  }
  if ((deps.platform ?? process.platform) === "win32") return null;
  return (args) => runner({ file: "sh", args });
}
