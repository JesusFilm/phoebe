import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { asBranchRef } from "./branded.ts";
import { createCloneHub, type TransferLimits } from "./clone-hub.ts";
import { createCloneLeases, type CloneLeases } from "./clone-lease.ts";
import { inShell, type OpenExecution } from "./execution-backend.ts";
import type { RunnerConnection } from "./runner/connect.ts";
import { PATH, tempDir } from "./runner/runner-test-kit.ts";
import { runToEnd } from "./run-to-end.ts";
import { createUnitClones, type CloneRequest, type UnitClones } from "./unit-clones.ts";
import { unitOwner } from "./unit-scope.ts";

export const MAIN_BRANCH = asBranchRef("main");
export const WORK_BRANCH = asBranchRef("work/issue-7");

const UNIT = { kind: "issues", id: "issue:7" } as const;
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

export const REQUEST: CloneRequest = {
  place: { unit: UNIT, workspace: "worktree" },
  owner: unitOwner("work", UNIT),
  branch: WORK_BRANCH,
  start: "origin/main",
  base: MAIN_BRANCH,
};

export const gitIn = (cwd: string, ...args: string[]): string =>
  execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

/** A stand-in for GitHub, the engine's hub of it, and the unit clones made from that hub. */
export type Tenant = {
  readonly github: string;
  readonly hub: string;
  readonly leases: CloneLeases;
  readonly clones: UnitClones;
  readonly reports: string[];
  /** Commit a file to a branch on GitHub, and fetch it into the hub. */
  commitOnGitHub(branch: string, file: string): string;
};

export function tenantOn(
  connection: RunnerConnection,
  limits: Partial<TransferLimits> = {},
): Tenant {
  const root = tempDir();
  const [github, author, hub] = ["github.git", "author", "hub"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  gitIn(root, "init", "--quiet", "--bare", "--initial-branch=main", github);
  gitIn(root, "init", "--quiet", "--initial-branch=main", author);
  const commitOnGitHub = (branch: string, file: string): string => {
    gitIn(author, "checkout", "--quiet", "-B", branch);
    writeFileSync(join(author, file), `${file}\n`);
    gitIn(author, "add", "-A");
    gitIn(author, "commit", "--quiet", "-m", file);
    gitIn(author, "push", "--quiet", github, branch);
    gitIn(hub, "fetch", "--quiet", "--prune", "origin");
    return gitIn(author, "rev-parse", "HEAD");
  };
  gitIn(root, "clone", "--quiet", github, hub);
  commitOnGitHub("main", "README.md");
  const leases = createCloneLeases(join(root, "state"));
  const reports: string[] = [];
  const clones = createUnitClones({
    connection,
    hub: createCloneHub({ repoDir: hub, token: () => undefined, limits }),
    leases,
    repoUrl: "https://x-access-token:secret@github.com/acme/widget.git",
    report: (line) => reports.push(line),
  });
  return { github, hub, leases, clones, reports, commitOnGitHub };
}

/** Run a script in a clone the way a unit's agent would, and answer with what it printed. */
export async function inClone(
  { execution, dir }: { execution: OpenExecution; dir: string },
  script: string,
): Promise<string> {
  const names = ["AUTHOR", "COMMITTER"];
  const { code, stdout, stderr } = await runToEnd(
    execution.start,
    {
      ...inShell(script),
      cwd: dir,
      env: {
        PATH,
        ...Object.fromEntries(
          names.flatMap((name) => [
            [`GIT_${name}_NAME`, "agent"],
            [`GIT_${name}_EMAIL`, "agent@example.com"],
          ]),
        ),
      },
    },
    {},
  );
  if (code !== 0) throw new Error(`exit ${code}: ${stderr}`);
  return stdout.trim();
}

export const COMMIT_WORK =
  "echo work > work.txt; git add -A; git commit -qm work; git rev-parse HEAD";
