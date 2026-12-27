import { spawn } from "node:child_process";
import { engineNodeArgs } from "./compile-cache.mjs";

/**
 * Die however a child process died: re-raise a killing signal so this process
 * exits the same way, or exit with the child's code.
 *
 * The caller must have removed its own listeners for that signal first —
 * otherwise re-raising just re-runs them and this process falls through and
 * exits 0, hiding the child's signal death from its parent.
 */
export function propagateExit(code, signal) {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
}

/**
 * Spawn `node <entry> <args...>` with inherited stdio, forwarding SIGINT/SIGTERM
 * to it, and propagate its exit (see propagateExit). Returns the child handle.
 *
 * `onSpawnError` overrides the default handling of a spawn failure (print
 * `[phoebe] <message>` and exit 1); callers that want to surface it differently
 * pass their own.
 *
 * `onExit` overrides dying with the child. `phoebe boot` passes one because it
 * *supervises* the engine: a child that exited because boot drained it for a
 * relaunch must not take the container with it (bootstrap/reconcile.ts). Callers
 * that pass `onExit` own the propagation — propagateExit is exported for them.
 */
export function spawnEngine(entry, args, { onSpawnError, onExit } = {}) {
  const child = spawn(process.execPath, engineNodeArgs(entry, args), { stdio: "inherit" });

  const forwarders = new Map();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const forward = () => child.kill(signal);
    forwarders.set(signal, forward);
    process.on(signal, forward);
  }
  const clearForwarders = () => {
    for (const [signal, forward] of forwarders) process.off(signal, forward);
  };

  child.on("error", (error) => {
    clearForwarders();
    if (onSpawnError) {
      onSpawnError(error);
      return;
    }
    console.error(`[phoebe] ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    clearForwarders();
    if (onExit) {
      onExit(code, signal);
      return;
    }
    propagateExit(code, signal);
  });

  return child;
}

/**
 * Spawn the solo engine child: `spawnEngine` but with a 4th IPC channel slot
 * so the engine's `createSlotClient` can talk to the supervisor's slot broker
 * (src/slot-client.ts / bootstrap/broker-ipc.ts). Signal forwarding is kept —
 * solo's process-level SIGTERM/SIGINT still reach the engine for graceful drain.
 *
 * `env` is optional and, when given, is the supervisor's own env with the
 * config's declared git identity filling the vars it leaves unset (#199) — solo
 * is one trust domain, so this is a copy of the parent env, not the fleet's
 * deny-by-default scrub. Omitted (nothing declared) ⇒ plain inheritance.
 *
 * `output`, when given, takes the child's stdout and stderr through a pipe
 * instead of inherited stdio (see `relayOutput`).
 */
export function spawnSoloChild(entry, args, { env, onSpawnError, onExit, output } = {}) {
  const child = /** @type {import("node:child_process").ChildProcess} */ (
    spawn(process.execPath, engineNodeArgs(entry, args), {
      stdio: ["inherit", ...outputStdio(output), "ipc"],
      ...(env ? { env } : {}),
    })
  );
  relayOutput(child, output);

  const forwarders = new Map();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const forward = () => child.kill(signal);
    forwarders.set(signal, forward);
    process.on(signal, forward);
  }
  const clearForwarders = () => {
    for (const [signal, forward] of forwarders) process.off(signal, forward);
  };

  child.on("error", (error) => {
    clearForwarders();
    if (onSpawnError) {
      onSpawnError(error);
      return;
    }
    console.error(`[phoebe] ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    clearForwarders();
    if (onExit) {
      onExit(code, signal);
      return;
    }
    propagateExit(code, signal);
  });

  return child;
}

/**
 * Spawn one fleet tenant's engine child (bootstrap/supervise-fleet.ts).
 * Differs from `spawnEngine` in two ways the fleet needs:
 *
 *   * An **IPC channel** (4th stdio slot), so the child's `createSlotClient`
 *     (src/slot-client.ts) can request concurrency slots from the supervisor's
 *     broker (bootstrap/broker-ipc.ts). stdout/stderr are inherited unless
 *     `output` is given, so a child's self-tagged `[<deployment>:<slug>:<pipeline>]`
 *     lines interleave at the kernel; with `output` they are piped through the
 *     supervisor, which writes them on whole (see `relayOutput`).
 *   * An explicit `env` (the #61 per-tenant scrub) and `cwd` (the tenant dir, so
 *     the engine loads that tenant's config + prompts), and **no process-level
 *     signal forwarding** — the supervisor owns draining (SIGTERM via `kill`),
 *     and per-child forwarders would fight its orderly fleet drain.
 *
 * Returns the child so the caller can wire the broker and build a drain handle.
 */
export function spawnEngineChild(entry, args, { env, cwd, onExit, onSpawnError, output } = {}) {
  const child = /** @type {import("node:child_process").ChildProcess} */ (
    spawn(process.execPath, engineNodeArgs(entry, args), {
      stdio: ["inherit", ...outputStdio(output), "ipc"],
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
    })
  );
  relayOutput(child, output);
  child.on("error", (error) => {
    if (onSpawnError) {
      onSpawnError(error);
      return;
    }
    console.error(`[phoebe] ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    if (onExit) onExit(code, signal);
  });
  return child;
}

function outputStdio(output) {
  return output ? ["pipe", "pipe"] : ["inherit", "inherit"];
}

function relayOutput(child, output) {
  if (!output) return;
  child.stdout?.on("data", (chunk) => output.write("stdout", chunk));
  child.stderr?.on("data", (chunk) => output.write("stderr", chunk));
  child.on("close", () => output.end());
}
