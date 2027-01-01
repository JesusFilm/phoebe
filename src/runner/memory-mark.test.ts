import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, test } from "vite-plus/test";
import { keepMarked, MARK_FD } from "./memory-mark.ts";

const MODULE = JSON.stringify(join(import.meta.dirname, "memory-mark.ts"));
const STARTS_COMMANDS = `
  import { spawnSync } from "node:child_process";
  import { withCommandMark } from ${MODULE};
  const mark = () => spawnSync("cat", ["/proc/self/oom_score_adj"], { encoding: "utf8" }).stdout.trim();
  for (let i = 0; i < 3; i++) console.log(withCommandMark(mark));
  try {
    withCommandMark(() => { throw new Error("not started"); });
  } catch (error) {
    console.log(error.message);
  }
  process.stdin.resume();
`;

test.runIf(process.platform === "linux")(
  "a command begins with the highest mark, and its host has that mark only while it starts one",
  async () => {
    const host = spawn(process.execPath, ["--input-type=module", "-e", STARTS_COMMANDS], {
      stdio: ["pipe", "pipe", "inherit", "ignore", "pipe"],
    });
    const requests = host.stdio[MARK_FD];
    if (!(requests instanceof Socket)) throw new Error("There is no stream for the mark.");
    const markOfHost = (): string => readFileSync(`/proc/${host.pid}/oom_score_adj`, "utf8").trim();
    keepMarked(host, requests);
    expect(markOfHost()).toBe("500");
    const output = text(host.stdout!);
    await new Promise((done) => host.stdout!.once("data", done));
    await expect.poll(markOfHost).toBe("500");
    host.stdin!.end();
    expect(await output).toBe("1000\n1000\n1000\nnot started\n");
  },
);
