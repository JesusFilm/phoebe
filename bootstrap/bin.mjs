#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  const baseDir = process.env.PHOEBE_ENGINE_DIR ?? join(tmpdir(), "phoebe-agent");
  entry = ensureEngine({ packageRoot, baseDir, version });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

spawnEngine(entry, process.argv.slice(2), { onSpawnError: (error) => fail(error.message) });
