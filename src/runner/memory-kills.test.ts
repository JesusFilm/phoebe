import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { readMemoryKills } from "./memory-kills.ts";
import { tempDir } from "./runner-test-kit.ts";

const GIB = 1024 ** 3;
const NOWHERE = "/nowhere/memory.events";
const NO_LIMIT_IN_CGROUP_V2 = 2 ** 64;

function eventsFile(text: string): string {
  const path = join(tempDir(), "memory.events");
  writeFileSync(path, text);
  return path;
}

test("the kernel's count and the limit are read", () => {
  const file = eventsFile("low 0\nhigh 0\nmax 9\noom 4\noom_kill 3\noom_group_kill 1\n");
  expect(readMemoryKills([file], 2 * GIB)).toEqual({ kills: 3, limitBytes: 2 * GIB });
});

test("a kernel with cgroup v1 keeps the count in another file", () => {
  const file = eventsFile("oom_kill_disable 0\nunder_oom 0\noom_kill 7\n");
  expect(readMemoryKills([NOWHERE, file], GIB)).toEqual({ kills: 7, limitBytes: GIB });
});

test.each([0, NO_LIMIT_IN_CGROUP_V2])("%d from Node is no limit", (allowed) => {
  expect(readMemoryKills([eventsFile("oom_kill 0\n")], allowed)).toEqual({
    kills: 0,
    limitBytes: null,
  });
});

test("without a count there is no answer", () => {
  expect(readMemoryKills([NOWHERE, eventsFile("oom_kill_disable 0\n")], GIB)).toBeNull();
});
