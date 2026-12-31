import {
  REPORT_CONTAINER,
  REPORT_PASS,
  REPORT_RECORD,
  REPORT_STATUS,
} from "../src/report-client.ts";
import type { ContainerOutage } from "../src/contracts/container-outage.ts";
import type { StatusSnapshot } from "../src/contracts/status-snapshot.ts";
import { UNIT_RECORD_VERSION, type UnitRecord } from "../src/contracts/unit-record.ts";
import type { BrokerChild } from "./broker-ipc.ts";
import type { DeploymentState } from "./deployment-state.ts";

function fieldOf(message: unknown, key: string): unknown {
  return typeof message === "object" && message !== null
    ? (message as Record<string, unknown>)[key]
    : undefined;
}

function recordOf(message: unknown): UnitRecord | null {
  const record = fieldOf(message, "record");
  if (fieldOf(record, "v") !== UNIT_RECORD_VERSION) return null;
  const unit = fieldOf(record, "unit");
  if (typeof fieldOf(unit, "kind") !== "string" || typeof fieldOf(unit, "id") !== "string") {
    return null;
  }
  if (typeof fieldOf(record, "startedAt") !== "string") return null;
  if (!Array.isArray(fieldOf(record, "agentRuns"))) return null;
  return record as UnitRecord;
}

function outageOf(message: unknown): ContainerOutage | null | undefined {
  const outage = fieldOf(message, "outage");
  if (outage === null) return null;
  const isText = (key: string): boolean => typeof fieldOf(outage, key) === "string";
  return ["reason", "problem", "fix", "since"].every(isText)
    ? (outage as ContainerOutage)
    : undefined;
}

/**
 * Wire one child's report messages to the deployment state under its pipeline
 * id. Call once at spawn, beside `attachBroker`.
 */
export function attachEngineReports(opts: {
  pipelineId: string;
  child: BrokerChild;
  state: DeploymentState;
  onRecord?: (record: UnitRecord) => void;
}): void {
  const { pipelineId, child, state, onRecord } = opts;
  child.on("message", (message) => {
    switch (fieldOf(message, "type")) {
      case REPORT_PASS: {
        const declared = fieldOf(message, "pollIntervalMs");
        state.noteEngineReport(pipelineId, {
          kind: "pass",
          pollIntervalMs: typeof declared === "number" && declared > 0 ? declared : null,
        });
        break;
      }
      case REPORT_STATUS: {
        const snapshot = fieldOf(message, "snapshot");
        if (typeof snapshot === "object" && snapshot !== null) {
          state.noteEngineReport(pipelineId, {
            kind: "status",
            snapshot: snapshot as StatusSnapshot,
          });
        }
        break;
      }
      case REPORT_RECORD: {
        state.noteEngineReport(pipelineId, { kind: "record" });
        const record = recordOf(message);
        if (record !== null) onRecord?.(record);
        break;
      }
      case REPORT_CONTAINER: {
        const outage = outageOf(message);
        if (outage !== undefined) {
          state.noteEngineReport(pipelineId, { kind: "container", outage });
        }
        break;
      }
    }
  });
}
