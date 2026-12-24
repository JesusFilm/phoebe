import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../dependencies/options.ts";

/** What one scan saw: the `issues` provider, the model `issues` runs on, and the engine's default. */
export type ModelsSeen = { provider: string; issuesModel: string; builtInModel: string };

/** An issue that is written but may not have reached GitHub yet. */
export type IssueFiling = {
  title: string;
  body: string;
  /** Whether a bench ran, so the pair counts as compared once the issue is filed. */
  compared: boolean;
  /** What the unit's record says, short of the issue's number. */
  summary: string;
};

/** A change of the engine's default model whose issue is not filed yet. */
export type DefaultModelChange = {
  /** When the change was seen, ISO. Names the change in its issue. */
  id: string;
  provider: string;
  /** The model `issues` ran on before the change. */
  before: string;
  /** The engine's default before the change. */
  builtInBefore: string;
  /** The engine's new default. */
  after: string;
  /** Saved before the issue is created, so a retry files it without another bench. */
  filing?: IssueFiling;
};

export type DefaultModelState = {
  v: 1;
  seen: ModelsSeen;
  pending: DefaultModelChange | null;
  /** The pairs of models already benched. Their order means nothing. */
  compared: Array<[string, string]>;
};

export function defaultModelStatePath(stateDir: string, pipeline: string): string {
  return join(stateDir, pipeline, "default-model.json");
}

function hasStrings(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && keys.every((key) => typeof value[key] === "string");
}

function isState(value: unknown): value is DefaultModelState {
  if (!isRecord(value) || value["v"] !== 1 || !Array.isArray(value["compared"])) return false;
  const pending = value["pending"];
  return (
    hasStrings(value["seen"], ["provider", "issuesModel", "builtInModel"]) &&
    (pending === null ||
      hasStrings(pending, ["id", "provider", "before", "builtInBefore", "after"])) &&
    value["compared"].every((pair) => Array.isArray(pair) && pair.length === 2)
  );
}

/** The saved state, or `null` before the first scan. Throws on a file it cannot read. */
export function readDefaultModelState(path: string): DefaultModelState | null {
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isState(parsed)) throw new Error("it is not a default-model state file.");
  return parsed;
}

/** Write the state, whole or not at all. */
export function writeDefaultModelState(path: string, state: DefaultModelState): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, path);
}

function wasCompared(state: DefaultModelState, a: string, b: string): boolean {
  return state.compared.some(
    ([left, right]) => (left === a && right === b) || (left === b && right === a),
  );
}

/**
 * Fold one scan into the state. A new built-in default replaces whatever was
 * pending, so only the newest change ever runs. A new `issues` provider drops
 * it, because neither model belongs to the provider a bench would run on.
 */
export function observeModels(
  state: DefaultModelState | null,
  seen: ModelsSeen,
  id: string,
): DefaultModelState {
  if (state === null) return { v: 1, seen, pending: null, compared: [] };
  if (seen.provider !== state.seen.provider) return { ...state, seen, pending: null };
  if (seen.builtInModel === state.seen.builtInModel) return { ...state, seen };
  const before = state.seen.issuesModel;
  const after = seen.builtInModel;
  const nothingToCompare = before === after || wasCompared(state, before, after);
  return {
    ...state,
    seen,
    pending: nothingToCompare
      ? null
      : { id, provider: seen.provider, before, builtInBefore: state.seen.builtInModel, after },
  };
}

/** Take a change out of the state once its issue is filed. */
export function settleChange(
  state: DefaultModelState,
  change: DefaultModelChange,
  compared: boolean,
): DefaultModelState {
  return {
    ...state,
    pending: state.pending?.id === change.id ? null : state.pending,
    compared: compared ? [...state.compared, [change.before, change.after]] : state.compared,
  };
}
