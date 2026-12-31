import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { checkoutGit } from "./checkout-git.ts";
import {
  inShell,
  OutsideUnitError,
  type UnitCommand,
  type UnitExecution,
  type UnitPlace,
} from "./execution-backend.ts";

type ProcessExecution = Pick<UnitExecution, "start" | "close">;

/** A backend to test, and a directory its processes can run in. */
export type BackendUnderTest<E extends ProcessExecution = UnitExecution> = {
  readonly backend: { openUnit(place: UnitPlace): Promise<E> };
  readonly cwd: string;
};

type Setup<E extends ProcessExecution> = () => BackendUnderTest<E> | Promise<BackendUnderTest<E>>;

/** Where backends differ by decision. */
export type BackendTraits = {
  /** What stopping a process does to a child of it that started its own session. */
  readonly childInOwnSession: "escapes" | "ends";
};

type Ended = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

const PLACE = { unit: { kind: "issues", id: "issue:7" }, workspace: "scratch" } as const;
const PATH = "/usr/local/bin:/usr/bin:/bin";
const LONGER_THAN_THE_TEST = "sleep 60";
const LEAVES_A_CHILD = `${LONGER_THAN_THE_TEST} >/dev/null 2>&1 & echo $!`;
const LEAVES_A_CHILD_IN_ITS_OWN_SESSION = `
  const { spawn } = require("node:child_process");
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  console.log(child.pid);
  setInterval(() => {}, 1000);
`;

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

const expectGone = (pid: number): Promise<void> =>
  expect.poll(() => isRunning(pid), { timeout: 5_000 }).toBe(false);

function opener<E extends ProcessExecution>(setup: Setup<E>) {
  return async () => {
    const { backend, cwd } = await setup();
    const execution = await backend.openUnit(PLACE);
    const start = (script: string, opts: Partial<UnitCommand> = {}) => {
      const child = execution.start({ ...inShell(script), cwd, env: { PATH }, ...opts });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
      child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
      const ended = new Promise<Ended>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) =>
          resolve({
            code,
            signal,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          }),
        );
      });
      ended.catch(() => {});
      const said = new Promise<void>((resolve) => child.stdout.on("data", () => resolve()));
      const saidPid = async (): Promise<number> => {
        await said;
        const pid = Number.parseInt(Buffer.concat(stdout).toString("utf8"), 10);
        onTestFinished(() => {
          if (isRunning(pid)) process.kill(pid, "SIGKILL");
        });
        expect(isRunning(pid)).toBe(true);
        return pid;
      };
      return { child, ended, said, saidPid };
    };
    return { execution, start, cwd };
  };
}

