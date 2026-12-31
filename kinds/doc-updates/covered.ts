import { posix } from "node:path";
import { firstMatch } from "../../src/path-glob.ts";
import { SKILL_LOCK_FILE, SKILLS_DIR } from "../../src/skill-lock.ts";
import { vendoredSkills } from "../observer/edit.ts";
import type { UnitGit } from "./unit-git.ts";

const SKILL_DIRS = [SKILLS_DIR, ".claude/skills"];
const ADR_FOLDER_RE = /(^|\/)(adrs?|(docs?|architecture)\/decisions)\//i;
const ADR_NAME_RE = /^adr[-_]?\d/i;
const CHANGELOG_FOLDER_RE = /(^|\/)changelogs?(\.d)?\//i;
const CHANGELOG_NAME_RE = /^(changelog.*|(changes|history)(\.[a-z]+)?)$/i;

/** A folder of vendored skills, and the skills in it that are vendored. `null` means all of them. */
export type VendoredFolder = { dir: string; names: ReadonlySet<string> | null };

function isAdr(path: string): boolean {
  return ADR_FOLDER_RE.test(path) || ADR_NAME_RE.test(posix.basename(path));
}

function isChangelog(path: string): boolean {
  return CHANGELOG_FOLDER_RE.test(path) || CHANGELOG_NAME_RE.test(posix.basename(path));
}

function isVendored(path: string, folders: readonly VendoredFolder[]): boolean {
  return folders.some(({ dir, names }) => {
    if (!path.startsWith(`${dir}/`)) return false;
    return names === null || names.has(path.slice(dir.length + 1).split("/")[0]!);
  });
}

/** Why `path` is never edited, whatever `paths` says, or null when it may be. */
export function neverEdited(path: string, vendored: readonly VendoredFolder[]): string | null {
  if (isAdr(path)) return "an ADR is never edited";
  if (isVendored(path, vendored)) return "a vendored skill is never edited";
  if (isChangelog(path)) return "a changelog is never edited";
  if (path.split("/").includes(".changeset")) return "a changeset is never edited";
  return null;
}

/** The docs of one commit: the ones the kind may correct, and why any other path is refused. */
export type CoveredDocs = {
  files: ReadonlySet<string>;
  refusal(path: string): string | null;
};

/** Read which files of `commit` the `patterns` cover. */
export async function coveredDocs(
  git: UnitGit,
  commit: string,
  patterns: readonly string[],
): Promise<CoveredDocs> {
  const entries = (await git.run(["ls-tree", "-r", "-z", commit]))
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return { mode: entry.slice(0, 6), path: entry.slice(tab + 1) };
    });
  const vendored: VendoredFolder[] = [];
  for (const { path } of entries) {
    if (posix.basename(path) !== SKILL_LOCK_FILE) continue;
    const names = vendoredSkills(await git.run(["show", `${commit}:${path}`]));
    for (const dir of SKILL_DIRS) {
      vendored.push({ dir: posix.join(posix.dirname(path), dir), names });
    }
  }
  const modes = new Map(entries.map(({ path, mode }) => [path, mode]));

  const refusal = (path: string): string | null => {
    const never = neverEdited(path, vendored);
    if (never !== null) return never;
    if (firstMatch(path, patterns) === null) return "`paths` does not cover it";
    const mode = modes.get(path);
    if (mode === undefined) return "the kind creates no files";
    return mode.startsWith("100") ? null : "a symlink is not edited";
  };
  return {
    files: new Set(entries.map(({ path }) => path).filter((path) => refusal(path) === null)),
    refusal,
  };
}
