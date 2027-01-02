import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PhoebeConfig } from "../../src/config-schema.ts";

/** The pipeline that declares `kind`. At most one does. */
export function pipelineOf(config: PhoebeConfig, kind: string): string {
  for (const [name, pipeline] of Object.entries(config.pipelines)) {
    if (pipeline.kinds[kind] !== undefined) return name;
  }
  throw new Error(`kinds.${kind}: no pipeline declares the ${kind} kind.`);
}

/** Where `kind` keeps its state: `state/<pipeline>/<kind>.json`. */
export function kindStatePath(stateDir: string, pipeline: string, kind: string): string {
  return join(stateDir, pipeline, `${kind}.json`);
}

/** The state `kind` saved at `path`, or `null` when there is none. Throws on a file it cannot read. */
export function readStateFile<T>(
  path: string,
  kind: string,
  isState: (value: unknown) => value is T,
): T | null {
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isState(parsed)) throw new Error(`it is not a ${kind} state file.`);
  return parsed;
}

/** Write the state, whole or not at all. */
export function writeStateFile(path: string, state: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, path);
}
