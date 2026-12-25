import {
  byText,
  compareCandidates,
  DEP_TYPES,
  repositoryWebUrl,
  UPDATE_TYPES,
  type Candidate,
  type DepType,
  type UpdateType,
} from "./candidate.ts";
import { bundleKey, fingerprint, renderMarker } from "./fingerprint.ts";
import type { Bundle } from "./grouping.ts";
import { MATURITY_DEFAULTS, selectionReason, type MaturityPolicy } from "./policy.ts";
import { moveOf } from "./sources/native.ts";

/** One line of source-supplied text: no line break, and no `<`, `>` or `&` left to start markup. */
export function plain(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Source-supplied text as a code span. The fence is one backtick longer than
 * the longest run inside, so a backtick in a name cannot close the span early,
 * and inside a span `<` is text, not markup.
 */
export function code(text: string): string {
  const inner = text.replace(/[\r\n]+/g, " ");
  const longest = Math.max(0, ...(inner.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = inner.startsWith("`") || inner.endsWith("`") ? " " : "";
  return `${fence}${pad}${inner}${pad}${fence}`;
}

/** A table cell: a pipe would end the cell early. */
export function cell(text: string): string {
  return text.replaceAll("|", "\\|");
}

function published(candidate: Candidate): string {
  const ms = Date.parse(candidate.publishedAt ?? "");
  return Number.isNaN(ms) ? "publish date unknown" : new Date(ms).toISOString().slice(0, 10);
}

function changelogUrl(candidate: Candidate): string | null {
  if (candidate.repositoryUrl === undefined) return null;
  const web = repositoryWebUrl(candidate.repositoryUrl);
  if (web === null) return null;
  return web.startsWith("https://github.com/") ? `${web}/releases` : web;
}

function advisoryUrl(id: string): string {
  return `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
}

/**
 * The issue title for one bundle: the package and its version when the bundle
 * moves one package to one version, else a count. A title is plain text, so
 * only line breaks need removing.
 */
export function renderIssueTitle(bundle: Bundle): string {
  const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ");
  const packages = [...new Set(bundle.candidates.map((c) => c.package))];
  const targets = [...new Set(bundle.candidates.map((c) => c.target))];
  if (packages.length === 1) {
    const name = oneLine(packages[0]!);
    return targets.length === 1 ? `Update ${name} to ${oneLine(targets[0]!)}` : `Update ${name}`;
  }
  return oneLine(`Update ${packages.length} ${bundle.manager} dependencies (${bundle.group})`);
}

/**
 * The `## Advisories` section: one line per advisory and package, linked to
 * OSV, sorted by id. Empty when no candidate carries one.
 */
export function renderAdvisories(candidates: readonly Candidate[]): string[] {
  const advisories = new Map<string, string>();
  for (const c of candidates) {
    for (const a of c.advisories) {
      const fix = a.fixedIn === null ? "no fix released" : `fixed in ${plain(a.fixedIn)}`;
      const id = plain(a.id).replace(/[[\]]/g, "\\$&");
      advisories.set(
        JSON.stringify([a.id, c.package]),
        `- [${id}](${advisoryUrl(a.id)}): ${plain(a.severity)}, in ${code(c.package)}, ${fix}`,
      );
    }
  }
  if (advisories.size === 0) return [];
  return [
    "## Advisories",
    "",
    ...[...advisories].sort(([a], [b]) => byText(a, b)).map(([, line]) => line),
  ];
}

/** The issue body for one bundle, ending in the marker the next cycle reads back. */
export function renderIssueBody(
  bundle: Bundle,
  policy: MaturityPolicy = MATURITY_DEFAULTS,
): string {
  const candidates = [...bundle.candidates].sort(compareCandidates);
  const lines: string[] = [
    `Dependency updates for ${code(bundle.manager)}, bundle ${code(bundle.group)}.`,
    "",
    "| Package | Workspace | Type | From | To | Update | Published | Selected because |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...candidates.map((c) =>
      [
        "",
        cell(code(c.package)),
        cell(code(c.workspace)),
        c.depType,
        cell(plain(c.current)),
        cell(plain(c.target)),
        c.updateType,
        cell(published(c)),
        cell(plain(selectionReason(c, policy))),
        "",
      ]
        .join(" | ")
        .trim(),
    ),
  ];

  const changelogs = new Map<string, string | null>();
  for (const c of candidates) {
    if (!changelogs.has(c.package) || changelogs.get(c.package) === null) {
      changelogs.set(c.package, changelogUrl(c));
    }
  }
  lines.push("", "## Changelogs", "");
  for (const [pkg, url] of changelogs) {
    lines.push(`- ${code(pkg)}: ${url ?? "no source repository known"}`);
  }

  const advisories = renderAdvisories(candidates);
  if (advisories.length > 0) lines.push("", ...advisories);

  lines.push("", renderMarker({ key: bundleKey(bundle), fingerprint: fingerprint(bundle) }), "");
  return lines.join("\n");
}

/** The To cell of a security row whose package has no fix to move to: the row stays at From. */
export const STAYS_CELL = "no fix released; leave it";

/** One row a filed issue lists, read back from its body. */
export type FiledRow = {
  package: string;
  workspace: string;
  target: string;
  /** The advisory ids the issue listed against the row's package. */
  advisories: readonly string[];
};

function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replaceAll("\\|", "|"));
}

function uncode(text: string): string | null {
  const match = /^(`+)(.*)\1$/s.exec(text);
  if (match === null) return null;
  const inner = match[2]!;
  const padded =
    inner.length >= 2 &&
    inner.startsWith(" ") &&
    inner.endsWith(" ") &&
    (inner[1] === "`" || inner.at(-2) === "`");
  return padded ? inner.slice(1, -1) : inner;
}

function leadingSpan(text: string): { value: string; length: number } | null {
  const fence = /^`+/.exec(text)?.[0];
  if (fence === undefined) return null;
  const close = new RegExp(`(?<!\`)${fence}(?!\`)`, "g");
  close.lastIndex = fence.length;
  const match = close.exec(text);
  if (match === null) return null;
  const length = match.index + fence.length;
  const value = uncode(text.slice(0, length));
  return value === null ? null : { value, length };
}

function leadingCode(text: string): string | null {
  return leadingSpan(text)?.value ?? null;
}

/** Values as code spans in one cell, the way `codeList` reads them back. */
export function renderCodeList(values: readonly string[]): string {
  return values.map(code).join(", ");
}

function codeList(text: string): string[] | null {
  const values: string[] = [];
  let rest = text.trim();
  while (rest.length > 0) {
    const span = leadingSpan(rest);
    if (span === null) return null;
    values.push(span.value);
    rest = rest.slice(span.length);
    if (rest.length === 0) break;
    const comma = /^,\s*/.exec(rest);
    if (comma === null) return null;
    rest = rest.slice(comma[0].length);
    if (rest.length === 0) return null;
  }
  return values.length > 0 ? values : null;
}

function unplain(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

const ADVISORY_LINE_RE = /^- \[.*\]\(https:\/\/osv\.dev\/vulnerability\/(\S+?)\): [a-z]+, in (.+)$/;

/** Whether a body's `## Advisories` section lists a critical advisory. */
export function hasCriticalAdvisory(body: string): boolean {
  return body
    .split("\n")
    .some((line) => ADVISORY_LINE_RE.test(line) && /\): critical, in /.test(line));
}

function advisoriesByPackage(lines: readonly string[]): Map<string, Set<string>> {
  const byPackage = new Map<string, Set<string>>();
  for (const line of lines) {
    const match = ADVISORY_LINE_RE.exec(line);
    if (match === null) continue;
    const pkg = leadingCode(match[2]!);
    if (pkg === null) continue;
    let id: string;
    try {
      id = decodeURIComponent(match[1]!);
    } catch {
      continue;
    }
    const ids = byPackage.get(pkg) ?? new Set<string>();
    ids.add(id);
    byPackage.set(pkg, ids);
  }
  return byPackage;
}

function issueTable(lines: readonly string[]): { header: string[]; rows: string[][] } | null {
  const start = lines.findIndex((l) => l.startsWith("|") && cellsOf(l)[0] === "Package");
  if (start < 0) return null;
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    rows.push(cellsOf(line));
  }
  return { header: cellsOf(lines[start]!), rows };
}

/** What a filed issue's table says of one candidate. */
export type FiledCandidate = Pick<Candidate, "package" | "workspace" | "updateType" | "depType">;

/**
 * The candidates an issue body's table lists, one per workspace and dependency
 * type a row names. A body with no Update column gets each update type from the
 * row's versions, as the security detector does. A row that stays where it is
 * is left out. Empty when there is no such table or a row cannot be read, since
 * a list with a candidate missing would read as a smaller change.
 */
export function readIssueCandidates(body: string): FiledCandidate[] {
  const table = issueTable(body.split("\n"));
  if (table === null) return [];
  const candidates: FiledCandidate[] = [];
  for (const cells of table.rows) {
    const at = (column: string): string => cells[table.header.indexOf(column)] ?? "";
    if (at("To") === STAYS_CELL) continue;
    const pkg = uncode(at("Package"));
    const workspaces = codeList(at("Workspace"));
    const depTypes = at("Type").split(", ");
    const updateType = table.header.includes("Update")
      ? at("Update")
      : moveOf(unplain(at("From")), unplain(at("To")));
    if (
      pkg === null ||
      workspaces === null ||
      !depTypes.every((type): type is DepType => (DEP_TYPES as readonly string[]).includes(type)) ||
      !isUpdateType(updateType)
    ) {
      return [];
    }
    for (const workspace of workspaces) {
      for (const depType of depTypes)
        candidates.push({ package: pkg, workspace, updateType, depType });
    }
  }
  return candidates;
}

function isUpdateType(text: string): text is UpdateType {
  return (UPDATE_TYPES as readonly string[]).includes(text);
}

/**
 * The rows an issue body lists, as the person who read it saw them: the first
 * table with a Package, a Workspace and a To or Version column, each row with
 * the advisories listed against its package. A table row naming several
 * workspaces is one row per workspace here, because a veto and a hold are
 * keyed on the workspace. Reads what `renderIssueBody` and the security bodies
 * write; a row it cannot read is skipped, and a body with no such table gives
 * none.
 */
export function readIssueRows(body: string): FiledRow[] {
  const lines = body.split("\n");
  const table = issueTable(lines);
  if (table === null) return [];
  const { header } = table;
  const workspaceAt = header.indexOf("Workspace");
  const fromAt = header.indexOf("From");
  const targetAt = header.includes("To") ? header.indexOf("To") : header.indexOf("Version");
  if (workspaceAt < 0 || targetAt < 0) return [];

  const advisories = advisoriesByPackage(lines);
  const rows: FiledRow[] = [];
  for (const cells of table.rows) {
    const pkg = uncode(cells[0] ?? "");
    const workspaces = codeList(cells[workspaceAt] ?? "");
    const to = cells[targetAt];
    const target = to === STAYS_CELL && fromAt >= 0 ? cells[fromAt] : to;
    if (pkg === null || workspaces === null || target === undefined) continue;
    for (const workspace of workspaces) {
      rows.push({
        package: pkg,
        workspace,
        target: unplain(target),
        advisories: [...(advisories.get(pkg) ?? [])],
      });
    }
  }
  return rows;
}
