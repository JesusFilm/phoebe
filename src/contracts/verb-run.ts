import type { HostVerb, VerbOutcome } from "./host-verb.ts";
import type { ConfigEditValue } from "./config-edit.ts";
import type { InitProfile } from "./init-report.ts";
import type { UpgradeTarget } from "./upgrade-outcome.ts";

/**
 * How many lines of a run main keeps. A `migrate` over a large workspace can
 * print thousands, and the window only ever shows the tail — past this the
 * oldest go, so one long run cannot grow main's memory without bound.
 * Mirrored by hand in index.mjs.
 */
export const MAX_RUN_LINES = 2000;

/**
 * The verbs a run can be cancelled (#527 §2). Cancel is SIGTERM to the child the
 * verb spawned, so the list is exactly the verbs whose children the companion
 * holds: `start` and `stop` drive Compose through an injected runner, and that
 * runner is where the child lands.
 *
 * Shorter than §2's list, and deliberately. `init` writes files in-process,
 * `doctor` probes over fetch and `config set` splices a file — a cancel on any of
 * them is a button that does nothing. `upgrade` and `migrate` do spawn, but
 * through `spawnSync`, which blocks the process that called them; a cancel could
 * not be delivered while one is in flight, so offering the control would be a lie
 * about what it does. Making those two spawn asynchronously is what would add
 * them here.
 *
 * `secret set` spawns too, on a running install: one `compose exec` that returns
 * in under a second. It is left off because a cancel landing inside it would
 * leave the operator not knowing whether the value reached the store, and "run it
 * again" is a better answer to a slow one than "it may or may not be set".
 *
 * Mirrored by hand in index.mjs.
 */
export const CANCELLABLE_VERBS: readonly HostVerb[] = ["start", "stop"];

/**
 * What to run and where. One arm per verb, each carrying that verb's own
 * arguments, so a caller cannot ask `stop` to rebuild or hand `init` a ref.
 *
 * `install` is the install's directory — its identity (#527 §12).
 */
export type VerbRunRequest =
  | { install: string; verb: "init"; profile?: InitProfile; beside?: "tenant" }
  | { install: string; verb: "start"; build?: boolean }
  | { install: string; verb: "stop"; now?: boolean }
  | { install: string; verb: "upgrade"; check?: boolean; target?: UpgradeTarget; ref?: string }
  | { install: string; verb: "migrate"; check?: boolean }
  | { install: string; verb: "doctor" }
  | {
      install: string;
      verb: "config set";
      /** Dotted path into the config, the same path the effective-config tree carries. */
      path: string;
      value: ConfigEditValue;
      /** The `sha256:<hex>` of the file as the caller read it. */
      fingerprint: string;
      /**
       * On a workspace, the child whose config takes the edit, by its folder
       * (InstallDirectoryFacts.tenants). Omitted, the root config does.
       */
      tenant?: string;
    }
  | {
      install: string;
      verb: "secret set";
      /** The tenant whose store takes it. Omitted on a solo install. */
      tenant?: string;
      key: string;
      value: string;
    }
  | { install: string; verb: "pair"; operate?: boolean }
  | { install: string; verb: "sessions"; revoke?: { id: string } | { all: true } };

/** One line a running verb wrote. Carries no newline — the tab decides that. */
export type RunLine = {
  runId: string;
  stream: "stdout" | "stderr";
  line: string;
};

/**
 * A run that ended. `code` is 0 when the verb returned and non-zero when it
 * threw or was cancelled; `outcome` is the verb's own typed result, absent in
 * exactly the cases where there was none to return.
 */
export type RunExit = {
  runId: string;
  code: number;
  outcome?: VerbOutcome;
};

/**
 * The current or last run on one install, as main holds it (#527 §13). One per
 * install, replaced by the next run — there is no run history, because the
 * question the install tab answers is "what is happening now", and the last
 * answer to it is the most anyone has asked for.
 */
export type VerbRun = {
  runId: string;
  install: string;
  verb: HostVerb;
  startedAt: string;
  /** Oldest first, bounded by {@link MAX_RUN_LINES}. */
  lines: RunLine[];
  /** Absent while the run is still going. */
  exit?: RunExit;
};
