import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Where engine checkouts live: `PHOEBE_ENGINE_DIR`, else `phoebe-agent` under
 * the OS temp dir. The bin, `phoebe boot`, `phoebe upgrade`, doctor and the
 * companion all read it here, so they share one persistent clone.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function engineBaseDir(env = process.env) {
  return env["PHOEBE_ENGINE_DIR"] ?? join(tmpdir(), "phoebe-agent");
}
