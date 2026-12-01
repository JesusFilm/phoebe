import { readFileSync } from "node:fs";
import { matchConfigFlag } from "./cli-flags.ts";
import {
  applyConfigEdit,
  configEditLedgerPath,
  fingerprintOf,
  type PatchValidator,
} from "./config-edit.ts";
import { resolveConfig, validateUserConfig, type PhoebeUserConfig } from "./config-schema.ts";
import type { ConfigEditValue, EditReceipt } from "./contracts/config-edit.ts";
import { followConfigPointer } from "./config-pointer.ts";
import { applyEnvOverlay, loadUserConfig, resolveConfigPath } from "./load-config.ts";
import { resolveDataBase } from "./paths.ts";

export type ParsedConfigSetArgs = {
  help: boolean;
  json: boolean;
  validate: boolean;
  path?: string;
  value?: string;
  configPath?: string;
  id?: string;
  fingerprint?: string;
  by?: string;
};

const VALUE_FLAGS = new Set(["--id", "--fingerprint", "--by"]);

export function parseConfigSetArgs(argv: readonly string[]): ParsedConfigSetArgs {
  const parsed: ParsedConfigSetArgs = { help: false, json: false, validate: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--validate") {
      parsed.validate = true;
      continue;
    }
    const config = matchConfigFlag(argv, i);
    if (config !== undefined) {
      parsed.configPath = config.value;
      i += config.consumed - 1;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`\`${arg}\` needs a value. See \`phoebe config set --help\`.`);
      }
      if (arg === "--id") parsed.id = value;
      if (arg === "--fingerprint") parsed.fingerprint = value;
      if (arg === "--by") parsed.by = value;
      i += 1;
      continue;
    }
    if (/^--|^-[A-Za-z]/.test(arg)) {
      throw new Error(
        `Unknown flag \`${arg}\` for \`phoebe config set\`. See \`phoebe config set --help\`.`,
      );
    }
    positional.push(arg);
  }
  if (positional.length > 2) {
    throw new Error(
      `\`phoebe config set\` takes one path and one value (got ${positional.length} arguments). ` +
        `Quote a value that contains spaces.`,
    );
  }
  if (positional[0] !== undefined) parsed.path = positional[0];
  if (positional[1] !== undefined) parsed.value = positional[1];
  return parsed;
}

const CONFIG_SET_HELP_TEXT = `phoebe config set — change one field of the config, in place

Usage:
  phoebe config set <path> <value> [--config <path>]

  <path>   A dotted path into the config, the same path \`phoebe config\` prints
  <value>  JSON when it parses as JSON (42, true, null, "a b"), else a string.
           A field that takes a list takes a JSON array of strings:
             phoebe config set prScope '["renovate/", "dependabot/"]'

Flags:
  --json           Print the receipt instead of a sentence
  --fingerprint    Refuse unless the file still hashes to this (a console sends
                   the one the deployment report showed it)
  --id             Edit id; the same id twice is the same edit, applied once
  --by             Who asked, recorded in state/config-edits.json
  --validate       Answer whether the patched config loads, and write nothing

Only plain literals move. A leaf a PHOEBE_* variable already sets, the fleet
declaration, the engine pin and the host's \`deployment\` block are refused —
and every refusal prints the edit to make by hand.
`;

function withFieldAt(
  object: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [head, ...rest] = segments;
  if (head === undefined) return object;
  const current = object[head];
  return {
    ...object,
    [head]:
      rest.length === 0
        ? value
        : withFieldAt(
            typeof current === "object" && current !== null
              ? (current as Record<string, unknown>)
              : {},
            rest,
            value,
          ),
  };
}

export type ValidateResult = { ok: true } | { ok: false; reason: string };

/**
 * Does the config still load with this value at this path?
 *
 * The workspace root takes the shorter answer on purpose. `resolveConfig` fills
 * a *tenant's* defaults and would reject a root for the five fields a root never
 * carries, so a root is validated by the shared field checks alone — which is
 * the same pair of arms `validateUserConfig` itself has.
 */
