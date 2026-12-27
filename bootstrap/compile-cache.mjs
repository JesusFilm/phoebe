import { resolve } from "node:path";
import { engineBaseDir } from "./engine-base-dir.mjs";

/**
 * The `node` arguments that run `entry` with Node's compile cache on, so an
 * engine process loads its type-stripped, compiled modules from disk instead of
 * redoing that work on every launch.
 *
 * The cache is switched on by a preload rather than `NODE_COMPILE_CACHE`,
 * because an env var would reach the tenant's own toolchain and fill the engine
 * volume with its modules. The preload also flushes the cache while the process
 * runs: Node otherwise writes it only on a clean exit, and a long-lived engine
 * often ends by a signal.
 *
 * `NODE_DISABLE_COMPILE_CACHE` is read here as well as by Node, because a fleet
 * engine's scrubbed environment does not carry it. Any value counts, even an
 * empty one, because that is how Node reads it.
 *
 * @param {string} entry
 * @param {readonly string[]} args
 * @param {{ baseDir?: string, flushMs?: number, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {string[]}
 */
export function engineNodeArgs(
  entry,
  args,
  { env = process.env, baseDir = engineBaseDir(env), flushMs } = {},
) {
  if (env["NODE_DISABLE_COMPILE_CACHE"] !== undefined) return [entry, ...args];
  const preload = new URL("./compile-cache-preload.mjs", import.meta.url);
  preload.searchParams.set("dir", resolve(baseDir, "compile-cache"));
  if (flushMs !== undefined) preload.searchParams.set("flushMs", String(flushMs));
  return ["--import", preload.href, entry, ...args];
}
