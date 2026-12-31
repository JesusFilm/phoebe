import type { UnitRef } from "./unit-event.ts";
import type { WorkspaceMode } from "./work-kinds/definition.ts";

/** The work unit an execution is opened for, and the workspace its kind declared. */
export type UnitPlace = {
  readonly unit: UnitRef;
  readonly workspace: WorkspaceMode;
};

/** The longest a process that was asked to stop gets before it is killed. */
export const STOP_GRACE_MS = 5_000;

/**
 * One process to start. Its environment is `env`. In a tenant's own container it
 * also gets the image's variables, where `env` does not set them.
 */
export type UnitCommand = {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /** `none` gives the process an empty input that is not a pipe. Defaults to `pipe`. */
  readonly stdin?: "pipe" | "none";
  /**
   * `file` hands the output over in one piece once the process has exited. For
   * a command that exits without waiting for its output to be read, which on a
   * pipe loses all but the first part. Defaults to `pipe`.
   */
  readonly stdout?: "pipe" | "file";
  /** `engine` sends it to the engine's own stderr, past the caller. Defaults to `pipe`. */
  readonly stderr?: "pipe" | "engine";
  /**
   * Who a SIGTERM from {@link UnitProcess.kill} reaches. `process` leaves what
   * the process started to it, and once it has ended, the rest is killed.
   * `tree` signals everything, and what outlives the process keeps running
   * until a SIGKILL or the end of the unit. Defaults to `process`.
   */
  readonly sigterm?: "process" | "tree";
};

/** One output stream of a process. */
export type UnitOutput = {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  /** Stop reading, whoever still holds the stream open. */
  destroy(): unknown;
};

/** What a process reports. */
export type UnitProcessEvents = {
  /** The process could not be started, or the connection to where it runs was lost. */
  error: (error: Error) => void;
  /** The process has ended; its output may still be arriving. */
  exit: (code: number | null, signal: NodeJS.Signals | null) => void;
  /** The process has ended and all its output has been delivered. */
  close: (code: number | null, signal: NodeJS.Signals | null) => void;
};

/** A process in flight. */
export type UnitProcess = {
  readonly stdin: {
    write(data: string): unknown;
    end(): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
  };
  readonly stdout: UnitOutput;
  readonly stderr: UnitOutput;
  on<E extends keyof UnitProcessEvents>(event: E, listener: UnitProcessEvents[E]): unknown;
  /**
   * Stop the process and everything it started. SIGTERM, the default, asks it
   * to end, see {@link UnitCommand.sigterm}. SIGKILL ends all of it at once.
   * After the process has ended, either one ends what it left running.
   */
  kill(signal?: "SIGTERM" | "SIGKILL"): boolean;
};

/** Starts one process. */
export type StartProcess = (command: UnitCommand) => UnitProcess;

/** Thrown for a path that is outside the unit's folders, or that a link takes there. */
export class OutsideUnitError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path} is outside the unit's own folders.`);
    this.name = "OutsideUnitError";
    this.path = path;
  }
}

/** One name in a folder. A link is `other`, whatever it leads to. */
export type UnitEntry = { readonly name: string; readonly kind: "file" | "folder" | "other" };

/**
 * The files of one work unit. A path is absolute and inside a folder that
 * {@link UnitExecution.openFolder} answered with. Any other path is refused with
 * an {@link OutsideUnitError}, and so is one that a link takes out of those folders.
 */
export type UnitFiles = {
  /** What the file holds, or `null` when it is not there. */
  read(path: string): Promise<Buffer | null>;
  /** Replace what the file holds. A new file, and any folder it needs, is the unit's alone to read. */
  write(path: string, data: string | Uint8Array): Promise<void>;
  /** What is directly in a folder, sorted by name, or nothing when it is not there. */
  list(path: string): Promise<readonly UnitEntry[]>;
  /**
   * Remove a file, a link or a whole folder. A link goes and what it leads to
   * stays. Nothing being there is fine, and so is a closed execution, so that a
   * run which ends after its unit can still clean up.
   */
  remove(path: string): Promise<void>;
};

/** A folder to make the unit's own: `dir` by its path, or a new one whose name starts with `temporary`. */
export type UnitFolder = { readonly dir: string } | { readonly temporary: string };

/** The engine's listeners an agent may call: the credential proxy and the MCP server. */
export const RELAY_TARGETS = ["model", "mcp"] as const;

export type RelayTarget = (typeof RELAY_TARGETS)[number];

/** A loopback port for each target that one agent run may call. */
export type RelayPorts = Readonly<Partial<Record<RelayTarget, number>>>;

/** One agent run's way to the engine's listeners from where the unit runs. */
export type UnitRelay = {
  /** The port that stands for each target, on loopback where the unit runs. */
  readonly ports: RelayPorts;
  /** Close the ports and cut every call in flight. Safe to call more than once. */
  close(): Promise<void>;
};

/** What {@link UnitExecution.env} says. A name that is not set there is absent. */
export type PlaceEnv = Readonly<Partial<Record<"PATH" | "HOME" | "TMPDIR", string>>>;

/** Where one work unit's processes run and its files are, open until all the unit's work has settled. */
export type UnitExecution = {
  /** The search path, home and temporary folder of the place, where they are not the engine's own. */
  readonly env?: PlaceEnv;
  /** Throws once the execution is closed. */
  readonly start: StartProcess;
  readonly files: UnitFiles;
  /** Make a folder the unit's own, creating it when it is not there, and answer with its path. */
  openFolder(folder: UnitFolder): Promise<string>;
  /**
   * Let one agent run call `targets`, ports on the engine's own loopback. Only
   * on a backend whose units cannot reach that loopback themselves.
   */
  openRelay?(targets: RelayPorts): Promise<UnitRelay>;
  /**
   * Refuse every later start and every later use of a file but its removal, and
   * end whatever is still running. A process that was already asked to stop
   * first gets up to {@link STOP_GRACE_MS} to finish. Safe to call more than once.
   */
  close(): Promise<void>;
};

/** An execution that agents run in. Closing it is up to whoever opened it. */
export type AgentExecution = Omit<UnitExecution, "close">;

/**
 * An execution as those who work in it see it. A relay is only ever opened for
 * an agent run.
 */
export type OpenExecution = Omit<AgentExecution, "openRelay">;

/** The place a tenant's unit work runs (ADR 0009). */
export type ExecutionBackend = {
  openUnit(place: UnitPlace): Promise<UnitExecution>;
};

/** `command` as the file and arguments that run it in a shell. */
export function inShell(command: string): Pick<UnitCommand, "file" | "args"> {
  return { file: "/bin/sh", args: ["-c", command] };
}
