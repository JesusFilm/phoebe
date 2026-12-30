import { batchPrReads } from "./batched-pr-reads.ts";
import { asBranchRef } from "./branded.ts";
import type { PhoebeConfig } from "./config-schema.ts";
import {
  resolveFeature,
  type Feature,
  type FeatureGraphReader,
  type IntegrationPr,
  type IssueGraphNode,
} from "./feature-branch.ts";
import { parseBlockedBy, type BlockerPrState, type Issue } from "./orchestrator.ts";
import type { CycleGitHubClient, GitHubClient } from "./github-client.ts";
import type { OriginHub } from "./origin-hub.ts";
import type { ManualRun } from "./manual-run.ts";
import { FREE_TITLES, type TitleConvention } from "./pr-title.ts";
import type {
  CycleServices,
  WorkKindCtx,
  WorkKindGitHub,
  WorkKindOrigin,
} from "./work-kinds/definition.ts";
import type { WorkKindRegistry } from "./work-kinds/registry.ts";
import { registeredKind } from "./work-kinds/walk.ts";

export type Clock = {
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
};

export type CycleRecord = {
  /** The kinds that were gathered, in gather order. */
  kindsGathered: readonly string[];
  /**
   * Each kind's fetch result, keyed by kind — opaque to the engine; only the
   * kind's own `select` (and `report.idle`) read it back.
   */
  gathered: ReadonlyMap<string, unknown>;
};

export type GatheredCycle = {
  record: CycleRecord;
  /**
   * The per-kind cycle context, cached per kind — the same object `fetch` saw,
   * handed to `select` and widened for `run`.
   */
  ctxFor: (kind: string) => WorkKindCtx;
};

export type WorkSource = {
  /**
   * Gather one cycle's work data across the given kinds in order.
   *
   * A single unreadable unit is warned and dropped inside that kind's fetch;
   * the gather continues. A whole kind failing to fetch throws. The
   * engine loop waits out a `GitHubRateLimitError`; for anything else the
   * bootstrapper's restart loop is the recovery path.
   */
  gatherCycle(kinds: readonly string[]): Promise<GatheredCycle>;
};

/**
 * The kind-facing GitHub surface: the cycle-scoped memoizing client, with
 * `currentMergeInfo` read fresh from `github` on every call. Built as a
 * forwarding proxy, never a spread, because the cycle client may itself be a
 * Proxy whose members a spread would not see.
 */
