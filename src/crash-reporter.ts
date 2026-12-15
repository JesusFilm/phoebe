import { readEngineSource } from "../bootstrap/engine-source.ts";
import { resolveCredentialArm, type CredentialArm } from "../bootstrap/credential-arm.ts";
import { createRedactor, redactSecretShapes, type Redactor } from "../bootstrap/redact-output.ts";
import { readReportingField, type ReportingField } from "./config-schema.ts";
import { loadUserConfig } from "./load-config.ts";
import { DEFAULT_DATA_BASE, resolveDataBase } from "./paths.ts";
import { parseDsn, type FetchLike, type ParsedDsn } from "./sentry-protocol.ts";

/**
 * The maintainers' project DSN — the engine's own Sentry project, the one this
 * repository's tenant triages through the `sentry` kind. A Sentry DSN is a public client key, so shipping one is the
 * SDK-standard shape; rotating it is an engine release. The type admits `null`
 * so a fork with no project of its own can blank it, at which point
 * `maintainers: true` builds no client and says so at debug level.
 */
export const MAINTAINERS_DSN: string | null =
  "https://be755f854cd91a633041ed8e621e58c3@o4512031715164160.ingest.us.sentry.io/4512031884050432";

/** Which of Phoebe's own phases a fault belongs to — the `phase` tag. */
export type CrashPhase = "boot" | "upgrade" | "migrate" | "init" | "doctor";

/** What every event carries about the process that sent it. */
export type CrashContext = {
  bootstrapVersion: string | null;
  engineRef: string | null;
  engineSha: string | null;
  /** The deployment arm: one tenant, or a fleet. */
  deploymentArm: "solo" | "workspace" | null;
  credentialArm: CredentialArm | null;
};

/** One fault. `error` is whatever was thrown; `message` overrides its text. */
export type CrashEvent = {
  phase: CrashPhase;
  level: "error" | "fatal";
  error: unknown;
  message?: string;
  /** The tenant the fault names, sent only under `includeRef`. */
  tenant?: string;
  /** The unit the fault names, sent only under `includeRef`. */
  ref?: string;
  /** Free tags — the upgrade stage, the migration id, the exit code. */
  tags?: Record<string, string | number | boolean | null | undefined>;
  /** Free text too long for a tag — a dead child's `stderr` tail. Redacted like the rest. */
  extra?: Record<string, string>;
  /** Overrides Sentry's stack-based grouping, so distinct causes open distinct issues. */
  fingerprint?: readonly string[];
};

export type CrashReporter = {
  /** Whether any target is configured. False ⇒ `report` is a no-op. */
  enabled: boolean;
  /** Send one event to every target. Never throws; resolves when the sends settle. */
  report(event: CrashEvent): Promise<void>;
  /** Wait for every in-flight send, bounded by the timeout. */
  flush(): Promise<void>;
  /**
   * Text as `report` would send it: secrets, tenant paths and the config
   * directory scrubbed. For a caller that reshapes text before reporting it.
   */
  redact(text: string): string;
};

export const CRASH_REPORT_TIMEOUT_MS = 3_000;
const SENTRY_CLIENT = "phoebe-crash-reporter/1";

/**
 * Rewrite `<dataBase>/<owner>/<repo>` to `<tenant>` wherever it appears, so a
 * stack that ran inside a tenant's clone names no repository. Applied to every
 * string that leaves the box whatever `includeRef` says — the slug is one tag
 * under one switch, not something a stack frame gets to leak. `dataBase` is
 * the deployment's resolved tenant root (`PHOEBE_DATA_DIR` overrides the
 * default), threaded in by the reporter so a host/dev layout redacts too.
 */
export function redactTenantPaths(text: string, dataBase: string = DEFAULT_DATA_BASE): string {
  const root = dataBase.replace(/\/+$/, "");
  const escaped = root.replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return text.replaceAll(new RegExp(`${escaped}\\/[^/\\s]+\\/[^/\\s]+`, "g"), "<tenant>");
}

/**
 * Rewrite the mounted config directory to `<config>` wherever it appears as a
 * path, so a report names no host layout. A root or blank directory is left
 * alone: rewriting `/` would blank every path.
 */
export function redactConfigDir(text: string, configDir: string | undefined): string {
  const root = configDir?.replace(/\/+$/, "") ?? "";
  if (root.length === 0) return text;
  const escaped = root.replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return text.replaceAll(new RegExp(`${escaped}(?![\\w.-])`, "g"), "<config>");
}

/** Every rewrite a string gets before it leaves the box. */
export function redactForReport(
  text: string,
  opts: { dataBase?: string; configDir?: string; secrets?: (text: string) => string },
): string {
  const scrub = opts.secrets ?? redactSecretShapes;
  return scrub(redactConfigDir(redactTenantPaths(text, opts.dataBase), opts.configDir));
}

type Frame = { filename: string; function: string; lineno?: number; colno?: number };

