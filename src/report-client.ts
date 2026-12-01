import type { StatusSnapshot } from "./contracts/status-snapshot.ts";
import type { UnitRecord } from "./contracts/unit-record.ts";
import type { ParentChannel } from "./slot-client.ts";

/** This engine finished a loop pass. */
export const REPORT_PASS = "phoebe:report:pass";
/** This engine rewrote its `status.json`; the new snapshot rides along. */
export const REPORT_STATUS = "phoebe:report:status";
/** This engine appended a unit record to its history. */
export const REPORT_RECORD = "phoebe:report:record";

export type ReportClient = {
  /** Report a completed loop pass, with the cadence the next one is due on. */
  pass(pollIntervalMs: number): void;
  /** Report the snapshot as it now stands on disk. */
  snapshot(snapshot: StatusSnapshot): void;
  /** Report that this unit record was appended to this pipeline's history. */
  record(record: UnitRecord): void;
};

/**
 * Build the reporter bound to the parent IPC channel, or null when there is no
 * channel — a standalone engine (dev, `--run-once`, a local mount) has no
 * bootstrapper to report to, exactly as it has no slot broker to ask.
 *
 * Every send carries an error-first callback: a callback-less `send` over a
 * channel the supervisor has already closed emits an `'error'` on `process` that
 * nothing is listening for, and a report is the last thing that should be able
 * to kill an engine mid-drain. The throw the same case raises synchronously is
 * swallowed here for the same reason.
 */
export function createReportClient(parent: ParentChannel): ReportClient | null {
  if (typeof parent.send !== "function") return null;
  const send = (message: unknown): void => {
    try {
      parent.send?.(message, () => {});
    } catch {}
  };
  return {
    pass: (pollIntervalMs) => send({ type: REPORT_PASS, pollIntervalMs }),
    snapshot: (snapshot) => send({ type: REPORT_STATUS, snapshot }),
    record: (record) => send({ type: REPORT_RECORD, record }),
  };
}
