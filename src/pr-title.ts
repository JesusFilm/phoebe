import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StartProcess } from "./execution-backend.ts";
import { runToEnd, type CommandEnd } from "./run-to-end.ts";

/** The types `@commitlint/config-conventional` allows. */
export const CONVENTIONAL_TYPES: readonly string[] = [
  "build",
  "chore",
  "ci",
  "docs",
  "feat",
  "fix",
  "perf",
  "refactor",
  "revert",
  "style",
  "test",
];

/** The types `@commitlint/config-angular` allows: the conventional set without `chore`. */
export const ANGULAR_TYPES: readonly string[] = CONVENTIONAL_TYPES.filter(
  (type) => type !== "chore",
);

/** The header limit both shared commitlint presets set. */
export const DEFAULT_HEADER_MAX_LENGTH = 100;

/**
 * Room a title leaves under the header limit for the ` (#12345)` GitHub
 * appends to a squash commit, or the ` #(12345)` a Danger title check adds
 * before it lints.
 */
export const PR_NUMBER_ROOM = 10;

/** No title rule found: every title passes, and Phoebe keeps its `Phoebe:` titles. */
export type FreeTitles = { style: "free" };

/** The repository asks for Conventional Commits titles (`<type>(<scope>): <subject>`). */
export type ConventionalTitles = {
  style: "conventional";
  /** Where the rule came from, as a reader would look for it: `commitlint.config.js`, `AGENTS.md`. */
  sources: readonly string[];
  types: readonly string[];
  /** The scopes a `scope-enum` allows, or `null` when any scope goes. */
  scopes: readonly string[] | null;
  /** Every title needs a scope: `scope-empty` set to `never`, or a title action's `requireScope`. */
  scopeRequired: boolean;
  maxLength: number;
  /** The subject may not be sentence case, start case or upper case, as config-conventional says. */
  lowercaseSubject: boolean;
  /** CI lints the commits on a branch too, so commit subjects follow the same rule. */
  commitsLinted: boolean;
  /** The repository has a commitlint config, so its own `commitlint` can check a title once installed. */
  commitlint: boolean;
};

export type TitleConvention = FreeTitles | ConventionalTitles;

export const FREE_TITLES: FreeTitles = { style: "free" };

/** Read access to one revision of a repository: a checkout on disk, or a tree in the hub clone. */
export type RepoFiles = {
  /** The names directly under `dir` (`""` is the root), or an empty list when it is absent. */
  list(dir: string): readonly string[];
  /** The file's text, or `null` when it is absent. */
  read(path: string): string | null;
};

/** What a title is about, before a convention renders it. `breaking` renders the `!` before the colon. */
export type TitleIntent = { type: string; scope?: string; breaking?: boolean; subject: string };

const HEADER_RE = /^([A-Za-z]+)(?:\(([^()\r\n]*)\))?(!)?: (\S.*)$/;
const LEGACY_PREFIX_RE = /^(?:phoebe|observer)\s*:\s*/i;
const COMMITLINT_FILE_RE =
  /^(?:commitlint\.config\.[cm]?[jt]s|\.commitlintrc(?:\.(?:json|ya?ml|[cm]?[jt]s))?)$/;
const DANGERFILE_RE = /^dangerfile\.[cm]?[jt]s$/;
const WORKFLOW_FILE_RE = /\.ya?ml$/;
const TITLE_ACTION_RE =
  /amannn\/action-semantic-pull-request|ytanikin\/pr-conventional-commits|aslafy-z\/conventional-pr-title-action/;
const TITLE_COMMITLINT_RE =
  /pull_request\.title[^\n]*commitlint|commitlint[^\n]*pull_request\.title/;
