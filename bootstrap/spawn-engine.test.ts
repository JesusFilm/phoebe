import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";

const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SPAWN_ENGINE_URL = new URL("./spawn-engine.mjs", import.meta.url).href;

function childThatDiesBy(signal: NodeJS.Signals): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-spawn-engine-test-"));
  temps.push(dir);
  const entry = join(dir, "child.mjs");
  writeFileSync(entry, `process.kill(process.pid, ${JSON.stringify(signal)});\n`);
  return entry;
}

function runParent(spawner: "spawnEngine" | "spawnSoloChild", entry: string) {
  const script = [
    `import { ${spawner} } from ${JSON.stringify(SPAWN_ENGINE_URL)};`,
    `${spawner}(${JSON.stringify(entry)}, []);`,
  ].join("\n");
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("a child that dies by a signal takes its parent with it", () => {
  test.each(["spawnEngine", "spawnSoloChild"] as const)(
    "%s re-raises SIGTERM and the parent dies by it, not by the forwarder",
    (spawner) => {
      const result = runParent(spawner, childThatDiesBy("SIGTERM"));

      expect(result.error).toBeUndefined();
      expect({ status: result.status, signal: result.signal }).toEqual({
        status: null,
        signal: "SIGTERM",
      });
    },
  );

  test.each(["spawnEngine", "spawnSoloChild"] as const)(
    "%s re-raises SIGINT the same way",
    (spawner) => {
      const result = runParent(spawner, childThatDiesBy("SIGINT"));

      expect({ status: result.status, signal: result.signal }).toEqual({
        status: null,
        signal: "SIGINT",
      });
    },
  );
});