/**
 * A Node stack, as Sentry frames — innermost last, which is Sentry's order.
 * Lines that are not `at …` (the message, blank lines) are skipped; a frame
 * that does not parse is kept as its raw text so nothing is silently dropped.
 */
export function parseStackFrames(stack: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("at ")) continue;
    const rest = trimmed.slice(3);
    const withFn = /^(.*?)\s+\((.*):(\d+):(\d+)\)$/.exec(rest);
    const bare = /^(.*):(\d+):(\d+)$/.exec(rest);
    if (withFn) {
      frames.push({
        function: withFn[1]!,
        filename: withFn[2]!,
        lineno: Number(withFn[3]),
        colno: Number(withFn[4]),
      });
    } else if (bare) {
      frames.push({
        function: "<anonymous>",
        filename: bare[1]!,
        lineno: Number(bare[2]),
        colno: Number(bare[3]),
      });
    } else {
      frames.push({ function: rest, filename: "?" });
    }
  }
  return frames.reverse();
}

function errorParts(
  error: unknown,
  message: string | undefined,
): { type: string; value: string; stack: string | null } {
  if (error instanceof Error) {
    return { type: error.name, value: message ?? error.message, stack: error.stack ?? null };
  }
  return { type: "Error", value: message ?? String(error), stack: null };
}

/**
 * The Sentry event payload, pure so the tests can read exactly what leaves
 * the box: the phase and process tags, the tenant tag under its switch, the
 * error class, message and redacted stack.
 *
 * Every free string is scrubbed of secrets as well as tenant paths. A thrown
 * `git` error quotes its argv, and the engine's argv carries
 * `x-access-token:<token>@github.com`; the maintainers' project files each new
 * group as a public issue, so a report that kept the token published it.
 * `secrets` adds the values this process holds; the shapes are always applied.
 */
export function buildCrashPayload(
  event: CrashEvent,
  context: CrashContext,
  opts: {
    includeRef: boolean;
    now: Date;
    eventId: string;
    dataBase?: string;
    configDir?: string;
    secrets?: (text: string) => string;
  },
): Record<string, unknown> {
  const redact = (text: string): string => redactForReport(text, opts);
  const { type, value, stack } = errorParts(event.error, event.message);
  const tags: Record<string, string> = {
    phase: event.phase,
    bootstrapVersion: context.bootstrapVersion ?? "unknown",
    engineRef: context.engineRef ?? "unknown",
    engineSha: context.engineSha ?? "unknown",
    node: process.version,
    deploymentArm: context.deploymentArm ?? "unknown",
    credentialArm: context.credentialArm ?? "unknown",
    tenant: opts.includeRef ? (event.tenant ?? "none") : "redacted",
  };
  if (opts.includeRef && event.ref !== undefined) tags["ref"] = event.ref;
  for (const [key, raw] of Object.entries(event.tags ?? {})) {
    if (raw === undefined || raw === null) continue;
    tags[key] = String(raw);
  }
  for (const key of Object.keys(tags)) tags[key] = redact(tags[key]!);
  const exception: Record<string, unknown> = { type: redact(type), value: redact(value) };
  if (stack !== null) {
    exception["stacktrace"] = { frames: parseStackFrames(redact(stack)) };
  }
  const extra = Object.entries(event.extra ?? {});
  const fingerprint = event.fingerprint ?? [];
  return {
    event_id: opts.eventId,
    timestamp: opts.now.toISOString(),
    platform: "node",
    logger: "phoebe",
    level: event.level,
    ...(context.engineSha !== null ? { release: redact(context.engineSha) } : {}),
    tags,
    exception: { values: [exception] },
    ...(extra.length > 0
      ? { extra: Object.fromEntries(extra.map(([key, value]) => [key, redact(value)])) }
      : {}),
    ...(fingerprint.length > 0 ? { fingerprint: fingerprint.map(redact) } : {}),
  };
}

/** One envelope: header line, item header line, payload — newline-separated. */
export function buildEnvelope(
  dsn: ParsedDsn,
  payload: Record<string, unknown>,
  sentAt: Date,
): string {
  const header = JSON.stringify({
    event_id: payload["event_id"],
    sent_at: sentAt.toISOString(),
    dsn: `${dsn.protocol}//${dsn.publicKey}@${dsn.host}${dsn.pathPrefix}/${dsn.projectId}`,
  });
  const body = JSON.stringify(payload);
  const item = JSON.stringify({ type: "event", length: Buffer.byteLength(body, "utf8") });
  return `${header}\n${item}\n${body}\n`;
}

export function authHeader(dsn: ParsedDsn): string {
  return `Sentry sentry_version=7, sentry_client=${SENTRY_CLIENT}, sentry_key=${dsn.publicKey}`;
}

/**
 * Build the reporter for one process. Each configured target is parsed once
 * here; a DSN that does not parse is reported at debug and dropped rather than
 * failing the command that was about to run.
 */
