import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MATERIALIZED_PARTS = ["bootstrap", "src", "kinds", "templates", "prompts"];

/** Version-keyed materialization directory under `baseDir`. */
export function engineDir(baseDir, version) {
  return join(baseDir, `engine-${version}`);
}

/**
 * Ensure a runnable copy of the package exists outside node_modules and return
 * the path to the bootstrapper entry (`<dir>/bootstrap/cli.ts`). Idempotent: a
 * version-keyed marker means repeated invocations (anything that runs the bin
 * over and over) skip the copy after the first. Callers key `baseDir` per
 * install and the package version changes on release, so a stale copy is never
 * reused. A marked copy that lacks a part the package ships (one written before
 * that part joined MATERIALIZED_PARTS) is copied again rather than trusted.
 */
export function ensureEngine({ packageRoot, baseDir, version }) {
  const dir = engineDir(baseDir, version);
  const marker = join(dir, ".materialized");
  const missingPart = MATERIALIZED_PARTS.some(
    (part) => existsSync(join(packageRoot, part)) && !existsSync(join(dir, part)),
  );
  if (!existsSync(marker) || missingPart) {
    mkdirSync(dir, { recursive: true });
    for (const part of MATERIALIZED_PARTS) {
      const from = join(packageRoot, part);
      if (existsSync(from)) {
        cpSync(from, join(dir, part), { recursive: true });
      }
    }
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ type: "module", version }, null, 2)}\n`,
    );
    writeFileSync(marker, `${version}\n`);
  }
  return join(dir, "bootstrap", "cli.ts");
}
