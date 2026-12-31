import { isRecord } from "../dependencies/options.ts";
import type { Merge } from "./merges.ts";

/** The file the agent writes its proof and conflicts to. */
export const REPORT_FILE = "report.json";

/** The agent's proof for one edit: the merge that made the text false, and the code that shows it. */
export type Proof = { file: string; merge: string; code: string; why: string };

/** A written rule that merged code breaks. */
export type Conflict = { file: string; rule: string; merge: string; code: string; why: string };

export type Report = { edits: Proof[]; conflicts: Conflict[] };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function repoPath(value: unknown): string {
  return text(value)
    .replace(/^\.\//, "")
    .replace(/(:\d+(-\d+)?|#L\d+(-L\d+)?)$/, "")
    .replace(/\/+$/, "");
}

function entries(value: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const list = value[key];
  if (!Array.isArray(list)) throw new Error(`${REPORT_FILE} has no \`${key}\` array.`);
  return list.filter(isRecord);
}

/**
 * Read the agent's report. One that is not JSON or lacks an array throws, which
 * fails the run: nothing in it can be checked. A field an entry leaves out reads
 * as empty, and the checks refuse it.
 */
export function parseReport(raw: string): Report {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `${REPORT_FILE} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(value)) throw new Error(`${REPORT_FILE} is not a JSON object.`);
  return {
    edits: entries(value, "edits").map((entry) => ({
      file: repoPath(entry["file"]),
      merge: text(entry["merge"]),
      code: repoPath(entry["code"]),
      why: text(entry["why"]),
    })),
    conflicts: entries(value, "conflicts").map((entry) => ({
      file: repoPath(entry["file"]),
      rule: text(entry["rule"]),
      merge: text(entry["merge"]),
      code: repoPath(entry["code"]),
      why: text(entry["why"]),
    })),
  };
}

/** The merge a report names, by a commit hash of 7 or more characters or by `#<pull request>`. */
export function findMerge(merges: readonly Merge[], name: string): Merge | null {
  const pr = /^#(\d+)$/.exec(name);
  if (pr !== null) return merges.find((merge) => merge.pr === Number(pr[1])) ?? null;
  if (!/^[0-9a-f]{7,40}$/i.test(name)) return null;
  return merges.find(({ sha }) => sha.startsWith(name.toLowerCase())) ?? null;
}

/** A proof that held up, with the merge it names. */
export type CheckedProof = { merge: Merge; code: string; why: string };

/** A conflict whose merge the run read. */
export type CheckedConflict = Conflict & { brokenBy: Merge };

/** One path the agent changed, as git reports it. */
export type Edit = { path: string; status: string; oldMode: string; newMode: string };

export type Judged = {
  kept: { path: string; proofs: CheckedProof[] }[];
  reverted: { path: string; reason: string }[];
};

/** What an edit is checked against. */
export type EditChecks = {
  report: Report;
  merges: readonly Merge[];
  /** The files a merge was read for, or `null` for every covered file. */
  onlyFor(sha: string): readonly string[] | null;
  /** Why the kind may not edit `path` at all, or null. */
  refusal(path: string): string | null;
  /** Files an open observer pull request changes, and its number. */
  held: ReadonlyMap<string, number>;
  /** Whether the default branch has a file or folder at `path`. */
  onDefaultBranch(path: string): Promise<boolean>;
  /** A file's text before and after the agent's edit. */
  textOf(path: string): Promise<{ before: string; after: string }>;
};

async function checkProof(proof: Proof, checks: EditChecks): Promise<CheckedProof | string> {
  const { file, code } = proof;
  const merge = findMerge(checks.merges, proof.merge);
  const readFor = merge === null ? [] : checks.onlyFor(merge.sha);
  if (merge === null || (readFor !== null && !readFor.includes(file))) {
    return `its proof names merge ${JSON.stringify(proof.merge)}, which this run did not read for it`;
  }
  if (code === "" || code === file) return "its proof names no code";
  const removed = merge.changes.some(
    ({ status, path }) => status === "D" && (path === code || path.startsWith(`${code}/`)),
  );
  if (!removed && !(await checks.onDefaultBranch(code))) {
    return (
      `its proof names ${JSON.stringify(code)}, which is not on the default branch and ` +
      "was not removed by that merge"
    );
  }
  return { merge, code, why: proof.why };
}

const flatLines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");

function linesHolding(text: string, rule: string): string[] {
  const words = rule.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return [...text.matchAll(new RegExp(words.join("\\s+"), "g"))].map((match) => {
    const start = text.lastIndexOf("\n", match.index) + 1;
    const end = text.indexOf("\n", match.index + match[0].length);
    return text.slice(start, end === -1 ? text.length : end);
  });
}

async function changesReportedRule(path: string, checks: EditChecks): Promise<boolean> {
  const rules = checks.report.conflicts
    .filter(({ file, rule }) => file === path && rule !== "")
    .map(({ rule }) => rule);
  if (rules.length === 0) return false;
  const text = await checks.textOf(path);
  const [before, after] = [flatLines(text.before), flatLines(text.after)];
  return rules.some((rule) =>
    linesHolding(before, rule).some((lines) => !`\n${after}\n`.includes(`\n${lines}\n`)),
  );
}

async function refuse(edit: Edit, checks: EditChecks): Promise<string | null> {
  const { path } = edit;
  if (edit.status === "A") return "the kind creates no files";
  const refusal = checks.refusal(path);
  if (refusal !== null) return refusal;
  const holder = checks.held.get(path);
  if (holder !== undefined) return `the open observer pull request #${holder} changes it`;
  if (edit.status === "D") return "the kind deletes no files";
  if (edit.oldMode !== edit.newMode) return "its file mode changed";
  if (await changesReportedRule(path, checks)) {
    return "it changed a rule reported under Needs a decision";
  }
  return null;
}

/** Decide which of the agent's edits stay. An edit stays when at least one proof for its file holds up. */
export async function judgeEdits(edits: readonly Edit[], checks: EditChecks): Promise<Judged> {
  const judged: Judged = { kept: [], reverted: [] };
  for (const edit of edits) {
    const { path } = edit;
    const refusal = await refuse(edit, checks);
    if (refusal !== null) {
      judged.reverted.push({ path, reason: refusal });
      continue;
    }
    const results: (CheckedProof | string)[] = [];
    for (const proof of checks.report.edits) {
      if (proof.file === path) results.push(await checkProof(proof, checks));
    }
    const proofs = results.filter((result) => typeof result !== "string");
    if (proofs.length > 0) judged.kept.push({ path, proofs });
    else {
      const problem = results.find((result) => typeof result === "string");
      judged.reverted.push({ path, reason: problem ?? "the agent gave no proof for it" });
    }
  }
  return judged;
}
