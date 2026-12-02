#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { engineBaseDir } from "./engine-base-dir.mjs";
import { ensureEngine } from "./materialize.mjs";
import { spawnEngine } from "./spawn-engine.mjs";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`[phoebe] ${message}`);
  process.exit(1);
}

let entry;
try {
  const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  entry = ensureEngine({ packageRoot, baseDir: engineBaseDir(), version });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

spawnEngine(entry, process.argv.slice(2), { onSpawnError: (error) => fail(error.message) });
