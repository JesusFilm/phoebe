import { posix } from "node:path";
import { parseSkillSources, SKILL_LOCK_FILE } from "../../../src/skill-lock.ts";
import { byText, mergeCandidates, normalizeVersionForKey, type Candidate } from "../candidate.ts";

/** Reads a file of the checkout by its path in it, or null when it is not there. */
export type LockReader = {
  read(path: string): Promise<Buffer | null>;
  log(line: string): void;
};

async function readSources(path: string, reader: LockReader): Promise<ReadonlyMap<string, string>> {
  try {
    const text = await reader.read(path);
    return text === null ? new Map() : parseSkillSources(text.toString("utf8"));
  } catch (error) {
    reader.log(
      `agent source: could not read ${path}, so its skills keep the names the agent gave them. ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return new Map();
  }
}

function named(candidate: Candidate, sources: ReadonlyMap<string, string>): Candidate | null {
  const known = new Set(sources.values());
  const source = known.has(candidate.package) ? candidate.package : sources.get(candidate.package);
  if (source === undefined) return null;
  const aliases = [...sources]
    .filter(([name, from]) => from === source && name !== source)
    .map(([name]) => name)
    .sort(byText);
  return { ...candidate, package: source, aliases };
}

/**
 * Name each skill from a `skills-lock.json` by its entry's `source`, whether
 * the agent wrote the source or the entry's key, and keep the keys as aliases.
 * Skills from one source that move to one target become one candidate. A name
 * the lock does not have, and every candidate from another manifest, comes back
 * as it was.
 */
export async function nameSkillsBySource(
  candidates: readonly Candidate[],
  reader: LockReader,
): Promise<Candidate[]> {
  const locks = new Map<string, ReadonlyMap<string, string>>();
  for (const { workspace } of candidates) {
    if (posix.basename(workspace) !== SKILL_LOCK_FILE || locks.has(workspace)) continue;
    locks.set(workspace, await readSources(workspace, reader));
  }

  const result: Candidate[] = [];
  const skillAt = new Map<string, number>();
  for (const candidate of candidates) {
    const skill = named(candidate, locks.get(candidate.workspace) ?? new Map());
    if (skill === null) {
      result.push(candidate);
      continue;
    }
    const key = JSON.stringify([
      skill.package,
      skill.workspace,
      normalizeVersionForKey(skill.target),
    ]);
    const at = skillAt.get(key);
    if (at === undefined) {
      skillAt.set(key, result.push(skill) - 1);
    } else {
      result[at] = mergeCandidates(result[at]!, skill);
    }
  }
  return result;
}