const COMMITS_LINTED_RE =
  /wagoid\/commitlint-github-action|commitlint\s[^\n]*--(?:from|last)\b|validateSingleCommit:\s*['"]?true\b/;
const REQUIRE_SCOPE_RE = /requireScope:\s*['"]?true\b/;
const DOC_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  ".github/CONTRIBUTING.md",
  "docs/CONTRIBUTING.md",
  ".github/pull_request_template.md",
];
const DOC_RULE_RE = /conventional[ -]commits?\b|semantic (?:pr|pull request) titles?/i;
const MERGED_SAMPLE_MIN = 5;
const MERGED_SHARE_MIN = 0.8;

function ruleArray(text: string, rule: string): string[] | null {
  const match = new RegExp(
    `['"]?${rule}['"]?\\s*:\\s*\\[\\s*(\\d)\\s*,\\s*['"]?(always|never)['"]?\\s*,\\s*\\[([^\\]]*)\\]`,
  ).exec(text);
  if (match === null || match[1] === "0" || match[2] !== "always") return null;
  const items = match[3]!
    .split(",")
    .map((item) => item.trim().replace(/^['"`]|['"`]$/g, ""))
    .filter((item) => item !== "");
  return items.length > 0 ? items : null;
}

function headerMaxLength(text: string): number | null {
  const match =
    /['"]?header-max-length['"]?\s*:\s*\[\s*(\d)\s*,\s*['"]?always['"]?\s*,\s*(\d+)/.exec(text);
  if (match === null || match[1] === "0") return null;
  return Number(match[2]);
}

function scopeEmptyNever(text: string): boolean {
  return /['"]?scope-empty['"]?\s*:\s*\[\s*[1-9]\s*,\s*['"]?never['"]?/.test(text);
}

function subjectCaseOff(text: string): boolean {
  return /['"]?subject-case['"]?\s*:\s*\[\s*(?:0|\d\s*,\s*['"]?always)/.test(text);
}

function commitlintConfig(
  files: RepoFiles,
  root: readonly string[],
): { path: string; text: string } | null {
  for (const name of root) {
    if (!COMMITLINT_FILE_RE.test(name)) continue;
    const text = files.read(name);
    if (text !== null) return { path: name, text };
  }
  if (!root.includes("package.json")) return null;
  const raw = files.read("package.json");
  if (raw === null) return null;
  try {
    const pkg = JSON.parse(raw) as { commitlint?: unknown };
    if (pkg.commitlint === undefined) return null;
    return { path: "package.json (`commitlint`)", text: JSON.stringify(pkg.commitlint) };
  } catch {
    return null;
  }
}

function blockList(text: string, key: string): string[] | null {
  const match = new RegExp(`\\b${key}:\\s*\\|[^\\n]*\\n((?:[ \\t]+[^\\n]*\\n?)+)`).exec(text);
  if (match === null) return null;
  const lines = match[1]!.split("\n");
  const indent = /^[ \t]*/.exec(lines[0]!)![0].length;
  const items: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    if (/^[ \t]*/.exec(line)![0].length < indent) break;
    const item = line.trim();
    if (/^[\w./-]+$/.test(item)) items.push(item);
  }
  return items.length > 0 ? items : null;
}

type Workflows = {
  titleCheck: {
    path: string;
    types: string[] | null;
    scopes: string[] | null;
    requireScope: boolean;
  } | null;
  titleCommitlint: string | null;
  commitsLinted: string | null;
};

function readWorkflows(files: RepoFiles): Workflows {
  const found: Workflows = { titleCheck: null, titleCommitlint: null, commitsLinted: null };
  for (const name of files.list(".github/workflows")) {
    if (!WORKFLOW_FILE_RE.test(name)) continue;
    const path = `.github/workflows/${name}`;
    const text = files.read(path);
    if (text === null) continue;
    if (found.titleCheck === null && TITLE_ACTION_RE.test(text)) {
      found.titleCheck = {
        path,
        types: blockList(text, "types"),
        scopes: blockList(text, "scopes"),
        requireScope: REQUIRE_SCOPE_RE.test(text),
      };
    }
    if (found.titleCommitlint === null && TITLE_COMMITLINT_RE.test(text))
      found.titleCommitlint = path;
    if (found.commitsLinted === null && COMMITS_LINTED_RE.test(text)) found.commitsLinted = path;
  }
  return found;
}

function dangerTitleCheck(files: RepoFiles, root: readonly string[]): string | null {
  for (const name of root) {
    if (!DANGERFILE_RE.test(name)) continue;
    const text = files.read(name);
    if (text !== null && /pr\.title/.test(text) && /commitlint|conventional/i.test(text)) {
      return name;
    }
  }
  return null;
}

function documentedRule(files: RepoFiles): string | null {
  for (const path of DOC_FILES) {
    const text = files.read(path);
    if (text !== null && DOC_RULE_RE.test(text)) return path;
  }
  return null;
}

function mergedTitleRule(titles: readonly string[]): string[] | null {
  const sample = titles.filter(
    (title) => !LEGACY_PREFIX_RE.test(title) && !/^(?:revert|merge)\b/i.test(title),
  );
  if (sample.length < MERGED_SAMPLE_MIN) return null;
  const types = sample.flatMap((title) => {
    const match = HEADER_RE.exec(title);
    return match !== null && /^[a-z]+$/.test(match[1]!) ? [match[1]!] : [];
  });
  if (types.length / sample.length < MERGED_SHARE_MIN) return null;
  return [...new Set([...CONVENTIONAL_TYPES, ...types])].sort();
}

/**
 * Find the PR title rule a repository enforces or documents, reading one
 * revision of it. In order: a commitlint config (`commitlint.config.*`,
 * `.commitlintrc*`, `commitlint` in `package.json`), a workflow running a
 * semantic-PR-title action or piping the title to commitlint, a dangerfile
 * that lints `pr.title`, and a Conventional Commits rule written in
 * `AGENTS.md`, `CLAUDE.md` or a contributing guide. With none of those,
 * `recentTitles` decides: when at least 80% of five or more merged titles
 * not written by Phoebe are conventional, so is the rule. Otherwise the
 * repository has no rule and Phoebe keeps its `Phoebe:` titles.
 *
 * A config is read as text, never run: an `extends` of `config-angular`
 * drops `chore`, a `type-enum`, `scope-enum` or `header-max-length` written
 * in the file replaces the preset's, and a preset it cannot read is taken to
 * be config-conventional, which nearly every shared config extends.
 *
 * A failed read throws rather than passing for an absent file, so a caller
 * that caches the result can try again.
 */
export function discoverTitleConvention(
  files: RepoFiles,
  recentTitles: () => readonly string[],
): TitleConvention {
  const root = files.list("");
  const config = commitlintConfig(files, root);
  const workflows = readWorkflows(files);
  const danger = dangerTitleCheck(files, root);
  const sources: string[] = [];
  if (config !== null) sources.push(config.path);
  if (workflows.titleCheck !== null) sources.push(workflows.titleCheck.path);
  if (workflows.titleCommitlint !== null) sources.push(workflows.titleCommitlint);
  if (danger !== null) sources.push(danger);
  if (workflows.commitsLinted !== null) sources.push(workflows.commitsLinted);

  if (sources.length === 0) {
    const documented = documentedRule(files);
    if (documented !== null) sources.push(documented);
  }

  if (sources.length === 0) {
    const types = mergedTitleRule(recentTitles());
    if (types === null) return FREE_TITLES;
    return {
      style: "conventional",
      sources: ["recent merged PR titles"],
      types,
      scopes: null,
      scopeRequired: false,
      maxLength: DEFAULT_HEADER_MAX_LENGTH,
      lowercaseSubject: false,
      commitsLinted: false,
      commitlint: false,
    };
  }

  const text = config?.text ?? "";
  const presetTypes = /config-angular/.test(text) ? ANGULAR_TYPES : CONVENTIONAL_TYPES;
  return {
    style: "conventional",
    sources,
    types: ruleArray(text, "type-enum") ?? workflows.titleCheck?.types ?? presetTypes,
    scopes: ruleArray(text, "scope-enum") ?? workflows.titleCheck?.scopes ?? null,
    scopeRequired: scopeEmptyNever(text) || workflows.titleCheck?.requireScope === true,
    maxLength: headerMaxLength(text) ?? DEFAULT_HEADER_MAX_LENGTH,
    lowercaseSubject: config !== null && !subjectCaseOff(text),
    commitsLinted: workflows.commitsLinted !== null,
    commitlint: config !== null,
  };
}

/** {@link RepoFiles} over a checkout on disk. */
export function worktreeFiles(dir: string): RepoFiles {
  return {
    list: (sub) => {
      const at = join(dir, sub);
      try {
        return statSync(at).isDirectory() ? readdirSync(at) : [];
      } catch {
        return [];
      }
    },
    read: (path) => {
      try {
        return readFileSync(join(dir, path), "utf8");
      } catch {
        return null;
      }
    },
  };
}

function headerBudget(convention: ConventionalTitles): number {
  return convention.maxLength - PR_NUMBER_ROOM;
}

function isSentenceCase(subject: string): boolean {
  return /^[A-Z]/.test(subject) && subject.slice(1) === subject.slice(1).toLowerCase();
}

function isStartCase(subject: string): boolean {
  const words = subject.split(/\s+/).filter((word) => /[A-Za-z]/.test(word));
  return words.length > 1 && words.every((word) => /^[A-Z][^A-Z]*$/.test(word));
}

function isUpperCase(subject: string): boolean {
  return /[A-Z]/.test(subject) && subject === subject.toUpperCase();
}

function scopesOf(scope: string): string[] {
  return scope
    .split(/[,/]/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * What is wrong with `title` under `convention`, one line per rule it breaks;
 * empty when it passes. A free convention passes every title. The header
 * limit leaves {@link PR_NUMBER_ROOM} for the PR number a squash commit or a
 * Danger check adds.
 */
export function titleProblems(convention: TitleConvention, title: string): string[] {
  if (convention.style === "free") return [];
  const header = title.split("\n")[0]!;
  const match = HEADER_RE.exec(header);
  if (match === null) return ["does not read `<type>(<scope>): <subject>`"];
  const [, type, scope, , subject] = match;
  const problems: string[] = [];
  if (!convention.types.includes(type!)) {
    problems.push(`type \`${type}\` is not one of ${convention.types.join(", ")}`);
  }
  if (convention.scopeRequired && scopesOf(scope ?? "").length === 0) {
    problems.push("has no `(<scope>)`");
  }
  if (scope !== undefined && convention.scopes !== null) {
    const outside = scopesOf(scope).filter((part) => !convention.scopes!.includes(part));
    if (outside.length > 0) {
      problems.push(`scope \`${scope}\` is not one of ${convention.scopes.join(", ")}`);
    }
  }
  if (subject!.endsWith(".")) problems.push("subject ends with a period");
  if (
    convention.lowercaseSubject &&
    (isSentenceCase(subject!) || isStartCase(subject!) || isUpperCase(subject!))
  ) {
    problems.push("subject is sentence case, start case or upper case");
  }
  if (header.length > headerBudget(convention)) {
    problems.push(`longer than ${headerBudget(convention)} characters`);
  }
  return problems;
}

const TYPE_FALLBACKS: Record<string, readonly string[]> = {
  chore: ["build", "ci", "refactor"],
  docs: ["chore"],
  test: ["chore"],
  refactor: ["chore"],
  perf: ["fix"],
};

function allowedType(convention: ConventionalTitles, type: string): string {
  const order = [type, ...(TYPE_FALLBACKS[type] ?? []), "chore", "fix", "feat"];
  return order.find((candidate) => convention.types.includes(candidate)) ?? convention.types[0]!;
}

function normalizedSubject(subject: string): string {
  const flat = subject
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/, "");
  const first = /^\S+/.exec(flat)?.[0] ?? "";
  return /^[A-Z][a-z]+$/.test(first) ? `${first[0]!.toLowerCase()}${flat.slice(1)}` : flat;
}

function truncated(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit < 1) return "";
  const cut = text.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).replace(/[.\s]+$/, "")}…`;
}

/**
 * The Conventional Commits header for `intent`: the type swapped for the
 * nearest one the repository allows, a scope it does not allow dropped, the
 * subject's first word lowercased when it is a plain capitalised word, any
 * trailing period removed, and the whole cut to fit the header limit. An
 * optional scope is dropped too when the header limit leaves no room for a
 * subject after it. A scope is never made up, so under a rule that requires
 * one an intent without one renders a header {@link titleProblems} rejects.
 */
export function conventionalHeader(convention: ConventionalTitles, intent: TitleIntent): string {
  const budget = headerBudget(convention);
  const type = allowedType(convention, intent.type);
  const bang = intent.breaking === true ? "!" : "";
  const parts = scopesOf(intent.scope ?? "");
  const allowed =
    parts.length > 0 &&
    (convention.scopes === null || parts.every((part) => convention.scopes!.includes(part)));
  const scoped = allowed ? `${type}(${intent.scope})${bang}: ` : null;
  const head =
    scoped !== null && (scoped.length < budget || convention.scopeRequired)
      ? scoped
      : `${type}${bang}: `;
  return `${head}${truncated(normalizedSubject(intent.subject), budget - head.length)}`;
}

/** The title for a PR Phoebe opens: `legacy`, today's `Phoebe:` title, when the repository has no rule. */
export function prTitle(convention: TitleConvention, intent: TitleIntent, legacy: string): string {
  return convention.style === "free" ? legacy : conventionalHeader(convention, intent);
}

/**
 * The subject of a commit Phoebe makes itself: `legacy`, which keeps the
 * `Phoebe:` prefix, unless CI lints the repository's commits too.
 */
export function commitSubject(
  convention: TitleConvention,
  intent: TitleIntent,
  legacy: string,
): string {
  return convention.style === "conventional" && convention.commitsLinted
    ? conventionalHeader(convention, intent)
    : legacy;
}

/**
 * What a PR tells the title rewrite beyond its title. `dependencyGroup` is
 * the group in a dependency ticket's marker (`security:tar`, `dev:all`), or
 * `null` when the PR carries none; `feature` marks a feature's integration PR.
 */
export type TitleHint = { dependencyGroup?: string | null; feature?: boolean };

const DEPENDENCY_MARKER_RE = /<!--\s*phoebe-dependencies\s+bundle=([^\s>]+)/g;

/**
 * The bundle group a dependency marker in `body` names (`security:tar` for
 * `npm:security:tar`), or `null` when there is no marker. The last marker
 * wins, as it does for the dependency kinds.
 */
export function dependencyGroupOf(body: string): string | null {
  const key = [...body.matchAll(DEPENDENCY_MARKER_RE)].at(-1)?.[1];
  if (key === undefined) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  return colon === -1 ? decoded : decoded.slice(colon + 1);
}

const SECURITY_RE = /\b(?:security|advisor(?:y|ies)|vulnerab\w*|CVE-\d|GHSA-)/i;

const VERB_TYPES: ReadonlyArray<[RegExp, string]> = [
  [/^(?:fix|fixes|fixed|repair|resolve|correct|prevent|stop|avoid)$/, "fix"],
  [/^(?:add|adds|support|implement|introduce|allow|enable|let|create|show|expose)$/, "feat"],
  [/^(?:document|docs|explain|describe)$/, "docs"],
  [/^(?:refactor|rename|extract|simplify|split)$/, "refactor"],
  [/^(?:test|tests|cover)$/, "test"],
];

function dependencyType(group: string, subject: string): string {
  return /^(?:security|prod)/.test(group) || SECURITY_RE.test(subject) ? "fix" : "chore";
}

/**
 * Read an intent out of a title written before the repository's rule was
 * known: strip `Phoebe:` and `Observer:`, keep a conventional header already
 * there, and otherwise pick a type. A dependency PR is `fix(deps)` for a
 * security or production bundle and `chore(deps)` for any other, a skill
 * update is `chore(skills)`, an observer proposal `chore(phoebe)`, a
 * feature's integration PR `feat`, and anything else goes by its first verb,
 * `chore` when the verb says nothing.
 */
export function intentFromTitle(title: string, hint: TitleHint = {}): TitleIntent {
  let subject = title.trim();
  let proposal = false;
  while (LEGACY_PREFIX_RE.test(subject)) {
    if (/^observer/i.test(subject)) proposal = true;
    subject = subject.replace(LEGACY_PREFIX_RE, "");
  }
  const header = HEADER_RE.exec(subject);
  if (header !== null && /^[a-z]+$/.test(header[1]!)) {
    return {
      type: header[1]!,
      ...(header[2] !== undefined ? { scope: header[2] } : {}),
      ...(header[3] !== undefined ? { breaking: true } : {}),
      subject: header[4]!,
    };
  }
  const group = hint.dependencyGroup ?? null;
  if (group !== null) return { type: dependencyType(group, subject), scope: "deps", subject };
  if (proposal) return { type: "chore", scope: "phoebe", subject };
  if (/^update \S+ skills to \S+$/i.test(subject))
    return { type: "chore", scope: "skills", subject };
  if (hint.feature === true) return { type: "feat", subject };
  const verb = (/^\S+/.exec(subject)?.[0] ?? "").toLowerCase();
  const type = VERB_TYPES.find(([pattern]) => pattern.test(verb))?.[1] ?? "chore";
  return { type, subject };
}

/** One of Phoebe's open PRs, as the title sweep reads it. */
export type TitledPr = { title: string; headRefName: string; body: string };

/**
 * The title a PR should have instead of the one it has, or `null` when its
 * title already passes or no rewrite would. Only the title changes, so this
 * never asks for one it cannot prove passes {@link titleProblems}.
 */
export function retitleFor(
  convention: TitleConvention,
  pr: TitledPr,
  branchPrefix: string,
): string | null {
  if (convention.style === "free" || titleProblems(convention, pr.title).length === 0) return null;
  const next = conventionalHeader(
    convention,
    intentFromTitle(pr.title, {
      dependencyGroup: dependencyGroupOf(pr.body),
      feature: pr.headRefName.startsWith(`${branchPrefix}feature-`),
    }),
  );
  return next !== pr.title && titleProblems(convention, next).length === 0 ? next : null;
}

function code(text: string): string {
  return `\`${text}\``;
}

const TYPE_GUIDE: ReadonlyArray<[string, string]> = [
  ["fix", "a bug fix"],
  ["feat", "new behavior"],
  ["docs", "documentation only"],
  ["refactor", "a change that neither fixes nor adds behavior"],
  ["test", "tests only"],
  ["chore", "maintenance"],
];

function scopeSentence(convention: ConventionalTitles): string {
  const allowed = convention.scopes === null ? null : convention.scopes.map(code).join(", ");
  if (convention.scopeRequired) {
    return allowed === null
      ? "`(<scope>)` is required: one word that names the area the change is in."
      : `\`(<scope>)\` is required, and one of ${allowed}.`;
  }
  return allowed === null
    ? "`(<scope>)` is optional. Leave it out unless one word names the area the change is in."
    : `\`(<scope>)\` is optional, and when present one of ${allowed}.`;
}

/** The command that checks a title with the repository's own commitlint, from its checkout. */
export const COMMITLINT_CHECK = "printf '%s\\n' \"<title>\" | npx --no-install commitlint";

/**
 * The prompt placeholders a title rule fills: `PR_TITLE_RULES`, how to write
 * a PR title, as one paragraph that reads in any list; `COMMIT_RULES`, one sentence on commit
 * subjects; and `COMMIT_PREFIX`, what a commit subject Phoebe dictates in a
 * prompt (a merge commit) starts with.
 */
export function titlePromptArgs(convention: TitleConvention): Record<string, string> {
  if (convention.style === "free") {
    return {
      PR_TITLE_RULES:
        "This repository has no title rule of its own, so start the title with `Phoebe: ` " +
        "and say what the PR does, for example `Phoebe: <summary>`.",
      COMMIT_RULES: "Start the commit subject with the `Phoebe:` prefix.",
      COMMIT_PREFIX: "Phoebe: ",
    };
  }
  const guide = TYPE_GUIDE.filter(([type]) => convention.types.includes(type))
    .map(([type, what]) => `${code(type)} for ${what}`)
    .join(", ");
  const sentences = [
    "This repository checks PR titles against Conventional Commits " +
      `(${convention.sources.map(code).join(", ")}), so write the title as ` +
      "`<type>(<scope>): <subject>` with no `Phoebe:` prefix.",
    `\`<type>\` is one of ${convention.types.map(code).join(", ")}` +
      (guide === "" ? "." : `. Use ${guide}.`),
    scopeSentence(convention),
    "`<subject>` starts with a lowercase word and does not end with a period.",
    `The whole title is at most ${headerBudget(convention)} characters.`,
  ];
  if (convention.commitlint) {
    sentences.push(
      `Check the title before you open the PR with ${code(COMMITLINT_CHECK)}, ` +
        "and rewrite it until the command passes.",
    );
  }
  return {
    PR_TITLE_RULES: sentences.join(" "),
    COMMIT_RULES: convention.commitsLinted
      ? "Write the commit subject the way the PR title rules say. This repository lints its commits in CI, so leave out the `Phoebe:` prefix."
      : "Start the commit subject with the `Phoebe:` prefix.",
    COMMIT_PREFIX: convention.commitsLinted ? `${allowedType(convention, "chore")}: ` : "Phoebe: ",
  };
}

/** How long the repository's own commitlint gets to check one title. */
export const COMMITLINT_TIMEOUT_MS = 60_000;

/** What the repository's own commitlint said about a title. */
export type CommitlintVerdict = { ok: true } | { ok: false; output: string };

/**
 * Lint `title` with the commitlint installed in the checkout at `dir`, started
 * through `start`. `null` when it cannot run there: no commitlint rule, or no
 * `node_modules/.bin/commitlint` because the install has not run. `null` too
 * when it takes longer than {@link COMMITLINT_TIMEOUT_MS}.
 */
export async function commitlintTitle(
  start: StartProcess,
  convention: TitleConvention,
  dir: string,
  title: string,
  env: NodeJS.ProcessEnv,
): Promise<CommitlintVerdict | null> {
  if (convention.style === "free" || !convention.commitlint) return null;
  let end: CommandEnd;
  try {
    end = await runToEnd(
      start,
      { file: join(dir, "node_modules", ".bin", "commitlint"), args: [], cwd: dir, env },
      { input: `${title}\n`, timeoutMs: COMMITLINT_TIMEOUT_MS },
    );
  } catch {
    return null;
  }
  if (end.code === 0) return { ok: true };
  return { ok: false, output: `${end.stdout}${end.stderr}`.trim() };
}

/**
 * A title-convention reader that reads again only when the default branch
 * moves. `head` names the revision to read (the default branch's sha on
 * origin); `files` reads it. A failed read is `FREE_TITLES` and is not kept,
 * so the next call tries again.
 */
export function cachedTitleConvention(opts: {
  head: () => string;
  files: () => RepoFiles;
  recentTitles: () => readonly string[];
}): () => TitleConvention {
  let cached: { head: string; convention: TitleConvention } | null = null;
  return () => {
    let head: string;
    try {
      head = opts.head();
    } catch {
      return FREE_TITLES;
    }
    if (cached !== null && cached.head === head) return cached.convention;
    try {
      const convention = discoverTitleConvention(opts.files(), opts.recentTitles);
      cached = { head, convention };
      return convention;
    } catch {
      return FREE_TITLES;
    }
  };
}
