import { DESKTOP_BRIDGE_GLOBAL } from "phoebe-agent/contracts";
import type { DesktopBridge } from "phoebe-agent/contracts";

/** Where the console is running: a plain browser, or the companion. */
export type Surface = "browser" | "companion";

/**
 * The companion's bridge, or null in a browser.
 *
 * `globalThis` is a parameter so a test can hand in a window that has a bridge
 * without one existing.
 */
export function desktopBridge(host: object = globalThis): DesktopBridge | null {
  const bridge = (host as Record<string, unknown>)[DESKTOP_BRIDGE_GLOBAL];
  return isBridge(bridge) ? bridge : null;
}

function isBridge(value: unknown): value is DesktopBridge {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DesktopBridge>;
  return typeof candidate.version === "function" && typeof candidate.installs === "object";
}
