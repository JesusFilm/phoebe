import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../dependencies/options.ts";
import type { FailedJob } from "./failed-jobs.ts";
import type { Decision, Suspect } from "./suspects.ts";
import type { LoggedTest } from "./test-names.ts";

/** What the kind keeps between passes. GitHub holds what was filed, never this. */
export type ScanState = {
  /** When the last scan to finish started, ISO. */
  scannedAt: string | null;
  /** When the last scan started, finished or not. */
  attemptedAt: string | null;
  /** The suspects of the last scan whose investigation has not started. */
  queue: Suspect[];
  /** How often an investigation of a file started since one last ended on a result. */
  unfinished: Record<string, number>;
  /** The decisions that filed nothing, by file. */
  decisions: Record<string, Decision>;
};

/** The failed jobs of a run, good until the run gets another attempt. */
export type ReadRun = { attempt: number; failures: FailedJob[] };

export type FlakyTestsStore = {
  read(): ScanState;
  update(change: (state: ScanState) => ScanState): void;
  runs(): Record<string, ReadRun>;
  saveRuns(runs: Record<string, ReadRun>): void;
  /** What a job's log named, or null when the log has not been read. */
  tests(jobId: number): LoggedTest[] | null;
  saveTests(jobId: number, tests: readonly LoggedTest[]): void;
  /** How many logs have been read and are still kept. */
  logsRead(): number;
  /** Drop every log that is not one of these jobs'. */
  keepTestsOf(jobIds: ReadonlySet<number>): void;
};

const NO_STATE: ScanState = {
  scannedAt: null,
  attemptedAt: null,
  queue: [],
  unfinished: {},
  decisions: {},
};

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function isState(value: unknown): value is ScanState & { v: 1 } {
  return (
    isRecord(value) &&
    value["v"] === 1 &&
    Array.isArray(value["queue"]) &&
    isRecord(value["unfinished"]) &&
    isRecord(value["decisions"])
  );
}

/**
 * The kind's files under `dir`. One that is missing or does not parse reads as
 * empty, because losing it costs repeat reads and never a duplicate ticket.
 */
export function openStore(dir: string): FlakyTestsStore {
  const statePath = join(dir, "scan.json");
  const runsPath = join(dir, "runs.json");
  const logsDir = join(dir, "logs");
  const logPath = (jobId: number): string => join(logsDir, `${jobId}.json`);

  function read(): ScanState {
    const saved = readJson(statePath);
    return isState(saved) ? saved : NO_STATE;
  }

  const logNames = (): string[] => (existsSync(logsDir) ? readdirSync(logsDir) : []);

  return {
    read,
    update: (change) => writeJson(statePath, { ...change(read()), v: 1 }),
    runs: () => {
      const saved = readJson(runsPath);
      return isRecord(saved) && saved["v"] === 1 && isRecord(saved["runs"])
        ? (saved["runs"] as Record<string, ReadRun>)
        : {};
    },
    saveRuns: (runs) => writeJson(runsPath, { v: 1, runs }),
    tests: (jobId) => {
      const saved = readJson(logPath(jobId));
      return Array.isArray(saved) ? (saved as LoggedTest[]) : null;
    },
    saveTests: (jobId, tests) => writeJson(logPath(jobId), tests),
    logsRead: () => logNames().length,
    keepTestsOf: (jobIds) => {
      for (const name of logNames()) {
        if (!jobIds.has(Number.parseInt(name, 10))) rmSync(join(logsDir, name), { force: true });
      }
    },
  };
}
