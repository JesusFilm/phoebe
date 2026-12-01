import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The absolute path to a package-shipped resource, searching upward from
 * `moduleDir`. Throws rather than returning null: a missing shipped file is a
 * broken installation, and the paths searched are the useful half of the error.
 */
export function resolvePackageResource(relativePath: string, moduleDir: string): string {
  let dir = moduleDir;
  while (true) {
    const candidate = join(dir, relativePath);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir || basename(parent) === "node_modules") {
      throw new Error(
        `Could not find ${relativePath} within the Phoebe package (searched from ${moduleDir})`,
      );
    }
    dir = parent;
  }
}

/**
 * The directory a module was loaded from, for handing to
 * {@link resolvePackageResource}.
 *
 * Written as `fileURLToPath(import.meta.url)` and never as
 * `new URL(relative, import.meta.url)`: a bundler reads the second form as an
 * asset reference and rewrites it to a `data:` URL, which `fileURLToPath` then
 * refuses. The first form survives bundling as itself.
 */
export function moduleDirOf(moduleUrl: string): string {
  return dirname(fileURLToPath(moduleUrl));
}
