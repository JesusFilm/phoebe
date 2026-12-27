import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { engineNodeArgs } from "./compile-cache.mjs";

const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe compile-cache-test-"));
  temps.push(dir);
  return dir;
}

function writeEntry(source: string): string {
  const dir = tempDir();
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, source);
  return entry;
}

function envWithoutCacheSettings(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  return env;
}

function cachedFiles(baseDir: string): string[] {
  const dir = join(baseDir, "compile-cache");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => file.name);
}

describe("engineNodeArgs", () => {
  test("runs the entry with its own arguments and caches it under the base dir", () => {
    const baseDir = tempDir();
    const entry = writeEntry(
      "const args: string[] = process.argv.slice(1);\nconsole.log(JSON.stringify(args));\n",
    );

    const result = spawnSync(
      process.execPath,
      engineNodeArgs(entry, ["--run-once", "x y"], { baseDir, env: {} }),
      { encoding: "utf8", env: envWithoutCacheSettings(), timeout: 20_000 },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([entry, "--run-once", "x y"]);
    expect(cachedFiles(baseDir)).not.toEqual([]);
  });

  test("leaves no cache setting in the environment the entry hands its children", () => {
    const entry = writeEntry(
      "console.log(JSON.stringify([process.env.NODE_COMPILE_CACHE ?? null, process.env.NODE_OPTIONS ?? null]));\n",
    );
    const env = envWithoutCacheSettings();
    delete env.NODE_OPTIONS;

    const result = spawnSync(
      process.execPath,
      engineNodeArgs(entry, [], { baseDir: tempDir(), env: {} }),
      {
        encoding: "utf8",
        env,
        timeout: 20_000,
      },
    );

    expect(JSON.parse(result.stdout)).toEqual([null, null]);
  });

  test("still runs the entry when the cache directory cannot be created", () => {
    const blocked = join(tempDir(), "file");
    writeFileSync(blocked, "");
    const entry = writeEntry("console.log('ran');\n");

    const result = spawnSync(
      process.execPath,
      engineNodeArgs(entry, [], { baseDir: blocked, env: {} }),
      {
        encoding: "utf8",
        env: envWithoutCacheSettings(),
        timeout: 20_000,
      },
    );

    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status: 0,
      stdout: "ran\n",
      stderr: "",
    });
  });

  test.each(["1", ""])(
    "leaves the cache off when NODE_DISABLE_COMPILE_CACHE is %j, as Node does",
    (value) => {
      const env = { NODE_DISABLE_COMPILE_CACHE: value, PHOEBE_ENGINE_DIR: "/srv/engine" };

      expect(engineNodeArgs("/engine/cli.ts", ["doctor"], { env })).toEqual([
        "/engine/cli.ts",
        "doctor",
      ]);
    },
  );

  test("resolves a relative base dir in the launcher, so every child's cwd shares one cache", () => {
    const [, preload] = engineNodeArgs("/engine/cli.ts", [], {
      env: { PHOEBE_ENGINE_DIR: "rel/engine" },
    });

    expect(new URL(preload!).searchParams.get("dir")).toBe(resolve("rel/engine/compile-cache"));
  });

  test("saves the cache while a long-lived entry is still running", async () => {
    const baseDir = tempDir();
    const entry = writeEntry("setInterval(() => {}, 1_000_000);\n");
    const child = spawn(
      process.execPath,
      engineNodeArgs(entry, [], { baseDir, flushMs: 50, env: {} }),
      {
        stdio: "ignore",
        env: envWithoutCacheSettings(),
      },
    );
    const exited = once(child, "exit");

    try {
      await expect
        .poll(() => cachedFiles(baseDir).length, { timeout: 15_000, interval: 50 })
        .toBeGreaterThan(0);
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  });
});
