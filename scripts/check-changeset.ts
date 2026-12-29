import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface PullFile {
  filename: string;
  previous_filename?: string;
  status: string;
}

const VALID_BUMP = /^(?:"phoebe-agent"|'phoebe-agent'|phoebe-agent)\s*:\s*(patch|minor|major)\s*$/;

/** Parse a changeset Markdown file and report whether it bumps `phoebe-agent`. */
export function changesetBumpsPhoebeAgent(content: string): boolean {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return false;
  const end = lines.indexOf("---", 1);
  if (end === -1) return false;
  for (let i = 1; i < end; i++) {
    if (VALID_BUMP.test(lines[i]!.trim())) return true;
  }
  return false;
}

/** Report whether a pull request file list touches the root `phoebe-agent` package. */
export function touchesPhoebeAgent(files: readonly PullFile[]): boolean {
  for (const file of files) {
    const paths = [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])];
    for (const p of paths) {
      if (!p.startsWith("apps/") && !p.startsWith(".changeset/")) {
        return true;
      }
    }
  }
  return false;
}

/** Validate that a pull request includes a valid changeset when `phoebe-agent` changed. */
export function checkPullChangeset(
  files: readonly PullFile[],
  readFile: (path: string) => string | null,
): { ok: boolean; reason: string } {
  if (!touchesPhoebeAgent(files)) {
    return { ok: true, reason: "no phoebe-agent files changed" };
  }
  const candidates = files.filter(
    (f) =>
      f.status !== "removed" &&
      f.filename.startsWith(".changeset/") &&
      f.filename.endsWith(".md") &&
      f.filename !== ".changeset/README.md",
  );
  for (const candidate of candidates) {
    const content = readFile(candidate.filename);
    if (content !== null && changesetBumpsPhoebeAgent(content)) {
      return { ok: true, reason: `found valid changeset ${candidate.filename}` };
    }
  }
  return { ok: false, reason: "no changeset bumping phoebe-agent" };
}

function listPullFiles(repo: string, pr: string): PullFile[] {
  const raw = execFileSync(
    "gh",
    ["api", `repos/${repo}/pulls/${pr}/files`, "--paginate", "--slurp"],
    { encoding: "utf8" },
  );
  const pages = JSON.parse(raw) as PullFile[][];
  return pages.flat();
}

function main(): void {
  const repo = process.env["REPO"];
  const pr = process.env["PR"];
  if (!repo || !pr) {
    console.error("REPO and PR environment variables are required.");
    process.exit(1);
  }
  const files = listPullFiles(repo, pr);
  const result = checkPullChangeset(files, (p) => (existsSync(p) ? readFileSync(p, "utf8") : null));
  if (result.ok) {
    console.log(result.reason);
    return;
  }
  console.error(`
── This PR changes phoebe-agent but has no changeset ──────────────

Release notes and the version bump both come from changesets, so a
merge without one ships nothing. Add one on your branch:

    pnpm changeset

Pick patch / minor / major, write a one-line summary aimed at someone
reading the CHANGELOG, and commit the generated .changeset/*.md file.

If this PR genuinely changes nothing a consumer would notice — docs,
CI, tests, internal refactors with no behaviour change — a maintainer
can label it \`skip-changeset\` instead. Applying the label re-runs
this check.

See docs/releasing.md.
───────────────────────────────────────────────────────────────────
`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
