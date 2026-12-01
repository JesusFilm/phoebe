/** The state `phoebe stop` left the deployment container in. */
export type StopOutcome =
  | { kind: "stopped" }
  | { kind: "already-stopped" }
  | { kind: "no-container" }
  | { kind: "killed-mid-run" }
  | { kind: "stopped-now" }
  | { kind: "abandoned-now" };
