import type { CommandEnd } from "../../src/run-to-end.ts";
import type { WorkKindExecution } from "../../src/work-kinds/definition.ts";

const GIT_TIMEOUT_MS = 5 * 60_000;

/** Git in the unit's checkout, through the unit's execution, which holds no GitHub token. */
export type UnitGit = {
  /** Resolves with stdout, and rejects with git's stderr when git fails. */
  run(args: readonly string[]): Promise<string>;
  /** Resolves with stdout, or `null` when git fails. Rejects when git was stopped before it answered. */
  ask(args: readonly string[]): Promise<string | null>;
};

/**
 * Git in the checkout at `dir`. It leaves Git LFS files as pointers, because
 * downloading one can take the token that this git does not have.
 */
export function unitGit(execution: Pick<WorkKindExecution, "run">, dir: string): UnitGit {
  const start = (args: readonly string[]): Promise<CommandEnd> =>
    execution.run({
      file: "git",
      args,
      cwd: dir,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" },
      timeoutMs: GIT_TIMEOUT_MS,
    });
  const failure = (args: readonly string[], { code, stderr }: CommandEnd): Error => {
    const ending = code === null ? "killed" : `exit ${code}`;
    return new Error(`Command failed: git ${args.join(" ")} (${ending})\n${stderr.trim()}`);
  };
  return {
    run: async (args) => {
      const end = await start(args);
      if (end.code !== 0) throw failure(args, end);
      return end.stdout;
    },
    ask: async (args) => {
      const end = await start(args);
      if (end.code === null) throw failure(args, end);
      return end.code === 0 ? end.stdout : null;
    },
  };
}

/** The commit `origin/<branch>` is at in the checkout, or null when it has no such branch. */
export async function originHead(git: UnitGit, branch: string): Promise<string | null> {
  const ref = `refs/remotes/origin/${branch}`;
  return (await git.ask(["rev-parse", "--verify", "--quiet", ref]))?.trim() ?? null;
}
