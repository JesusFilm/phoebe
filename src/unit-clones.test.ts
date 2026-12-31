import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { asBranchRef, asSha } from "./branded.ts";
import { createCloneHub, type TransferLimits } from "./clone-hub.ts";
import { openCloneStore } from "./runner/clone-store.ts";
import type { RunnerConnection } from "./runner/connect.ts";
import { connected, runnerDir } from "./runner/runner-test-kit.ts";
import { startRunner } from "./runner/serve.ts";
import {
  COMMIT_WORK,
  gitIn,
  inClone,
  MAIN_BRANCH,
  REQUEST,
  tenantOn,
  WORK_BRANCH,
  type Tenant,
} from "./unit-clones-kit.ts";
import { WorktreeLeasedError } from "./worktree-lease.ts";

const PIPELINES = new Set(["work"]);

type Setup = Tenant & {
  readonly dir: string;
  readonly connection: RunnerConnection;
  restartRunner(): Promise<Setup>;
};

async function setUp(
  limits: Partial<TransferLimits> = {},
  dir: string = runnerDir(),
): Promise<Setup> {
  const connect = async (): Promise<{ connection: RunnerConnection; stop(): Promise<void> }> => {
    const key = randomBytes(32);
    const clones = openCloneStore(dir);
    const runner = await startRunner({ key, port: 0, log: () => {}, clones });
    onTestFinished(() => runner.close());
    return { connection: await connected({ port: runner.port, key }), stop: () => runner.close() };
  };
  const { connection, stop } = await connect();
  const setup: Setup = {
    ...tenantOn(connection, limits),
    dir,
    connection,
    restartRunner: async () => {
      await stop();
      return { ...setup, connection: (await connect()).connection };
    },
  };
  return setup;
}

