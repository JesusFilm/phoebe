import { isAbsolute, join } from "node:path";
import type { WorkKindExecution, WorkKindRunCtx } from "../../../src/work-kinds/definition.ts";
import {
  byText,
  DEP_TYPES,
  SEVERITIES,
  type Advisory,
  type Candidate,
  type DepType,
  type UpdateType,
} from "../candidate.ts";
import { nameSkillsBySource } from "./skill-names.ts";
import { moveOf } from "./native.ts";
import type { SourceResult } from "./source.ts";

/** The name the detectors' `sources` option lists this source by. */
export const AGENT_SOURCE_NAME = "agent";

/** The shipped detection prompt, an absolute path into the engine checkout. */
export const DEPENDENCY_DETECT_PROMPT_FILE = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "prompts",
  "dependency-detect-prompt.md",
);

/** The manifests the native rows already list, written for the agent to skip. */
export const CLAIMED_FILE = "agent-claimed-manifests.json";
/** The file the prompt tells the agent to write. */
export const CANDIDATES_FILE = "agent-candidates.json";

const REASONS_LOGGED = 3;

/** The part of a kind's run context this source reaches. */
export type AgentSourceCtx = Pick<WorkKindRunCtx, "agent" | "workspace" | "log"> & {
  execution: Pick<WorkKindExecution, "files">;
};

export type ParsedCandidates =
  | {
      ok: true;
      candidates: Candidate[];
      dropped: string[];
      /** How many of `dropped` failed the check, as opposed to being left to a native row. */
      malformed: number;
    }
  | { ok: false; problem: string };

type Checked<T> = { ok: true; value: T } | { ok: false; problem: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function text(record: Record<string, unknown>, key: string): Checked<string> {
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, problem: `${key} must be a non-empty string` };
  }
  return { ok: true, value: value.trim() };
}

function optionalText(record: Record<string, unknown>, key: string): Checked<string | undefined> {
  const value = record[key];
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string") return { ok: false, problem: `${key} must be a string` };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

function oneOf<T extends string>(
  record: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): Checked<T> {
  const value = record[key];
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    return { ok: false, problem: `${key} must be one of ${allowed.join(", ")}` };
  }
  return { ok: true, value: value as T };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function advisory(value: unknown): Checked<Advisory> {
  if (!isRecord(value)) return { ok: false, problem: "an advisory must be an object" };
  const id = text(value, "id");
  if (!id.ok) return { ok: false, problem: `advisory ${id.problem}` };
  const severity = oneOf(value, "severity", SEVERITIES);
  if (!severity.ok) return { ok: false, problem: `advisory ${severity.problem}` };
  const fixedIn = optionalText(value, "fixedIn");
  if (!fixedIn.ok) return { ok: false, problem: `advisory ${fixedIn.problem}` };
  return {
    ok: true,
    value: { id: id.value, severity: severity.value, fixedIn: fixedIn.value ?? null },
  };
}

const DIGEST_RE = /^(?:sha256:[0-9a-f]{64}|[0-9a-f]{40})$/i;

/**
 * The size of a move, from its two versions alone. Two digests are a
 * `digest` move. Anything else is sized by `moveOf`, the rule the native rows
 * use, which reads a version with no leading number as a major.
 */
export function agentUpdateType(current: string, target: string): UpdateType {
  if (DIGEST_RE.test(current) && DIGEST_RE.test(target)) return "digest";
  return moveOf(current, target);
}

const UNSPLIT_MANAGERS = new Set(["docker", "docker-compose", "dockerfile", "github-actions"]);

const UNSPLIT_PATHS = [
  /(?:^|\/)(?:Dockerfile|Containerfile)(?:[.-][^/]*)?$/i,
  /\.(?:dockerfile|containerfile)$/i,
  /(?:^|\/)(?:docker-)?compose(?:\.[^/]*)?\.ya?ml$/i,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
  /(?:^|\/)action\.ya?ml$/,
  /(?:^|\/)\.gitlab-ci\.ya?ml$/,
  /^\.circleci\/config\.ya?ml$/,
  /(?:^|\/)skills-lock\.json$/,
  /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd)$/i,
];

/**
 * Whether a manifest has no dev and prod split: a Dockerfile, a workflow file,
 * a skills lockfile or a script. A pin in one is `prod`, as the native rows
 * file a workflow step or a pip requirement.
 */
export function hasNoDepTypeSplit(manager: string, workspace: string): boolean {
  return (
    UNSPLIT_MANAGERS.has(manager.toLowerCase()) || UNSPLIT_PATHS.some((re) => re.test(workspace))
  );
}

/**
 * One record as a candidate, or why it is not one. Its `updateType` is
 * worked out from its versions, whatever the record says, and its `depType`
 * is `prod` whenever its manifest has no dev and prod split. An absent `advisories` or
 * `peers` is an empty list; a present one that is malformed anywhere drops the
 * whole record, since half an advisory list could skip a wait it should not.
 */