export function createCrashReporter(deps: {
  reporting: ReportingField | undefined;
  context: CrashContext;
  fetchFn?: FetchLike;
  now?: () => Date;
  debug?: (line: string) => void;
  timeoutMs?: number;
  maintainersDsn?: string | null;
  dataBase?: string;
  configDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  redactor?: Redactor;
}): CrashReporter {
  const debug = deps.debug ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const timeoutMs = deps.timeoutMs ?? CRASH_REPORT_TIMEOUT_MS;
  const maintainersDsn = deps.maintainersDsn === undefined ? MAINTAINERS_DSN : deps.maintainersDsn;
  const includeRef = deps.reporting?.includeRef ?? false;
  const dataBase = deps.dataBase ?? resolveDataBase();
  const own = createRedactor();
  own.learnEnv(deps.env ?? process.env);
  const shared = deps.redactor;
  const secrets = (text: string): string =>
    shared === undefined ? own.redact(text) : shared.redact(own.redact(text));
  const redactOpts = {
    dataBase,
    secrets,
    ...(deps.configDir !== undefined ? { configDir: deps.configDir } : {}),
  };

  const targets: ParsedDsn[] = [];
  const add = (label: string, dsn: string | null | undefined): void => {
    if (dsn === undefined || dsn === null) return;
    try {
      targets.push(parseDsn(dsn));
    } catch (error) {
      debug(
        `crash reporter: ${label} DSN ignored — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  if (deps.reporting?.maintainers === true) {
    if (maintainersDsn === null) {
      debug(
        "crash reporter: reporting.maintainers is on but this engine carries no maintainers DSN.",
      );
    } else {
      add("maintainers", maintainersDsn);
    }
  }
  add("reporting.dsn", deps.reporting?.dsn);

  const pending = new Set<Promise<void>>();

  const send = async (dsn: ParsedDsn, envelope: string): Promise<void> => {
    try {
      const response = await fetchFn(dsn.envelopeUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": authHeader(dsn),
        },
        body: envelope,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) debug(`crash reporter: ${dsn.host} answered ${response.status}.`);
    } catch (error) {
      debug(
        `crash reporter: could not reach ${dsn.host} — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    enabled: targets.length > 0,
    report(event) {
      if (targets.length === 0) return Promise.resolve();
      const at = now();
      const payload = buildCrashPayload(event, deps.context, {
        includeRef,
        now: at,
        eventId: crypto.randomUUID().replaceAll("-", ""),
        ...redactOpts,
      });
      const sends = targets.map((dsn) => send(dsn, buildEnvelope(dsn, payload, at)));
      const settled = Promise.allSettled(sends).then(() => undefined);
      pending.add(settled);
      void settled.finally(() => pending.delete(settled));
      return settled;
    },
    async flush() {
      await Promise.allSettled(pending);
    },
    redact: (text) => redactForReport(text, redactOpts),
  };
}

/** The reporter that reports nothing — for callers with no config in hand. */
export const NO_CRASH_REPORTER: CrashReporter = {
  enabled: false,
  report: () => Promise.resolve(),
  flush: () => Promise.resolve(),
  redact: (text) => redactForReport(text, {}),
};

/**
 * The reporter for an operator command (#474): built from the `reporting`
 * block of the config at `configPath` when it loads and carries one, the
 * silent reporter otherwise. A config that cannot load is exactly the kind of
 * fault a command then reports on — but with no block to read there is
 * nowhere to send it, so the command simply runs. The engine SHA is unknown
 * here: these commands run on the host, before or beside any checkout.
 */
export async function createCrashReporterForConfig(
  configPath: string,
  deps: { env?: NodeJS.ProcessEnv; debug?: (line: string) => void } = {},
): Promise<CrashReporter> {
  const env = deps.env ?? process.env;
  try {
    const user = (await loadUserConfig(configPath)) as Record<string, unknown>;
    let reporting: ReportingField | undefined;
    try {
      reporting = readReportingField(user);
    } catch (error) {
      deps.debug?.(
        `crash reporter: ${error instanceof Error ? error.message : String(error)} — reporting is off for this command.`,
      );
      return NO_CRASH_REPORTER;
    }
    if (reporting === undefined) return NO_CRASH_REPORTER;
    const source = readEngineSource(user);
    return createCrashReporter({
      reporting,
      context: {
        bootstrapVersion: null,
        engineRef: source.source === "github" ? source.ref : "local",
        engineSha: null,
        deploymentArm: user["workspace"] !== undefined ? "workspace" : "solo",
        credentialArm: resolveCredentialArm(env as Record<string, string | undefined>),
      },
      ...(deps.debug !== undefined ? { debug: deps.debug } : {}),
      dataBase: resolveDataBase(env),
    });
  } catch {
    return NO_CRASH_REPORTER;
  }
}
