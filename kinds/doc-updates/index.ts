import { join } from "node:path";
import { asPrNumber } from "../../src/branded.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import type { UnitRecord } from "../../src/contracts/unit-record.ts";
import { readUnitHistory } from "../../src/history.ts";
import { commitSubject, prTitle } from "../../src/pr-title.ts";
import {
  defineWorkKind,
  type KindCheckout,
  type WorkKindCtx,
  type WorkKindDefinition,
  type WorkKindRunCtx,
  type WorkKindRunResult,
} from "../../src/work-kinds/definition.ts";
import { observerBranches } from "../observer/edit.ts";
import { observerGate } from "../observer/evidence.ts";
import { shortRef } from "../skill-updates/body.ts";
import { originSha } from "../skill-updates/upstream.ts";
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
import { originHead, unitGit, type UnitGit } from "./unit-git.ts";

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

type HeldFiles = ReadonlyMap<string, number>;

type Work = {
  ctx: WorkKindRunCtx;
  prs: DocPrs;
  checkout: KindCheckout;
  git: UnitGit;
  own: BranchPull | null;
};

type NextState = Omit<DocUpdatesState, "finishedAt">;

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

async function changedPaths(git: UnitGit, base: string, branch: string): Promise<string[]> {
  const range = `${base}...${branch}`;
  return (await git.run(["diff", "--name-only", "--no-renames", "-z", range]))
    .split("\0")
    .filter((path) => path !== "");
}