export function checkCandidate(value: unknown): Checked<Candidate> {
  if (!isRecord(value)) return { ok: false, problem: "not a JSON object" };
  const manager = text(value, "manager");
  if (!manager.ok) return manager;
  const pkg = text(value, "package");
  if (!pkg.ok) return pkg;
  const current = text(value, "current");
  if (!current.ok) return current;
  const target = text(value, "target");
  if (!target.ok) return target;
  const workspace = text(value, "workspace");
  if (!workspace.ok) return workspace;
  if (isAbsolute(workspace.value)) {
    return { ok: false, problem: "workspace must be relative to the checkout" };
  }
  let depType: DepType = "prod";
  if (!hasNoDepTypeSplit(manager.value, workspace.value)) {
    const reported = oneOf(value, "depType", DEP_TYPES);
    if (!reported.ok) return reported;
    depType = reported.value;
  }
  const publishedAt = optionalText(value, "publishedAt");
  if (!publishedAt.ok) return publishedAt;
  const repositoryUrl = optionalText(value, "repositoryUrl");
  if (!repositoryUrl.ok) return repositoryUrl;

  const rawAdvisories = value["advisories"] ?? [];
  if (!Array.isArray(rawAdvisories)) return { ok: false, problem: "advisories must be an array" };
  const advisories: Advisory[] = [];
  for (const raw of rawAdvisories) {
    const checked = advisory(raw);
    if (!checked.ok) return checked;
    advisories.push(checked.value);
  }
  const rawPeers = value["peers"] ?? [];
  if (!Array.isArray(rawPeers) || !rawPeers.every((peer) => typeof peer === "string")) {
    return { ok: false, problem: "peers must be an array of strings" };
  }

  const candidate: Candidate = {
    manager: manager.value,
    package: pkg.value,
    current: current.value,
    target: target.value,
    updateType: agentUpdateType(current.value, target.value),
    depType,
    workspace: workspace.value,
    advisories: advisories.sort((a, b) => byText(a.id, b.id)),
    peers: [...new Set(rawPeers as string[])].sort(byText),
  };
  if (publishedAt.value !== undefined) candidate.publishedAt = publishedAt.value;
  if (repositoryUrl.value !== undefined) candidate.repositoryUrl = repositoryUrl.value;
  return { ok: true, value: candidate };
}

/**
 * Read the agent's file: a JSON array of candidate records. A file that is
 * not a JSON array is `ok: false`. Otherwise every record that passes the
 * check is kept and every one that fails is named in `dropped`, as is a
 * record for a manifest a native row already claimed, which that row lists.
 */
export function parseAgentCandidates(
  fileText: string,
  claimed: readonly string[] = [],
): ParsedCandidates {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText);
  } catch (error) {
    return {
      ok: false,
      problem: `not JSON (${errorText(error)})`,
    };
  }
  if (!Array.isArray(parsed)) return { ok: false, problem: "not a JSON array" };
  const claimedSet = new Set(claimed);
  const candidates: Candidate[] = [];
  const dropped: string[] = [];
  let malformed = 0;
  parsed.forEach((record, index) => {
    const checked = checkCandidate(record);
    if (!checked.ok) {
      malformed += 1;
      dropped.push(`record ${index}: ${checked.problem}`);
    } else if (claimedSet.has(checked.value.workspace)) {
      dropped.push(`record ${index}: ${checked.value.workspace} is claimed by a native row`);
    } else {
      candidates.push(checked.value);
    }
  });
  return { ok: true, candidates, dropped, malformed };
}

/**
 * Run the agent over the manifests no native row claimed and read back what
 * it wrote. Never throws: a failed agent run, a missing file and an
 * unreadable one are all a failed source, for the caller to log beside the
 * other sources' results. Dropped records are logged here, by count.
 */
export async function runAgentSource(
  ctx: AgentSourceCtx,
  opts: { claimed: readonly string[] },
): Promise<SourceResult> {
  const { files } = ctx.execution;
  const scratch = ctx.workspace.scratch;
  const claimedPath = join(scratch, CLAIMED_FILE);
  const candidatesPath = join(scratch, CANDIDATES_FILE);
  const claimed = [...new Set(opts.claimed)].sort(byText);

  try {
    await files.write(claimedPath, `${JSON.stringify(claimed, null, 2)}\n`);
    await ctx.agent.run({
      promptArgs: {
        SCRATCH_DIR: scratch,
        CLAIMED_JSON: claimedPath,
        CANDIDATES_JSON: candidatesPath,
      },
    });
  } catch (error) {
    return { ok: false, problem: `the agent run failed: ${errorText(error)}` };
  }

  let written: Buffer | null;
  try {
    written = await files.read(candidatesPath);
  } catch (error) {
    return { ok: false, problem: `${CANDIDATES_FILE} could not be read: ${errorText(error)}` };
  }
  if (written === null) {
    return { ok: false, problem: `the agent left no ${CANDIDATES_FILE} in ${scratch}` };
  }
  const parsed = parseAgentCandidates(written.toString("utf8"), claimed);
  if (!parsed.ok) return { ok: false, problem: `${CANDIDATES_FILE} is ${parsed.problem}` };
  if (parsed.dropped.length > 0) {
    const shown = parsed.dropped.slice(0, REASONS_LOGGED).join("; ");
    const more = parsed.dropped.length - REASONS_LOGGED;
    ctx.log(
      `agent source: kept ${parsed.candidates.length} record(s), dropped ${parsed.dropped.length} ` +
        `(${shown}${more > 0 ? `; ${more} more` : ""}).`,
    );
  }
  const candidates = await nameSkillsBySource(parsed.candidates, {
    read: (path) => files.read(join(ctx.workspace.dir, path)),
    log: (line) => ctx.log(line),
  });
  return parsed.malformed > 0 ? { ok: true, candidates, partial: true } : { ok: true, candidates };
}
