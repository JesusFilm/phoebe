import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asPrNumber } from "../../src/branded.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import type { UnitRecord } from "../../src/contracts/unit-record.ts";
import { readUnitHistory } from "../../src/history.ts";
import { commitSubject, prTitle } from "../../src/pr-title.ts";
import {
  defineWorkKind,
  type WorkKindCtx,
  type WorkKindDefinition,
  type WorkKindRunCtx,
  type WorkKindRunResult,
} from "../../src/work-kinds/definition.ts";
import { observerBranches } from "../observer/edit.ts";
import { observerGate } from "../observer/evidence.ts";
import { shortRef } from "../skill-updates/body.ts";
import { git, originSha } from "../skill-updates/upstream.ts";
import {
  NEW_BODY,
  parseMarker,
  PR_INTENT,
  PR_TITLE,
  proofList,
  withMarker,
  withRun,
  type RunReport,
} from "./body.ts";
import { coveredDocs, type CoveredDocs } from "./covered.ts";
import {
  hasPath,
  isIn,
  KIND_TRAILER,
  later,
  mergesCleanly,
  onFirstParent,
  planReading,
  positionBefore,
  type Position,
  type Reading,
} from "./merges.ts";
import { everyMs, resolveDocUpdatesOptions, type DocUpdatesOptions } from "./options.ts";
import { ghDocPrs, type BranchPull, type DocPrs } from "./prs.ts";
import {
  findMerge,
  judgeEdits,
  parseReport,
  REPORT_FILE,
  type CheckedConflict,
  type Edit,
  type Report,
} from "./report.ts";
import {
  advance,
  docUpdatesStatePath,
  readDocUpdatesState,
  writeDocUpdatesState,
  type DocUpdatesState,
} from "./state.ts";

export const DOC_UPDATES_KIND_NAME = "doc-updates";

/** The kind's own prompt, an absolute path into the engine checkout. */
export const DOC_UPDATES_PROMPT_FILE = join(import.meta.dirname, "prompt.md");

/** The kind's one unit. `revision` moves with the default branch and the saved position. */
export type DocUpdatesUnit = { ref: string; revision: string };

export type DocUpdatesGathered = { unit: DocUpdatesUnit | null };

/** Test seams: the GitHub calls and where unit history is read from. */
export type DocUpdatesDeps = {
  prs?: (ctx: WorkKindCtx) => DocPrs;
  readHistory?: (dir: string) => UnitRecord[];
};

type OpenPulls = {
  own: BranchPull | null;
  held: ReadonlyMap<string, number>;
};

type Start = {
  head: string;
  position: Position;
  behind: ReadonlyMap<string, Position>;
  reading: Reading;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function pipelineOf(config: PhoebeConfig): string {
  for (const [name, pipeline] of Object.entries(config.pipelines)) {
    if (pipeline.kinds[DOC_UPDATES_KIND_NAME] !== undefined) return name;
  }
  throw new Error(`kinds.${DOC_UPDATES_KIND_NAME}: no pipeline declares the doc-updates kind.`);
}

function changedPaths(repoDir: string, base: string, branch: string): string[] {
  return git(["diff", "--name-only", "--no-renames", "-z", `${base}...${branch}`], repoDir)
    .split("\0")
    .filter((path) => path !== "");
}

function stagedEdits(tree: string, start: string): Edit[] {
  const fields = git(["diff", "--cached", "--raw", "--no-renames", "-z", start], tree)
    .split("\0")
    .filter((field) => field !== "");
  const edits: Edit[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i]!.slice(1).split(" ");
    edits.push({
      path: fields[i + 1]!,
      status: status!,
      oldMode: oldMode!,
      newMode: newMode!,
    });
  }
  return edits;
}

