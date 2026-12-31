import { readFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { Readable, type Duplex } from "node:stream";
import type {
  ExecutionBackend,
  UnitCommand,
  UnitExecution,
  UnitOutput,
  UnitPlace,
  UnitProcess,
} from "../execution-backend.ts";
import { createLocalBackend } from "../local-backend.ts";
import {
  bodyOf,
  readFrames,
  sendFrame,
  sentError,
  ToEngine,
  ToRunner,
  type ProcessEnd,
} from "./protocol.ts";
import { readyHome } from "./unit-home.ts";
import { REFUSED_EXIT_CODE, UNIT_STREAM_FD } from "./unit-host-process.ts";
import { killTheRestOfOwnUser, RUN_VARIABLE } from "./unit-processes.ts";

const IN_MEMORY_DIR = "/dev/shm";
const HOST_OOM_SCORE = 500;
const UNIT_OOM_SCORE = 1_000;

function killEarlyWhenMemoryRunsOut(pid: number | "self", score: number): void {
  const file = `/proc/${pid}/oom_score_adj`;
  if (Number(readFileSync(file, "utf8")) < score) writeFileSync(file, String(score));
}

function backendOf(ids: readonly number[]): ExecutionBackend {
  const [uid, gid, ...groups] = ids;
  if (uid === undefined || gid === undefined) {
    return createLocalBackend({ stdoutDir: IN_MEMORY_DIR });
  }
  killEarlyWhenMemoryRunsOut("self", HOST_OOM_SCORE);
  process.setgroups!([gid, ...groups]);
  process.setgid!(gid);
  process.setuid!(uid);
  readyHome(process.env["HOME"]!);
  return createLocalBackend({
    stdoutDir: IN_MEMORY_DIR,
    onStart: (pid) => {
      try {
        killEarlyWhenMemoryRunsOut(pid, UNIT_OOM_SCORE);
      } catch {}
    },
    killStrays: killTheRestOfOwnUser,
  });
}

function serveUnit(stream: Duplex, backend: ExecutionBackend, env: NodeJS.ProcessEnv): void {
  const processes = new Map<number, UnitProcess>();
  const running = new Set<number>();
  const paused = new Set<Readable>();
  let execution: UnitExecution | null = null;
  let over = false;
  let stopped = false;

  const endOnceAllIsSaid = (): void => {
    if (stopped && running.size === 0) stream.end(() => process.exit(0));
  };

  const open = async (place: UnitPlace): Promise<void> => {
    const opened = await backend.openUnit(place);
    if (over) return await opened.close();
    execution = opened;
    sendFrame(stream, ToEngine.opened, 0);
  };

  const forward = (type: number, id: number, output: UnitOutput): void => {
    output.on("data", (chunk) => {
      if (sendFrame(stream, type, id, Buffer.from(chunk))) return;
      if (!(output instanceof Readable)) return;
      output.pause();
      paused.add(output);
    });
  };
  stream.on("drain", () => {
    for (const output of paused) output.resume();
    paused.clear();
  });

  const start = (id: number, command: UnitCommand): void => {
    if (execution === null) throw new Error("The unit is not open.");
    const child = execution.start({
      ...command,
      env: { ...command.env, ...env, [RUN_VARIABLE]: String(id) },
      stderr: "pipe",
    });
    processes.set(id, child);
    running.add(id);
    const ended = (code: number | null, signal: NodeJS.Signals | null): string =>
      JSON.stringify({ code, signal } satisfies ProcessEnd);
    child.stdin.on("error", () => {});
    forward(ToEngine.stdout, id, child.stdout);
    forward(ToEngine.stderr, id, child.stderr);
    child.on("error", (error) => sendFrame(stream, ToEngine.error, id, sentError(error)));
    child.on("exit", (...end) => sendFrame(stream, ToEngine.exit, id, ended(...end)));
    child.on("close", (...end) => {
      sendFrame(stream, ToEngine.close, id, ended(...end));
      running.delete(id);
      endOnceAllIsSaid();
    });
  };

  readFrames(stream, (frame) => {
    const { type, process: id, body } = frame;
    const child = processes.get(id);
    switch (type) {
      case ToRunner.open:
        void (async () => await open(bodyOf<UnitPlace>(frame)))().catch((error: unknown) => {
          sendFrame(stream, ToEngine.refused, 0, sentError(error));
        });
        break;
      case ToRunner.start:
        try {
          start(id, bodyOf<UnitCommand>(frame));
        } catch (error) {
          sendFrame(stream, ToEngine.error, id, sentError(error));
        }
        break;
      case ToRunner.input:
        child?.stdin.write(body.toString("utf8"));
        break;
      case ToRunner.inputEnd:
        child?.stdin.end();
        break;
      case ToRunner.kill:
        child?.kill(body.toString("utf8") === "SIGKILL" ? "SIGKILL" : "SIGTERM");
        break;
      case ToRunner.drop:
        (body.toString("utf8") === "stdout" ? child?.stdout : child?.stderr)?.destroy();
        break;
    }
  });
  stream.on("end", () => {
    over = true;
    void (async () => await execution?.close())().then(() => {
      stopped = true;
      endOnceAllIsSaid();
    });
  });
}

const stream = new Socket({ fd: UNIT_STREAM_FD, allowHalfOpen: true });
stream.on("error", () => process.exit(1));
try {
  serveUnit(stream, backendOf(process.argv.slice(2).map(Number)), { ...process.env });
} catch (error) {
  sendFrame(stream, ToEngine.refused, 0, sentError(error));
  stream.on("end", () => stream.end(() => process.exit(REFUSED_EXIT_CODE)));
  stream.resume();
}
