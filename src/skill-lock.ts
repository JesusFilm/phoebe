import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { UnitEntry } from "./execution-backend.ts";

/** The lock version whose hash recipe this module implements. */
export const SKILL_LOCK_VERSION = 2;

/** Where the lock and the vendored skills sit, relative to a repository root. */
export const SKILL_LOCK_FILE = "skills-lock.json";
export const SKILLS_DIR = ".agents/skills";

const SKIPPED_NAMES = new Set(["metadata.json"]);
const SKIPPED_DIRS = new Set([".git", "__pycache__", "__pypackages__"]);

export type SkillLockEntry = {
  source: string;
  ref?: string;
  sourceType?: string;
  skillPath?: string;
  computedHash: string;
  commit?: string;
};

export type SkillLock = {
  version: number;
  skills: Record<string, SkillLockEntry>;
};

type SkillFile = { path: string; content: Buffer };

/** The disk a skill folder is on, by absolute path. */
export type SkillDisk = {
  list(path: string): Promise<readonly UnitEntry[]>;
  read(path: string): Promise<Buffer>;
  /** The path with every link followed, or null when it leads nowhere. */
  realPath(path: string): Promise<string | null>;
};

const engineDisk: SkillDisk = {
  list: async (path) =>
    (await readdir(path, { withFileTypes: true })).map((entry) => ({
      name: entry.name,
      kind: entry.isFile() ? "file" : entry.isDirectory() ? "folder" : "other",
    })),
  read: (path) => readFile(path),
  realPath: (path) => realpath(path).catch(() => null),
};

export type SkillCheck =
  | { name: string; status: "matching"; expected: string }
  | { name: string; status: "modified"; expected: string; actual: string }
  | { name: string; status: "missing"; expected: string };

/** Read and validate `skills-lock.json` under `repoRoot`. */
export function readSkillLock(repoRoot: string): SkillLock {
  return parseSkillLock(readFileSync(join(repoRoot, SKILL_LOCK_FILE), "utf8"));
}

/**
 * Validate a lock's text. `label` names it in errors: a caller reading a lock
 * somewhere other than the repository root passes its own path.
 */
export function parseSkillLock(text: string, label: string = SKILL_LOCK_FILE): SkillLock {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`${label} is not a JSON object`);
  }
  const { version, skills } = parsed as { version?: unknown; skills?: unknown };
  if (version !== SKILL_LOCK_VERSION) {
    throw new Error(
      `${label} is version ${JSON.stringify(version)}, but only version ${SKILL_LOCK_VERSION} can be checked: ` +
        `its hash recipe is the only one implemented, so the skills-lock module needs updating for the new one`,
    );
  }
  if (typeof skills !== "object" || skills === null) {
    throw new Error(`${label} has no "skills" object`);
  }
  for (const [name, entry] of Object.entries(skills)) {
    const hash = (entry as { computedHash?: unknown } | null)?.computedHash;
    if (typeof hash !== "string") {
      throw new Error(`${label} entry "${name}" has no computedHash`);
    }
  }
  return { version, skills: skills as Record<string, SkillLockEntry> };
}

/**
 * The source of each skill a lock's text lists, by the skill's name. It reads a
 * lock of any version and leaves out an entry with no source, because it checks
 * no hash. Throws when the text is not a lock at all.
 */
export function parseSkillSources(text: string): Map<string, string> {
  const parsed: unknown = JSON.parse(text);
  const skills = (parsed as { skills?: unknown } | null)?.skills;
  if (typeof skills !== "object" || skills === null) {
    throw new Error('it has no "skills" object');
  }
  const sources = new Map<string, string>();
  for (const [name, entry] of Object.entries(skills)) {
    const source = (entry as { source?: unknown } | null)?.source;
    if (typeof source === "string" && source.trim() !== "") sources.set(name, source.trim());
  }
  return sources;
}

/**
 * Check every skill in the lock under `repoRoot` against its folder in
 * `.agents/skills/`. Skills on disk that the lock doesn't name are not checked.
 */
export async function verifySkills(repoRoot: string): Promise<SkillCheck[]> {
  const lock = readSkillLock(repoRoot);
  const check = async ([name, entry]: [string, SkillLockEntry]): Promise<SkillCheck> => {
    const expected = entry.computedHash;
    const dir = join(repoRoot, SKILLS_DIR, name);
    if (!isDirectory(dir)) {
      return { name, status: "missing", expected };
    }
    const actual = await hashSkillFolder(dir);
    return actual === expected
      ? { name, status: "matching", expected }
      : { name, status: "modified", expected, actual };
  };
  return await Promise.all(Object.entries(lock.skills).map(check));
}

/** The lock v2 `computedHash` of the skill folder at `dir`, on the engine's disk by default. */
export async function hashSkillFolder(dir: string, disk: SkillDisk = engineDisk): Promise<string> {
  const root = await disk.realPath(dir);
  if (root === null) throw new Error(`there is no skill folder at ${dir}`);
  const files = await collectFiles(disk, { real: root, relative: "" }, root, [root]);

  const entries = files.map((file) => ({
    path: Buffer.from(file.path.replaceAll("\\", "/")),
    content: file.content.includes(0) ? file.content : foldCrlf(file.content),
  }));
  entries.sort((a, b) => Buffer.compare(a.path, b.path));

  const hash = createHash("sha256");
  for (const { path, content } of entries) {
    hash.update(path);
    hash.update(`\0${content.length}\0`);
    hash.update(content);
  }
  return hash.digest("hex");
}

async function kindOf(disk: SkillDisk, real: string): Promise<UnitEntry["kind"]> {
  const siblings = await disk.list(dirname(real));
  return siblings.find((entry) => entry.name === basename(real))?.kind ?? "other";
}

async function followLink(
  disk: SkillDisk,
  path: string,
  root: string,
): Promise<{ real: string; kind: UnitEntry["kind"] } | null> {
  const real = await disk.realPath(path);
  if (real === root) return { real, kind: "folder" };
  if (real === null || !real.startsWith(root + sep)) return null;
  return { real, kind: await kindOf(disk, real) };
}

async function collectFiles(
  disk: SkillDisk,
  folder: { real: string; relative: string },
  root: string,
  ancestors: readonly string[],
): Promise<SkillFile[]> {
  const files: SkillFile[] = [];
  for (const { name, kind } of await disk.list(folder.real)) {
    if (SKIPPED_NAMES.has(name)) continue;
    const path = join(folder.real, name);
    const relative = folder.relative === "" ? name : `${folder.relative}/${name}`;
    const found = kind === "other" ? await followLink(disk, path, root) : { real: path, kind };
    if (found?.kind === "folder") {
      if (SKIPPED_DIRS.has(name) || ancestors.includes(found.real)) continue;
      const inner = { real: found.real, relative };
      files.push(...(await collectFiles(disk, inner, root, [...ancestors, found.real])));
    } else if (found?.kind === "file") {
      files.push({ path: relative, content: await disk.read(found.real) });
    }
  }
  return files;
}

function foldCrlf(content: Buffer): Buffer {
  if (!content.includes(0x0d)) return content;
  const out = Buffer.alloc(content.length);
  let length = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === 0x0d && content[i + 1] === 0x0a) continue;
    out[length++] = content[i]!;
  }
  return out.subarray(0, length);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
