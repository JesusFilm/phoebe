import { readFileSync } from "node:fs";
import { release } from "node:os";
import type { HostPlatform } from "../src/contracts/deployment.ts";

/** What the reading looks at, injectable for tests. */
export type HostProbe = {
  /** `process.platform` */
  platform: string;
  /** `os.release()` and `/proc/version`, joined: the kernel's own words about itself. */
  kernel: string;
};

/** Read the host off one probe. Pure. */
export function hostPlatformOf(probe: HostProbe): HostPlatform {
  if (probe.platform === "darwin") return "macos";
  if (probe.platform === "win32") return "windows";
  const kernel = probe.kernel.toLowerCase();
  if (kernel.includes("microsoft")) return "wsl";
  if (kernel.includes("linuxkit")) return "macos";
  return "linux";
}

/** Read the host off this process. Never throws: a missing `/proc/version` is a plain Linux. */
export function readHostPlatform(): HostPlatform {
  let version = "";
  try {
    version = readFileSync("/proc/version", "utf8");
  } catch {
    version = "";
  }
  return hostPlatformOf({ platform: process.platform, kernel: `${release()} ${version}` });
}
