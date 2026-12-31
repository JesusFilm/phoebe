import type { WorkKindExecution } from "../../src/work-kinds/definition.ts";

const GIT_TIMEOUT_MS = 5 * 60_000;

/** Git in one of the unit's checkouts. Resolves with stdout, and rejects with git's stderr. */
export type UnitGit = (args: readonly string[]) => Promise<string>;

/** Git in the checkout at `dir`, through the unit's execution, which holds no GitHub token. */
export function unitGit(execution: Pick<WorkKindExecution, "run">, dir: string): UnitGit {
  return async (args) => {
    const { code, stdout, stderr } = await execution.run({
      file: "git",
      args,
      cwd: dir,
      env: { GIT_TERMINAL_PROMPT: "0" },
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (code === 0) return stdout;
    const ending = code === null ? "killed" : `exit ${code}`;
    throw new Error(`Command failed: git ${args.join(" ")} (${ending})\n${stderr.trim()}`);
  };
}
