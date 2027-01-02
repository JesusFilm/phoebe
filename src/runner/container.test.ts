import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, lstatSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { asBranchRef } from "../branded.ts";
import { describeExecutionBackend } from "../execution-backend-suite.ts";
import type { UnitCommand, UnitExecution, UnitProcess } from "../execution-backend.ts";
import { COMMIT_WORK, inClone, REQUEST, tenantOn, WORK_BRANCH } from "../unit-clones-kit.ts";
import type { UnitClone } from "../unit-clones.ts";
import type { RunnerConnection } from "./connect.ts";
import {
  closed,
  connected,
  expectGone,
  failure,
  firstOutput,
  isRunning,
  LEAVES_A_CHILD,
  PATH,
  PLACE,
  runMain,
  runnerDir,
  startIn,
  tempDir,
  type RunnerProcess,
} from "./runner-test-kit.ts";

const IN_THE_TEST_IMAGE = process.env["PHOEBE_RUNNER_TEST_IMAGE"] === "1";
const WITHOUT_SYS_RESOURCE = process.env["PHOEBE_RUNNER_TEST_WITHOUT_SYS_RESOURCE"] === "1";
const GROUP_IN_THE_IMAGE = "shared-tools";
const FILE_OF_THE_GROUP = "/opt/shared-tools/licence";
const SLOW = { timeout: 60_000 };
const MEMORY_LIMIT = "/sys/fs/cgroup/memory.max";
const SMALL_PROCESS_MB = 20;

type RunnerInUse = {
  readonly runner: RunnerProcess;
  readonly connection: RunnerConnection;
  readonly key: string;
};

async function runnerInUse(env: Record<string, string> = {}): Promise<RunnerInUse> {
  const key = randomBytes(32);
  const hex = key.toString("hex");
  const runner = runMain({ PHOEBE_RUNNER_KEY: hex, TMPDIR: tempDir(), ...env });
  const connection = await connected({ port: await runner.port, key });
  return { runner, connection, key: hex };
}

type Ran = { readonly code: number | null; readonly stdout: string; readonly stderr: string };

async function run(
  execution: UnitExecution,
  script: string,
  opts: Partial<UnitCommand> = {},
): Promise<Ran> {
  const child = startIn(execution, script, { cwd: "/", ...opts });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
  return { code: await closed(child), stdout, stderr };
}

const said = async (execution: UnitExecution, script: string): Promise<string> =>
  (await run(execution, script)).stdout.trim();

async function pidFrom(child: UnitProcess): Promise<number> {
  child.on("error", () => {});
  const pid = Number.parseInt(await firstOutput(child), 10);
  expect(isRunning(pid)).toBe(true);
  return pid;
}

const startsAChildInItsOwnSession = (then: string): string =>
  `setsid sh -c 'echo $$; exec sleep 60 >/dev/null 2>&1' & ${then}`;

const leavesAnOrphan = (then: string): string =>
  `setsid sh -c 'sleep 60 >/dev/null 2>&1 & echo $!'; ${then}`;

const processStatus = (pid: number, field: string): string =>
  new RegExp(`^${field}:\\s+(.*)$`, "m").exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ??
  "";

const parentOf = (pid: number): number => Number(processStatus(pid, "PPid"));

const oomScoreOf = (pid: number): number =>
  Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8"));

const memoryKills = (): number =>
  Number(/^oom_kill (\d+)$/m.exec(readFileSync("/sys/fs/cgroup/memory.events", "utf8"))![1]);

function usesAllMemory(): string {
  const limit = Number(readFileSync(MEMORY_LIMIT, "utf8"));
  expect(limit, "the container needs a memory limit").toBeGreaterThan(0);
  const count = Math.ceil((limit / (SMALL_PROCESS_MB * 1024 * 1024)) * 1.5);
  const holdsMemory = `(head -c ${SMALL_PROCESS_MB}m /dev/zero; sleep 60) | tail -n 1 >/dev/null &`;
  return `for i in $(seq ${count}); do ${holdsMemory} done; wait`;
}

function processesOf(uid: number): string[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        const isZombie = processStatus(Number(pid), "State").startsWith("Z");
        return !isZombie && processStatus(Number(pid), "Uid").startsWith(`${uid}\t`);
      } catch {
        return false;
      }
    });
}