export async function validateConfigPatch(opts: {
  configPath: string;
  path: string;
  value: ConfigEditValue;
  env?: NodeJS.ProcessEnv;
  dataBase?: string;
}): Promise<ValidateResult> {
  const env = opts.env ?? process.env;
  try {
    const user = await loadUserConfig(opts.configPath, { reloadKey: String(Date.now()) });
    const patched = withFieldAt(
      user as unknown as Record<string, unknown>,
      opts.path.split("."),
      opts.value,
    ) as unknown as PhoebeUserConfig;
    validateUserConfig(patched);
    if (patched.workspace === undefined) {
      resolveConfig(applyEnvOverlay(patched, env), {
        dataBase: opts.dataBase ?? resolveDataBase(env),
      });
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `<value>` as the config would hold it: JSON when it is JSON, else the string
 * typed.
 *
 * A JSON array of strings is a value too (#655) — `prScope` takes the branch
 * prefixes a janitor admits, and this is the channel the console's own list
 * control writes through. An array holding anything else throws rather than
 * falling back to the bracketed text: `["a", 2]` is somebody meaning a list, so
 * answering with the string `'["a", 2]'` would be answering a question they did
 * not ask.
 */
export function parseSetValue(raw: string): ConfigEditValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (parsed === null) return null;
  if (typeof parsed === "string" || typeof parsed === "number" || typeof parsed === "boolean") {
    return parsed;
  }
  if (Array.isArray(parsed)) {
    const offender = parsed.find((entry) => typeof entry !== "string");
    if (offender !== undefined) {
      throw new Error(`A list value holds strings only — ${JSON.stringify(offender)} is not one.`);
    }
    return parsed as string[];
  }
  return raw;
}

/**
 * An id for an edit nobody gave one to. Derived from what the edit is and what
 * it was made against, so typing the same command twice in a row against an
 * unchanged file is one edit rather than two ledger entries.
 */
export function localEditId(opts: {
  path: string;
  value: ConfigEditValue;
  fingerprint: string;
}): string {
  return `local:${fingerprintOf(`${opts.path}=${JSON.stringify(opts.value)}@${opts.fingerprint}`).slice(7, 23)}`;
}

/** The receipt as a sentence: what landed, or why it did not and what to type. */
export function formatReceipt(receipt: EditReceipt): string {
  if (receipt.state === "written") {
    return (
      `wrote ${receipt.path} = ${JSON.stringify(receipt.value)} in ${receipt.file}\n` +
      `  fingerprint ${receipt.fingerprint}\n` +
      `  the deployment reconciles onto it the way it would a hand edit.\n`
    );
  }
  return `refused (${receipt.reason}): ${receipt.why}\n\n${receipt.instruction}\n`;
}

/** What one `config set` is, wherever it was asked for. */
export type ConfigSetRequest = {
  /** The root config to edit. The one file any arm of this verb may write. */
  configPath: string;
  path: string;
  value: ConfigEditValue;
  /**
   * The `sha256:<hex>` the caller was shown (#503). Absent only for a caller
   * that read the file and writes it in the same breath, with no report in
   * between to go stale — the shell run below is the one of those.
   */
  fingerprint?: string;
  id?: string;
  by?: string;
};

export type ConfigSetDeps = {
  env?: NodeJS.ProcessEnv;
  /**
   * Where the edit ledger lives. Defaults to the deployment's own data volume;
   * pass null for a caller with no redelivery to answer (see
   * {@link ConfigEditDeps.ledgerPath}).
   */
  ledgerPath?: string | null;
  /** Closed leaves this caller may write, by exact path (see {@link ConfigEditDeps.open}). */
  open?: readonly string[];
};

/**
 * Apply one field patch and answer with the receipt. The whole verb, with no
 * argv and no stdout in it — which is what lets the companion call it in main
 * and stream the receipt into an install tab (#527 §3).
 */
export async function runConfigSet(
  request: ConfigSetRequest,
  deps: ConfigSetDeps = {},
): Promise<EditReceipt> {
  const env = deps.env ?? process.env;
  const fingerprint = request.fingerprint ?? fingerprintOf(readConfigOrEmpty(request.configPath));
  const validate: PatchValidator = async (candidate) =>
    await validateConfigPatch({
      configPath: request.configPath,
      path: candidate.path,
      value: candidate.value,
      env,
    });

  return await applyConfigEdit(
    {
      id: request.id ?? localEditId({ path: request.path, value: request.value, fingerprint }),
      path: request.path,
      value: request.value,
      fingerprint,
      ...(request.by !== undefined ? { by: request.by } : {}),
    },
    {
      file: request.configPath,
      ledgerPath:
        deps.ledgerPath === undefined
          ? configEditLedgerPath(resolveDataBase(env))
          : deps.ledgerPath,
      validate,
      env,
      ...(deps.open === undefined ? {} : { open: deps.open }),
    },
  );
}

/** `phoebe config set` entry. */
export async function runConfigSetCli(argv: readonly string[]): Promise<void> {
  const parsed = parseConfigSetArgs(argv);
  if (parsed.help) {
    process.stdout.write(CONFIG_SET_HELP_TEXT);
    return;
  }
  if (parsed.path === undefined || parsed.value === undefined) {
    throw new Error(
      "`phoebe config set` needs a path and a value: `phoebe config set <path> <value>`. " +
        "See `phoebe config set --help`.",
    );
  }
  const configPath = await followConfigPointer(resolveConfigPath(parsed.configPath, process.cwd()));
  const value = parseSetValue(parsed.value);

  if (parsed.validate) {
    const verdict = await validateConfigPatch({ configPath, path: parsed.path, value });
    process.stdout.write(`${JSON.stringify(verdict)}\n`);
    if (!verdict.ok) process.exitCode = 1;
    return;
  }

  const receipt = await runConfigSet({
    configPath,
    path: parsed.path,
    value,
    ...(parsed.fingerprint !== undefined ? { fingerprint: parsed.fingerprint } : {}),
    ...(parsed.id !== undefined ? { id: parsed.id } : {}),
    ...(parsed.by !== undefined ? { by: parsed.by } : {}),
  });

  process.stdout.write(parsed.json ? `${JSON.stringify(receipt)}\n` : formatReceipt(receipt));
  if (receipt.state === "refused") process.exitCode = 1;
}

function readConfigOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
