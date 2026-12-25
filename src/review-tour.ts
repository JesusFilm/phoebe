import type { Sha } from "./branded.ts";
import type { RepoFiles } from "./pr-title.ts";

/** The most stops `set_pr_description` takes in one tour. */
export const MAX_TOUR_STOPS = 8;

/** One place in a pull request its author says to read first, and what was decided there. */
export type TourStop = { path: string; line: number; note: string };

/** A review tour whose stops were checked at `commit`, ready to render. */
export type ReviewTour = { stops: readonly TourStop[]; commit: Sha; repoSlug: string };

function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Split a tour into the stops a reviewer can open and the ones they cannot,
 * each of those with the reason. A stop is kept when `changedFiles` lists its
 * path and its line exists in `files`, the tree at the pushed commit. A check
 * that throws drops its stop: the tour never costs a unit its pull request.
 */
export function checkTourStops(
  stops: readonly TourStop[],
  opts: { changedFiles: () => readonly string[]; files: RepoFiles },
): { kept: TourStop[]; dropped: { stop: TourStop; reason: string }[] } {
  let changed: ReadonlySet<string> | null = null;
  const problemWith = ({ path, line }: TourStop): string | null => {
    changed ??= new Set(opts.changedFiles());
    if (!changed.has(path)) return "the pull request does not change that file";
    const text = opts.files.read(path);
    if (text === null) return "the pushed commit has no such file";
    const lines = lineCount(text);
    return line >= 1 && line <= lines ? null : `the file has ${lines} line(s)`;
  };
  const kept: TourStop[] = [];
  const dropped: { stop: TourStop; reason: string }[] = [];
  for (const stop of stops) {
    let reason: string | null;
    try {
      reason = problemWith(stop);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reason = `it could not be checked: ${message.trim().replace(/\s*\n\s*/g, " ")}`;
    }
    if (reason === null) kept.push(stop);
    else dropped.push({ stop, reason });
  }
  return { kept, dropped };
}

function urlPath(path: string): string {
  return path
    .split("/")
    .map((part) => encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29"))
    .join("/");
}

/** `text` as inline code, in a fence longer than any backtick run inside it. */
export function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * The `Review tour` section of a pull request body, or `null` with no stops.
 * Links carry `?plain=1`, without which GitHub renders a Markdown file and
 * ignores the line:
 * https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-a-permanent-link-to-a-code-snippet#linking-to-markdown
 */
export function renderReviewTour({ stops, commit, repoSlug }: ReviewTour): string | null {
  if (stops.length === 0) return null;
  const repo = `https://github.com/${repoSlug}`;
  const items = stops.map(
    ({ path, line, note }, i) =>
      `${i + 1}. [${codeSpan(`${path}:${line}`)}](${repo}/blob/${commit}/${urlPath(path)}?plain=1#L${line}): ${note}`,
  );
  return [
    "## Review tour",
    "",
    `Places to read first, linked at [\`${commit.slice(0, 7)}\`](${repo}/commit/${commit}).`,
    "",
    ...items,
  ].join("\n");
}