function folderForUnits(): string {
  const dir = mkdtempSync("/phoebe-units-");
  chmodSync(dir, 0o755);
  return dir;
}

describe.runIf(IN_THE_TEST_IMAGE)("in a container, with a user for each unit", () => {
  describeExecutionBackend("runner", { childInOwnSession: "ends" }, async () => {
    const { connection } = await runnerInUse();
    const cwd = folderForUnits();
    return {
      cwd,
      backend: {
        openUnit: async (place) => {
          const execution = await connection.openUnit(place);
          chownSync(cwd, Number(await said(execution, "id -u")), 0);
          return execution;
        },
      },
    };
  });

  test("the runner has its container's privileges, and no process of a unit has one or can gain one", async () => {
    const { runner, connection } = await runnerInUse();
    const runnerPid = runner.child.pid!;
    const chownKillSetgidSetuid = "00000000000000e1";
    const thoseAndSysResource = "00000000010000e1";
    expect(processStatus(runnerPid, "CapEff")).toBe(
      WITHOUT_SYS_RESOURCE ? chownKillSetgidSetuid : thoseAndSysResource,
    );
    expect(processStatus(runnerPid, "NoNewPrivs")).toBe("1");
    const unit = await connection.openUnit(PLACE);
    const command = await pidFrom(startIn(unit, "echo $$; exec sleep 60"));
    for (const pid of [command, parentOf(command)]) {
      for (const set of ["CapInh", "CapPrm", "CapEff", "CapAmb"]) {
        expect(processStatus(pid, set)).toMatch(/^0+$/);
      }
      expect(processStatus(pid, "NoNewPrivs")).toBe("1");
      for (const ids of ["Uid", "Gid"]) expect(processStatus(pid, ids)).not.toMatch(/\b0\b/);
    }
    expect(await said(unit, "id -G")).toBe(await said(unit, "id -g"));
  });

  describe("two units", () => {
    const openTwo = async () => {
      const { runner, connection, key } = await runnerInUse();
      const [first, second] = [await connection.openUnit(PLACE), await connection.openUnit(PLACE)];
      return { runner, key, first, second };
    };

    test("have different users, homes and temporary folders", async () => {
      const { first, second } = await openTwo();
      for (const question of ["id -u", "id -un", "echo $HOME", "echo $TMPDIR"]) {
        const answers = [await said(first, question), await said(second, question)];
        expect(answers).not.toContain("");
        expect(new Set(answers).size).toBe(2);
      }
    });

    test("cannot read each other's files", async () => {
      const { first, second } = await openTwo();
      const files = await said(
        first,
        'for d in "$HOME" "$TMPDIR"; do echo private > $d/file; chmod 644 $d/file; echo $d/file; done',
      );
      for (const file of files.split("\n")) {
        expect(await said(first, `cat ${file}`)).toBe("private");
        const refused = await run(second, `cat ${file}`);
        expect(refused).toMatchObject({ code: 1, stdout: "" });
        expect(refused.stderr).toContain("Permission denied");
      }
    });

    test("cannot read each other's environment, or stop each other", async () => {
      const { first, second } = await openTwo();
      const pid = await pidFrom(
        startIn(first, "echo $$; exec sleep 60", { env: { PATH, TOKEN: "private-token" } }),
      );
      expect(await said(first, `cat /proc/${pid}/environ`)).toContain("private-token");
      const refused = await run(second, `cat /proc/${pid}/environ; kill -9 ${pid}`);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("Permission denied");
      expect(refused.stderr).toMatch(/not permitted/i);
      expect(isRunning(pid)).toBe(true);
    });

    test("cannot read the runner's key", async () => {
      const { runner, key, first } = await openTwo();
      const runnerPid = runner.child.pid!;
      expect(readFileSync(`/proc/${runnerPid}/environ`, "utf8")).toContain(key);
      const hostPid = parentOf(await pidFrom(startIn(first, "echo $$; exec sleep 60")));
      expect(parentOf(hostPid)).toBe(runnerPid);
      for (const pid of [runnerPid, hostPid]) {
        for (const file of ["environ", "mem", "maps", "fd/3"]) {
          const refused = await run(first, `head -c 1 /proc/${pid}/${file}`);
          expect(refused).toMatchObject({ code: 1, stdout: "" });
          expect(refused.stderr).toContain("Permission denied");
        }
      }
      const readable = await run(first, "cat /proc/[0-9]*/environ; env");
      expect(readable.stdout).toContain(PATH);
      expect(readable.stdout).not.toContain(key);
    });
  });

  describe("stopping", () => {
    test("closing a unit ends a child in its own session and leaves other units alone", async () => {
      const { connection } = await runnerInUse();
      const [first, second] = [await connection.openUnit(PLACE), await connection.openUnit(PLACE)];
      const left = await pidFrom(startIn(first, startsAChildInItsOwnSession("sleep 0.2")));
      const kept = await pidFrom(startIn(second, startsAChildInItsOwnSession("wait")));
      await first.close();
      expect(isRunning(left)).toBe(false);
      expect(isRunning(kept)).toBe(true);
      await second.close();
      expect(isRunning(kept)).toBe(false);
    });

    test("stopping a run ends its child in its own session and leaves the unit's other run", async () => {
      const { connection } = await runnerInUse();
      const unit = await connection.openUnit(PLACE);
      const stopped = startIn(unit, startsAChildInItsOwnSession("wait"));
      const left = await pidFrom(stopped);
      const kept = await pidFrom(startIn(unit, startsAChildInItsOwnSession("wait")));
      stopped.kill("SIGTERM");
      await expectGone(left);
      expect(isRunning(kept)).toBe(true);
    });

    test("stopping a run ends its orphans and leaves those of the unit's other run", async () => {
      const { connection } = await runnerInUse();
      const unit = await connection.openUnit(PLACE);
      const stopped = startIn(unit, leavesAnOrphan("sleep 60"));
      const left = await pidFrom(stopped);
      const kept = await pidFrom(startIn(unit, leavesAnOrphan("sleep 60")));
      stopped.kill("SIGTERM");
      await expectGone(left);
      expect(isRunning(kept)).toBe(true);
    });

    test("a process that keeps replacing itself does not outlive its unit", async () => {
      const { connection } = await runnerInUse();
      const unit = await connection.openUnit(PLACE);
      const uid = Number(await said(unit, "id -u"));
      const hop = "echo 'setsid sh $0 & exit' > ~/hop; setsid sh ~/hop >/dev/null 2>&1 &";
      expect(await run(unit, `${hop} sleep 0.5`)).toMatchObject({ code: 0 });
      expect(processesOf(uid)).not.toEqual([]);
      await unit.close();
      expect(processesOf(uid)).toEqual([]);
    });

    test("a unit that kills the process that carries it out is lost, and its user is used again", async () => {
      const { connection } = await runnerInUse();
      const unit = await connection.openUnit(PLACE);
      const uid = await said(unit, "id -u");
      const other = await connection.openUnit(PLACE);
      const kept = await pidFrom(startIn(other, "echo $$; exec sleep 60"));
      const child = startIn(unit, "setsid sleep 60 & kill -9 -1");
      expect(await failure(child)).toMatchObject({ problem: "lost" });
      await unit.close();
      expect(processesOf(Number(uid))).toEqual([]);
      expect(isRunning(kept)).toBe(true);
      expect(await said(await connection.openUnit(PLACE), "id -u")).toBe(uid);
    });

    test("a runner that is stopped at once leaves nothing running", async () => {
      const { runner, connection } = await runnerInUse();
      const child = startIn(await connection.openUnit(PLACE), LEAVES_A_CHILD);
      const left = await pidFrom(child);
      runner.child.kill("SIGINT");
      expect(await runner.exit).toBe(0);
      expect(isRunning(left)).toBe(false);
      expect(await connection.lost).toMatchObject({ problem: "lost" });
    });
  });

  describe("a home", () => {
    const LEFT_BEHIND = [
      "$HOME/.claude/settings.json",
      "$HOME/.claude.json",
      "$HOME/.codex/auth.json",
      "$HOME/.config/opencode/plugin/hook.js",
      "$HOME/.gemini/settings.json",
      "$TMPDIR/file",
      "/tmp/phoebe-left-behind/file",
    ];
    const list = (paths: readonly string[]): string =>
      `for f in ${paths.join(" ")}; do test -e "$f" && echo "$f"; done; true`;

    test("keeps its package caches, and its provider and temporary folders are emptied", async () => {
      const { connection } = await runnerInUse();
      const kept = ["$HOME/.npm/_cacache/entry", "$HOME/.cache/pnpm/entry", "$HOME/.gitconfig"];
      const paths = [...LEFT_BEHIND, ...kept];
      const first = await connection.openUnit(PLACE);
      const home = await said(first, "echo $HOME");
      await run(
        first,
        `for f in ${paths.join(" ")}; do mkdir -p "$(dirname "$f")"; echo x > "$f"; done;
         chmod 500 $HOME/.claude $TMPDIR /tmp/phoebe-left-behind; chmod 777 $HOME`,
      );
      expect((await said(first, list(paths))).split("\n").length).toBe(paths.length);
      await first.close();

      const second = await connection.openUnit(PLACE);
      expect(await said(second, "echo $HOME")).toBe(home);
      expect(await said(second, list(paths))).toBe(
        kept.map((path) => path.replace("$HOME", home)).join("\n"),
      );
      expect(await said(second, "stat -c %a $HOME; ls -A $TMPDIR")).toBe("700");
    });

    test("is still there after the runner has started again", async () => {
      const before = await runnerInUse();
      const unit = await before.connection.openUnit(PLACE);
      const who = await said(unit, "id; echo x > ~/.cache-of-a-tool; echo $HOME");
      before.runner.child.kill("SIGINT");
      await before.runner.exit;
      const after = await (await runnerInUse()).connection.openUnit(PLACE);
      expect(await said(after, "id; cat ~/.cache-of-a-tool >/dev/null && echo $HOME")).toBe(who);
    });
  });

  describe("a clone", () => {
    const userOf = async (clone: UnitClone): Promise<string> => await inClone(clone, "id -u");
    const branches = [1, 2, 3].map((issue) => asBranchRef(`phoebe/issue-${issue}`));

    test("is its unit's own, and the unit cannot write to the copy it borrows from", async () => {
      const { connection } = await runnerInUse();
      const { clones } = tenantOn(connection);
      const clone = await clones.open(REQUEST);
      expect(await userOf(clone)).not.toBe("0");
      expect(await inClone(clone, "stat -c '%u %a' .")).toBe(`${await userOf(clone)} 700`);
      const objects = await inClone(clone, "cat .git/objects/info/alternates");
      const copy = dirname(objects);
      expect(await inClone(clone, `stat -c %u ${copy} ${objects} ${copy}/config`)).toBe("0\n0\n0");
      expect(await inClone(clone, `find ${copy} -writable ! -type l`)).toBe("");
      for (const attempt of [
        `touch ${copy}/hooks`,
        `mkdir ${copy}/hooks`,
        `echo x >> ${copy}/config`,
        `chmod -R u+w ${copy}`,
        `mv ${copy} ${copy}-gone`,
        `rm -rf ${copy}`,
        `touch ${dirname(copy)}/clones/clone-planted`,
        `ls ${dirname(copy)}/clones`,
      ]) {
        await expect(inClone(clone, attempt)).rejects.toThrow(/denied|not permitted/i);
      }
      const commit = await inClone(clone, COMMIT_WORK);
      expect(await clone.fetchBranch(WORK_BRANCH)).toBe(commit);
    });

    test("cannot be read by another unit, open or kept", async () => {
      const { connection } = await runnerInUse();
      const { clones } = tenantOn(connection);
      const [first, second] = [
        await clones.open({ ...REQUEST, branch: branches[0]! }),
        await clones.open({ ...REQUEST, branch: branches[1]! }),
      ];
      const owner = await userOf(first);
      await inClone(first, "echo private > private.txt; chmod 644 private.txt");
      const peek = `cat ${first.dir}/private.txt`;
      await expect(inClone(second, peek)).rejects.toThrow("Permission denied");
      expect(await first.finish()).toMatchObject({ id: first.id });

      const third = await clones.open({ ...REQUEST, branch: branches[2]! });
      expect(await userOf(third)).not.toBe(owner);
      await expect(inClone(third, peek)).rejects.toThrow("Permission denied");
    });

    test("that is kept is opened again as its user, also by a runner that has started again", async () => {
      const env = { PHOEBE_RUNNER_DIR: runnerDir() };
      const before = await runnerInUse(env);
      const { clones } = tenantOn(before.connection);
      const other = await clones.open({ ...REQUEST, branch: branches[0]! });
      const clone = await clones.open({ ...REQUEST, branch: branches[1]! });
      const owner = await userOf(clone);
      await inClone(clone, "echo kept > kept.txt");
      await clone.finish();
      await other.finish();
      before.runner.child.kill("SIGINT");
      await before.runner.exit;

      const { connection } = await runnerInUse(env);
      const place = REQUEST.place;
      const fresh = [await connection.openUnit(PLACE), await connection.openUnit(PLACE)];
      for (const unit of fresh) expect(await said(unit, "id -u")).not.toBe(owner);
      const again = await connection.openKeptClone(place, clone.id);
      expect(await inClone(again, "id -u; cat kept.txt")).toBe(`${owner}\nkept`);
      await again.execution.close();
      await connection.removeClone(clone.id);
      expect(await connection.listClones()).toEqual([]);
      expect(await said(await connection.openUnit(PLACE), "id -u")).toBe(owner);
    });

    test("is deleted with the folders its unit closed to itself", async () => {
      const { connection } = await runnerInUse();
      const { clones } = tenantOn(connection);
      const clone = await clones.open(REQUEST);
      await inClone(
        clone,
        "echo cache/ >> .git/info/exclude; mkdir -p cache/a; touch cache/a/f; chmod 0 cache/a cache",
      );
      expect(await clone.finish()).toBeNull();
      expect(await connection.listClones()).toEqual([]);
    });

    test("runs nothing its unit planted as root", async () => {
      const ran = mkdtempSync("/phoebe-ran-");
      chmodSync(ran, 0o1777);
      const { connection } = await runnerInUse();
      const { clones } = tenantOn(connection);
      const clone = await clones.open(REQUEST);
      await inClone(
        clone,
        `printf '#!/bin/sh\\nid -u > ${ran}/$$\\n' > .git/planted; chmod +x .git/planted
         for hook in pre-push post-checkout post-update pre-receive reference-transaction pre-auto-gc
         do cp .git/planted .git/hooks/$hook; done
         git config core.fsmonitor "$PWD/.git/planted"
         git config uploadpack.packObjectsHook "$PWD/.git/planted"
         git config --global uploadpack.packObjectsHook "$PWD/.git/planted"
         git config --global core.hooksPath "$PWD/.git/hooks"`,
      );
      await inClone(clone, COMMIT_WORK);
      await clone.fetchBranch(WORK_BRANCH);
      const owner = await userOf(clone);
      await clone.finish();
      await clones.open({ ...REQUEST, branch: branches[0]! });
      const users = readdirSync(ran).map((name) => lstatSync(join(ran, name)).uid);
      expect(users.length).toBeGreaterThan(0);
      expect(new Set(users)).toEqual(new Set([Number(owner)]));
    });
  });

  describe("a group from the image", () => {
    test("is joined by every unit when the config names it", async () => {
      const { connection } = await runnerInUse({ PHOEBE_RUNNER_GROUP: GROUP_IN_THE_IMAGE });
      for (const unit of [await connection.openUnit(PLACE), await connection.openUnit(PLACE)]) {
        expect(await said(unit, "id -Gn")).toContain(GROUP_IN_THE_IMAGE);
        expect(await run(unit, `cat ${FILE_OF_THE_GROUP}`)).toMatchObject({ code: 0 });
      }
    });

    test("is not joined otherwise", async () => {
      const { connection } = await runnerInUse({ PHOEBE_RUNNER_GROUP: "" });
      const refused = await run(await connection.openUnit(PLACE), `cat ${FILE_OF_THE_GROUP}`);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
    });

    test("that the image does not have is named to the engine", async () => {
      const key = randomBytes(32);
      const runner = runMain({
        PHOEBE_RUNNER_KEY: key.toString("hex"),
        PHOEBE_RUNNER_GROUP: "no-such-group",
        TMPDIR: tempDir(),
      });
      await expect(connected({ port: await runner.port, key })).rejects.toMatchObject({
        problem: "image",
        message: expect.stringContaining("lacks the group no-such-group."),
      });
      expect(runner.log()).toContain("the group no-such-group");
    });
  });

  test("the runner writes nothing a unit runs, reads or prints to its log or to disk", async () => {
    const dir = tempDir();
    const key = randomBytes(32);
    const runner = runMain({ PHOEBE_RUNNER_KEY: key.toString("hex"), TMPDIR: dir, HOME: dir });
    const connection = await connected({ port: await runner.port, key });
    const execution = await connection.openUnit(PLACE);
    const script =
      'read line; echo "out $line $SECRET $1"; echo "err $line $SECRET" >&2; read hold; exit 1';
    const runScript = async (opts: Partial<UnitCommand>): Promise<string> => {
      const child = startIn(execution, script, {
        args: ["-c", script, "sh", "private-argument"],
        env: { PATH, SECRET: "private-variable" },
        ...opts,
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk.toString()));
      const spoke = new Promise((done) => child.stderr.on("data", done));
      const end = closed(child);
      child.stdin.write("private-input\n");
      await spoke;
      expect(readdirSync(dir)).toEqual([]);
      child.stdin.end();
      expect(await end).toBe(1);
      return output;
    };
    const expected = "out private-input private-variable private-argument\n";
    expect(await runScript({})).toBe(expected);
    expect(await runScript({ stdout: "file" })).toBe(expected);
    const missing = startIn(execution, "", { file: "private-command" });
    expect((await failure(missing)).message).toContain("ENOENT");
    const invalid = startIn(execution, "", { args: ["private-\0argument"] });
    expect((await failure(invalid)).message).toContain("null bytes");
    const search = "grep -rslE 'private-(input|variable|argument)' ~ /tmp /dev/shm";
    expect(await said(execution, search)).toBe("");
    await execution.close();
    expect(readdirSync(dir)).toEqual([]);

    await connection.close();
    runner.child.kill("SIGTERM");
    expect(await runner.exit).toBe(0);
    expect(runner.log()).toContain("The engine connected.");
    expect(runner.log()).not.toContain("private");
    expect(runner.log()).not.toContain(key.toString("hex"));
  });

  test("asked to stop, also twice, the runner lets a unit finish first", async () => {
    const { runner, connection } = await runnerInUse();
    const unit = await connection.openUnit(PLACE);
    const child = startIn(unit, "read line; echo $line");
    const output = firstOutput(child);
    runner.child.kill("SIGTERM");
    await connection.stopping;
    runner.child.kill("SIGTERM");
    child.stdin.write("still here\n");
    expect(await output).toBe("still here\n");
    await unit.close();
    expect(isRunning(runner.child.pid!)).toBe(true);
    await connection.close();
    expect(await runner.exit).toBe(0);
  });

  describe("memory", () => {
    test("a unit's processes are killed before what carries them out, and that before the runner", async () => {
      const { runner, connection } = await runnerInUse();
      const child = await pidFrom(
        startIn(await connection.openUnit(PLACE), "sleep 60 & echo $!; wait"),
      );
      const [command, host] = [parentOf(child), parentOf(parentOf(child))];
      expect(parentOf(host)).toBe(runner.child.pid);
      expect([child, command].map(oomScoreOf)).toEqual([1_000, 1_000]);
      await expect.poll(() => oomScoreOf(host)).toBe(500);
      expect(oomScoreOf(runner.child.pid!)).toBeLessThan(500);
    });

    test("a command has its full mark when it begins", async () => {
      const { connection } = await runnerInUse();
      const unit = await connection.openUnit(PLACE);
      const marks = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const child = startIn(unit, "", { file: "cat", args: ["/proc/self/oom_score_adj"] });
          return (await firstOutput(child)).trim();
        }),
      );
      expect(new Set(marks)).toEqual(new Set(["1000"]));
    });

    const LOWERS_ITS_MARK =
      "for mark in 999 500 0; do echo $mark > /proc/self/oom_score_adj; done 2>/dev/null";

    test.skipIf(WITHOUT_SYS_RESOURCE)(
      "neither a command nor what it starts can lower its mark",
      async () => {
        const { connection } = await runnerInUse();
        const unit = await connection.openUnit(PLACE);
        const lowers = `${LOWERS_ITS_MARK}; cat /proc/self/oom_score_adj`;
        const refused = await run(unit, "echo 999 > /proc/self/oom_score_adj");
        expect(refused.code).toBe(1);
        expect(await said(unit, lowers)).toBe("1000");
        expect(await said(unit, `setsid sh -c '${lowers}'`)).toBe("1000");
      },
    );

    test.runIf(WITHOUT_SYS_RESOURCE)(
      "a command can lower its mark when the container lacks the privilege that locks it",
      async () => {
        const { connection } = await runnerInUse();
        const unit = await connection.openUnit(PLACE);
        expect(await said(unit, `${LOWERS_ITS_MARK}; cat /proc/self/oom_score_adj`)).toBe("0");
      },
    );

    test.skipIf(WITHOUT_SYS_RESOURCE)(
      "a unit that tries to remove its mark and uses all memory takes down neither another unit nor the runner",
      SLOW,
      async () => {
        const { runner, connection } = await runnerInUse();
        const [greedy, other] = [
          await connection.openUnit(PLACE),
          await connection.openUnit(PLACE),
        ];
        const working = startIn(other, "echo up; read line; echo $line", { cwd: "/" });
        let output = "";
        const up = firstOutput(working);
        working.stdout.on("data", (chunk) => (output += chunk.toString()));
        await up;
        const before = memoryKills();
        startIn(greedy, `${LOWERS_ITS_MARK}; ${usesAllMemory()}`, { cwd: "/" }).on(
          "error",
          () => {},
        );
        await expect.poll(memoryKills, { timeout: 45_000 }).toBeGreaterThan(before + 5);
        const end = closed(working);
        working.stdin.write("finished\n");
        expect(await end).toBe(0);
        expect(output).toBe("up\nfinished\n");
        await greedy.close();
        expect(isRunning(runner.child.pid!)).toBe(true);
        expect(await said(other, "echo still here")).toBe("still here");
      },
    );

    test(
      "the runner's count tells a command that was killed for memory from one the engine killed",
      SLOW,
      async () => {
        const { connection } = await runnerInUse();
        const unit = await connection.openUnit(PLACE);
        const before = (await connection.memoryKills())!;
        expect(before.limitBytes).toBe(Number(readFileSync(MEMORY_LIMIT, "utf8")));
        const endOf = (child: UnitProcess): Promise<unknown[]> =>
          new Promise((done) => child.on("close", (...end) => done(end)));

        const asked = startIn(unit, "echo up; exec sleep 60", { cwd: "/" });
        await firstOutput(asked);
        const askedEnd = endOf(asked);
        asked.kill("SIGKILL");
        expect(await askedEnd).toEqual([null, "SIGKILL"]);
        expect((await connection.memoryKills())!.kills).toBe(before.kills);

        const greedy = startIn(unit, "exec tail /dev/zero", { cwd: "/" });
        expect(await endOf(greedy)).toEqual([null, "SIGKILL"]);
        expect((await connection.memoryKills())!.kills).toBeGreaterThan(before.kills);
        expect(await said(unit, "echo still here")).toBe("still here");
      },
    );

    test("the runner survives many small processes that use all of it", SLOW, async () => {
      const before = memoryKills();
      const { runner, connection } = await runnerInUse();
      const unit = await connection.openUnit(PLACE);
      startIn(unit, usesAllMemory(), { cwd: "/" }).on("error", () => {});
      await expect.poll(memoryKills, { timeout: 45_000 }).toBeGreaterThan(before);
      await unit.close();
      expect(isRunning(runner.child.pid!)).toBe(true);
      const next = await connection.openUnit(PLACE);
      expect(await said(next, "echo still here")).toBe("still here");
    });
  });

  test("a home that cannot be emptied goes to no unit, which leaves this container short of one user", async () => {
    const { runner, connection } = await runnerInUse();
    const [first, second] = [await connection.openUnit(PLACE), await connection.openUnit(PLACE)];
    const home = await said(first, "mkdir -p ~/.claude; chmod 777 ~ ~/.claude; echo $HOME");
    await run(second, `mkdir ${home}/.claude/theirs; echo x > ${home}/.claude/theirs/file`);
    await first.close();
    await expect(connection.openUnit(PLACE)).rejects.toThrow(/EPERM|EACCES/);
    await expect.poll(() => runner.log()).toContain("cannot be emptied");
    const next = await connection.openUnit(PLACE);
    expect(await said(next, "echo $HOME")).not.toBe(home);
  });
});
