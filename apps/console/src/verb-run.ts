import { useEffect, useRef, useState } from "react";
import type {
  DesktopBridge,
  EditReceipt,
  LocalInstall,
  VerbRun,
  VerbRunRequest,
} from "phoebe-agent/contracts";
import type { ContainerFix } from "./container-outage.tsx";
import { applyRunExit, applyRunLine } from "./local-install.ts";

export type InstallRun = {
  run: VerbRun | null;
  /** Whether the run is still going. */
  running: boolean;
  /** Why main refused the last start, when it did. */
  trouble: string | null;
  start: (request: VerbRunRequest) => void;
  /**
   * Rebuild the image and bring the install up on it: a draining stop first
   * when it is running, since `start` leaves a running install as it is, then a
   * start with a build. Two runs, each shown as it goes; a stop that fails
   * leaves the second unstarted.
   */
  rebuild: (stopFirst: boolean) => void;
  /** A draining stop, then a start. A stop that fails leaves the start undone. */
  restart: () => void;
};

export function useInstallRun(bridge: DesktopBridge, dir: string): InstallRun {
  const [run, setRun] = useState<VerbRun | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  const held = useRef<string | null>(null);
  held.current = run?.runId ?? null;

  useEffect(() => {
    let live = true;
    bridge.runs.current(dir).then(
      (current) => {
        if (live) setRun(current);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [bridge, dir]);

  useEffect(() => {
    const asked = new Set<string>();
    let live = true;
    const adopt = (runId: string): void => {
      if (asked.has(runId)) return;
      asked.add(runId);
      void bridge.runs.current(dir).then(
        (current) => {
          if (live && current !== null && current.runId === runId) setRun(current);
        },
        () => undefined,
      );
    };
    const unsubscribeLines = bridge.runs.lines((line) => {
      if (held.current !== line.runId) adopt(line.runId);
      setRun((current) => applyRunLine(current, line));
    });
    const unsubscribeExits = bridge.runs.exits((exit) => {
      if (held.current !== exit.runId) adopt(exit.runId);
      setRun((current) => applyRunExit(current, exit));
    });
    return () => {
      live = false;
      unsubscribeLines();
      unsubscribeExits();
    };
  }, [bridge, dir]);

  const ended = run?.exit === undefined ? null : run.runId;
  useEffect(() => {
    if (ended === null) return;
    void bridge.installs.refresh(dir).catch(() => undefined);
  }, [bridge, dir, ended]);

  function start(request: VerbRunRequest): void {
    setTrouble(null);
    bridge.runs.start(request).then(
      (runId) => {
        setRun({
          runId,
          install: dir,
          verb: request.verb,
          startedAt: new Date().toISOString(),
          lines: [],
        });
      },
      (error: unknown) => setTrouble(refusalText(error)),
    );
  }

  function rebuild(stopFirst: boolean): void {
    setTrouble(null);
    void runInSequence(bridge, dir, rebuildRequests(dir, stopFirst), setRun).then(setTrouble);
  }

  function restart(): void {
    setTrouble(null);
    const requests: VerbRunRequest[] = [
      { install: dir, verb: "stop" },
      { install: dir, verb: "start" },
    ];
    void runInSequence(bridge, dir, requests, setRun).then(setTrouble);
  }

  const running = run !== null && run.exit === undefined;
  return { run, running, trouble, start, rebuild, restart };
}

/**
 * What a page offers for a tenant's own container that is unavailable. Nothing on
 * an install in WSL, where the companion does not start those containers.
 */
export function containerFixOf(
  install: LocalInstall,
  { running, start, restart }: InstallRun,
): { fix?: ContainerFix } {
  if (install.wsl !== undefined) return {};
  const onStart = () => start({ install: install.dir, verb: "start" });
  return { fix: { busy: running, onStart, onRestart: restart } };
}

/** The runs a rebuild is: a draining stop when the install is up, then a start with a build. */
export function rebuildRequests(dir: string, stopFirst: boolean): VerbRunRequest[] {
  return [
    ...(stopFirst ? [{ install: dir, verb: "stop" } as const] : []),
    { install: dir, verb: "start", build: true },
  ];
}

/**
 * Start each run when the one before it has exited clean. `onStarted` is handed
 * each as it begins, so a page shows the run in flight. Resolves with why main
 * refused one, or null; a run that exits non-zero ends the sequence quietly,
 * because its own output already says what went wrong.
 */
export async function runInSequence(
  bridge: DesktopBridge,
  dir: string,
  requests: readonly VerbRunRequest[],
  onStarted: (run: VerbRun) => void,
): Promise<string | null> {
  for (const request of requests) {
    let runId: string;
    try {
      runId = await bridge.runs.start(request);
    } catch (error) {
      return refusalText(error);
    }
    onStarted({
      runId,
      install: dir,
      verb: request.verb,
      startedAt: new Date().toISOString(),
      lines: [],
    });
    if ((await exitOf(bridge, dir, runId)) !== 0) return null;
  }
  return null;
}

/**
 * Resolves with the exit code when the run with this id ends: the wait between
 * the halves of a restart or a rebuild.
 */
export function exitOf(bridge: DesktopBridge, dir: string, runId: string): Promise<number> {
  return new Promise((resolve) => {
    const off = bridge.runs.exits((exit) => {
      if (exit.runId !== runId) return;
      off();
      resolve(exit.code);
    });
    void bridge.runs.current(dir).then(
      (current) => {
        if (current !== null && current.runId === runId && current.exit !== undefined) {
          off();
          resolve(current.exit.code);
        }
      },
      () => undefined,
    );
  });
}

/**
 * A refusal's own words. Every bridge call rejects with `{ code, message,
 * instruction? }` (#527 §16), and the instruction is the thing the operator can
 * run by hand — so it goes on screen beside the message, not in a console log.
 */
export function refusalText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const instruction = (error as { instruction?: string }).instruction;
  return instruction === undefined ? error.message : `${error.message} — ${instruction}`;
}

/**
 * The last run's receipt, when the last run was a `config set` that finished on
 * the config at `file`. An install's runs are one after another whichever
 * config they name, so a receipt is shown under the file it is about and not
 * under every form on the install.
 */
export function receiptOfRun(run: VerbRun | null, file: string): EditReceipt | null {
  const outcome = run?.exit?.outcome;
  if (outcome?.verb !== "config set") return null;
  return outcome.outcome.file === file ? outcome.outcome : null;
}