export function withFreshMergeInfo(
  cycle: CycleGitHubClient,
  github: Pick<GitHubClient, "currentMergeInfo">,
): WorkKindGitHub {
  return new Proxy(cycle, {
    get(target, prop, receiver) {
      if (prop === "currentMergeInfo") {
        return (prNumber: Parameters<GitHubClient["currentMergeInfo"]>[0]) =>
          github.currentMergeInfo(prNumber);
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as WorkKindGitHub;
}

export function createWorkSource(opts: {
  github: GitHubClient;
  originHub: OriginHub;
  clock: Clock;
  env: NodeJS.ProcessEnv;
  config: PhoebeConfig;
  registry: WorkKindRegistry;
  tag?: string;
  inFlight?: (kind: string) => ReadonlySet<string>;
  quarantined?: (kind: string) => ReadonlySet<string>;
  paused?: (kind: string) => ReadonlySet<string>;
  takeManualRun?: (kind: string) => ManualRun | null;
  titleConvention?: () => TitleConvention;
  dryRun?: boolean;
}): WorkSource {
  const { github, originHub, clock, env, config, registry } = opts;
  const tag = opts.tag ?? "[phoebe]";
  const inFlight = opts.inFlight ?? (() => new Set<string>());
  const quarantined = opts.quarantined ?? (() => new Set<string>());
  const paused = opts.paused ?? (() => new Set<string>());
  const takeManualRun = opts.takeManualRun;
  const titleConvention = opts.titleConvention ?? (() => FREE_TITLES);

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function buildBlockerStates(issues: readonly Issue[], into: Map<number, BlockerPrState>): void {
    const blockerNumbers = new Set<number>();
    for (const issue of issues) {
      for (const n of parseBlockedBy(issue.body)) {
        blockerNumbers.add(n);
      }
    }
    for (const n of blockerNumbers) {
      if (into.has(n)) continue;
      try {
        into.set(n, github.blockerPrState(n));
      } catch (error) {
        console.warn(`${tag} Skipping blocker state for #${n} this cycle — ${errorText(error)}`);
      }
    }
  }

  async function gatherCycle(kinds: readonly string[]): Promise<GatheredCycle> {
    const prReads = batchPrReads({
      cycle: github.forCycle(),
      github,
      warn: (message) => console.warn(`${tag} ${message}`),
    });
    const workGitHub = withFreshMergeInfo(prReads.github, github);

    const issueBodies = new Map<number, string | null>();
    const blockerStates = new Map<number, BlockerPrState>();

    const graphNodes = new Map<number, IssueGraphNode | null>();
    const integrationPrs = new Map<number, { pr: IntegrationPr | null } | null>();
    const features = new Map<number, Feature | null>();
    const featureReader: FeatureGraphReader = {
      issueGraphNode(issueNumber) {
        if (graphNodes.has(issueNumber)) {
          return graphNodes.get(issueNumber) ?? null;
        }
        try {
          const node = github.issueGraphNode(issueNumber);
          graphNodes.set(issueNumber, node);
          return node;
        } catch (error) {
          console.warn(
            `${tag} Skipping feature membership at #${issueNumber} this cycle — ${errorText(error)}`,
          );
          graphNodes.set(issueNumber, null);
          return null;
        }
      },
      featureIntegrationPr(featureIssueNumber) {
        if (integrationPrs.has(featureIssueNumber)) {
          return integrationPrs.get(featureIssueNumber) ?? null;
        }
        try {
          const read = { pr: github.featureIntegrationPr(featureIssueNumber) };
          integrationPrs.set(featureIssueNumber, read);
          return read;
        } catch (error) {
          console.warn(
            `${tag} Skipping feature #${featureIssueNumber} this cycle — its integration PR ` +
              `could not be read: ${errorText(error)}`,
          );
          integrationPrs.set(featureIssueNumber, null);
          return null;
        }
      },
    };
    const services: CycleServices = {
      issueBody(issueNumber) {
        if (issueBodies.has(issueNumber)) {
          return issueBodies.get(issueNumber) ?? null;
        }
        try {
          const body = github.issueBody(issueNumber);
          issueBodies.set(issueNumber, body);
          return body;
        } catch (error) {
          console.warn(
            `${tag} Skipping issue body for #${issueNumber} this cycle — ${errorText(error)}`,
          );
          issueBodies.set(issueNumber, null);
          return null;
        }
      },
      registerIssues(issues) {
        buildBlockerStates(issues, blockerStates);
      },
      blockerStates: () => blockerStates,
      feature(issueNumber) {
        if (features.has(issueNumber)) {
          return features.get(issueNumber) ?? null;
        }
        const resolved = resolveFeature(issueNumber, featureReader);
        features.set(issueNumber, resolved);
        return resolved;
      },
    };

    const origin: WorkKindOrigin = {
      fetch: () => originHub.fetch(),
      branchHead: (branch) => originHub.branchHead(asBranchRef(branch)),
      commitsBehind: (branch, upstream) => originHub.commitsBehind(asBranchRef(branch), upstream),
      titleConvention,
    };

    const ctxCache = new Map<string, WorkKindCtx>();
    const ctxFor = (kind: string): WorkKindCtx => {
      const cached = ctxCache.get(kind);
      if (cached) return cached;
      const registered = registeredKind(registry, kind);
      const ctx: WorkKindCtx = {
        kind,
        config,
        options: registered.options,
        env,
        github: workGitHub,
        origin,
        cycle: services,
        clock,
        get inFlight() {
          return inFlight(kind);
        },
        get quarantined() {
          return quarantined(kind);
        },
        get paused() {
          return paused(kind);
        },
        ...(takeManualRun !== undefined ? { takeManualRun: () => takeManualRun(kind) } : {}),
        ...(opts.dryRun === true ? { dryRun: true } : {}),
        log: (message) => console.log(`${tag}[${kind}] ${message}`),
      };
      ctxCache.set(kind, ctx);
      return ctx;
    };

    const gathered = new Map<string, unknown>();
    for (const kind of kinds) {
      gathered.set(kind, await registeredKind(registry, kind).definition.fetch(ctxFor(kind)));
    }
    prReads.close();

    const readableBodies: Issue[] = [...issueBodies.entries()]
      .filter((entry): entry is [number, string] => entry[1] !== null)
      .map(([number, body]) => ({ number, title: "", body, labels: [], createdAt: "" }));
    if (readableBodies.length > 0) {
      buildBlockerStates(readableBodies, blockerStates);
    }

    return { record: { kindsGathered: kinds, gathered }, ctxFor };
  }

  return { gatherCycle };
}
