import { readFileSync } from "node:fs";
import type { MemoryKills } from "./protocol.ts";

const EVENTS_FILE = "/sys/fs/cgroup/memory.events";
const EVENTS_FILE_OF_CGROUP_V1 = "/sys/fs/cgroup/memory/memory.oom_control";

function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * How many processes the kernel has killed here because memory ran out, and the
 * limit. Null when the kernel does not say. `allowed` is what Node says this
 * process may use, which is 0 or more than any machine has when nothing limits it.
 */
export function readMemoryKills(
  files: readonly string[] = [EVENTS_FILE, EVENTS_FILE_OF_CGROUP_V1],
  allowed: number = process.constrainedMemory(),
): MemoryKills | null {
  for (const file of files) {
    const count = /^oom_kill (\d+)$/m.exec(textOf(file))?.[1];
    if (count === undefined) continue;
    const isLimited = allowed > 0 && Number.isSafeInteger(allowed);
    return { kills: Number(count), limitBytes: isLimited ? allowed : null };
  }
  return null;
}
