#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONSOLE_DEV_URL } from "../apps/desktop/src/console-source.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONSOLE = path.join(ROOT, "apps", "console");
const DESKTOP = path.join(ROOT, "apps", "desktop");

const WAIT_FOR_DEV_MS = 60_000;

const WINDOWS = process.platform === "win32";

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const children = new Set();

function vp(args, cwd) {
  const child = spawn(`vp ${args}`, {
    cwd,
    env,
    stdio: ["ignore", "inherit", "inherit"],
    shell: true,
    detached: !WINDOWS,
  });
  children.add(child);
  return child;
}

function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (!WINDOWS) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
    return Promise.resolve();
  }
  const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  return new Promise((resolve) => {
    killer.on("exit", resolve);
    killer.on("error", resolve);
  });
}

function exited(child) {
  return new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
}

const CONSOLE_MARKER = "<title>Phoebe console</title>";

async function waitForDevServer(deadline) {
  while (Date.now() < deadline) {
    try {
      const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      const res = await fetch(CONSOLE_DEV_URL, { signal });
      if (res.ok && (await res.text()).includes(CONSOLE_MARKER)) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

let stopping = null;

const quit = () => (stopping ??= Promise.all([...children].map(stop)));

async function leaveIfStopping() {
  if (stopping === null) return;
  await stopping;
  process.exit(1);
}

process.on("SIGINT", quit);
process.on("SIGTERM", quit);

const devServer = vp("dev", CONSOLE);
const devServerExit = exited(devServer);

const ready = await Promise.race([
  waitForDevServer(Date.now() + WAIT_FOR_DEV_MS).then((answered) =>
    answered ? "ready" : "timeout",
  ),
  devServerExit.then(() => "exited"),
]);
await leaveIfStopping();
if (ready !== "ready") {
  console.error(
    ready === "exited"
      ? "ui: the console dev server exited before it answered"
      : `ui: the console dev server did not answer at ${CONSOLE_DEV_URL} within a minute`,
  );
  await quit();
  process.exit(1);
}

const built = await exited(vp("run build", DESKTOP));
await leaveIfStopping();
if (built !== 0) {
  console.error("ui: the companion's main and preload did not build");
  await quit();
  process.exit(built);
}

const code = await exited(vp("exec electron . --dev", DESKTOP));
await quit();
process.exit(code);
