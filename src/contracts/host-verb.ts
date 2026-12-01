import type { EditReceipt } from "./config-edit.ts";
import type { DoctorReport } from "./doctor.ts";
import type { InitOutcome } from "./init-report.ts";
import type { FleetMigrateReport } from "./migrate-report.ts";
import type { PairOutcome, SessionsOutcome } from "./pair-outcome.ts";
import type { SecretSetOutcome } from "./secret-set.ts";
import type { StartOutcome } from "./start-outcome.ts";
import type { StopOutcome } from "./stop-outcome.ts";
import type { UpgradeOutcome } from "./upgrade-outcome.ts";

/** Every verb the host exposes in-process, named as the CLI names it. */
export type HostVerb =
  | "init"
  | "start"
  | "stop"
  | "upgrade"
  | "migrate"
  | "doctor"
  | "config set"
  | "secret set"
  | "pair"
  | "sessions";

/** A finished verb run, tagged by the verb that produced it. */
export type VerbOutcome =
  | { verb: "init"; outcome: InitOutcome }
  | { verb: "start"; outcome: StartOutcome }
  | { verb: "stop"; outcome: StopOutcome }
  | { verb: "upgrade"; outcome: UpgradeOutcome }
  | { verb: "migrate"; outcome: FleetMigrateReport }
  | { verb: "doctor"; outcome: DoctorReport }
  | { verb: "config set"; outcome: EditReceipt }
  | { verb: "secret set"; outcome: SecretSetOutcome }
  | { verb: "pair"; outcome: PairOutcome }
  | { verb: "sessions"; outcome: SessionsOutcome };

/** The outcome type of one verb — `OutcomeOf<"stop">` is `StopOutcome`. */
export type OutcomeOf<V extends HostVerb> = Extract<VerbOutcome, { verb: V }>["outcome"];
