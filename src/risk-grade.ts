import { MARKER_TEXT } from "../kinds/dependencies/fingerprint.ts";
import type { FiledCandidate } from "../kinds/dependencies/issue-body.ts";
import type { PreReviewResult, RiskGradeResult } from "./contracts/unit-record.ts";
import { codeSpan } from "./review-tour.ts";

/** A tenant's `risk` block with its defaults filled. */
export type RiskRules = {
  high: readonly string[];
  low: readonly string[];
  lowMaxLines: number;
};

/** One file a pull request changes. `lines` is added plus deleted, 0 for a binary file. */
export type TouchedFile = {
  path: string;
  /** The path a rename moved the file from. */
  previousPath?: string;
  lines: number;
};

const SECTION_START = "<!-- phoebe-risk -->";
const SECTION_END = "<!-- /phoebe-risk -->";
const SECTION_RE = /<!-- phoebe-risk -->[\s\S]*?<!-- \/phoebe-risk -->/g;
const DEPENDENCY_MARKER_AT_END_RE = new RegExp(`<!--\\s*${MARKER_TEXT}\\s[^>]*-->\\s*$`);
const SHOWN_MAX = 120;

const MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  "Cargo.toml",
  "pyproject.toml",
]);
const REQUIREMENTS_RE = /^requirements[\w.-]*\.txt$/;
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "Cargo.lock",
  "Gemfile.lock",
  "Package.resolved",
  "Pipfile.lock",
  "Podfile.lock",
  "bun.lock",
  "bun.lockb",
  "composer.lock",
  "deno.lock",
  "flake.lock",
  "go.sum",
  "gradle.lockfile",
  "mix.lock",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "packages.lock.json",
  "pdm.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "pubspec.lock",
  "uv.lock",
  "yarn.lock",
]);

function closingBracket(pattern: string, open: number): number {
  const first = pattern[open + 1] === "!" || pattern[open + 1] === "^" ? open + 2 : open + 1;
  return pattern.indexOf("]", first + 1);
}

function literal(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

function bracketSource(group: string): string {
  const body = group.slice(1, -1).replaceAll("\\", "\\\\").replaceAll("[", "\\[");
  const oneChar = `(?!/)[${body.replace(/^!/, "^")}]`;
  try {
    new RegExp(oneChar);
    return `(?:${oneChar}|${literal(group)})`;
  } catch {
    return literal(group);
  }
}

function skipQuoted(pattern: string, at: number): number {
  if (pattern[at] === "\\") return at + 1;
  if (pattern[at] !== "[") return at;
  const close = closingBracket(pattern, at);
  return close === -1 ? at : close;
}

function braceGroup(pattern: string, open: number): { end: number; options: string[] } | null {
  const options: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else i = skipQuoted(pattern, i);
    if ((char === "," && depth === 1) || depth === 0) {
      options.push(pattern.slice(from, i));
      from = i + 1;
    }
    if (depth === 0) return options.length > 1 ? { end: i, options } : null;
  }
  return null;
}

function expandBraces(pattern: string): string[] {
  for (let i = 0; i < pattern.length; i++) {
    const group = pattern[i] === "{" ? braceGroup(pattern, i) : null;
    if (group !== null) {
      const [before, after] = [pattern.slice(0, i), pattern.slice(group.end + 1)];
      return group.options.flatMap((option) => expandBraces(`${before}${option}${after}`));
    }
    i = skipQuoted(pattern, i);
  }
  return [pattern];
}

function globRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    const atSegmentStart = i === 0 || pattern[i - 1] === "/";
    if (char === "\\" && i + 1 < pattern.length) {
      source += literal(pattern[++i]!);
    } else if (atSegmentStart && pattern.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (char === "*") {
      let end = i;
      while (pattern[end + 1] === "*") end++;
      const wholeSegment = atSegmentStart && end > i && end === pattern.length - 1;
      source += wholeSegment ? ".*" : "[^/]*";
      i = end;
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[" && closingBracket(pattern, i) !== -1) {
      const close = closingBracket(pattern, i);
      source += bracketSource(pattern.slice(i, close + 1));
      i = close;
    } else {
      source += literal(char);
    }
  }
  return new RegExp(`^${source}$`, "s");
}

function firstMatch(path: string, patterns: readonly string[]): string | null {
  const matches = (pattern: string): boolean =>
    expandBraces(pattern).some((expanded) => globRegExp(expanded).test(path));
  return patterns.find(matches) ?? null;
}