const copyOf = (dir: string): string => join(dir, "repository.git");
const clonesIn = (dir: string): string[] => readdirSync(join(dir, "clones"));
const hasCommit = (repo: string, commit: string): boolean => {
  try {
    gitIn(repo, "cat-file", "-e", commit);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== "linux")("a unit's clone on the runner", () => {
  describe("making it", () => {
    test("it has the branch, the files and the base branch's remote ref, and borrows its objects", async () => {
      const { clones, hub } = await setUp();
      const clone = await clones.open(REQUEST);
      const head = gitIn(hub, "rev-parse", "origin/main");
      expect(await inClone(clone, "git rev-parse HEAD origin/main")).toBe(`${head}\n${head}`);
      expect(await inClone(clone, "git branch --show-current; ls; git status --porcelain")).toBe(
        `${WORK_BRANCH}\nREADME.md`,
      );
      expect(await inClone(clone, "find .git/objects -type f ! -name alternates")).toBe("");
      expect(await inClone(clone, "git remote get-url origin")).toBe(
        "https://github.com/acme/widget.git",
      );
    });

    test("it starts at a branch that is on GitHub, and has that branch's remote ref too", async () => {
      const { clones, commitOnGitHub } = await setUp();
      const there = commitOnGitHub(WORK_BRANCH, "earlier.txt");
      const clone = await clones.open({ ...REQUEST, start: `origin/${WORK_BRANCH}` });
      expect(await inClone(clone, `git rev-parse HEAD origin/${WORK_BRANCH}`)).toBe(
        `${there}\n${there}`,
      );
      expect(await inClone(clone, "git diff --name-only origin/main...HEAD")).toBe("earlier.txt");
    });

    test("it can be detached", async () => {
      const { clones } = await setUp();
      const clone = await clones.open({ ...REQUEST, branch: null });
      expect(await inClone(clone, "git branch --show-current; ls")).toBe("README.md");
      expect(await clone.finish()).toBeNull();
    });

    test("later clones get what GitHub has by then, also when several are made at once", async () => {
      const { clones, commitOnGitHub } = await setUp();
      await (await clones.open(REQUEST)).finish();
      const newer = commitOnGitHub("main", "newer.txt");
      const branches = ["phoebe/issue-1", "phoebe/issue-2", "phoebe/issue-3"].map(asBranchRef);
      const made = await Promise.all(branches.map((branch) => clones.open({ ...REQUEST, branch })));
      for (const clone of made) expect(await inClone(clone, "git rev-parse HEAD")).toBe(newer);
    });

    test("one that cannot be made leaves nothing behind", async () => {
      const { clones, dir, leases } = await setUp();
      await expect(clones.open({ ...REQUEST, start: "origin/gone" })).rejects.toThrow("gone");
      await expect(
        clones.open({ ...REQUEST, branch: asBranchRef("not..a-branch") }),
      ).rejects.toThrow("not..a-branch");
      expect(clonesIn(dir)).toEqual([]);
      expect(leases.list()).toEqual([]);
      expect(gitIn(copyOf(dir), "for-each-ref", "refs/clones")).toBe("");
    });
  });

  test("one whose setup stalls is closed and removed when its unit stops", async () => {
    const { connection, dir } = await setUp();
    let stalled = false;
    const { clones, leases } = tenantOn({
      ...connection,
      openNewClone: async (place, id) => {
        const opened = await connection.openNewClone(place, id);
        const { execution } = opened;
        return {
          ...opened,
          execution: {
            ...execution,
            start: (command) => {
              if (!command.args.includes("checkout")) return execution.start(command);
              stalled = true;
              return execution.start({ ...command, file: "sleep", args: ["600"] });
            },
          },
        };
      },
    });
    const stop = new AbortController();
    const refused = expect(clones.open(REQUEST, { signal: stop.signal })).rejects.toThrow();
    await expect.poll(() => stalled).toBe(true);
    stop.abort();
    await refused;
    expect(clonesIn(dir)).toEqual([]);
    expect(leases.list()).toEqual([]);
  });

  describe("bringing it what the hub has", () => {
    test("refs arrive when it is made and later, and one the hub lacks is not there", async () => {
      const { clones, hub, commitOnGitHub } = await setUp();
      const feature = commitOnGitHub("feature", "feature.txt");
      const refs = ["origin/feature", "origin/gone"];
      const clone = await clones.open({ ...REQUEST, refs });
      const show = "git for-each-ref --format='%(refname)' refs/remotes refs/phoebe";
      expect(await inClone(clone, `git rev-parse origin/feature; ${show}`)).toBe(
        [feature, "refs/remotes/origin/feature", "refs/remotes/origin/main"].join("\n"),
      );
      const newer = commitOnGitHub("feature", "newer.txt");
      gitIn(hub, "update-ref", "refs/phoebe/blockers/9", newer);
      await clone.bring(["origin/feature", "refs/phoebe/blockers/9", "origin/gone"]);
      const both = "git rev-parse origin/feature refs/phoebe/blockers/9";
      expect(await inClone(clone, both)).toBe(`${newer}\n${newer}`);
      expect(await inClone(clone, "ls")).toBe("README.md");
      gitIn(hub, "update-ref", "-d", "refs/remotes/origin/feature");
      await clone.bring(["origin/feature"]);
      expect(await inClone(clone, "git branch -r")).toBe("origin/main");
    });

    test("a ref the engine brought does not keep the clone, and discarding keeps nothing", async () => {
      const { clones, hub, dir, reports } = await setUp();
      gitIn(
        hub,
        "update-ref",
        "refs/phoebe/blockers/9",
        gitIn(hub, "commit-tree", "-m", "x", "origin/main^{tree}"),
      );
      const clone = await clones.open(REQUEST);
      await clone.bring(["refs/phoebe/blockers/9"]);
      expect(await clone.finish()).toBeNull();
      const other = await clones.open(REQUEST);
      await inClone(other, COMMIT_WORK);
      expect(await other.finish({ discard: true })).toBeNull();
      expect(clonesIn(dir)).toEqual([]);
      expect(reports).toEqual([]);
    });

    test("it commits as the hub is set up to", async () => {
      const { clones, hub } = await setUp();
      gitIn(hub, "config", "user.name", "Phoebe");
      gitIn(hub, "config", "user.email", "phoebe@example.com");
      const clone = await clones.open(REQUEST);
      expect(await inClone(clone, "git config user.name; git config user.email")).toBe(
        "Phoebe\nphoebe@example.com",
      );
    });
  });

  describe("bringing its commits back", () => {
    test("the unit's branch reaches GitHub from the hub", async () => {
      const { clones, hub, github, dir, leases, reports } = await setUp();
      const clone = await clones.open(REQUEST);
      const commit = await inClone(clone, COMMIT_WORK);
      expect(await clone.fetchBranch(WORK_BRANCH)).toBe(commit);
      createCloneHub({ repoDir: hub, token: () => undefined }).publish({
        commit: asSha(commit),
        branch: WORK_BRANCH,
      });
      expect(gitIn(github, "rev-parse", WORK_BRANCH)).toBe(commit);
      expect(await clone.finish()).toBeNull();
      expect(clonesIn(dir)).toEqual([]);
      expect(leases.list()).toEqual([]);
      expect(reports).toEqual([]);
      expect(gitIn(hub, "for-each-ref", "refs/phoebe")).toBe("");
      expect(gitIn(copyOf(dir), "for-each-ref", "refs/clones")).toBe("");
    });

    test("only the named branch comes, into a private ref, with no tags", async () => {
      const { clones, hub } = await setUp();
      const clone = await clones.open(REQUEST);
      const before = gitIn(hub, "for-each-ref");
      const other = await inClone(
        clone,
        "git checkout -qb other; git commit -q --allow-empty -m other; git rev-parse HEAD; git checkout -q -",
      );
      await inClone(clone, `${COMMIT_WORK}; git tag light; git tag -a -m heavy heavy`);
      const commit = await clone.fetchBranch(WORK_BRANCH);
      const added = gitIn(hub, "for-each-ref")
        .split("\n")
        .filter((line) => !before.includes(line));
      expect(added).toEqual([`${commit} commit\trefs/phoebe/clones/${clone.id}`]);
      expect(hasCommit(hub, other)).toBe(false);
    });

    test("the commit a detached clone is at comes back too", async () => {
      const { clones, hub } = await setUp();
      const clone = await clones.open({ ...REQUEST, branch: null });
      const commit = await inClone(clone, COMMIT_WORK);
      expect(await clone.fetchHead()).toBe(commit);
      expect(gitIn(hub, "rev-parse", `refs/phoebe/clones/${clone.id}`)).toBe(commit);
    });

    test("a malformed commit is refused", async () => {
      const { clones, hub } = await setUp();
      const clone = await clones.open(REQUEST);
      const commit = await inClone(
        clone,
        `printf 'tree %s\\nauthor nobody\\ncommitter nobody\\n\\nbad\\n' "$(git rev-parse HEAD^{tree})" \\
           | git hash-object -t commit -w --literally --stdin > .git/bad
         git update-ref refs/heads/bad "$(cat .git/bad)"; cat .git/bad`,
      );
      await expect(clone.fetchBranch(asBranchRef("bad"))).rejects.toThrow(/fsck|missingEmail/);
      expect(gitIn(hub, "for-each-ref", "refs/phoebe")).toBe("");
      expect(hasCommit(hub, commit)).toBe(false);
    });

    test("a clone that never answers is given up on, and the next fetch works", async () => {
      const { clones } = await setUp({ fetchMs: 1_500 });
      const clone = await clones.open(REQUEST);
      const commit = await inClone(clone, COMMIT_WORK);
      await inClone(clone, "mkfifo .git/packed-refs");
      await expect(clone.fetchBranch(WORK_BRANCH)).rejects.toThrow("timed out after 1500ms");
      await inClone(clone, "rm .git/packed-refs");
      expect(await clone.fetchBranch(WORK_BRANCH)).toBe(commit);
    });

    test("a branch that is not there is an error", async () => {
      const { clones } = await setUp();
      const clone = await clones.open(REQUEST);
      await expect(clone.fetchBranch(asBranchRef("nowhere"))).rejects.toThrow(
        "couldn't find remote ref refs/heads/nowhere",
      );
    });

    test("what a unit plants in its clone never runs with the engine's environment", async () => {
      vi.stubEnv("ONLY_IN_THE_ENGINE", "secret");
      onTestFinished(() => void vi.unstubAllEnvs());
      const { clones, hub, dir } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, COMMIT_WORK);
      const ran = join(dir, "ran");
      await inClone(
        clone,
        `cat > .git/planted <<'END'
#!/bin/sh
echo "ran \${ONLY_IN_THE_ENGINE-without it}" >> ${ran}
END
         chmod +x .git/planted
         for hook in pre-push post-checkout post-update pre-receive reference-transaction pre-auto-gc; do
           cp .git/planted .git/hooks/$hook; done
         git config core.fsmonitor "$PWD/.git/planted"
         git config uploadpack.packObjectsHook "$PWD/.git/planted"`,
      );
      const commit = await clone.fetchBranch(WORK_BRANCH);
      expect(existsSync(ran)).toBe(false);
      createCloneHub({ repoDir: hub, token: () => undefined }).publish({
        commit,
        branch: WORK_BRANCH,
      });
      expect(existsSync(ran)).toBe(false);
      await clone.finish();
      expect(new Set(readFileSync(ran, "utf8").trim().split("\n"))).toEqual(
        new Set(["ran without it"]),
      );
    });

    test("a hook in the hub does not run either", async () => {
      const { clones, hub } = await setUp();
      const hook = join(hub, ".git/hooks/reference-transaction");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const clone = await clones.open(REQUEST);
      const commit = await inClone(clone, COMMIT_WORK);
      expect(await clone.fetchBranch(WORK_BRANCH)).toBe(commit);
    });
  });

  describe("saving a checkpoint of it", () => {
    const REF = "refs/phoebe/paused/work/issues/issue%3A7";
    const checkpointOf = async (clone: Parameters<typeof inClone>[0]) => ({
      ref: REF,
      sha: await inClone(
        clone,
        `${COMMIT_WORK} >/dev/null; git update-ref ${REF} HEAD; git rev-parse HEAD`,
      ),
    });

    test("the checkpoint is in the hub, and the clone goes whatever it holds", async () => {
      const { clones, hub, dir, reports } = await setUp();
      const clone = await clones.open(REQUEST);
      const checkpoint = await checkpointOf(clone);
      await inClone(clone, "echo new > new.txt");
      await clone.saveCheckpoint(checkpoint);
      expect(await clone.finish()).toBeNull();
      expect(gitIn(hub, "rev-parse", REF)).toBe(checkpoint.sha);
      expect(clonesIn(dir)).toEqual([]);
      expect(reports).toEqual([]);
    });

    test("the clone is kept when the checkpoint cannot be fetched, also when it is discarded", async () => {
      const { clones, hub, dir, reports, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      const checkpoint = await checkpointOf(clone);
      await inClone(clone, "git config uploadpack.hideRefs refs/phoebe");
      await expect(clone.saveCheckpoint(checkpoint)).rejects.toThrow("couldn't find remote ref");
      expect(await clone.finish({ discard: true })).toMatchObject({ id: clone.id });
      expect(clonesIn(dir)).toEqual([clone.id]);
      expect(reports).toEqual([expect.stringContaining("did not reach the hub")]);
      expect(leases.list()).toMatchObject([{ id: clone.id, reason: null }]);
      expect(gitIn(hub, "for-each-ref", "refs/phoebe")).toBe("");
    });

    test("another commit under the checkpoint's ref is refused", async () => {
      const { clones, hub, dir } = await setUp();
      const clone = await clones.open(REQUEST);
      const checkpoint = await checkpointOf(clone);
      await inClone(clone, `git update-ref ${REF} origin/main`);
      await expect(clone.saveCheckpoint(checkpoint)).rejects.toThrow("moved from");
      await clone.finish();
      expect(clonesIn(dir)).toEqual([clone.id]);
      expect(gitIn(hub, "for-each-ref", "refs/phoebe")).toBe("");
    });
  });

  describe("making it again under an earlier name", () => {
    test("it is at the same path, unless a clone still has that name", async () => {
      const { clones } = await setUp();
      const first = await clones.open(REQUEST);
      await first.finish();
      const again = await clones.open({ ...REQUEST, id: first.id });
      expect(again.dir).toBe(first.dir);
      await inClone(again, COMMIT_WORK);
      await again.finish();
      const other = await clones.open({ ...REQUEST, id: first.id });
      expect(other.id).not.toBe(first.id);
      expect(existsSync(join(again.dir, "work.txt"))).toBe(true);
      await other.finish();
    });

    test("a second open cannot take the name while the first is being made", async () => {
      const { clones } = await setUp();
      const first = await clones.open(REQUEST);
      await first.finish();
      const request = { ...REQUEST, id: first.id };
      const [one, two] = await Promise.allSettled([clones.open(request), clones.open(request)]);
      const made = [one, two].flatMap((each) => (each.status === "fulfilled" ? [each.value] : []));
      const refused = [one, two].flatMap((each) =>
        each.status === "rejected" ? [each.reason as unknown] : [],
      );
      expect(made.map(({ id }) => id)).toEqual([first.id]);
      expect(refused).toEqual([expect.any(WorktreeLeasedError)]);
      expect(existsSync(join(made[0]!.dir, "README.md"))).toBe(true);
      await made[0]!.finish();
    });
  });

  describe("its lease", () => {
    test("there is one record per clone, which names the holder", async () => {
      const { clones, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      expect(leases.list()).toEqual([
        {
          id: clone.id,
          branch: WORK_BRANCH,
          reason: `pipeline=work#issues:issue%3A7 pid=${process.pid}`,
          built: true,
        },
      ]);
    });

    test("a second clone of a branch is refused while the first is held", async () => {
      const { clones, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      await expect(clones.open(REQUEST)).rejects.toThrow(WorktreeLeasedError);
      expect(leases.list().map(({ id }) => id)).toEqual([clone.id]);
      await clone.finish();
      await (await clones.open(REQUEST)).finish();
    });
  });

  describe("deleting it", () => {
    test.each([
      ["a changed file", "echo more >> README.md", "1 uncommitted file(s), 0 commit(s)"],
      ["a new file", "echo new > new.txt", "1 uncommitted file(s), 0 commit(s)"],
      ["a commit", COMMIT_WORK, "0 uncommitted file(s), commits the hub does not have"],
      [
        "a commit on another branch",
        `git checkout -qb side; ${COMMIT_WORK}; git checkout -q -`,
        "0 uncommitted file(s), commits the hub does not have",
      ],
      [
        "a stash",
        "echo more >> README.md; git stash -q",
        "0 uncommitted file(s), commits the hub does not have",
      ],
      ["a broken repository", "rm .git/HEAD", "git could not say what it holds"],
    ])("one with %s is reported and kept", async (_what, script, why) => {
      const { clones, dir, reports, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, script);
      const kept = await clone.finish();
      expect(kept).toMatchObject({ id: clone.id, branch: WORK_BRANCH });
      expect(kept?.why).toContain(why);
      expect(reports).toEqual([expect.stringContaining(`${clone.id} of ${WORK_BRANCH}`)]);
      expect(clonesIn(dir)).toEqual([clone.id]);
      expect(leases.list()).toMatchObject([{ id: clone.id, reason: null }]);

      expect((await clones.reclaim(PIPELINES)).kept).toMatchObject([{ id: clone.id }]);
      expect(clonesIn(dir)).toEqual([clone.id]);
      await (await clones.open(REQUEST)).finish();
      expect(clonesIn(dir)).toEqual([clone.id]);
    });

    test("commits that were fetched and not pushed are counted, and the clone goes once they are pushed", async () => {
      const { clones, hub, dir } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, COMMIT_WORK);
      const commit = await clone.fetchBranch(WORK_BRANCH);
      expect((await clone.finish())?.why).toContain("1 commit(s) not on GitHub");
      createCloneHub({ repoDir: hub, token: () => undefined }).publish({
        commit,
        branch: WORK_BRANCH,
      });
      expect(await clones.reclaim(PIPELINES)).toMatchObject({ removed: [clone.id], kept: [] });
      expect(clonesIn(dir)).toEqual([]);
    });

    test.each(["--assume-unchanged", "--skip-worktree"])(
      "a change hidden by %s keeps the clone, and leaves its index alone",
      async (flag) => {
        const { clones, connection } = await setUp();
        const clone = await clones.open(REQUEST);
        await inClone(clone, `git update-index ${flag} README.md; echo changed > README.md`);
        const look = "git ls-files -v --stage; ls .git";
        const before = await inClone(clone, look);
        expect((await clone.finish())?.why).toContain("1 uncommitted file(s)");
        const kept = await connection.openKeptClone(REQUEST.place, clone.id);
        expect(await inClone(kept, look)).toBe(before);
      },
    );

    test.each(["--assume-unchanged", "--skip-worktree"])(
      "a flag set by %s on a file nobody changed does not keep the clone",
      async (flag) => {
        const { clones } = await setUp();
        const clone = await clones.open(REQUEST);
        await inClone(clone, `git update-index ${flag} README.md`);
        expect(await clone.finish()).toBeNull();
      },
    );

    test("files that sparse checkout left out do not keep the clone", async () => {
      const { clones } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, "git sparse-checkout set --no-cone /nothing");
      expect(await inClone(clone, "ls; git ls-files -v")).toBe("S README.md");
      expect(await clone.finish()).toBeNull();
    });

    test("a ref to something that is no commit keeps the clone", async () => {
      const { clones } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, "git update-ref refs/keep/blob HEAD:README.md");
      expect((await clone.finish())?.why).toContain("commits the hub does not have");
    });

    test("folders the unit closed to itself go too", async () => {
      const { clones, dir } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, "echo cache/ >> .git/info/exclude; mkdir -p cache/a; touch cache/a/f");
      await inClone(clone, "chmod 500 cache/a; chmod 000 cache");
      expect(await clone.finish()).toBeNull();
      expect(clonesIn(dir)).toEqual([]);
    });

    test("a sweep leaves clones that are held or in use, and takes those of a pipeline that is gone", async () => {
      const { clones, connection, leases, dir } = await setUp();
      const held = await clones.open(REQUEST);
      expect(await clones.reclaim(PIPELINES)).toEqual({ removed: [], kept: [], busy: [] });
      expect(await clones.reclaim(new Set())).toEqual({ removed: [], kept: [], busy: [held.id] });
      await expect(connection.removeClone(held.id)).rejects.toThrow("in use");

      const place = REQUEST.place;
      const { execution } = await connection.openNewClone(place, "clone-half-made");
      await execution.close();
      leases.take({ id: "clone-half-made", branch: null, owner: "retired#issues:1" });
      expect(await clones.reclaim(PIPELINES)).toMatchObject({
        removed: ["clone-half-made"],
        kept: [],
      });
      expect(clonesIn(dir)).toEqual([held.id]);
    });

    test("one that its lease says to discard goes, whatever it holds", async () => {
      const { clones, dir, leases, reports } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, `${COMMIT_WORK}; echo half > half.txt`);
      await clone.finish();
      expect(reports).toHaveLength(1);
      leases.discard(clone.id);
      expect(await clones.reclaim(PIPELINES)).toEqual({ removed: [clone.id], kept: [], busy: [] });
      expect(clonesIn(dir)).toEqual([]);
      expect(leases.list()).toEqual([]);
    });

    test("one that was to be discarded when the connection went is not looked into later", async () => {
      const { clones, connection, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      await connection.close();
      expect((await clone.finish({ discard: true }))?.why).toContain("lost");
      expect(leases.list()).toMatchObject([{ id: clone.id, reason: null, discard: true }]);
    });

    test("a clone no record names is checked like any other", async () => {
      const { clones, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      await inClone(clone, "echo new > new.txt");
      await clone.finish();
      leases.forget(clone.id);
      expect((await clones.reclaim(PIPELINES)).kept).toMatchObject([
        { id: clone.id, branch: null },
      ]);
    });

    test("a pipeline's own leases are broken when it starts again", async () => {
      const { clones, leases } = await setUp();
      const clone = await clones.open(REQUEST);
      expect(leases.breakOwn("other")).toEqual([]);
      expect(leases.breakOwn("work")).toEqual([clone.id]);
      expect(leases.list()).toMatchObject([{ id: clone.id, reason: null }]);
    });
  });

  describe("the runner's copy", () => {
    test("nothing is pruned from it while a clone borrows from it", async () => {
      const { clones, dir, hub, github } = await setUp();
      const clone = await clones.open(REQUEST);
      const start = await inClone(clone, "git rev-parse HEAD");
      gitIn(github, "update-ref", "-d", "refs/heads/main");
      expect(gitIn(copyOf(dir), "config", "gc.auto")).toBe("0");
      expect(gitIn(copyOf(dir), "for-each-ref", "--contains", start, "refs/clones")).toContain(
        clone.id,
      );
      gitIn(copyOf(dir), "gc", "--quiet", "--prune=now");
      expect(hasCommit(hub, start)).toBe(true);
      expect(await inClone(clone, "git fsck --connectivity-only && git log --format=%s")).toContain(
        "README.md",
      );
    });

    test("a runner that starts again keeps the clones and clears what a killed push left", async () => {
      const setup = await setUp();
      const clone = await setup.clones.open(REQUEST);
      await inClone(clone, "echo new > new.txt");
      await clone.finish();
      gitIn(copyOf(setup.dir), "update-ref", "refs/clones/clone-gone/x", "refs/phoebe/base");
      const lock = join(copyOf(setup.dir), "refs/phoebe/base.lock");
      writeFileSync(lock, "");
      const { connection } = await setup.restartRunner();
      expect(existsSync(lock)).toBe(false);
      expect(gitIn(copyOf(setup.dir), "for-each-ref", "refs/clones/clone-gone")).toBe("");
      expect(await connection.listClones()).toEqual([{ id: clone.id, open: false }]);
      const { execution, dir } = await connection.openKeptClone(REQUEST.place, clone.id);
      expect(await inClone({ execution, dir }, "cat new.txt")).toBe("new");
    });
  });

  test.each(["../escape", "a/b", "", "UPPER", "-dash"])("%j does not name a clone", async (id) => {
    const { connection, dir } = await setUp();
    await expect(connection.removeClone(id)).rejects.toThrow("does not name a clone");
    if (id !== "") {
      await expect(connection.openNewClone(REQUEST.place, id)).rejects.toThrow(
        "does not name a clone",
      );
    }
    expect(clonesIn(dir)).toEqual([]);
  });

  test("a runner given a relative folder still makes clones that can borrow", async () => {
    const { clones } = await setUp({}, relative(process.cwd(), runnerDir()));
    const clone = await clones.open(REQUEST);
    expect(await inClone(clone, "git log --format=%s")).toBe("README.md");
    expect(await clone.finish()).toBeNull();
  });

  test("the base branch is compared against even when the unit starts elsewhere", async () => {
    const { clones, commitOnGitHub } = await setUp();
    commitOnGitHub("feature", "feature.txt");
    const base = asBranchRef("feature");
    const clone = await clones.open({ ...REQUEST, start: `origin/${MAIN_BRANCH}`, base });
    expect(await inClone(clone, "git diff --name-only HEAD origin/feature")).toBe("feature.txt");
  });
});
