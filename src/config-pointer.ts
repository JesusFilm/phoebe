import { governingConfigFor } from "../bootstrap/tenants.ts";
import { loadUserConfig } from "./load-config.ts";

/** How a config is loaded; `loadUserConfig` outside a test. */
export type PointerLoad = (configPath: string) => Promise<unknown>;

/**
 * The config a verb handed `configPath` should read and write: the governing
 * config when `configPath` is a pointer, and `configPath` itself otherwise.
 *
 * A file that will not load, or whose `configDir` is malformed, answers itself.
 * Each verb already reports those faults against the path it was given, in its
 * own words, and a second report from here would be the worse one.
 */
export async function followConfigPointer(
  configPath: string,
  load: PointerLoad = loadUserConfig,
  exists?: (path: string) => boolean,
): Promise<string> {
  try {
    const root = (await load(configPath)) as Record<string, unknown>;
    return governingConfigFor(configPath, root, exists);
  } catch {
    return configPath;
  }
}
