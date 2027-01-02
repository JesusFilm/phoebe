import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asPrNumber, asSha } from "../../src/branded.ts";
import type { PhoebeConfig } from "../../src/config-schema.ts";
import { parseSkillLock } from "../../src/skill-lock.ts";
import {
  defineWorkKind,
  type KindCheckout,
  type WorkKindCtx,
  type WorkKindDefinition,
  type WorkKindRunCtx,
  type WorkUnitGitHubTarget,
} from "../../src/work-kinds/definition.ts";
import { isRecord } from "../dependencies/options.ts";
import { createScanInterval } from "../dependencies/scan-interval.ts";
import { bumpIntent, bumpTitle, renderBody, renderNewerComment, shortRef } from "./body.ts";
import { commitSubject } from "../../src/pr-title.ts";
import { everyMs, resolveSkillUpdatesOptions, type SkillUpdatesOptions } from "./options.ts";
import {
  decide,
  groupSources,
  matureCommit,
  nextTag,
  sourceBranch,
  vetoedRefs,
  type Decision,
  type SkillSource,
  type SourcePr,
} from "./plan.ts";
import { ghSkillPrs, type SkillPrs } from "./prs.ts";
import { hashMismatches, protectedPaths, syncSource } from "./sync.ts";
import { unitDisk, unitGit, type UnitSkillDisk, type UnitGit } from "./unit-disk.ts";
import {
  branchLog,
  checkoutUpstream,
  defaultSourceUrl,
  git,
  hasForeignCommits,
  listTags,
  originSha,
} from "./upstream.ts";

export const SKILL_UPDATES_KIND_NAME = "skill-updates";

/** The kind's own prompt, an absolute path into the engine checkout. */
export const SKILL_UPDATES_PROMPT_FILE = join(
  import.meta.dirname,
  "..",
  "..",
  "prompts",
  "skill-updates-prompt.md",
);

/** One source with something to do: open its PR, refresh it, or say a newer ref is out. */
export type SkillUnit = {
  ref: string;
  revision: string;
  github?: WorkUnitGitHubTarget;
  action: "open" | "refresh" | "notify";
  source: string;
  url: string;
  branch: string;
  /** The ref the lock is on: a tag, or a commit for a SHA-pinned source. */
  from: string;
  /** The ref proposed: a tag, or a commit. */
  to: string;
  /** Whether `to` is a tag. */
  tag: boolean;
  lockedCommit: string | null;
  pr: SourcePr | null;
};

export type SkillUpdatesGathered = { units: SkillUnit[] };

/** Test seams: the GitHub calls and where a source is cloned from. */
export type SkillUpdatesDeps = {
  prs?: (ctx: WorkKindCtx) => SkillPrs;
  sourceUrl?: (source: string, sourceType: string | null) => string | null;
};

type Kept = { unfinished: SkillUnit[] };

function isSkillUnit(value: unknown): value is SkillUnit {
  if (!isRecord(value)) return false;
  const { action, tag, lockedCommit, pr } = value;
  const texts = ["ref", "revision", "source", "url", "branch", "from", "to"];
  return (
    texts.every((key) => typeof value[key] === "string") &&
    typeof tag === "boolean" &&
    (lockedCommit === null || typeof lockedCommit === "string") &&
    (action === "open"
      ? pr === null
      : (action === "refresh" || action === "notify") &&
        isRecord(pr) &&
        typeof pr["number"] === "number")
  );
}

function isKept(value: unknown): value is Kept {
  return (
    isRecord(value) && Array.isArray(value["unfinished"]) && value["unfinished"].every(isSkillUnit)
  );
}