function shown(text: string): string {
  const line = text
    .replace(/\p{Cc}+/gu, " ")
    .replaceAll("<!--", "<!-")
    .replaceAll("-->", "->");
  const cut =
    line.length <= SHOWN_MAX
      ? line
      : `${line.slice(0, SHOWN_MAX / 2)}…${line.slice(1 - SHOWN_MAX / 2)}`;
  return codeSpan(cut);
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function pathsOf({ path, previousPath }: TouchedFile): string[] {
  return previousPath === undefined ? [path] : [previousPath, path];
}

function gradePaths(files: readonly TouchedFile[], rules: RiskRules): RiskGradeResult {
  const paths = files.flatMap(pathsOf);
  for (const path of paths) {
    const pattern = firstMatch(path, rules.high);
    if (pattern !== null)
      return { grade: "high", rule: `${shown(path)} matches ${shown(pattern)}` };
  }
  const outside = paths.filter((path) => firstMatch(path, rules.low) === null);
  if (outside.length === paths.length) {
    return { grade: "medium", rule: "No rule placed this pull request" };
  }
  if (outside.length > 0) {
    return { grade: "medium", rule: `${shown(outside[0]!)} matches no \`low\` pattern` };
  }
  const lines = files.reduce((sum, file) => sum + file.lines, 0);
  if (lines > rules.lowMaxLines) {
    return {
      grade: "medium",
      rule: `${counted(lines, "changed line")} is over the \`lowMaxLines\` of ${rules.lowMaxLines}`,
    };
  }
  return {
    grade: "low",
    rule: `Every path matches a \`low\` pattern, in ${counted(lines, "changed line")}`,
  };
}

function isSmallUpdate({ updateType, depType }: FiledCandidate): boolean {
  return updateType === "minor" ? depType === "dev" : updateType !== "major";
}

function gradeCandidates(candidates: readonly FiledCandidate[]): RiskGradeResult {
  if (candidates.length === 0) {
    return { grade: "medium", rule: "The dependency updates could not be read from the issue" };
  }
  const big = candidates.find((candidate) => !isSmallUpdate(candidate));
  if (big !== undefined) {
    return {
      grade: "medium",
      rule: `${shown(big.package)} is a \`${big.updateType}\` update of a \`${big.depType}\` dependency`,
    };
  }
  return {
    grade: "low",
    rule:
      "Every dependency update is a `lockfile`, `pin`, `digest` or `patch` one, or a `minor` one " +
      "on a `dev` dependency",
  };
}

function isManifestOrLockfile(path: string, candidates: readonly FiledCandidate[]): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    MANIFEST_NAMES.has(name) ||
    LOCKFILE_NAMES.has(name) ||
    REQUIREMENTS_RE.test(name) ||
    candidates.some(({ workspace }) => workspace === path)
  );
}

function gradeDependencies(
  files: readonly TouchedFile[],
  rules: RiskRules,
  candidates: readonly FiledCandidate[],
): RiskGradeResult {
  const updates = gradeCandidates(candidates);
  if (candidates.length === 0) {
    const all = gradePaths(files, rules);
    return all.grade === "high" ? all : updates;
  }
  const others = files.filter(
    (file) => !pathsOf(file).every((path) => isManifestOrLockfile(path, candidates)),
  );
  if (others.length === 0) return updates;
  const rest = gradePaths(others, rules);
  if (rest.grade === "high" || updates.grade === "low") {
    return rest.grade === "low" ? { grade: "low", rule: `${updates.rule}. ${rest.rule}` } : rest;
  }
  return updates;
}

function openObjections({ state, rejected, unanswered }: PreReviewResult): string | null {
  if (state === "unfinished") return "Its pre-review did not finish";
  const left = [
    ...(rejected > 0 ? [`${rejected} rejected`] : []),
    ...(unanswered > 0 ? [`${unanswered} unanswered`] : []),
  ];
  if (left.length === 0) return null;
  return `Its pre-review left ${left.join(" and ")} objection${rejected + unanswered === 1 ? "" : "s"}`;
}

/**
 * Grade a pull request from its whole diff. `candidates` is given only for a
 * pull request of the `dependencies` kind. It is empty when none could be read,
 * and the path rules can then still make the grade high. `preReview` can turn a low into a medium and nothing else.
 */
export function gradeRisk(opts: {
  files: readonly TouchedFile[];
  rules: RiskRules;
  candidates?: readonly FiledCandidate[];
  preReview?: PreReviewResult;
}): RiskGradeResult {
  const { files, rules, candidates, preReview } = opts;
  const result =
    candidates === undefined
      ? gradePaths(files, rules)
      : gradeDependencies(files, rules, candidates);
  const objections = preReview === undefined ? null : openObjections(preReview);
  return result.grade === "low" && objections !== null
    ? { grade: "medium", rule: objections }
    : result;
}

/** The pull request body's risk line, between the markers the engine finds it by. */
export function riskLine({ grade, rule }: RiskGradeResult, commit: string): string {
  const text = `Risk: ${grade}. ${rule}. Graded at \`${commit.slice(0, 7)}\`.`;
  return `${SECTION_START}\n\n${text}\n\n${SECTION_END}`;
}

/** The risk line `body` holds, markers included, or `null` when it holds none. */
export function riskLineOf(body: string): string | null {
  return body.match(SECTION_RE)?.[0] ?? null;
}

/**
 * `body` with `line` as its one risk line. A line already there is replaced
 * where it stands. A new one goes before `trailer`, or before a dependency
 * marker that ends the body, or last.
 */
export function withRiskLine(body: string, line: string, trailer?: string): string {
  const standing = body.search(SECTION_RE);
  const trailing =
    trailer === undefined ? body.search(DEPENDENCY_MARKER_AT_END_RE) : body.lastIndexOf(trailer);
  const at = standing !== -1 ? standing : trailing !== -1 ? trailing : body.length;
  const without = (part: string): string => part.replaceAll(SECTION_RE, "").trim();
  return [without(body.slice(0, at)), line, without(body.slice(at))]
    .filter((part) => part !== "")
    .join("\n\n");
}
