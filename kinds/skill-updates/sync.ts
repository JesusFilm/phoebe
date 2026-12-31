import { join, posix } from "node:path";
import { OutsideUnitError } from "../../src/execution-backend.ts";
import {
  hashSkillFolder,
  parseSkillLock,
  SKILLS_DIR,
  type SkillLock,
  type SkillLockEntry,
} from "../../src/skill-lock.ts";
import { isCommitSha, parseTag } from "./plan.ts";
import type { UnitSkillDisk } from "./unit-disk.ts";
import type { Upstream } from "./upstream.ts";

/** One synced skill: where it sat upstream before and after, and whether its files changed. */
export type SyncedSkill = {
  name: string;
  from: string | null;
  to: string;
  changed: boolean;
};

export type SyncReport = {
  synced: SyncedSkill[];
  /** Vendored skills no longer upstream at all; left at the ref they were on. */
  removed: string[];
  /** Vendored skills whose folder name upstream matches more than one path. */
  ambiguous: { name: string; paths: string[] }[];
  /** Skills upstream has now that it did not have at the locked commit, and this repo does not vendor. */
  added: string[];
  /** Skills upstream dropped that this repo does not vendor. */
  dropped: string[];
  /** Whether `added` and `dropped` could be worked out at all. */
  previousKnown: boolean;
  /** Vendored skills whose files already did not match the lock, now overwritten. */
  localEditsDiscarded: string[];
  /** Locked skills from this source `ignore` left untouched. */
  ignored: string[];
};

/** The vendored folder of skill `name`, relative to the repository root. */
export function vendoredDir(lockPath: string, name: string): string {
  return posix.join(posix.dirname(lockPath), SKILLS_DIR, name);
}

/** The checkout a sync works in, and where its lock is, relative to it. */
export type SyncedCheckout = { disk: UnitSkillDisk; repoDir: string; lockPath: string };

/** Read the checkout's lock, refusing any version but 2. */
export async function readLockAt({ disk, repoDir, lockPath }: SyncedCheckout): Promise<SkillLock> {
  return parseSkillLock((await disk.read(join(repoDir, lockPath))).toString("utf8"), lockPath);
}

function locate(
  upstream: Upstream,
  name: string,
  skillPath: string | undefined,
): { path: string } | { missing: true } | { ambiguous: string[] } {
  if (skillPath !== undefined && posix.basename(skillPath) === "SKILL.md") {
    const all = [...upstream.skills.values()].flat();
    if (all.includes(skillPath)) return { path: skillPath };
  }
  const folderName =
    skillPath !== undefined && posix.dirname(skillPath) !== "."
      ? posix.basename(posix.dirname(skillPath))
      : name;
  const hits = upstream.skills.get(folderName) ?? [];
  if (hits.length === 0) return { missing: true };
  if (hits.length > 1) return { ambiguous: hits };
  return { path: hits[0]! };
}

async function matchesLock(
  disk: UnitSkillDisk,
  dir: string,
  entry: SkillLockEntry,
): Promise<boolean> {
  try {
    return (await hashSkillFolder(dir, disk)) === entry.computedHash;
  } catch (error) {
    if (error instanceof OutsideUnitError) return false;
    throw error;
  }
}

/**
 * Sync every skill of `source` that `ignore` does not name, in the unit's
 * checkout, from `upstream` on the engine's disk, and write the lock back.
 * `tag` is the release the source moves to; a SHA-pinned source passes null and
 * keeps its entries' `ref` as it is, except a `ref` that is a commit SHA, which
 * moves with `commit`.
 */
export async function syncSource(opts: {
  checkout: SyncedCheckout;
  source: string;
  tag: string | null;
  ignore: readonly string[];
  upstream: Upstream;
}): Promise<SyncReport> {
  const { checkout, source, upstream } = opts;
  const { disk, repoDir, lockPath } = checkout;
  const lock = await readLockAt(checkout);
  const report: SyncReport = {
    synced: [],
    removed: [],
    ambiguous: [],
    added: [],
    dropped: [],
    previousKnown: upstream.previous !== null,
    localEditsDiscarded: [],
    ignored: [],
  };

  const vendoredNames = new Set<string>();
  for (const [name, entry] of Object.entries(lock.skills).sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.source !== source) continue;
    vendoredNames.add(name);
    if (entry.skillPath !== undefined && posix.dirname(entry.skillPath) !== ".") {
      vendoredNames.add(posix.basename(posix.dirname(entry.skillPath)));
    }
    if (opts.ignore.includes(name)) {
      report.ignored.push(name);
      continue;
    }
    const found = locate(upstream, name, entry.skillPath);
    if ("missing" in found) {
      report.removed.push(name);
      continue;
    }
    if ("ambiguous" in found) {
      report.ambiguous.push({ name, paths: found.ambiguous });
      continue;
    }

    const target = join(repoDir, vendoredDir(lockPath, name));
    if ((await disk.exists(target)) && !(await matchesLock(disk, target, entry))) {
      report.localEditsDiscarded.push(name);
    }
    await disk.replaceFolder(join(upstream.dir, posix.dirname(found.path)), target);
    const hash = await hashSkillFolder(target, disk);
    report.synced.push({
      name,
      from: entry.skillPath ?? null,
      to: found.path,
      changed: hash !== entry.computedHash,
    });
    if (entry.ref !== undefined && isCommitSha(entry.ref)) {
      entry.ref = upstream.commit;
    } else if (opts.tag !== null && (entry.ref === undefined || parseTag(entry.ref) !== null)) {
      entry.ref = opts.tag;
    }
    entry.commit = upstream.commit;
    entry.skillPath = found.path;
    entry.computedHash = hash;
  }

  if (upstream.previous !== null) {
    const before = new Set(upstream.previous.keys());
    const after = new Set(upstream.skills.keys());
    report.added = [...after].filter((n) => !before.has(n) && !vendoredNames.has(n)).sort();
    report.dropped = [...before].filter((n) => !after.has(n) && !vendoredNames.has(n)).sort();
  }

  await disk.write(join(repoDir, lockPath), `${JSON.stringify(lock, null, 2)}\n`);
  return report;
}

/**
 * The lock and every vendored folder it names, relative to the repository
 * root: the paths the agent pass may not change.
 */
export async function protectedPaths(checkout: SyncedCheckout): Promise<string[]> {
  const { lockPath } = checkout;
  const lock = await readLockAt(checkout);
  return [lockPath, ...Object.keys(lock.skills).map((name) => vendoredDir(lockPath, name))];
}

/** The synced skills whose vendored folder does not hash to its lock entry. */
export async function hashMismatches(
  checkout: SyncedCheckout,
  names: readonly string[],
): Promise<string[]> {
  const { disk, repoDir, lockPath } = checkout;
  const lock = await readLockAt(checkout);
  const mismatched: string[] = [];
  for (const name of names) {
    const entry = lock.skills[name];
    const dir = join(repoDir, vendoredDir(lockPath, name));
    const matches =
      entry !== undefined && (await disk.exists(dir)) && (await matchesLock(disk, dir, entry));
    if (!matches) mismatched.push(name);
  }
  return mismatched;
}
