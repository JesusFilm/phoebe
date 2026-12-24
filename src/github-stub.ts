import type { CycleGitHubClient, GitHubClient } from "./github-client.ts";
import type { WorkKindGitHub } from "./work-kinds/definition.ts";

/**
 * The methods a test supplies. Both views are declared in one object: the
 * cycle-scoped client `forCycle()` hands back is backed by these same
 * overrides, so `openPrs`/`mergeInfo` sit beside the rest and no test has to
 * stub `forCycle` itself to reach them.
 */
export type GitHubStubOverrides = Partial<GitHubClient & CycleGitHubClient>;

function viewOf<T extends object>(label: string, declared: GitHubStubOverrides): T {
  const methods = declared as Record<string, unknown>;
  return new Proxy({} as T, {
    get(_target, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      return methods[prop] ?? unstubbed(label, prop);
    },
  });
}

function unstubbed(label: string, method: string): () => never {
  return () => {
    throw new Error(
      `stubGitHub: ${label}.${method}() was called, but this test did not stub it. ` +
        `Either the test's declared surface is incomplete, or the code under test ` +
        `is reaching for GitHub where it should not.`,
    );
  };
}

/** The kind-facing client of `ctx.github`, from the methods a test declares. The rest throw. */
export function stubKindGitHub(overrides: GitHubStubOverrides = {}): WorkKindGitHub {
  return viewOf<WorkKindGitHub>("kind", overrides);
}

/** Build a `GitHubClient` from the methods a test declares. The rest throw. */
export function stubGitHub(overrides: GitHubStubOverrides = {}): GitHubClient {
  const cycle = viewOf<CycleGitHubClient>("cycle", overrides);
  return viewOf<GitHubClient>("github", { forCycle: () => cycle, ...overrides });
}
