import { existsSync } from "node:fs";
import path from "node:path";
import { COMPOSE_REL_PATH } from "../../../src/deployment-compose.ts";

/** The subfolder a repo keeps its standalone deployment in. */
export const NESTED_DEPLOYMENT_DIR = ".phoebe";

export type DeploymentDir = {
  /** The directory the deployment's files are read from. */
  dir: string;
  /** `.phoebe` when the deployment is nested there, null when it is the root. */
  nested: string | null;
};

/** The deployment root for an install at `installDir`. */
export function deploymentDirOf(
  installDir: string,
  exists: (file: string) => boolean = existsSync,
): DeploymentDir {
  if (exists(path.join(installDir, COMPOSE_REL_PATH))) return { dir: installDir, nested: null };
  const nested = path.join(installDir, NESTED_DEPLOYMENT_DIR);
  if (exists(path.join(nested, COMPOSE_REL_PATH))) {
    return { dir: nested, nested: NESTED_DEPLOYMENT_DIR };
  }
  return { dir: installDir, nested: null };
}