function target(
  decision: Exclude<Decision, { action: "nothing" }>,
): Pick<SkillUnit, "action" | "pr" | "github"> {
  if (decision.action === "open") return { action: "open", pr: null };
  const { action, pr } = decision;
  return { action, pr, github: { objectType: "pr", id: pr.number } };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createSkillUpdatesKind(
  config: PhoebeConfig,
  options: SkillUpdatesOptions,
  deps: SkillUpdatesDeps = {},
): WorkKindDefinition<SkillUpdatesGathered, SkillUnit> {
  const makePrs = deps.prs ?? ghSkillPrs;
  const sourceUrl = deps.sourceUrl ?? defaultSourceUrl;
  const minAgeMs = everyMs(options.minAge);
  const scans = createScanInterval<Kept>({
    config,
    kind: SKILL_UPDATES_KIND_NAME,
    every: options.every,
    nothing: { unfinished: [] },
    isKept,
  });
  const running = new Map<string, SkillUnit>();
  let pending: Map<string, SkillUnit> | null = null;
  let rechecked = false;

  function pendingUnits(ctx: WorkKindCtx): Map<string, SkillUnit> {
    pending ??= new Map(scans.kept(ctx).unfinished.map((unit) => [unit.ref, unit]));
    return pending;
  }

  function save(ctx: WorkKindCtx): void {
    const unfinished = new Map([...running, ...pendingUnits(ctx)]);
    scans.save({ unfinished: [...unfinished.values()] }, ctx);
  }

  function decideNow(
    source: string,
    proposal: string,
    onBranch: readonly SourcePr[],
    ctx: WorkKindCtx,
    prs: SkillPrs,
  ): Decision {
    const open = onBranch.find((pr) => pr.state === "open") ?? null;
    const branch = sourceBranch(ctx.config.branchPrefix, source);
    const foreign =
      open !== null &&
      hasForeignCommits(ctx.config.paths.repoDir, ctx.config.defaultBranch, branch);
    return decide({
      source,
      proposal,
      open,
      foreign,
      comments: open !== null && foreign ? prs.comments(open.number) : [],
    });
  }

  function planSource(
    entry: SkillSource,
    ctx: WorkKindCtx,
    prs: SkillPrs,
    scratch: string,
  ): SkillUnit | null {
    const { source } = entry;
    const url = sourceUrl(source, entry.sourceType);
    if (url === null) {
      ctx.log(
        `${source}: a ${entry.sourceType ?? "github"} source has no upstream to read; skipped.`,
      );
      return null;
    }
    const branch = sourceBranch(ctx.config.branchPrefix, source);
    const onBranch = prs.list(branch);
    const vetoed = vetoedRefs(onBranch, source);

    let proposal: string | null;
    let from: string;
    if (entry.pin.kind === "tag") {
      from = entry.pin.ref;
      proposal = nextTag(entry.pin.ref, listTags(url), vetoed);
    } else {
      from = entry.lockedCommit ?? "(no commit)";
      const log = branchLog(url, entry.pin.branch, join(scratch, "log"));
      proposal = matureCommit(log, entry.pin.commits, ctx.clock.now().getTime(), minAgeMs, vetoed);
    }
    if (proposal === null) {
      ctx.log(`${source}: nothing newer to propose from ${shortRef(from)}.`);
      return null;
    }

    const decision = decideNow(source, proposal, onBranch, ctx, prs);
    if (decision.action === "nothing") {
      ctx.log(`${source}: ${decision.reason}.`);
      return null;
    }
    ctx.log(
      `${source}: ${shortRef(from)} → ${shortRef(proposal)}; ` +
        (decision.action === "open"
          ? "opening a PR."
          : `${decision.action} PR #${decision.pr.number}.`),
    );
    return {
      ref: `${SKILL_UPDATES_KIND_NAME}:${source}`,
      revision: proposal,
      ...target(decision),
      source,
      url,
      branch,
      from,
      to: proposal,
      tag: entry.pin.kind === "tag",
      lockedCommit: entry.lockedCommit,
    };
  }

  function lockedSources(ctx: WorkKindCtx): SkillSource[] {
    const repoDir = ctx.config.paths.repoDir;
    let text: string;
    try {
      text = git(["show", `origin/${ctx.config.defaultBranch}:${options.lockPath}`], repoDir);
    } catch {
      ctx.log(`no ${options.lockPath} on ${ctx.config.defaultBranch}; nothing to scan.`);
      return [];
    }
    try {
      return groupSources(parseSkillLock(text, options.lockPath), options.ignore);
    } catch (error) {
      ctx.log(`${message(error)}. No skill PRs opened.`);
      return [];
    }
  }

  function dropOutdated(units: Map<string, SkillUnit>, ctx: WorkKindCtx): void {
    if (units.size === 0) return;
    ctx.origin.fetch();
    const sources = lockedSources(ctx);
    const prs = makePrs(ctx);
    for (const unit of units.values()) {
      const entry = sources.find(({ source }) => source === unit.source);
      const samePin =
        entry !== undefined &&
        (entry.pin.kind === "tag"
          ? unit.tag && entry.pin.ref === unit.from
          : !unit.tag && entry.lockedCommit === unit.lockedCommit);
      if (!samePin) {
        drop(units, unit, `${options.lockPath} has changed since its scan.`, ctx);
        continue;
      }
      const onBranch = prs.list(unit.branch);
      if (vetoedRefs(onBranch, unit.source).has(unit.to)) {
        drop(units, unit, "a closed PR vetoed it.", ctx);
        continue;
      }
      if (unit.action !== "notify") continue;
      const decision = decideNow(unit.source, unit.to, onBranch, ctx, prs);
      if (decision.action === "nothing") {
        drop(units, unit, `${decision.reason}.`, ctx);
        continue;
      }
      const { github: _saved, ...kept } = unit;
      units.set(unit.ref, { ...kept, ...target(decision) });
    }
  }

  function drop(
    units: Map<string, SkillUnit>,
    unit: SkillUnit,
    reason: string,
    ctx: WorkKindCtx,
  ): void {
    units.delete(unit.ref);
    ctx.log(`${unit.source}: dropped the saved update to ${shortRef(unit.to)}; ${reason}`);
  }

  function scan(ctx: WorkKindCtx): SkillUnit[] {
    const sources = lockedSources(ctx);
    const prs = makePrs(ctx);
    const scratch = mkdtempSync(join(tmpdir(), "phoebe-skill-scan-"));
    const units: SkillUnit[] = [];
    try {
      for (const [i, entry] of sources.entries()) {
        const dir = join(scratch, String(i));
        try {
          const unit = planSource(entry, ctx, prs, dir);
          if (unit !== null) units.push(unit);
        } catch (error) {
          ctx.log(`${entry.source}: scan failed; the other sources still run. ${message(error)}`);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return units;
  }

  function notify(unit: SkillUnit, pr: number, prs: SkillPrs, ctx: WorkKindRunCtx): void {
    prs.comment(pr, renderNewerComment(unit.source, unit.to));
    ctx.log(`PR #${pr} has commits from someone else; commented that ${shortRef(unit.to)} is out.`);
  }

  async function bump(
    unit: SkillUnit,
    ctx: WorkKindRunCtx,
    prs: SkillPrs,
    checkout: KindCheckout,
    engineScratch: string,
  ): Promise<void> {
    const { lockPath } = options;
    const { dir: tree, scratch } = checkout;
    const treeGit = unitGit(ctx.execution, tree);
    const disk = unitDisk(ctx.execution, tree);
    const inCheckout = { disk, repoDir: tree, lockPath };
    const base = (await treeGit(["rev-parse", "HEAD"])).trim();

    const upstream = checkoutUpstream({
      url: unit.url,
      target: unit.tag ? { tag: unit.to } : { commit: unit.to },
      lockedCommit: unit.lockedCommit,
      dir: join(engineScratch, "upstream"),
    });
    const report = await syncSource({
      checkout: inCheckout,
      source: unit.source,
      tag: unit.tag ? unit.to : null,
      ignore: options.ignore,
      upstream,
    });
    const guarded = await protectedPaths(inCheckout);
    const present: string[] = [];
    for (const path of guarded) if (await disk.exists(join(tree, path))) present.push(path);
    await treeGit(["add", "--all", "--", ...present]);
    if ((await treeGit(["diff", "--cached", "--name-only"])).trim() === "") {
      ctx.log(`${unit.source}@${shortRef(unit.to)} changes nothing here; no PR.`);
      return;
    }
    const convention = ctx.origin.titleConvention();
    await commit(
      treeGit,
      commitSubject(
        convention,
        bumpIntent(unit.source, unit.to),
        `Phoebe: update ${unit.source} skills to ${shortRef(unit.to)}`,
      ),
    );
    const synced = (await treeGit(["rev-parse", "HEAD"])).trim();

    const diffFile = join(scratch, "upstream.diff");
    const summaryFile = join(scratch, "summary.md");
    const flagsFile = join(scratch, "flags.md");
    await disk.write(diffFile, await treeGit(["diff", base, synced]));
    await ctx.agent.run({
      worktreeDir: tree,
      promptArgs: {
        SKILL_SOURCE: unit.source,
        FROM_REF: shortRef(unit.from),
        TO_REF: shortRef(unit.to),
        SYNCED_SKILLS: report.synced.map((s) => s.name).join(", ") || "(none)",
        RENAMED_SKILLS:
          report.synced
            .filter((s) => s.from !== null && s.from !== s.to)
            .map((s) => `${s.name}: ${s.from} → ${s.to}`)
            .join("; ") || "(none)",
        LOCK_PATH: lockPath,
        VENDORED_PATHS: guarded.join("\n"),
        DIFF_FILE: diffFile,
        SUMMARY_FILE: summaryFile,
        FLAGS_FILE: flagsFile,
      },
    });

    const reverted = await revertGuarded({ git: treeGit, disk, tree }, synced, guarded);
    if (reverted.length > 0) {
      ctx.log(
        `put back ${reverted.length} vendored path(s) the agent changed: ${reverted.join(", ")}`,
      );
    }
    await treeGit(["add", "--all"]);
    if ((await treeGit(["diff", "--cached", "--name-only", synced])).trim() !== "") {
      await commit(
        treeGit,
        commitSubject(
          convention,
          {
            type: "chore",
            scope: "skills",
            subject: `fix references to the ${unit.source} skills`,
          },
          `Phoebe: fix references to the ${unit.source} skills`,
        ),
      );
    }

    const mismatched = await hashMismatches(
      inCheckout,
      report.synced.map((s) => s.name),
    );
    if (mismatched.length > 0) {
      throw new Error(
        `vendored skill(s) ${mismatched.join(", ")} do not match their lock hash after the sync; nothing pushed.`,
      );
    }

    const flags = await readText(ctx, flagsFile);
    const summary = await readText(ctx, summaryFile);
    ctx.origin.fetch();
    const repoDir = ctx.config.paths.repoDir;
    const open = prs.list(unit.branch).find((pr) => pr.state === "open") ?? null;
    if (open !== null && hasForeignCommits(repoDir, ctx.config.defaultBranch, unit.branch)) {
      notify(unit, open.number, prs, ctx);
      return;
    }
    const onOrigin = originSha(repoDir, unit.branch);
    await checkout.push(unit.branch, { expected: onOrigin === null ? null : asSha(onOrigin) });

    const title = bumpTitle(convention, unit.source, unit.to);
    const body = renderBody({
      source: unit.source,
      from: unit.from,
      to: unit.to,
      lockPath,
      report,
      summary,
      flags,
      reverted,
    });
    if (open === null) {
      const number = prs.create({
        branch: unit.branch,
        base: ctx.config.defaultBranch,
        title,
        body,
        draft: flags !== null,
      });
      for (const label of options.labels) prs.addLabel(number, label);
      ctx.log(`opened PR #${number}${flags !== null ? " as a draft, with flagged lines" : ""}.`);
    } else {
      prs.edit(open.number, { title, body });
      ctx.agent.regradePr(asPrNumber(open.number));
      if (flags !== null && !open.isDraft) prs.markDraft(open.number);
      ctx.log(`refreshed PR #${open.number} to ${shortRef(unit.to)}.`);
    }
  }

  async function work(unit: SkillUnit, ctx: WorkKindRunCtx): Promise<void> {
    const prs = makePrs(ctx);
    if (unit.action === "notify") {
      notify(unit, unit.pr!.number, prs, ctx);
      return;
    }
    if (ctx.engineWorkspace === undefined) {
      throw new Error(`${SKILL_UPDATES_KIND_NAME} needs the engine's workspace.`);
    }
    const engineScratch = ctx.engineWorkspace.scratch;
    await ctx.agent.withCheckout((checkout) => bump(unit, ctx, prs, checkout, engineScratch));
  }

  return defineWorkKind<SkillUpdatesGathered, SkillUnit>({
    name: SKILL_UPDATES_KIND_NAME,
    oneShotEligible: true,
    wakeEvents: [],
    promptFile: SKILL_UPDATES_PROMPT_FILE,
    workspace: "scratch",
    usesExecutionBackend: true,
    unitKey: "none",
    report: {
      noun: "skill source(s)",
      describe: (unit) =>
        unit.action === "notify"
          ? `newer-ref note for ${unit.source} on PR #${unit.pr?.number}`
          : `skill update for ${unit.source} to ${shortRef(unit.to)}`,
    },

    async fetch(ctx) {
      const units = pendingUnits(ctx);
      if (scans.isDue(ctx)) {
        ctx.origin.fetch();
        scans.start(ctx);
        rechecked = true;
        units.clear();
        try {
          for (const unit of scan(ctx)) units.set(unit.ref, unit);
        } finally {
          save(ctx);
        }
      } else if (!rechecked) {
        dropOutdated(units, ctx);
        rechecked = true;
        save(ctx);
      }
      return { units: [...units.values()] };
    },

    select(gathered, ctx) {
      const skipped: { reason: string; count: number }[] = [];
      let inFlight = 0;
      let quarantined = 0;
      let unit: SkillUnit | null = null;
      for (const candidate of gathered.units) {
        if (ctx.inFlight.has(candidate.ref)) inFlight++;
        else if (ctx.quarantined.has(candidate.ref)) quarantined++;
        else unit ??= candidate;
      }
      if (inFlight > 0) skipped.push({ reason: "in flight", count: inFlight });
      if (quarantined > 0) skipped.push({ reason: "quarantined in memory", count: quarantined });
      return { unit, skipped, total: gathered.units.length };
    },

    async run(unit, ctx) {
      pendingUnits(ctx).delete(unit.ref);
      running.set(unit.ref, unit);
      try {
        await work(unit, ctx);
      } finally {
        running.delete(unit.ref);
        save(ctx);
      }
    },
  });
}

async function commit(git: UnitGit, subject: string): Promise<void> {
  await git(["commit", "--quiet", "--no-verify", "-m", subject]);
}

async function readText(ctx: WorkKindRunCtx, path: string): Promise<string | null> {
  const text = (await ctx.execution.files.read(path))?.toString("utf8").trim() ?? "";
  return text === "" ? null : text;
}

async function revertGuarded(
  { git, disk, tree }: { git: UnitGit; disk: UnitSkillDisk; tree: string },
  synced: string,
  guarded: readonly string[],
): Promise<string[]> {
  await git(["reset", "--quiet", "--soft", synced]);
  await git(["add", "--all"]);
  const changed = (await git(["diff", "--cached", "--name-only", "-z", synced]))
    .split("\0")
    .filter((p) => p !== "");
  const touched = guarded.filter((g) => changed.some((p) => p === g || p.startsWith(`${g}/`)));
  for (const path of touched) {
    await git(["rm", "--quiet", "-r", "--cached", "--ignore-unmatch", "--", path]);
    await disk.remove(join(tree, path));
    try {
      await git(["cat-file", "-e", `${synced}:${path}`]);
    } catch {
      continue;
    }
    await git(["checkout", synced, "--", path]);
  }
  return changed.filter((p) => touched.some((g) => p === g || p.startsWith(`${g}/`)));
}

/**
 * The catalog entry point: the loader hands a factory the resolved config and
 * the block's root options. Validation throws here, at registration, so a bad
 * block fails `phoebe pipelines` and the pipeline's boot rather than a scan.
 */
export default function skillUpdatesKind(
  config: PhoebeConfig,
  options: unknown,
): WorkKindDefinition<SkillUpdatesGathered, SkillUnit> {
  return createSkillUpdatesKind(
    config,
    resolveSkillUpdatesOptions(options, `kinds.${SKILL_UPDATES_KIND_NAME}`),
  );
}
