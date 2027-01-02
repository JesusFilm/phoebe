import { isRecord } from "../dependencies/options.ts";
import { kindStatePath, readStateFile, writeStateFile } from "../dependencies/state-file.ts";
import { later, type Position } from "./merges.ts";
import type { UnitGit } from "./unit-git.ts";

/** What the kind keeps in its pipeline's state directory. */
export type DocUpdatesState = {
  v: 1;
  /** The last commit on the default branch a finished run read. */
  commit: string;
  /** When that run finished, ISO. */
  finishedAt: string;
  /** Files checked only up to an older commit, because an observer pull request held them. */
  behind: Record<string, Position>;
};

export function docUpdatesStatePath(stateDir: string, pipeline: string): string {
  return kindStatePath(stateDir, pipeline, "doc-updates");
}

function isState(value: unknown): value is DocUpdatesState {
  return (
    isRecord(value) &&
    value["v"] === 1 &&
    typeof value["commit"] === "string" &&
    typeof value["finishedAt"] === "string" &&
    isRecord(value["behind"]) &&
    Object.values(value["behind"]).every((at) => at === null || typeof at === "string")
  );
}

/** The saved state, or `null` when there is none. Throws on a file it cannot read. */
export function readDocUpdatesState(path: string): DocUpdatesState | null {
  return readStateFile(path, "doc-updates", isState);
}

/** Write the state, whole or not at all. */
export function writeDocUpdatesState(path: string, state: DocUpdatesState): void {
  writeStateFile(path, state);
}

/**
 * The state after a run that read up to `until`. A held file stays at the
 * commit it was last checked against. A file that was behind catches up, or
 * moves to `until` when the run could not read all it missed.
 */
export async function advance(opts: {
  git: UnitGit;
  position: Position;
  behind: ReadonlyMap<string, Position>;
  until: string;
  covered: ReadonlySet<string>;
  held: ReadonlyMap<string, number>;
}): Promise<Omit<DocUpdatesState, "finishedAt">> {
  const { git, position, until } = opts;
  const commit = await later(git, position, until);
  const behind: Record<string, Position> = {};
  for (const file of opts.covered) {
    const at = opts.behind.get(file);
    if (opts.held.has(file)) {
      if (at !== undefined) behind[file] = at;
      else if (commit !== position) behind[file] = position;
    } else if (at !== undefined) {
      const readTo = await later(git, at, until);
      if (readTo !== commit) behind[file] = readTo;
    }
  }
  return { v: 1, commit, behind };
}