/** How every backend runs a unit's processes, run against the one `setup` makes. */
export function describeUnitProcesses(
  name: string,
  traits: BackendTraits,
  setup: Setup<ProcessExecution>,
): void {
  const open = opener(setup);

  describe(`${name} execution backend`, () => {
    describe("input", () => {
      test("what is written reaches the process, which sees the end of it", async () => {
        const { start } = await open();
        const { child, ended } = start("cat; echo end");
        child.stdin.write("one\n");
        child.stdin.write("twö\n");
        child.stdin.end();
        expect(await ended).toMatchObject({ code: 0, stdout: "one\ntwö\nend\n" });
      });

      test("a process given none reads an empty input that is not a pipe", async () => {
        const { start } = await open();
        const { ended } = start("test -p /dev/stdin && echo pipe; cat; echo end", {
          stdin: "none",
        });
        expect(await ended).toMatchObject({ code: 0, stdout: "end\n" });
      });
    });

    describe("output", () => {
      test("the two streams arrive apart", async () => {
        const { start } = await open();
        const { ended } = start("echo out; echo err >&2");
        expect(await ended).toMatchObject({ stdout: "out\n", stderr: "err\n" });
      });

      test("it arrives while the process is still running", async () => {
        const { start } = await open();
        const { child, ended, said } = start("echo ready; read line; echo $line");
        await said;
        child.stdin.write("go\n");
        expect(await ended).toMatchObject({ code: 0, stdout: "ready\ngo\n" });
      });

      test("all of a long output is delivered before close", async () => {
        const { start } = await open();
        const { ended } = start("head -c 3000000 /dev/zero | tr '\\0' x");
        expect((await ended).stdout.length).toBe(3_000_000);
      });

      test("collected in a file, it arrives whole before close", async () => {
        const { start } = await open();
        const { ended } = start("head -c 3000000 /dev/zero | tr '\\0' x; echo err >&2; exit 3", {
          stdout: "file",
        });
        const { code, stdout, stderr } = await ended;
        expect(stdout.length).toBe(3_000_000);
        expect({ code, stderr }).toEqual({ code: 3, stderr: "err\n" });
      });

      test("stderr sent to the engine does not reach the caller", async () => {
        const { start } = await open();
        const { ended } = start("echo out; echo 'expected in the test log' >&2", {
          stderr: "engine",
        });
        expect(await ended).toMatchObject({ code: 0, stdout: "out\n", stderr: "" });
      });
    });

    describe("exit", () => {
      test.each([0, 1, 42])("code %i is reported", async (code) => {
        const { start } = await open();
        expect(await start(`exit ${code}`).ended).toMatchObject({ code, signal: null });
      });

      test("exit is reported while something else still holds the output open", async () => {
        const { start } = await open();
        const { child } = start(`${LONGER_THAN_THE_TEST} & exit 5`);
        const code = await new Promise((resolve) => child.on("exit", resolve));
        child.kill("SIGKILL");
        expect(code).toBe(5);
      });

      test("a command that is not there is an error", async () => {
        const { start } = await open();
        const { ended } = start("", { file: "phoebe-no-such-command", args: [] });
        await expect(ended).rejects.toThrow("ENOENT");
      });
    });

    describe("environment", () => {
      test("holds what the command names and nothing of the engine's", async () => {
        const { start } = await open();
        process.env["ONLY_IN_THE_ENGINE"] = "leaked";
        try {
          const { ended } = start('echo "$GREETING|${ONLY_IN_THE_ENGINE-unset}"', {
            env: { PATH, GREETING: "hello" },
          });
          expect((await ended).stdout).toBe("hello|unset\n");
        } finally {
          delete process.env["ONLY_IN_THE_ENGINE"];
        }
      });

      test("the process runs in the command's directory, its arguments untouched", async () => {
        const { start, cwd } = await open();
        const { ended } = start("", {
          args: ["-c", 'pwd -P; printf "%s\\n" "$@"', "sh", "a b", "$HOME", "*"],
        });
        expect((await ended).stdout).toBe(`${cwd}\na b\n$HOME\n*\n`);
      });
    });

    describe("cancelling", () => {
      test("SIGTERM, the default, ends a process and is reported", async () => {
        const { start } = await open();
        const { child, ended, said } = start(`echo up; exec ${LONGER_THAN_THE_TEST}`);
        await said;
        child.kill();
        expect(await ended).toMatchObject({ code: null, signal: "SIGTERM" });
      });

      test("a process can finish its own work on SIGTERM", async () => {
        const { start } = await open();
        const { child, ended, said } = start(
          "trap 'echo saved; exit 7' TERM; echo up; while :; do sleep 0.05; done",
        );
        await said;
        child.kill("SIGTERM");
        expect(await ended).toMatchObject({ code: 7, stdout: "up\nsaved\n" });
      });

      test("SIGKILL ends a process that ignores SIGTERM", async () => {
        const { start } = await open();
        const { child, ended, said } = start("trap '' TERM; echo up; while :; do sleep 0.05; done");
        await said;
        child.kill("SIGTERM");
        child.kill("SIGKILL");
        expect(await ended).toMatchObject({ code: null, signal: "SIGKILL" });
      });

      test("SIGKILL reaches what the process started", async () => {
        const { start } = await open();
        const { child, ended, saidPid } = start(`${LEAVES_A_CHILD}; wait`);
        const left = await saidPid();
        child.kill("SIGKILL");
        expect(await ended).toMatchObject({ signal: "SIGKILL" });
        await expectGone(left);
      });

      test("SIGTERM leaves what the process started to it, and the rest is killed when it ends", async () => {
        const { start } = await open();
        const { child, ended, saidPid } = start(
          `trap 'kill -0 $! && echo still there; exit 7' TERM; ${LEAVES_A_CHILD}; while :; do sleep 0.05; done`,
        );
        const left = await saidPid();
        child.kill("SIGTERM");
        expect(await ended).toMatchObject({ code: 7, stdout: `${left}\nstill there\n` });
        await expectGone(left);
      });

      test("SIGTERM to the tree reaches what the process started", async () => {
        const { start } = await open();
        const { child, ended, said } = start(
          "trap : TERM; (trap 'echo child told; exit 0' TERM; echo up; while :; do sleep 0.05; done) & wait; wait",
          { sigterm: "tree" },
        );
        await said;
        child.kill("SIGTERM");
        expect(await ended).toMatchObject({ code: 0, stdout: "up\nchild told\n" });
      });

      test.each(["SIGTERM", "SIGKILL"] as const)(
        "%s after the process has ended ends what it left running",
        async (signal) => {
          const { start } = await open();
          const { child, ended, saidPid } = start(`${LEAVES_A_CHILD}; read line`);
          const left = await saidPid();
          child.stdin.end();
          await ended;
          expect(isRunning(left)).toBe(true);
          child.kill(signal);
          await expectGone(left);
        },
      );

      test(`a child that started its own session ${traits.childInOwnSession}`, async () => {
        const { execution, start } = await open();
        const { child, ended, saidPid } = start("", {
          file: process.execPath,
          args: ["-e", LEAVES_A_CHILD_IN_ITS_OWN_SESSION],
        });
        const left = await saidPid();
        child.kill("SIGKILL");
        await ended;
        await execution.close();
        if (traits.childInOwnSession === "ends") return await expectGone(left);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(isRunning(left)).toBe(true);
      });

      test("cancelling a process that has ended does nothing", async () => {
        const { start } = await open();
        const { child, ended } = start("exit 0");
        expect(await ended).toMatchObject({ code: 0 });
        expect(() => child.kill("SIGKILL")).not.toThrow();
      });
    });

    describe("git in a checkout", () => {
      const openCheckout = async () => {
        const { execution, start, cwd } = await open();
        const git = checkoutGit({
          start: execution.start,
          dir: cwd,
          env: () => ({ PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" }),
        });
        await git(["init", "--quiet", "--initial-branch=work"]);
        await git(["config", "user.name", "t"]);
        await git(["config", "user.email", "t@e"]);
        await start("printf 'one\\n' > a.txt").ended;
        await git(["add", "-A"]);
        await git(["commit", "--quiet", "-m", "base"]);
        return { execution, start, git };
      };

      test("sees what the unit's processes wrote there, and they see what it did", async () => {
        const { start, git } = await openCheckout();
        await start("printf 'two\\n' > a.txt; printf 'x' > 'b c.txt'").ended;
        expect(await git(["status", "--porcelain", "-z"])).toBe(" M a.txt\0?? b c.txt\0");
        await git(["reset", "--hard", "--quiet", "HEAD"]);
        expect((await start("cat a.txt").ended).stdout).toBe("one\n");
      });

      test("a command that fails rejects with git's exit code and what it said", async () => {
        const { git } = await openCheckout();
        await expect(git(["rev-parse", "--verify", "no-such-branch"])).rejects.toThrow(
          /^Command failed: git rev-parse --verify no-such-branch \(exit 128\)\nfatal: /,
        );
        expect(await git(["log", "--format=%s"])).toBe("base\n");
      });

      test("a merge that conflicts rejects and leaves its conflict in the checkout", async () => {
        const { start, git } = await openCheckout();
        await git(["checkout", "--quiet", "-b", "side"]);
        await start("printf 'side\\n' > a.txt").ended;
        await git(["commit", "--quiet", "-am", "side"]);
        await git(["checkout", "--quiet", "work"]);
        await start("printf 'work\\n' > a.txt").ended;
        await git(["commit", "--quiet", "-am", "work"]);
        await expect(git(["merge", "side"])).rejects.toThrow("(exit 1)");
        expect(await git(["diff", "--name-only", "--diff-filter=U"])).toBe("a.txt\n");
        await git(["merge", "--abort"]);
        expect(await git(["status", "--porcelain"])).toBe("");
      });

      test("variables given for one command reach that command only", async () => {
        const { git } = await openCheckout();
        const ident = ["var", "GIT_AUTHOR_IDENT"];
        expect(await git(ident, { env: { GIT_AUTHOR_NAME: "once" } })).toMatch(/^once /);
        expect(await git(ident)).toMatch(/^t /);
      });

      test("is refused once the unit is closed", async () => {
        const { execution, git } = await openCheckout();
        await execution.close();
        await expect(git(["status"])).rejects.toThrow("issues issue:7 is over");
      });
    });

    describe("closing", () => {
      test("a closed unit starts nothing, however often it is closed", async () => {
        const { execution, start } = await open();
        expect(await start("exit 0").ended).toMatchObject({ code: 0 });
        await execution.close();
        await execution.close();
        expect(() => start("exit 0")).toThrow("issues issue:7 is over");
      });

      test("ends a process that is still running, and what it started", async () => {
        const { execution, start } = await open();
        const { ended, saidPid } = start(`${LEAVES_A_CHILD}; wait`);
        const left = await saidPid();
        await execution.close();
        expect(await ended).toMatchObject({ code: null, signal: "SIGKILL" });
        await expectGone(left);
      });

      test("ends what a finished process left running", async () => {
        const { execution, start } = await open();
        const { child, ended, saidPid } = start(`${LEAVES_A_CHILD}; read line`);
        const left = await saidPid();
        child.stdin.end();
        await ended;
        expect(isRunning(left)).toBe(true);
        await execution.close();
        await expectGone(left);
      });

      test("closing one unit leaves another open", async () => {
        const { backend, cwd } = await setup();
        const [first, second] = await Promise.all([
          backend.openUnit(PLACE),
          backend.openUnit({ ...PLACE, unit: { kind: "issues", id: "issue:8" } }),
        ]);
        await first.close();
        const child = second.start({ ...inShell("exit 0"), cwd, env: { PATH } });
        expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
        await second.close();
      });
    });
  });
}

/** The behavior every whole execution backend has, run against the one `setup` makes. */
export function describeExecutionBackend(
  name: string,
  traits: BackendTraits,
  setup: Setup<UnitExecution>,
): void {
  describeUnitProcesses(name, traits, setup);
  const open = opener(setup);

  describe(`${name} execution backend's files`, () => {
    const openWithFolder = async () => {
      const opened = await open();
      const folder = await opened.execution.openFolder({ dir: join(opened.cwd, "unit") });
      const sh = async (script: string): Promise<string> => {
        const { code, stdout, stderr } = await opened.start(script).ended;
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        return stdout;
      };
      return { ...opened, files: opened.execution.files, folder, sh };
    };

    describe("files", () => {
      test("what is written is there for a process, and what a process writes can be read", async () => {
        const { files, folder, sh } = await openWithFolder();
        await files.write(join(folder, "deep/er/in.txt"), "a long first line\n");
        await files.write(join(folder, "deep/er/in.txt"), "twö\n");
        expect(await sh("cat unit/deep/er/in.txt")).toBe("twö\n");
        await sh("printf '\\000\\377' > unit/out.bin");
        expect(await files.read(join(folder, "out.bin"))).toEqual(Buffer.from([0, 255]));
      });

      test("what is in a folder is listed by name, and a link is told apart from what it leads to", async () => {
        const { files, folder, sh } = await openWithFolder();
        await sh("mkdir unit/b; touch unit/c unit/.a unit/b/inner; ln -s b unit/d; ln -s c unit/e");
        expect(await files.list(folder)).toEqual([
          { name: ".a", kind: "file" },
          { name: "b", kind: "folder" },
          { name: "c", kind: "file" },
          { name: "d", kind: "other" },
          { name: "e", kind: "other" },
        ]);
      });

      test("a file and a whole folder are removed", async () => {
        const { files, folder, sh } = await openWithFolder();
        await sh("mkdir -p unit/b/c; touch unit/a unit/b/c/d unit/kept");
        await files.remove(join(folder, "a"));
        await files.remove(join(folder, "b"));
        expect(await sh("ls unit")).toBe("kept\n");
        await files.remove(folder);
        expect(await sh("ls")).toBe("");
      });

      test("nothing being there is not an error", async () => {
        const { files, folder } = await openWithFolder();
        expect(await files.read(join(folder, "no/such"))).toBeNull();
        expect(await files.list(join(folder, "no/such"))).toEqual([]);
        await files.remove(join(folder, "no/such"));
      });

      test("a pipe a unit left where a file should be holds nothing up", async () => {
        const { files, folder, sh } = await openWithFolder();
        await sh("mkfifo unit/pipe");
        await expect(files.read(join(folder, "pipe"))).rejects.toThrow("is not a file");
      });

      test("a temporary folder is new each time, and only its user can read it", async () => {
        const { execution, sh } = await openWithFolder();
        const first = await execution.openFolder({ temporary: "phoebe-suite-" });
        const second = await execution.openFolder({ temporary: "phoebe-suite-" });
        expect(first).not.toBe(second);
        await execution.files.write(join(first, "token"), "secret");
        expect(await sh(`ls -ld '${first}' '${first}/token' | cut -c1-10`)).toBe(
          "drwx------\n-rw-------\n",
        );
        await execution.files.remove(first);
        await execution.files.remove(second);
        expect(await sh(`ls -d '${first}' '${second}' 2>/dev/null || echo gone`)).toBe("gone\n");
      });
    });

    describe("files outside the unit's folders", () => {
      const refused = async (call: Promise<unknown>): Promise<void> => {
        await expect(call).rejects.toThrow(OutsideUnitError);
      };

      test.each(["outside/f", "unit/../outside/f", "unit-too/f", "outside/new"])(
        "%s is refused",
        async (path) => {
          const { files, cwd, sh } = await openWithFolder();
          await sh("mkdir outside unit-too; echo theirs | tee outside/f > unit-too/f");
          const named = `${cwd}/${path}`;
          await refused(files.read(named));
          await refused(files.write(named, "mine"));
          await refused(files.list(named));
          await refused(files.remove(named));
          expect(await sh("cat outside/* unit-too/*")).toBe("theirs\ntheirs\n");
        },
      );

      test("another unit's folder is refused", async () => {
        const { folder, sh } = await openWithFolder();
        await sh("echo theirs > unit/f");
        const other = await (await setup()).backend.openUnit(PLACE);
        await refused(other.files.read(join(folder, "f")));
      });

      test.each([
        ["a file", "ln -s ../outside/f unit/link", "link"],
        ["a file, by its whole path", 'ln -s "$PWD/outside/f" unit/link', "link"],
        ["a folder on the way", "ln -s ../outside unit/link", "link/f"],
        ["another link", "ln -s ../outside unit/a; ln -s a/f unit/link", "link"],
        ["a file that is not there yet", "ln -s ../outside/new unit/link", "link"],
        ["a folder that is not there yet", "ln -s ../nowhere unit/link", "link/new"],
      ])("a link that leads there is refused: %s", async (_what, makeLink, path) => {
        const { files, folder, sh } = await openWithFolder();
        await sh(`mkdir outside; echo theirs > outside/f; ${makeLink}`);
        await refused(files.read(join(folder, path)));
        await refused(files.write(join(folder, path), "mine"));
        await refused(files.list(join(folder, path)));
        expect(await sh("ls; cat outside/*")).toBe("outside\nunit\ntheirs\n");
      });

      test("removing goes through no such link, and takes only the link itself", async () => {
        const { files, folder, sh } = await openWithFolder();
        await sh("mkdir outside; echo theirs > outside/f; ln -s ../outside unit/link");
        await refused(files.remove(join(folder, "link/f")));
        await files.remove(join(folder, "link"));
        expect(await sh("ls unit; cat outside/f")).toBe("theirs\n");
      });

      test("a folder the unit swapped for a link is refused, opened again or not", async () => {
        const { execution, files, folder, sh } = await openWithFolder();
        await sh("mkdir outside; echo theirs > outside/f; rmdir unit; ln -s outside unit");
        await refused(files.read(join(folder, "f")));
        await execution.openFolder({ dir: folder });
        await refused(files.read(join(folder, "f")));
      });

      test.each([
        ["a link to itself", "ln -s loop unit/loop"],
        ["a link back to itself by way of nothing", "ln -s missing/../loop unit/loop"],
      ])("a cycle settles with ELOOP: %s", async (_what, makeLink) => {
        const { files, folder, sh } = await openWithFolder();
        await sh(makeLink);
        const looped = { code: "ELOOP" };
        await expect(files.read(join(folder, "loop"))).rejects.toMatchObject(looped);
        await expect(files.write(join(folder, "loop"), "x")).rejects.toMatchObject(looped);
        await expect(files.list(join(folder, "loop"))).rejects.toMatchObject(looped);
      });

      test("removing an opened folder that is a link takes only the link", async () => {
        const { execution, files, cwd, sh } = await openWithFolder();
        await sh("mkdir target; echo kept > target/f; ln -s target alias");
        await execution.openFolder({ dir: join(cwd, "alias") });
        await files.remove(join(cwd, "alias"));
        expect(await sh("ls; cat target/f")).toBe("target\nunit\nkept\n");
      });

      test("a link that stays inside is followed", async () => {
        const { files, folder, sh } = await openWithFolder();
        await sh("mkdir unit/a; echo one > unit/a/f; ln -s a unit/b; ln -s b/f unit/c");
        expect(String(await files.read(join(folder, "c")))).toBe("one\n");
        await files.write(join(folder, "b/f"), "two\n");
        expect(await sh("cat unit/a/f")).toBe("two\n");
      });
    });

    describe("closing", () => {
      test("a closed unit's files can be removed and nothing else", async () => {
        const { execution, files, folder, sh } = await openWithFolder();
        await sh("touch unit/f");
        await execution.close();
        const over = "issues issue:7 is over";
        await expect(files.read(join(folder, "f"))).rejects.toThrow(over);
        await expect(files.write(join(folder, "f"), "x")).rejects.toThrow(over);
        await expect(files.list(folder)).rejects.toThrow(over);
        await expect(execution.openFolder({ temporary: "phoebe-suite-" })).rejects.toThrow(over);
        await files.remove(join(folder, "f"));
        const { execution: next } = await open();
        await next.openFolder({ dir: folder });
        expect(await next.files.list(folder)).toEqual([]);
      });
    });
  });
}
