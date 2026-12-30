import { describe, expect, test } from "vite-plus/test";
import { inShell, type ExecutionBackend, type UnitCommand } from "./execution-backend.ts";

/** A backend to test, and a directory its processes can run in. */
export type BackendUnderTest = {
  readonly backend: ExecutionBackend;
  readonly cwd: string;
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

/** The behavior every {@link ExecutionBackend} has, run against the one `setup` makes. */
export function describeExecutionBackend(name: string, setup: () => BackendUnderTest): void {
  const open = async () => {
    const { backend, cwd } = setup();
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
      const said = new Promise<void>((resolve) => child.stdout.on("data", () => resolve()));
      return { child, ended, said };
    };
    return { execution, start, cwd };
  };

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
        const { child } = start(`${LONGER_THAN_THE_TEST} & exit 5`, { killTree: true });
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

      test("killTree reaches what the process started", async () => {
        const { start } = await open();
        const { child, ended, said } = start(`${LONGER_THAN_THE_TEST} & echo up; wait`, {
          killTree: true,
        });
        await said;
        child.kill("SIGKILL");
        expect(await ended).toMatchObject({ signal: "SIGKILL", stdout: "up\n" });
      });

      test("cancelling a process that has ended does nothing", async () => {
        const { start } = await open();
        const { child, ended } = start("exit 0");
        expect(await ended).toMatchObject({ code: 0 });
        expect(() => child.kill("SIGKILL")).not.toThrow();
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

      test("closing one unit leaves another open", async () => {
        const { backend, cwd } = setup();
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
