import type { TitleIntent } from "../../src/pr-title.ts";
import { codeSpan } from "../../src/review-tour.ts";
import { shortRef } from "../skill-updates/body.ts";
import type { Merge } from "./merges.ts";
import type { CheckedConflict, Judged } from "./report.ts";

export const PR_TITLE = "Phoebe: correct docs that merged code made false";

/** What the pull request is about, for a repository with a title rule. */
export const PR_INTENT: TitleIntent = {
  type: "docs",
  subject: "correct docs that merged code made false",
};

const MARKER_RE = /<!--\s*phoebe-doc-updates\s+commit=([0-9a-f]{40})\s*-->/g;
const FOOTER_START = "<!-- phoebe-doc-updates-footer -->";
const PROSE_MAX = 600;
const LISTED_MAX = 50;
const BODY_MAX = 64_000;

/** The hidden line that identifies the kind's pull request and the last commit it read. */
export function renderMarker(commit: string): string {
  return `<!-- phoebe-doc-updates commit=${commit} -->`;
}

/** The commit a pull request body's marker names, or null. */
export function parseMarker(body: string): string | null {
  return [...body.matchAll(MARKER_RE)].at(-1)?.[1] ?? null;
}

/** `body` with its marker on `commit`. */
export function withMarker(body: string, commit: string): string {
  const bare = body.replaceAll(MARKER_RE, "").trimEnd();
  return `${bare}\n\n${renderMarker(commit)}\n`;
}

/** What one run did, as its pull request lists it. */
export type RunReport = {
  merges: readonly Merge[];
  judged: Judged;
  conflicts: readonly CheckedConflict[];
  /** Covered files left alone, and the open observer pull request that changes each. */
  held: readonly { path: string; pr: number }[];
};

function prose(value: string): string {
  const line = value.replace(/\s+/g, " ").replaceAll("<!--", "<!-").replaceAll("-->", "->").trim();
  return line.length > PROSE_MAX ? `${line.slice(0, PROSE_MAX - 1)}…` : line;
}

const code = (value: string) => codeSpan(prose(value));

function mergeName({ pr, sha }: Merge): string {
  return pr === null ? codeSpan(shortRef(sha)) : `#${pr} (${codeSpan(shortRef(sha))})`;
}

function listed(items: readonly string[], restIsIn = "the engine's log"): string {
  const shown = items.slice(0, LISTED_MAX).map((item) => `- ${item}`);
  const rest = items.length - shown.length;
  return [...shown, ...(rest > 0 ? [`- and ${rest} more, named in ${restIsIn}`] : [])].join("\n");
}

function corrections({ judged }: RunReport): string[] {
  return judged.kept.flatMap(({ path, proofs }) =>
    proofs.map(
      (proof) =>
        `${code(path)}: made false by ${mergeName(proof.merge)}, shown by ` +
        `${code(proof.code)}.${sentence(proof.why)}`,
    ),
  );
}

/** Every correction of one run with its proof, for the run's commit message, which has no limit. */
export function proofList(run: RunReport): string {
  return corrections(run)
    .map((item) => `- ${item}`)
    .join("\n");
}

const sentence = (value: string) => (value === "" ? "" : ` ${prose(value)}`);

function heading({ merges }: RunReport): string {
  const [first, last] = [merges[0]!, merges.at(-1)!];
  const span =
    first === last
      ? mergeName(first)
      : `${merges.length} merges, ${mergeName(first)} to ${mergeName(last)}`;
  return `## Read ${span}`;
}

function renderRun(run: RunReport): string {
  const parts = [heading(run)];
  parts.push("### Corrected\n\n" + listed(corrections(run), "this run's commit message"));
  if (run.conflicts.length > 0) {
    parts.push(
      "### Needs a decision\n\nMerged code breaks these written rules. The rules are unchanged. " +
        "Either the code or the rule has to change.\n\n" +
        listed(
          run.conflicts.map(
            (conflict) =>
              `${code(conflict.file)} says ${code(conflict.rule)}. ${mergeName(conflict.brokenBy)} ` +
              `breaks it${conflict.code === "" ? "" : ` in ${code(conflict.code)}`}.` +
              sentence(conflict.why),
          ),
        ),
    );
  }
  if (run.judged.reverted.length > 0) {
    parts.push(
      "### Edits reverted\n\nPhoebe reverted these edits, which the agent made.\n\n" +
        listed(run.judged.reverted.map(({ path, reason }) => `${code(path)}: ${prose(reason)}`)),
    );
  }
  if (run.held.length > 0) {
    parts.push(
      "### Left alone\n\nAn open observer pull request changes these files. The first run after " +
        "it closes reads the merges they missed.\n\n" +
        listed(run.held.map(({ path, pr }) => `${code(path)}, in #${pr}`)),
    );
  }
  return parts.join("\n\n");
}

const FOOTER = [
  FOOTER_START,
  "---",
  "Phoebe never merges this pull request. While it is open, later runs add commits to it. " +
    "Closing it unmerged turns these corrections down. They are proposed again only when a " +
    "later merge makes the text false again.",
].join("\n\n");

/** A new pull request's body, before {@link withRun} adds what the first run did. */
export const NEW_BODY =
  "Corrects statements in the docs that merged code has made false. Each file below names " +
  `the merge and the code that show it.\n\n${FOOTER}`;

const RUN_HEADING = /^(?=## Read )/m;
const OLDER_RUNS =
  "Older runs are not listed here. The commit each one added to this branch lists its corrections.";

/**
 * `body` with `run` added below what earlier runs listed. A body that would pass
 * {@link BODY_MAX} lists this run by count, then drops the oldest runs.
 */
export function withRun(body: string, run: RunReport): string {
  const at = body.lastIndexOf(FOOTER_START);
  const [before, after] = at === -1 ? [body, ""] : [body.slice(0, at), body.slice(at)];
  const [intro = "", ...earlier] = before.split(RUN_HEADING);
  const assemble = (parts: readonly string[]) =>
    [...parts, after]
      .map((part) => part.trimEnd())
      .filter((part) => part !== "")
      .join("\n\n");
  const full = assemble([before, renderRun(run)]);
  if (full.length <= BODY_MAX) return full;
  const short =
    `${heading(run)}\n\nThis run corrected ${run.judged.kept.length} file(s) and found ` +
    `${run.conflicts.length} broken rule(s). The list does not fit here. ` +
    "This run's commit message has each correction, and the engine's log has the rest.";
  let shortened = assemble([before, short]);
  const lead = intro.includes(OLDER_RUNS) ? [intro] : [intro, OLDER_RUNS];
  for (let dropped = 1; shortened.length > BODY_MAX && dropped <= earlier.length; dropped++) {
    shortened = assemble([...lead, ...earlier.slice(dropped), short]);
  }
  return shortened;
}
