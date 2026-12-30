import type { UnitRef } from "./unit-event.ts";
import type { WorkspaceMode } from "./work-kinds/definition.ts";

/** The work unit an execution is opened for, and the workspace its kind declared. */
export type UnitPlace = {
  readonly unit: UnitRef;
  readonly workspace: WorkspaceMode;
};

/** One process to start. Nothing but `env` reaches its environment. */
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
  /** Whether {@link UnitProcess.kill} reaches what the process started too. */
  readonly killTree?: boolean;
};

/** One output stream of a process. */
export type UnitOutput = {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  /** Stop reading, whoever still holds the stream open. */
  destroy(): unknown;
};

/** What a process reports. */
export type UnitProcessEvents = {
  /** The process could not be started. */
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
  /** Send `signal`, SIGTERM unless given. Safe to call after the process has ended. */
  kill(signal?: NodeJS.Signals): boolean;
};

/** Starts one process. */
export type StartProcess = (command: UnitCommand) => UnitProcess;

/** Thrown for a path that is outside the unit's folders, or that a link takes there. */
export class OutsideUnitError extends Error {
  constructor(path: string) {
    super(`${path} is outside the unit's own folders.`);
    this.name = "OutsideUnitError";
  }
}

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
  /** The names directly in a folder, sorted, or none when it is not there. */
  list(path: string): Promise<readonly string[]>;
  /**
   * Remove a file, a link or a whole folder. A link goes and what it leads to
   * stays. Nothing being there is fine, and so is a closed execution, so that a
   * run which ends after its unit can still clean up.
   */
  remove(path: string): Promise<void>;
};

/** A folder to make the unit's own: `dir` by its path, or a new one whose name starts with `temporary`. */
export type UnitFolder = { readonly dir: string } | { readonly temporary: string };

/** Where one work unit's processes run and its files are, open for as long as the unit is. */
export type UnitExecution = {
  /** Throws once the execution is closed. */
  readonly start: StartProcess;
  readonly files: UnitFiles;
  /** Make a folder the unit's own, creating it when it is not there, and answer with its path. */
  openFolder(folder: UnitFolder): Promise<string>;
  /** Refuse every later start and every later use of a file but its removal. Safe to call more than once. */
  close(): Promise<void>;
};

/** An execution as those who work in it see it. Closing it is up to whoever opened it. */
export type OpenExecution = Omit<UnitExecution, "close">;

/** The place a tenant's unit work runs (ADR 0009). */
export type ExecutionBackend = {
  openUnit(place: UnitPlace): Promise<UnitExecution>;
};

/** `command` as the file and arguments that run it in a shell. */
export function inShell(command: string): Pick<UnitCommand, "file" | "args"> {
  return { file: "/bin/sh", args: ["-c", command] };
}