async function stagedEdits(git: UnitGit, start: string): Promise<Edit[]> {
  const fields = (await git.run(["diff", "--cached", "--raw", "--no-renames", "-z", start]))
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

  function onOrigin(head: string | null): string {
    if (head === null) throw new Error(`origin has no ${config.defaultBranch} branch.`);
    return head;
  }

  function ownPull(open: readonly BranchPull[]): BranchPull | null {
    const isOwn = ({ branch, body }: BranchPull) =>
      branch.startsWith(branches) && parseMarker(body) !== null;
    return open.find(isOwn) ?? null;
  }

  async function heldFiles({ prs, checkout, git }: Work): Promise<HeldFiles> {
    const held = new Map<string, number>();
    const holding = prs
      .open(config.branchPrefix)
      .filter(({ branch }) => branch.startsWith(heldBranches));
    if (holding.length === 0) return held;
    await checkout.fetch([config.defaultBranch, ...holding.map(({ branch }) => branch)]);
    for (const { branch, number } of holding) {
      const paths = await changedPaths(git, `origin/${config.defaultBranch}`, `origin/${branch}`);
      for (const path of paths) held.set(path, number);
    }
    return held;
  }

  function conflictedPull(ctx: WorkKindCtx, head: string): { pr: number; tips: string } | null {
    const repoDir = ctx.config.paths.repoDir;
    const own = ownPull(makePrs(ctx).open(config.branchPrefix));
    if (own === null || mergesCleanly(repoDir, `origin/${own.branch}`, head)) return null;
    return { pr: own.number, tips: `${originSha(repoDir, own.branch)}..${head}` };
  }

  async function planStart({ ctx, prs, git }: Work, held: HeldFiles): Promise<Start> {
    const head = onOrigin(await originHead(git, config.defaultBranch));
    const state = savedState(ctx);
    const pulls = prs.all(branches);
    const marked = pulls.map(({ body }) => parseMarker(body)).find((commit) => commit !== null);
    const saved = state?.commit ?? marked ?? null;
    const known: Position[] = [];
    for (const commit of [state?.commit, marked]) {
      if (typeof commit !== "string" || !(await isIn(git, commit, head))) continue;
      known.push(await onFirstParent(git, head, commit));
    }

    let position: Position;
    if (known.length > 0) {
      position = known[0]!;
      for (const other of known.slice(1)) {
        if (other !== null) position = await later(git, position, other);
      }
    } else {
      ctx.log(
        (saved === null
          ? "no saved position"
          : `${shortRef(saved)} is no longer on ${config.defaultBranch}`) +
          `, so this run goes back ${options.lookback}.`,
      );
      const cutoff = ctx.clock.now().getTime() - everyMs(options.lookback);
      position = await positionBefore(git, head, cutoff);
    }

    const behind = new Map<string, Position>();
    for (const [file, at] of Object.entries(state?.behind ?? {})) {
      if (await isIn(git, at, head)) behind.set(file, await onFirstParent(git, head, at));
    }
    const reading = await planReading({
      git,
      head,
      position,
      behind: new Map([...behind].filter(([file]) => !held.has(file))),
      max: options.maxMerges,
      ownMerges: new Set(pulls.flatMap((pr) => pr.mergeCommit ?? [])),
    });
    return { head, position, behind, reading };
  }

  function stateAfter(
    { git }: Work,
    start: Start,
    covered: ReadonlySet<string>,
    held: HeldFiles,
  ): Promise<NextState> {
    const { position, behind, reading } = start;
    return advance({ git, position, behind, until: reading.until, covered, held });
  }

  function finish({ ctx, prs, own }: Work, next: NextState): void {
    writeDocUpdatesState(statePath, { ...next, finishedAt: ctx.clock.now().toISOString() });
    if (own === null) return;
    const { number } = own;
    try {
      const body = prs.body(number);
      if (parseMarker(body) === next.commit) return;
      prs.editBody(number, withMarker(body, next.commit));
    } catch (error) {
      ctx.log(`could not move the marker on #${number}; the next run does. ${message(error)}`);
    }
  }

  async function askAgent(
    { ctx, checkout }: Work,
    reading: Reading,
    editable: readonly string[],
  ): Promise<Report> {
    const { files } = ctx.execution;
    const { scratch } = checkout;
    const mergesFile = join(scratch, "merges.json");
    const docsFile = join(scratch, "docs.txt");
    const reportFile = join(scratch, REPORT_FILE);
    const merges = reading.merges.map(({ sha, pr, title, changes }) => {
      const onlyFor = reading.onlyFor(sha);
      return { merge: sha, pr, title, ...(onlyFor === null ? {} : { onlyFor }), changes };
    });
    await files.write(mergesFile, `${JSON.stringify(merges, null, 2)}\n`);
    await files.write(docsFile, `${editable.join("\n")}\n`);
    await ctx.agent.run({
      worktreeDir: checkout.dir,
      promptArgs: {
        MERGE_COUNT: String(merges.length),
        MERGES_FILE: mergesFile,
        DOCS_FILE: docsFile,
        REPORT_FILE: reportFile,
      },
    });
    ctx.signal.throwIfAborted();
    const report = await files.read(reportFile);
    if (report === null) {
      throw new Error(`the agent left no ${REPORT_FILE}, so none of its edits can be checked.`);
    }
    return parseReport(report.toString("utf8"));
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

  async function commitKept(
    { ctx, checkout, git }: Work,
    start: string,
    run: RunReport,
  ): Promise<void> {
    const kept = run.judged.kept.map(({ path }) => path);
    const edited = (await git.run(["write-tree"])).trim();
    await git.run(["reset", "--quiet", "--hard", start]);
    await git.run(["--literal-pathspecs", "checkout", edited, "--", ...kept]);
    const subject = commitSubject(ctx.origin.titleConvention(), PR_INTENT, PR_TITLE);
    const messageFile = join(checkout.scratch, "commit-message.txt");
    const text = `${subject}\n\n${proofList(run)}\n\n${KIND_TRAILER}\n`;
    await ctx.execution.files.write(messageFile, text);
    await git.run(["commit", "--quiet", "--no-verify", "--file", messageFile]);
  }

  async function newBranch({ checkout, git }: Work, until: string): Promise<string> {
    const name = `${branches}${until.slice(0, 12)}`;
    for (let n = 1; ; n++) {
      const branch = n === 1 ? name : `${name}-${n}`;
      await checkout.fetch([branch]);
      if ((await originHead(git, branch)) === null) return branch;
    }
  }

  async function mergeInto(git: UnitGit, commit: string, subject: string): Promise<void> {
    try {
      await git.run(["merge", "--quiet", "--no-ff", "--no-verify", "-m", subject, commit]);
    } catch (error) {
      throw new Error(`could not merge ${shortRef(commit)} into the branch. ${message(error)}`);
    }
  }

  async function openPull(work: Work, commit: string, run: RunReport): Promise<number> {
    const { ctx, prs, checkout } = work;
    const branch = await newBranch(work, commit);
    const title = prTitle(ctx.origin.titleConvention(), PR_INTENT, PR_TITLE);
    await checkout.push(branch, { fastForward: true });
    return prs.create({
      branch,
      base: config.defaultBranch,
      title,
      body: withMarker(withRun(NEW_BODY, run), commit),
    });
  }

  async function reachedOrigin(work: Work, branch: string, commit: string): Promise<boolean> {
    const { ctx, checkout, git } = work;
    try {
      await checkout.fetch([branch]);
      if (ctx.origin.branchHead(branch) === commit) return true;
      return await isIn(git, commit, `origin/${branch}`);
    } catch (error) {
      ctx.log(`could not check whether the push to ${branch} landed. ${message(error)}`);
      return false;
    }
  }

  async function addToPull(work: Work, own: BranchPull, run: RunReport): Promise<void> {
    const { ctx, prs, checkout, git } = work;
    if (!prs.isOpen(own.number)) {
      throw new Error(`pull request #${own.number} closed while the run was going; not pushed.`);
    }
    await checkout.fetch([own.branch]);
    const remote = await originHead(git, own.branch);
    if (remote !== null && !(await isIn(git, remote, "HEAD"))) {
      await mergeInto(git, remote, `Merge remote-tracking branch 'origin/${own.branch}'`);
    }
    const pushed = (await git.run(["rev-parse", "HEAD"])).trim();
    const body = prs.body(own.number);
    prs.editBody(own.number, withRun(body, run));
    try {
      await checkout.push(own.branch, { fastForward: true });
    } catch (error) {
      if (!(await reachedOrigin(work, own.branch, pushed))) {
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

  async function correct(work: Work, start: Start, heldAtStart: HeldFiles): Promise<string> {
    const { ctx, git, own } = work;
    const { head, reading } = start;
    if (own === null) await git.run(["checkout", "--quiet", "--detach", head]);
    else await mergeInto(git, head, `Merge branch '${config.defaultBranch}' into ${own.branch}`);
    const base = (await git.run(["rev-parse", "HEAD"])).trim();
    const docs: CoveredDocs = await coveredDocs(git, base, options.paths);
    const editable = [...docs.files].filter((path) => !heldAtStart.has(path));
    if (editable.length === 0) {
      finish(work, await stateAfter(work, start, docs.files, heldAtStart));
      return "no covered file to correct";
    }

    const report = await askAgent(work, reading, editable);
    await git.run(["reset", "--quiet", "--soft", base]);
    await git.run(["add", "--all"]);
    const held = new Map([...heldAtStart, ...(await heldFiles(work))]);
    const judged = await judgeEdits(await stagedEdits(git, base), {
      report,
      merges: reading.merges,
      onlyFor: reading.onlyFor,
      refusal: docs.refusal,
      held,
      onDefaultBranch: (path) => hasPath(git, head, path),
      textOf: async (path) => ({
        before: await git.run(["show", `${base}:${path}`]),
        after: await git.run(["show", `:${path}`]),
      }),
    });
    const run: RunReport = {
      merges: reading.merges,
      judged,
      conflicts: checkConflicts(ctx, report, reading),
      held: [...held].filter(([path]) => docs.files.has(path)).map(([path, pr]) => ({ path, pr })),
    };
    logRun(ctx, run);
    const next = await stateAfter(work, start, docs.files, held);
    if (judged.kept.length === 0) {
      finish(work, next);
      return `nothing to correct${run.conflicts.length > 0 ? `, ${run.conflicts.length} broken rule(s) logged` : ""}`;
    }
    await commitKept(work, base, run);
    const corrected = `${judged.kept.length} file(s) corrected in`;
    if (own !== null) {
      await addToPull(work, own, run);
      finish(work, next);
      return `${corrected} PR #${own.number}`;
    }
    const number = await openPull(work, next.commit, run);
    finish(work, next);
    label(ctx, work.prs, number);
    return `${corrected} new PR #${number}`;
  }

  async function readAndCorrect(work: Work): Promise<string> {
    const { ctx, git } = work;
    const held = await heldFiles(work);
    const start = await planStart(work, held);
    const { merges, left } = start.reading;
    if (merges.length === 0) {
      const { files } = await coveredDocs(git, start.head, options.paths);
      finish(work, await stateAfter(work, start, files, held));
      return "no merges to read";
    }
    ctx.log(`reading ${merges.length} merge(s); ${left} left for the next run.`);
    const outcome = await correct(work, start, held);
    return `${outcome}; ${merges.length} merge(s) read, ${left} left`;
  }

  return defineWorkKind<DocUpdatesGathered, DocUpdatesUnit>({
    name: DOC_UPDATES_KIND_NAME,
    oneShotEligible: true,
    wakeEvents: [],
    promptFile: DOC_UPDATES_PROMPT_FILE,
    workspace: "readonly",
    usesExecutionBackend: true,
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
      const head = onOrigin(originSha(repoDir, config.defaultBranch));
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
      const prs = makePrs(ctx);
      const own = ownPull(prs.open(config.branchPrefix));
      const summary = await ctx.agent.withCheckout(
        (checkout) =>
          readAndCorrect({ ctx, prs, checkout, git: unitGit(ctx.execution, checkout.dir), own }),
        own === null ? {} : { branch: own.branch },
      );
      ctx.log(`${summary}.`);
      return { summary };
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
