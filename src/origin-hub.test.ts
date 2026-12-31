import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { asBranchRef, asSha } from "./branded.ts";
import { resolveConfig } from "./config-schema.ts";
import { gitSubcommand } from "./git-auth.ts";
import { defaultGit, type GitRunner } from "./git-model.ts";
import {
  branchHeadOnOrigin,
  breakOwnLeases,
  createOriginHub,
  requiresOriginClone,
  type OriginHub,
} from "./origin-hub.ts";
import { formatLeaseReason } from "./worktree-lease.ts";

const IDENTITY = [
  "-c",
  "user.name=test",
  "-c",
  "user.email=test@example.com",
  "-c",
  "commit.gpgsign=false",
];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf8" });

const testGit: GitRunner = (args, opts) =>
  execFileSync("git", [...IDENTITY, ...args], {
    encoding: "utf8",
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
  }) as unknown as string;

const FEATURE = asBranchRef("phoebe/feature-341");

let root: string;
let repoDir: string;

function commit(message: string): void {
  writeFileSync(join(repoDir, `${message}.txt`), `${message}\n`);
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", message);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "phoebe-origin-hub-"));
  repoDir = join(root, "acme", "widget", "repo");
  execFileSync("git", ["init", "-b", "main", repoDir], { encoding: "utf8" });
  commit("seed");
  git(repoDir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repoDir, "update-ref", `refs/remotes/origin/${FEATURE}`, "HEAD");
  commit("one");
  commit("two");
  git(repoDir, "update-ref", "refs/remotes/origin/main", "HEAD");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function hubConfig() {
  return resolveConfig(
    {
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
      installCommand: "npm ci",
      checkCommand: "npm run check",
      testCommand: "npm test",
      readyCommand: "npm run ready",
    },
    { dataBase: root },
  );
}

function hub() {
  return createOriginHub(hubConfig(), true, testGit);
}

describe("commitsBehind", () => {
  test("counts the commits the upstream carries and the branch does not", () => {
    expect(hub().commitsBehind(FEATURE, "main")).toBe(2);
  });

  test("reads zero the other way round — the branch is not ahead", () => {
    expect(hub().commitsBehind(asBranchRef("main"), FEATURE)).toBe(0);
  });

  test("reads zero for a branch level with its upstream", () => {
    expect(hub().commitsBehind(asBranchRef("main"), "main")).toBe(0);
  });
});

describe("filesAt", () => {
  test("reads a file past Node's 1 MiB default output limit", () => {
    const text = "line\n".repeat(300_000);
    writeFileSync(join(repoDir, "big.txt"), text);
    git(repoDir, "add", "big.txt");
    const tree = git(repoDir, "write-tree").trim();
    git(repoDir, "reset", "--quiet", "--hard");
    const files = createOriginHub(hubConfig(), true, defaultGit).filesAt(tree);
    expect(files.read("big.txt")).toHaveLength(text.length);
  });
});

describe("blobAt", () => {
  test("names the blob of a file, and nothing for a path that is not there", () => {
    const [path = ""] = hub().filesAt("origin/main").list("");
    const blob = hub().blobAt("origin/main", path);
    expect(blob).toMatch(/^[0-9a-f]{40}$/);
    expect(hub().blobAt("origin/main", "no-such-file")).toBeNull();
  });
});

describe("changedFiles", () => {
  test("lists what the head changed since it diverged, not what the base gained", () => {
    expect(hub().changedFiles(`origin/${FEATURE}`, "origin/main").sort()).toEqual([
      "one.txt",
      "two.txt",
    ]);
    expect(hub().changedFiles("origin/main", `origin/${FEATURE}`)).toEqual([]);
  });
});

describe("touchedFiles", () => {
  test("counts each file's lines since the head diverged, with a rename as one file", () => {
    const before = git(repoDir, "rev-parse", "HEAD").trim();
    const base = `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n`;
    const write = (path: string, data: string | Buffer) => writeFileSync(join(repoDir, path), data);
    write("old\tname.md", base);
    write("gone.md", "a\nb\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "base");
    git(repoDir, "branch", "touched-base");
    git(repoDir, "mv", "old\tname.md", "new name.md");
    write("new name.md", `${base}more\n`);
    write("one.txt", "changed\n");
    write("image.png", Buffer.from([0, 1, 2, 0]));
    git(repoDir, "rm", "--quiet", "gone.md");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "work");
    const files = hub().touchedFiles("touched-base", "HEAD");
    git(repoDir, "reset", "--quiet", "--hard", before);
    git(repoDir, "branch", "-D", "touched-base");
    expect(files).toEqual([
      { path: "gone.md", lines: 2 },
      { path: "image.png", lines: 0 },
      { previousPath: "old\tname.md", path: "new name.md", lines: 1 },
      { path: "one.txt", lines: 2 },
    ]);
  });
});

describe("branchHeadOnOrigin", () => {
  test("reads the head of a branch origin has", () => {
    const h = hub();
    expect(branchHeadOnOrigin(h, FEATURE)).toBe(h.branchHead(FEATURE));
  });

  test("is null for a branch pruned from the clone, where branchHead throws", () => {
    const h = hub();
    const gone = asBranchRef("phoebe/issue-1010");
    expect(() => h.branchHead(gone)).toThrow("origin has no branch");
    expect(branchHeadOnOrigin(h, gone)).toBeNull();
  });

  test("still throws any other failure", () => {
    const broken = {
      branchHead: () => {
        throw new Error("not a git repository");
      },
    };
    expect(() => branchHeadOnOrigin(broken as unknown as OriginHub, FEATURE)).toThrow(
      "not a git repository",
    );
  });
});

describe("breakOwnLeases", () => {
  let mine: string;
  let theirs: string;

  beforeAll(() => {
    const h = hub();
    mine = h.worktreeDirFor(asBranchRef("phoebe/issue-7"));
    theirs = h.worktreeDirFor(asBranchRef("phoebe/issue-8"));
    h.addWorktreeForNew({
      worktreeDir: mine,
      branch: asBranchRef("phoebe/issue-7"),
      baseRef: "origin/main",
    });
    h.addWorktreeForNew({
      worktreeDir: theirs,
      branch: asBranchRef("phoebe/issue-8"),
      baseRef: "origin/main",
    });
    h.lockWorktree(mine, formatLeaseReason({ owner: "work#issues:issue%3A7", pid: 111 }));
    h.lockWorktree(theirs, formatLeaseReason({ owner: "intake#slack:msg%3A8", pid: 222 }));
  });

  test("a pipeline breaks its own leases and leaves every other one alone", () => {
    const h = hub();
    const { broken, heldByOthers } = breakOwnLeases(h, "work");

    expect(broken).toHaveLength(1);
    expect(broken[0]).toContain("issue-7");
    expect(h.worktreeLease(mine).locked).toBe(false);

    expect(heldByOthers).toHaveLength(1);
    expect(heldByOthers[0]?.pipeline).toBe("intake");
    expect(h.worktreeLease(theirs)).toEqual({
      locked: true,
      holder: "intake#slack:msg%3A8",
    });
  });

  test("a second boot of another pipeline still does not touch the first's tree", () => {
    const h = hub();
    h.lockWorktree(mine, formatLeaseReason({ owner: "work#issues:issue%3A7", pid: 333 }));

    const { broken, heldByOthers } = breakOwnLeases(h, "intake");

    expect(broken.some((dir) => dir.includes("issue-8"))).toBe(true);
    expect(heldByOthers.map((held) => held.pipeline)).toEqual(["work"]);
    expect(h.worktreeLease(mine)).toEqual({ locked: true, holder: "work#issues:issue%3A7" });

    h.unlockWorktree(mine);
  });
});

describe("requiresOriginClone", () => {
  const modes: Record<string, string> = {
    issues: "worktree",
    scout: "readonly",
    digest: "scratch",
    nudge: "scratch",
  };
  const modeFor = (kind: string): string => modes[kind] ?? "scratch";

  test("a pipeline with a worktree kind needs the clone", () => {
    expect(requiresOriginClone(["digest", "issues"], modeFor)).toBe(true);
  });

  test("a readonly kind needs it too — a detached checkout is still a checkout", () => {
    expect(requiresOriginClone(["scout"], modeFor)).toBe(true);
  });

  test("a pipeline whose kinds all declare scratch never clones", () => {
    expect(requiresOriginClone(["digest", "nudge"], modeFor)).toBe(false);
  });

  test("a pipeline with no kinds at all never clones", () => {
    expect(requiresOriginClone([], modeFor)).toBe(false);
  });
});

describe("filesAt", () => {
  test("lists and reads a ref's tree without a checkout, empty for what is absent", () => {
    const files = hub().filesAt("origin/main");
    expect([...files.list("")].sort()).toEqual(["one.txt", "seed.txt", "two.txt"]);
    expect(files.read("two.txt")).toBe("two\n");
    expect(files.list(".github/workflows")).toEqual([]);
    expect(files.read("commitlint.config.js")).toBeNull();
  });

  test("reads the ref it names, not the working tree", () => {
    const files = hub().filesAt(`origin/${FEATURE}`);
    expect(files.list("")).toEqual(["seed.txt"]);
  });

  test("a failed git read throws instead of reading as an empty tree", () => {
    const files = hub().filesAt("origin/gone");
    expect(() => files.list("")).toThrow();
    expect(() => files.read("commitlint.config.js")).toThrow();
  });
});

describe("per-command GitHub auth (#1140)", () => {
  function recordingHub(token: () => string | undefined) {
    const calls: Array<{ args: string[]; header: boolean }> = [];
    const runner: GitRunner = (args, opts) => {
      calls.push({
        args,
        header: Object.values(opts?.env ?? {}).includes("http.https://github.com/.extraheader"),
      });
      return "";
    };
    return { calls, hub: createOriginHub(hubConfig(), true, runner, { token }) };
  }

  test("fetch and push carry the token, a local command does not", () => {
    const { calls, hub: h } = recordingHub(() => "ghs_fakeTokenForTests");
    h.fetch();
    h.pushBranch("/w", FEATURE);
    h.pushBranchWithLease("/w", FEATURE);
    h.pushCommit({ commit: asSha("a".repeat(40)), branch: FEATURE, expected: null });
    h.listWorktrees();
    expect(calls.map((call) => [gitSubcommand(call.args), call.header])).toEqual([
      ["fetch", true],
      ["push", true],
      ["push", true],
      ["push", true],
      ["worktree", false],
    ]);
    expect(JSON.stringify(calls.map((call) => call.args))).not.toContain("ghs_fakeTokenForTests");
  });

  test("a commit to push has to be named by its whole id", () => {
    const { calls, hub: h } = recordingHub(() => "ghs_fakeTokenForTests");
    for (const commit of ["refs/heads/main", "HEAD", "", "abc1234"]) {
      expect(() =>
        h.pushCommit({ commit: asSha(commit), branch: FEATURE, expected: null }),
      ).toThrow("it is not a commit id");
    }
    expect(calls).toEqual([]);
  });

  test("a unit's output view keeps the auth", () => {
    const { calls, hub: h } = recordingHub(() => "ghs_fakeTokenForTests");
    h.withOutput(() => {}).fetch();
    expect(calls.map((call) => call.header)).toEqual([true]);
  });
});