export function createDocUpdatesKind(
  config: PhoebeConfig,
  options: DocUpdatesOptions,
  deps: DocUpdatesDeps = {},
): WorkKindDefinition<DocUpdatesGathered, DocUpdatesUnit> {
  const makePrs = deps.prs ?? ghDocPrs;
  const readHistory = deps.readHistory ?? ((dir: string) => readUnitHistory(dir));
  const pipeline = pipelineOf(config);
  const statePath = docUpdatesStatePath(config.paths.stateDir, pipeline);
  const branches = `${config.branchPrefix}${DOC_UPDATES_KIND_NAME}/`;
  const heldBranches = observerBranches(config.branchPrefix);
  let waitingOn: string | null = null;
  let lastRevision: string | null = null;

  function savedState(ctx: WorkKindCtx): DocUpdatesState | null {
    try {
      return readDocUpdatesState(statePath);
    } catch (error) {
      ctx.log(`could not read ${statePath}, so it is ignored. ${message(error)}`);
      return null;
    }
  }

  function isDue(state: DocUpdatesState | null, ctx: WorkKindCtx): boolean {
    const now = ctx.clock.now();
    const every = everyMs(options.every);
    if (state !== null && now.getTime() < Date.parse(state.finishedAt) + every) return false;
    const history = readHistory(join(config.paths.stateDir, pipeline));
    return observerGate(history, DOC_UPDATES_KIND_NAME, every, now).due;
  }

  function headOf(repoDir: string): string {
    const head = originSha(repoDir, config.defaultBranch);
    if (head === null) throw new Error(`origin has no ${config.defaultBranch} branch.`);
    return head;
  }

  function ownPull(open: readonly BranchPull[]): BranchPull | null {
    const isOwn = ({ branch, body }: BranchPull) =>
      branch.startsWith(branches) && parseMarker(body) !== null;
    return open.find(isOwn) ?? null;
  }

  function openPulls(ctx: WorkKindCtx, prs: DocPrs): OpenPulls {
    const repoDir = ctx.config.paths.repoDir;
    const open = prs.open(config.branchPrefix);
    const held = new Map<string, number>();
    for (const pr of open.filter(({ branch }) => branch.startsWith(heldBranches))) {
      const paths = changedPaths(repoDir, `origin/${config.defaultBranch}`, `origin/${pr.branch}`);
      for (const path of paths) held.set(path, pr.number);
    }
    return { own: ownPull(open), held };
  }

  function conflictedPull(ctx: WorkKindCtx, head: string): { pr: number; tips: string } | null {
    const repoDir = ctx.config.paths.repoDir;
    const own = ownPull(makePrs(ctx).open(config.branchPrefix));
    if (own === null || mergesCleanly(repoDir, `origin/${own.branch}`, head)) return null;
    return { pr: own.number, tips: `${originSha(repoDir, own.branch)}..${head}` };
  }

  function planStart(ctx: WorkKindCtx, prs: DocPrs, held: OpenPulls["held"]): Start {
    const repoDir = ctx.config.paths.repoDir;
    const head = headOf(repoDir);
    const state = savedState(ctx);
    const pulls = prs.all(branches);
    const marked = pulls.map(({ body }) => parseMarker(body)).find((commit) => commit !== null);
    const saved = state?.commit ?? marked ?? null;
    const known = [state?.commit, marked]
      .filter((commit) => typeof commit === "string")
      .filter((commit) => isIn(repoDir, commit, head))
      .map((commit) => onFirstParent(repoDir, head, commit));

    let position: Position;
    if (known.length > 0) {
      position = known.reduce((a, b) => (b === null ? a : later(repoDir, a, b)));
    } else {
      ctx.log(
        (saved === null
          ? "no saved position"
          : `${shortRef(saved)} is no longer on ${config.defaultBranch}`) +
          `, so this run goes back ${options.lookback}.`,
      );
      const cutoff = ctx.clock.now().getTime() - everyMs(options.lookback);
      position = positionBefore(repoDir, head, cutoff);
    }

    const behind = new Map(
      Object.entries(state?.behind ?? {})
        .filter(([, at]) => isIn(repoDir, at, head))
        .map(([file, at]) => [file, onFirstParent(repoDir, head, at)]),
    );
    const reading = planReading({
      repoDir,
      head,
      position,
      behind: new Map([...behind].filter(([file]) => !held.has(file))),
      max: options.maxMerges,
      ownMerges: new Set(pulls.flatMap((pr) => pr.mergeCommit ?? [])),
    });
    return { head, position, behind, reading };
  }

  function finish(
    ctx: WorkKindCtx,
    prs: DocPrs,
    start: Start,
    covered: ReadonlySet<string>,
    pulls: OpenPulls,
  ): void {
    const state = advance({
      repoDir: ctx.config.paths.repoDir,
      position: start.position,
      behind: start.behind,
      until: start.reading.until,
      covered,
      held: pulls.held,
      finishedAt: ctx.clock.now().toISOString(),
    });
    writeDocUpdatesState(statePath, state);
    if (pulls.own === null) return;
    const { number } = pulls.own;
    try {
      const body = prs.body(number);
      if (parseMarker(body) === state.commit) return;
      prs.editBody(number, withMarker(body, state.commit));
    } catch (error) {
      ctx.log(`could not move the marker on #${number}; the next run does. ${message(error)}`);
    }
  }

  async function askAgent(
    ctx: WorkKindRunCtx,
    tree: string,
    reading: Reading,
    editable: readonly string[],
  ): Promise<Report> {
    const scratch = ctx.workspace.scratch;
    const mergesFile = join(scratch, "merges.json");
    const docsFile = join(scratch, "docs.txt");
    const reportFile = join(scratch, REPORT_FILE);
    const merges = reading.merges.map(({ sha, pr, title, changes }) => {
      const onlyFor = reading.onlyFor(sha);
      return { merge: sha, pr, title, ...(onlyFor === null ? {} : { onlyFor }), changes };
    });
    writeFileSync(mergesFile, `${JSON.stringify(merges, null, 2)}\n`);
    writeFileSync(docsFile, `${editable.join("\n")}\n`);
    await ctx.agent.run({
      worktreeDir: tree,
      promptArgs: {
        MERGE_COUNT: String(merges.length),
        MERGES_FILE: mergesFile,
        DOCS_FILE: docsFile,
        REPORT_FILE: reportFile,
      },
    });
    ctx.signal.throwIfAborted();
    if (!existsSync(reportFile)) {
      throw new Error(`the agent left no ${REPORT_FILE}, so none of its edits can be checked.`);
    }
    return parseReport(readFileSync(reportFile, "utf8"));
  }

  function checkConflicts(ctx: WorkKindCtx, report: Report, reading: Reading): CheckedConflict[] {
    return report.conflicts.flatMap((conflict) => {
      const read = findMerge(reading.merges, conflict.merge);
      if (read !== null && conflict.rule !== "") return [{ ...conflict, brokenBy: read }];
      ctx.log(
        `dropped a conflict reported in ${conflict.file}: it names no rule, or a merge this ` +
          `run did not read (${JSON.stringify(conflict.merge)}).`,
      );
      return [];
    });
  }

  function commitKept(ctx: WorkKindRunCtx, tree: string, start: string, run: RunReport): void {
    const kept = run.judged.kept.map(({ path }) => path);
    const edited = git(["write-tree"], tree).trim();
    git(["reset", "--quiet", "--hard", start], tree);
    if (kept.length === 0) return;
    git(["--literal-pathspecs", "checkout", edited, "--", ...kept], tree);
    const subject = commitSubject(ctx.origin.titleConvention(), PR_INTENT, PR_TITLE);
    const messageFile = join(ctx.workspace.scratch, "commit-message.txt");
    writeFileSync(messageFile, `${subject}\n\n${proofList(run)}\n\n${KIND_TRAILER}\n`);
    git(["commit", "--quiet", "--no-verify", "--file", messageFile], tree);
  }

  function newBranch(repoDir: string, until: string): string {
    const name = `${branches}${until.slice(0, 12)}`;
    let branch = name;
    for (let n = 2; originSha(repoDir, branch) !== null; n++) branch = `${name}-${n}`;
    return branch;
  }

  function mergeInto(tree: string, commit: string, subject: string): void {
    try {
      git(["merge", "--quiet", "--no-ff", "--no-verify", "-m", subject, commit], tree);
    } catch (error) {
      throw new Error(`could not merge ${shortRef(commit)} into the branch. ${message(error)}`);
    }
  }

  function openPull(
    ctx: WorkKindRunCtx,
    prs: DocPrs,
    tree: string,
    start: Start,
    run: RunReport,
  ): number {
    const repoDir = ctx.config.paths.repoDir;
    const commit = later(repoDir, start.position, start.reading.until);
    const branch = newBranch(repoDir, commit);
    git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], tree);
    return prs.create({
      branch,
      base: config.defaultBranch,
      title: prTitle(ctx.origin.titleConvention(), PR_INTENT, PR_TITLE),
      body: withMarker(withRun(NEW_BODY, run), commit),
    });
  }

  function reachedOrigin(ctx: WorkKindCtx, tree: string, branch: string): boolean {
    ctx.origin.fetch();
    const remote = originSha(ctx.config.paths.repoDir, branch);
    return remote !== null && isIn(tree, git(["rev-parse", "HEAD"], tree).trim(), remote);
  }

  function addToPull(
    ctx: WorkKindRunCtx,
    prs: DocPrs,
    tree: string,
    own: BranchPull,
    run: RunReport,
  ): void {
    if (!prs.isOpen(own.number)) {
      throw new Error(`pull request #${own.number} closed while the run was going; not pushed.`);
    }
    const remote = originSha(ctx.config.paths.repoDir, own.branch);
    if (remote !== null && !isIn(tree, remote, "HEAD")) {
      mergeInto(tree, remote, `Merge remote-tracking branch 'origin/${own.branch}'`);
    }
    const body = prs.body(own.number);
    prs.editBody(own.number, withRun(body, run));
    try {
      git(["push", "--quiet", "origin", `HEAD:refs/heads/${own.branch}`], tree);
    } catch (error) {
      if (!reachedOrigin(ctx, tree, own.branch)) {
        prs.editBody(own.number, body);
        throw error;
      }
      ctx.log(`the push to ${own.branch} reported a failure but landed. ${message(error)}`);
    }
    ctx.agent.regradePr(asPrNumber(own.number));
  }

  function label(ctx: WorkKindCtx, prs: DocPrs, pr: number): void {
    for (const name of options.labels) {
      try {
        prs.addLabel(pr, name);
      } catch (error) {
        ctx.log(`could not add "${name}" to #${pr}; add it by hand. ${message(error)}`);
      }
    }
  }

  function logRun(ctx: WorkKindCtx, run: RunReport): void {
    for (const { path, proofs } of run.judged.kept) {
      const merges = proofs.map(({ merge, code }) => `${shortRef(merge.sha)}, ${code}`);
      ctx.log(`corrected ${path} (${merges.join("; ")}).`);
    }
    for (const { path, reason } of run.judged.reverted) ctx.log(`reverted ${path}: ${reason}.`);
    for (const { file, rule, brokenBy } of run.conflicts) {
      ctx.log(`needs a decision: ${shortRef(brokenBy.sha)} breaks a rule in ${file}: ${rule}`);
    }
  }

  async function correct(
    ctx: WorkKindRunCtx,
    prs: DocPrs,
    tree: string,
    pulls: OpenPulls,
    start: Start,
  ): Promise<string> {
    const repoDir = ctx.config.paths.repoDir;
    const { head, reading } = start;
    const { own } = pulls;
    if (own !== null) {
      mergeInto(tree, head, `Merge branch '${config.defaultBranch}' into ${own.branch}`);
    }
    const base = git(["rev-parse", "HEAD"], tree).trim();
    const docs: CoveredDocs = coveredDocs(tree, base, options.paths);
    const editable = [...docs.files].filter((path) => !pulls.held.has(path));
    if (editable.length === 0) {
      finish(ctx, prs, start, docs.files, pulls);
      return "no covered file to correct";
    }

    const report = await askAgent(ctx, tree, reading, editable);
    git(["reset", "--quiet", "--soft", base], tree);
    git(["add", "--all"], tree);
    ctx.origin.fetch();
    const held = new Map([...pulls.held, ...openPulls(ctx, prs).held]);
    const judged = judgeEdits(stagedEdits(tree, base), {
      report,
      merges: reading.merges,
      onlyFor: reading.onlyFor,
      refusal: docs.refusal,
      held,
      onDefaultBranch: (path) => hasPath(repoDir, head, path),
      textOf: (path) => ({
        before: git(["show", `${base}:${path}`], tree),
        after: git(["show", `:${path}`], tree),
      }),
    });
    const run: RunReport = {
      merges: reading.merges,
      judged,
      conflicts: checkConflicts(ctx, report, reading),
      held: [...held].filter(([path]) => docs.files.has(path)).map(([path, pr]) => ({ path, pr })),
    };
    logRun(ctx, run);
    commitKept(ctx, tree, base, run);
    if (judged.kept.length === 0) {
      finish(ctx, prs, start, docs.files, { own, held });
      return `nothing to correct${run.conflicts.length > 0 ? `, ${run.conflicts.length} broken rule(s) logged` : ""}`;
    }
    const corrected = `${judged.kept.length} file(s) corrected in`;
    if (own !== null) {
      addToPull(ctx, prs, tree, own, run);
      finish(ctx, prs, start, docs.files, { own, held });
      return `${corrected} PR #${own.number}`;
    }
    const number = openPull(ctx, prs, tree, start, run);
    finish(ctx, prs, start, docs.files, { own, held });
    label(ctx, prs, number);
    return `${corrected} new PR #${number}`;
  }

  return defineWorkKind<DocUpdatesGathered, DocUpdatesUnit>({
    name: DOC_UPDATES_KIND_NAME,
    oneShotEligible: true,
    wakeEvents: [],
    promptFile: DOC_UPDATES_PROMPT_FILE,
    workspace: "scratch",
    unitKey: "none",
    report: {
      noun: "doc-updates run(s)",
      describe: () => `doc-updates run over what merged into ${config.defaultBranch}`,
    },

    async fetch(ctx) {
      const state = savedState(ctx);
      if (!isDue(state, ctx)) return { unit: null };
      const repoDir = ctx.config.paths.repoDir;
      ctx.origin.fetch();
      const head = headOf(repoDir);
      try {
        const conflicted = conflictedPull(ctx, head);
        if (conflicted !== null) {
          if (waitingOn !== conflicted.tips) {
            ctx.log(
              `PR #${conflicted.pr} conflicts with ${config.defaultBranch}; ` +
                `waiting until the conflict is resolved.`,
            );
          }
          waitingOn = conflicted.tips;
          return { unit: null };
        }
      } catch (error) {
        ctx.log(`could not check for an open pull request; trying next poll. ${message(error)}`);
        return { unit: null };
      }
      waitingOn = null;
      const revision = `${state?.commit ?? "none"}..${head}`;
      return { unit: { ref: DOC_UPDATES_KIND_NAME, revision } };
    },

    select({ unit }, ctx) {
      if (unit === null) return { unit: null, skipped: [], total: 0 };
      const reason = ctx.inFlight.has(unit.ref)
        ? "in flight"
        : ctx.quarantined.has(unit.ref) && unit.revision === lastRevision
          ? "quarantined in memory"
          : null;
      if (reason !== null) return { unit: null, skipped: [{ reason, count: 1 }], total: 1 };
      return { unit, skipped: [], total: 1 };
    },

    async run(unit, ctx): Promise<WorkKindRunResult> {
      lastRevision = unit.revision;
      const repoDir = ctx.config.paths.repoDir;
      const prs = makePrs(ctx);
      ctx.origin.fetch();
      const pulls = openPulls(ctx, prs);
      const start = planStart(ctx, prs, pulls.held);
      const { head, reading } = start;
      const { merges, left } = reading;
      if (merges.length === 0) {
        finish(ctx, prs, start, coveredDocs(repoDir, head, options.paths).files, pulls);
        const summary = "no merges to read";
        ctx.log(`${summary}.`);
        return { summary };
      }
      ctx.log(`reading ${merges.length} merge(s); ${left} left for the next run.`);

      const tree = join(ctx.workspace.scratch, "repo");
      const from = pulls.own === null ? head : `origin/${pulls.own.branch}`;
      git(["worktree", "add", "--quiet", "--force", "--detach", tree, from], repoDir);
      try {
        const outcome = await correct(ctx, prs, tree, pulls, start);
        const summary = `${outcome}; ${merges.length} merge(s) read, ${left} left`;
        ctx.log(`${summary}.`);
        return { summary };
      } finally {
        try {
          git(["worktree", "remove", "--force", tree], repoDir);
        } catch {
          rmSync(tree, { recursive: true, force: true });
          git(["worktree", "prune"], repoDir);
        }
      }
    },
  });
}

/**
 * The catalog entry point: the loader hands a factory the resolved config and
 * the block's root options. Validation throws here, at registration, so a bad
 * block fails `phoebe pipelines` and the pipeline's boot rather than a run.
 */
export default function docUpdatesKind(
  config: PhoebeConfig,
  options: unknown,
): WorkKindDefinition<DocUpdatesGathered, DocUpdatesUnit> {
  return createDocUpdatesKind(
    config,
    resolveDocUpdatesOptions(options, `kinds.${DOC_UPDATES_KIND_NAME}`),
  );
}
