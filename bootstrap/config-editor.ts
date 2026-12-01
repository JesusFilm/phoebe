import { readFileSync } from "node:fs";
import {
  applyConfigEdit,
  configEditLedgerPath,
  EDIT_LEDGER_VERSION,
  fingerprintOf,
  lastEditIdOf,
  liveLedger,
  type EditLedger,
} from "../src/config-edit.ts";
import type { ConfigEdit, EditReceipt } from "../src/contracts/config-edit.ts";
import type { EditLedgerEntry } from "../src/contracts/deployment.ts";
import { diagnosis, engineCommandFor, lastJsonLine, type EngineCommand } from "./pipelines.ts";

/** The deployment's config-edit pen: apply an edit, and say which one last landed. */
export type ConfigEditor = {
  apply: (edit: ConfigEdit) => Promise<EditReceipt>;
  /** The newest applied edit still describing the file, for the report's reconcile section. */
  lastEditId: () => string | null;
  /**
   * The ledger's live entries — the edits this deployment applied and has not
   * seen committed (#503) — for the report's own `edits` section. Read at
   * publish time from the same file `lastEditId` reads, so the id in the
   * reconcile section and the entries beside it can never disagree.
   *
   * The ledger's `after` fingerprint is dropped on the way out: it is how this
   * module decides an entry is still live, and a reader that saw it would be
   * holding a second copy of a question already answered by the entry's
   * presence.
   */
  liveEdits: () => EditLedgerEntry[];
  /** Point the validator at a freshly materialized checkout. */
  useEngine: (entry: string) => void;
  /** Break the reconcile poll's wait; set once the supervisor is running. */
  useNudge: (nudge: () => void) => void;
};

function readVerdict(payload: unknown): { ok: true } | { ok: false; reason: string } | null {
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record["ok"] === true) return { ok: true };
  if (record["ok"] !== false) return null;
  const reason = record["reason"];
  return { ok: false, reason: typeof reason === "string" ? reason : "the config did not load" };
}

export function createConfigEditor(opts: {
  rootConfigPath: string;
  dataBase: string;
  env?: NodeJS.ProcessEnv;
  run?: EngineCommand;
  readFile?: (path: string) => string;
  writeFile?: (path: string, content: string) => void;
  now?: () => number;
}): ConfigEditor {
  const read = opts.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const ledgerPath = configEditLedgerPath(opts.dataBase);
  let run: EngineCommand | null = opts.run ?? null;
  let nudge: (() => void) | null = null;

  const ledger = (): EditLedger => {
    let source: string;
    try {
      source = read(opts.rootConfigPath);
    } catch {
      return { version: EDIT_LEDGER_VERSION, applied: [] };
    }
    let raw: string | null;
    try {
      raw = read(ledgerPath);
    } catch {
      raw = null;
    }
    return liveLedger(raw, fingerprintOf(source));
  };

  return {
    useEngine(entry) {
      if (opts.run === undefined) run = engineCommandFor(entry);
    },
    useNudge(next) {
      nudge = next;
    },
    lastEditId() {
      return lastEditIdOf(ledger());
    },
    liveEdits() {
      return ledger().applied.map(({ after: _after, ...entry }) => entry);
    },
    apply: async (edit) =>
      await applyConfigEdit(edit, {
        file: opts.rootConfigPath,
        ledgerPath,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
        ...(opts.writeFile !== undefined ? { writeFile: opts.writeFile } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
        ...(nudge !== null ? { nudge } : {}),
        validate: async (candidate) => {
          const command = run;
          if (command === null) {
            return { ok: false, reason: "no engine is running to validate the change against" };
          }
          const result = command(
            [
              "config",
              "set",
              candidate.path,
              JSON.stringify(candidate.value),
              "--validate",
              "--config",
              opts.rootConfigPath,
            ],
            {},
          );
          const verdict = readVerdict(lastJsonLine(result.stdout));
          return verdict ?? { ok: false, reason: diagnosis(result) };
        },
      }),
  };
}
