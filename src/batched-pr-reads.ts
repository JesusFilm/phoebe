import type { PrNumber } from "./branded.ts";
import type {
  CycleGitHubClient,
  GitHubClient,
  PrDiscoveryFacts,
  PrMergeInfo,
} from "./github-client.ts";
import { ghFailureText } from "./gh-error.ts";

const MAX_BATCH_READS = 3;

type Discussion = Pick<PrDiscoveryFacts, "commentBodies" | "reviewThreads">;

export type BatchedPrReads = {
  github: CycleGitHubClient;
  /** Ends discovery. Comments and review threads are read live from here on. */
  close(): void;
};

/**
 * One cycle's client with the per-PR reads answered from a single query over
 * every PR `openPrs()` listed. The first `mergeInfo`, `prCommentBodies` or
 * `reviewThreads` for a listed PR sends it.
 *
 * Merge state holds for the cycle, as the cycle client's own memo does, except
 * that an UNKNOWN goes to that client's retry. Comments and threads hold only
 * until the event loop turns: a unit in flight can post its watermark whenever
 * the gather waits, and an answer from before the wait would offer that unit
 * again. A read after a wait sends the query again, up to
 * {@link MAX_BATCH_READS} times, so a kind that waits between PRs costs no more
 * than reading them one by one.
 *
 * A PR the query could not answer whole, and every PR once the query has
 * failed, falls through to the single read.
 */
export function batchPrReads(opts: {
  cycle: CycleGitHubClient;
  github: Pick<GitHubClient, "prDiscoveryFacts">;
  warn: (message: string) => void;
}): BatchedPrReads {
  const { cycle, github, warn } = opts;
  const merges = new Map<PrNumber, PrMergeInfo>();
  let listed: ReadonlySet<PrNumber> = new Set();
  let discussions: Map<PrNumber, Discussion> | null = null;
  let batchReads = 0;
  let open = true;

  function readBatch(): void {
    if (!open || batchReads >= MAX_BATCH_READS) return;
    batchReads += 1;
    let facts: Map<PrNumber, PrDiscoveryFacts>;
    try {
      facts = github.prDiscoveryFacts([...listed]);
    } catch (error) {
      batchReads = MAX_BATCH_READS;
      warn(
        `Could not read the open PRs in one query, so this cycle reads them one by one — ` +
          ghFailureText(error),
      );
      return;
    }
    if (batchReads === 1) {
      for (const [prNumber, { mergeInfo }] of facts) {
        if (mergeInfo.mergeable !== "UNKNOWN") merges.set(prNumber, mergeInfo);
      }
    }
    const readThisTurn = new Map<PrNumber, Discussion>(facts);
    discussions = readThisTurn;
    setImmediate(() => {
      if (discussions === readThisTurn) discussions = null;
    });
  }

  function discussionOf(prNumber: PrNumber): Discussion | undefined {
    if (!listed.has(prNumber)) return undefined;
    if (discussions === null) readBatch();
    return discussions?.get(prNumber);
  }

  const answered: Partial<CycleGitHubClient> = {
    openPrs: () => {
      const prs = cycle.openPrs();
      listed = new Set(prs.map((pr) => pr.number));
      return prs;
    },
    mergeInfo: async (prNumber) => {
      if (listed.has(prNumber) && batchReads === 0) readBatch();
      return merges.get(prNumber) ?? cycle.mergeInfo(prNumber);
    },
    prCommentBodies: (prNumber) => {
      const bodies = discussionOf(prNumber)?.commentBodies;
      return bodies ? [...bodies] : cycle.prCommentBodies(prNumber);
    },
    reviewThreads: (prNumber) => {
      const threads = discussionOf(prNumber)?.reviewThreads;
      return threads ? [...threads] : cycle.reviewThreads(prNumber);
    },
    postPrComment: (prNumber, body) => {
      discussions?.delete(prNumber);
      cycle.postPrComment(prNumber, body);
    },
    postUnitComment: (target, body) => {
      discussions?.delete(target.id as PrNumber);
      cycle.postUnitComment(target, body);
    },
  };

  return {
    github: new Proxy(cycle, {
      get: (target, prop, receiver) =>
        Reflect.get(Object.hasOwn(answered, prop) ? answered : target, prop, receiver),
    }),
    close: () => {
      open = false;
      discussions = null;
    },
  };
}
