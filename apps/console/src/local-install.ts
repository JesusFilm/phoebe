import { MAX_RUN_LINES } from "phoebe-agent/contracts";
import { spendCrossingText, spendReleaseText } from "phoebe-agent/contracts/spend";
import type {
  CompanionEnvironment,
  ConfigEditValue,
  DeploymentReport,
  FleetCell,
  LocalInstall,
  LocalReportEvent,
  OutcomeOf,
  RunExit,
  RunLine,
  StoredReport,
  TenantEnvFacts,
  TenantFacts,
  VerbOutcome,
  VerbRun,
  VerbRunRequest,
} from "phoebe-agent/contracts";
import { age } from "./facts.ts";
import { harnessPin, providerOf } from "./harness.ts";
import { childrenOf, currentChecks, readReport, tenantsOf } from "./report.ts";
import type { ConfigReading, ConnectionCard, DeploymentTab } from "./tabs.ts";

/**
 * A JSON literal, or a refusal naming what a config leaf may be.
 *
 * Typed as JSON rather than guessed at, because `300000` and `"300000"` are
 * different values and a form that decided for the operator would be the one
 * place a number quietly became a string. A list of strings is a literal here
 * too (#655) — a setting can be one — so this box reaches the same values
 * `phoebe config set` does. An object is still refused: that is a block rather
 * than a leaf, and the splice under it replaces one value.
 */
export function readLiteral(raw: string): ConfigEditValue {
  const text = raw.trim();
  if (text.length === 0) throw new Error("A value is a JSON literal; this box is empty.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${text} is not a JSON literal. A string needs its quotes: "main", not main.`);
  }
  if (parsed === null) return null;
  if (typeof parsed === "string" || typeof parsed === "number" || typeof parsed === "boolean") {
    return parsed;
  }
  if (Array.isArray(parsed)) {
    if (parsed.every((entry) => typeof entry === "string")) return parsed as string[];
    throw new Error("A list holds strings only, each in its own quotes.");
  }
  throw new Error(
    "Only one leaf moves at a time, so the value has to be a scalar, a list of strings, or null.",
  );
}

/**
 * The `config set` run one form submission is (#527 §11).
 *
 * The fingerprint is not an input and never was: it is whatever config this arm
 * read, carried with the edit so the writer can refuse `stale` when the file has
 * moved since. That is the whole of the concurrency story, and it is the same on
 * both arms — which is why it is built here, beside the reading, rather than
 * inside a component.
 */
export function configSetRequest(opts: {
  install: LocalInstall;
  config: ConfigReading;
  path: string;
  literal: string;
  tenant?: string;
}): VerbRunRequest {
  if (opts.config.kind === "absent") {
    throw new Error(`There is no ${opts.config.path} to change.`);
  }
  const path = opts.path.trim();
  if (path.length === 0) throw new Error("Name the field to change, as a dotted path.");
  return {
    install: opts.install.dir,
    verb: "config set",
    path,
    value: readLiteral(opts.literal),
    fingerprint: opts.config.fingerprint,
    ...(opts.tenant === undefined ? {} : { tenant: opts.tenant }),
  };
}

/**
 * The `secret set` run one form submission is (#527 §7).
 *
 * The value rides in the request and nowhere else — no envelope, no relay, and
 * no copy kept anywhere this function can see. An empty tenant box is omitted
 * rather than sent blank, because the install decides for itself when nobody
 * names one.
 */
export function secretSetRequest(opts: {
  install: LocalInstall;
  key: string;
  value: string;
  tenant?: string;
}): VerbRunRequest {
  const key = opts.key.trim();
  if (key.length === 0) throw new Error("Name the key to set.");
  if (opts.value.length === 0) {
    throw new Error("A blank is not a secret. Clear it in a terminal to hand the key back.");
  }
  const tenant = (opts.tenant ?? "").trim();
  return {
    install: opts.install.dir,
    verb: "secret set",
    key,
    value: opts.value,
    ...(tenant.length === 0 ? {} : { tenant }),
  };
}

/** How the rail reads one install: a mark, and the sentence beside it. */
export function installReading(install: LocalInstall): { tone: string; text: string } {
  const text =
    install.state === "running"
      ? "running"
      : install.state === "stopped"
        ? "stopped"
        : "not initialised";
  return {
    tone: install.state,
    text: install.detail === undefined ? text : `${text} · ${install.detail}`,
  };
}

/** A line, applied to the run it belongs to. Events for other runs are ignored. */
export function applyRunLine(run: VerbRun | null, line: RunLine): VerbRun | null {
  if (run === null || run.runId !== line.runId) return run;
  const lines = [...run.lines, line];
  return { ...run, lines: lines.length > MAX_RUN_LINES ? lines.slice(-MAX_RUN_LINES) : lines };
}

/** An exit, applied to the run it ends. */
export function applyRunExit(run: VerbRun | null, exit: RunExit): VerbRun | null {
  if (run === null || run.runId !== exit.runId) return run;
  return { ...run, exit };
}

/**
 * What a finished verb decided, in one line.
 *
 * Read off the typed outcome rather than scraped from the output, which is the
 * whole point of a run carrying one (#527 §4). A verb that printed nothing —
 * `doctor`, `migrate` — still has something to say here.
 *
 * One reader per verb, so each stays a total function over its own union and
 * the type-checker is the thing that notices when an outcome gains an arm.
 */
export function outcomeReading(outcome: VerbOutcome): string {
  switch (outcome.verb) {
    case "init":
      return initReading(outcome.outcome);
    case "start":
      return startReading(outcome.outcome);
    case "stop":
      return stopReading(outcome.outcome);
    case "upgrade":
      return upgradeReading(outcome.outcome);
    case "migrate":
      return migrateReading(outcome.outcome);
    case "doctor":
      return doctorReading(outcome.outcome);
    case "config set":
      return receiptReading(outcome.outcome);
    case "secret set":
      return secretSetReading(outcome.outcome);
    case "pair":
      return `code minted (${outcome.outcome.scopes.join("+")}), spendable until ${outcome.outcome.expiresAt}`;
    case "sessions":
      return outcome.outcome.revoked > 0
        ? `${outcome.outcome.revoked} session${outcome.outcome.revoked === 1 ? "" : "s"} revoked, ${outcome.outcome.sessions.length} left`
        : `${outcome.outcome.sessions.length} session${outcome.outcome.sessions.length === 1 ? "" : "s"}`;
  }
}

function initReading({ created, updated, skipped }: OutcomeOf<"init">): string {
  return [
    `${created.length} file${created.length === 1 ? "" : "s"} created`,
    `${updated.length} updated`,
    `${skipped.length} left alone`,
  ].join(", ");
}

function startReading(outcome: OutcomeOf<"start">): string {
  switch (outcome.kind) {
    case "started":
      return ["started", ...tenantsReading(outcome)].join(". ");
    case "already-running":
      return ["already running", ...tenantsReading(outcome)].join(". ");
    case "exited-immediately":
      return `the container exited immediately (code ${outcome.exitCode ?? "unknown"})`;
  }
}

function tenantsReading(outcome: Exclude<OutcomeOf<"start">, { kind: "exited-immediately" }>) {
  const { failedImages = [], failedContainers = [], needsRestart } = outcome;
  return [
    ...failedImages.map(({ tenant, reason }) => `${tenant} has no up-to-date image: ${reason}`),
    ...failedContainers.map(
      ({ tenant, reason }) => `The container of ${tenant} is not in order: ${reason}`,
    ),
    ...(needsRestart === true
      ? ["Stop and start this install once more, so that tenants can have containers of their own."]
      : []),
  ];
}

function stopReading(outcome: OutcomeOf<"stop">): string {
  switch (outcome.kind) {
    case "stopped":
      return "stopped";
    case "stopped-now":
      return "stopped, the in-flight unit abandoned";
    case "already-stopped":
      return "already stopped";
    case "no-container":
      return "there was no container to stop";
    case "killed-mid-run":
      return "killed after the drain grace — a unit was still running";
    case "abandoned-now":
      return "abandoned after the short grace";
  }
}

function upgradeReading(outcome: OutcomeOf<"upgrade">): string {
  if (outcome.kind === "checked") {
    return outcome.ok ? "both halves are current" : "a half is behind its latest";
  }
  return outcome.ok ? `upgraded ${outcome.target}` : "the upgrade was refused";
}

function migrateReading({ rootReport, tenantEntries }: OutcomeOf<"migrate">): string {
  const applied = rootReport.results.filter((result) => result.state === "applied").length;
  const children = tenantEntries.filter((entry) => entry.verdict === "migrated").length;
  if (applied === 0 && children === 0) return "nothing to migrate";
  const childClause = children > 0 ? `, ${children} child(ren) migrated` : "";
  return `${applied} migration(s) applied${childClause}`;
}

/**
 * The receipt, in one line — the same words on both arms (#527 §11, §16).
 *
 * A refusal reads as its reason and its `why`, because those are the two halves
 * an operator acts on: which kind of no it was, and what about this config made
 * it one. The instruction is longer than a line and is rendered beside the
 * receipt rather than inside it.
 */
export function receiptReading(receipt: OutcomeOf<"config set">): string {
  return receipt.state === "written"
    ? `wrote ${receipt.path} = ${JSON.stringify(receipt.value)}`
    : `refused (${receipt.reason}): ${receipt.why}`;
}

/**
 * Which writer took the secret (#527 §8). The one thing this outcome is for:
 * a value in the `.env` and a value in the tenant store are in different
 * places with different reach, and an operator who meant one and got the other
 * has a secret somewhere they did not choose.
 */
export function secretSetReading(outcome: OutcomeOf<"secret set">): string {
  const where =
    outcome.writer === "container"
      ? `through the container, into ${outcome.target}`
      : `into ${outcome.target} on this machine`;
  const tenant = outcome.tenant === null ? "" : ` for ${outcome.tenant}`;
  return `set ${outcome.key}${tenant} ${where}`;
}

/**
 * Which writer a secret is about to reach, said before it is pasted (#527 §8).
 *
 * The same rule the companion applies, in the operator's words rather than in
 * its own: a running container has a tenant store to put the value in, and
 * anything else has the deployment `.env` on this machine.
 */
export function secretWriterReading(install: LocalInstall): string {
  return install.state === "running"
    ? "This container is up, so the value goes through it into the tenant secret store on the data volume. The running engine picks it up on its next relaunch."
    : "Nothing is running, so the value goes into this install's deployment `.env` on this machine — the file you would have opened in an editor. It reaches the engine the next time this install starts.";
}

function doctorReading({ checks }: OutcomeOf<"doctor">): string {
  const failed = checks.filter((check) => check.state === "fail").length;
  const warned = checks.filter((check) => check.state === "warn").length;
  if (failed > 0) return `${failed} check(s) failed, ${warned} warned`;
  return warned > 0 ? `${warned} check(s) warned` : "every check passed";
}

/**
 * What the install tab says about Docker (#522 §2, #527 §15).
 *
 * Four readings rather than a boolean, because they are four different things to
 * do: wait, install Docker, start Docker, get on with it. The companion checks
 * and never installs, so the missing arm is a sentence and a link.
 */
export type DockerReading =
  | { kind: "probing" }
  | { kind: "missing" }
  | { kind: "daemon-down" }
  | { kind: "ready"; text: string };

export function dockerReading(environment: CompanionEnvironment | null): DockerReading {
  if (environment === null) return { kind: "probing" };
  if (!environment.docker.present) return { kind: "missing" };
  if (!environment.docker.daemonRunning) return { kind: "daemon-down" };
  const compose =
    environment.docker.composeVersion === null
      ? ""
      : ` · Compose ${environment.docker.composeVersion}`;
  return {
    kind: "ready",
    text: `Docker is running${compose} · companion ${environment.companionVersion} on ${environment.platform}`,
  };
}

/**
 * The two versions the install tab states, side by side (#525 §6).
 *
 * **Nothing refuses on a difference.** The companion drives this install; it
 * does not have to agree with it, and a window that locked its buttons because
 * a pin was a patch behind would be a window that stopped an operator from
 * running the very verb that fixes it. So this is a reading, and `Check for
 * upgrades` sits a few lines above it.
 */
export type VersionReading = {
  /** `container x.y.z · companion a.b.c`, with whichever halves are known. */
  text: string;
  /** Something to say beyond the two numbers, or null when there is not. */
  note: string | null;
};

export function versionReading(
  install: LocalInstall,
  environment: CompanionEnvironment | null,
): VersionReading {
  const companion = environment === null ? null : environment.companionVersion;
  const halves = [
    install.containerVersion === null ? "container —" : `container ${install.containerVersion}`,
    companion === null ? "companion —" : `companion ${companion}`,
  ];
  return { text: halves.join(" · "), note: versionNote(install, companion) };
}

function versionNote(install: LocalInstall, companion: string | null): string | null {
  if (install.state === "not-initialised") {
    return "This folder has no container yet, so there is no version in it to report.";
  }
  if (install.containerVersion === null) {
    return (
      "This install's Dockerfile pins no phoebe-agent version, so its build takes whatever " +
      "npm published last."
    );
  }
  if (companion === null || companion === install.containerVersion) return null;
  return (
    `This install runs phoebe-agent ${install.containerVersion} and the companion is ${companion}. ` +
    "Nothing here refuses on that. The launcher under Phoebe, below, moves the install."
  );
}

/** Which verbs an install in this state can be asked for. */
export function offeredVerbs(install: LocalInstall): {
  init: boolean;
  solo: boolean;
  start: boolean;
  stop: boolean;
  upgrade: boolean;
  doctor: boolean;
} {
  const initialised = install.state !== "not-initialised";
  return {
    init: !initialised && install.tenantOnly !== true,
    solo: !initialised && install.tenantOnly === true,
    start: initialised && install.state !== "running",
    stop: initialised && install.state === "running",
    upgrade: initialised,
    doctor: initialised && install.state === "running",
  };
}

/**
 * The shortcuts a rail entry offers, in the order they are drawn.
 *
 * Four words over three verbs. `pause` is `stop` as it drains: the unit in
 * flight finishes and no new one starts, which is what pausing an agent means
 * when its state lives on volumes and a start resumes it. `stop` is
 * `stop --now`, abandoning the unit. `restart` is a drain and then a start.
 * The engine has no verb of its own for any of the three, and the rail does not
 * pretend it does: each is the run the install tab would start.
 */
export type InstallAction = "start" | "pause" | "stop" | "restart";

export function installActions(install: LocalInstall): InstallAction[] {
  const offered = offeredVerbs(install);
  if (offered.start) return ["start"];
  if (offered.stop) return ["pause", "stop", "restart"];
  return [];
}

/** One child row under a workspace's rail entry. */
export type RailChild = {
  dir: string;
  /** The config's `repoSlug`, which is also the tag on its lines in the console. */
  slug: string | null;
  /** The slug when the config has one, else the folder's name. */
  label: string;
  /** The state word beside it, and the mark's tone. */
  tone: "running" | "stopped" | "attention" | "idle";
  text: string;
  /** A unit is in flight on one of its pipelines right now. */
  active: boolean;
  /**
   * Whether it does any work: false when every pipeline it declares is switched
   * off. Null when there is nothing to say it by: a stopped workspace, or a
   * folder the fleet does not know.
   */
  enabled: boolean | null;
  /** What is wrong, worst first, one line each. What the row's badges count. */
  problems: RailProblem[];
};

/** One thing wrong with a tenant, as the rail's hover says it. */
export type RailProblem = {
  /** An error stops work; a warning is something to look at. */
  level: "error" | "warning";
  text: string;
};

/** What the row and the tenant's page both say when the container is locked out of a `.env`. */
export const ENV_UNREADABLE = "the container cannot read its .env";

/**
 * What the host said about a tenant's `.env`, or null where it said nothing:
 * before the first read, on a filesystem with no permissions to ask about, and
 * from a companion that does not look.
 */
export function tenantEnv(event: LocalReportEvent | null, dir: string): TenantEnvFacts | null {
  return event?.directory.tenants?.find((tenant) => tenant.dir === dir)?.env ?? null;
}

/** How many of each, for the two badges. */
export function problemCounts(problems: readonly RailProblem[]): {
  errors: number;
  warnings: number;
} {
  const errors = problems.filter((problem) => problem.level === "error").length;
  return { errors, warnings: problems.length - errors };
}

/** The cells whose engine child the supervisor has given up restarting quickly. */
export function crashLoopingCells(report: DeploymentReport): Set<string> {
  return new Set(
    [...childrenOf(report).values()].filter((child) => child.crashLooping).map((child) => child.id),
  );
}

/**
 * What is wrong with one pipeline, errors and warnings apart so a caller can
 * place them among a tenant's others. Each names its pipeline, because the list
 * it lands in is a tenant's.
 *
 * A spend ceiling holding the pipeline is an error, since no unit starts; a
 * warning limit reached is a warning, and work goes on (#991). Both are the
 * report's verdict, read off `cell.spend`.
 *
 * The pipeline's last error is a warning that says how long ago it happened
 * against `now`, when the snapshot recorded the time (#1053). The engine clears
 * it once a later unit completes, so a warning here is one nothing has fixed.
 */
export function cellProblems(
  cell: FleetCell,
  crashLooping: ReadonlySet<string>,
  now: Date = new Date(),
): { errors: RailProblem[]; warnings: RailProblem[] } {
  const errors: RailProblem[] = [];
  if (cell.wedged.wedged) errors.push({ level: "error", text: `${cell.pipeline}: wedged` });
  if (crashLooping.has(cell.id)) {
    errors.push({ level: "error", text: `${cell.pipeline}: crash-looping` });
  }
  const hold = cell.spend?.hold ?? null;
  if (hold !== null) {
    errors.push({
      level: "error",
      text:
        `${cell.pipeline}: held by a spend ceiling (${spendCrossingText(hold)}) until about ` +
        spendReleaseText(hold.releaseAt),
    });
  }
  const warnings: RailProblem[] = [];
  const lastError = cell.snapshot?.lastError ?? null;
  if (lastError !== null) {
    const at = cell.snapshot?.lastErrorAt ?? null;
    const when = at === null ? "" : ` (${age(at, now)} ago)`;
    warnings.push({ level: "warning", text: `${cell.pipeline}: ${lastError}${when}` });
  }
  for (const crossing of cell.spend?.warnings ?? []) {
    warnings.push({
      level: "warning",
      text: `${cell.pipeline}: past a spend warning limit (${spendCrossingText(crossing)})`,
    });
  }
  return { errors, warnings };
}

/**
 * Everything wrong with one tenant of a running deployment, worst first: what
 * the fleet, the supervisor and the last doctor run say, with what the host
 * found (`host`) placed at the head of each level, since a file the container
 * cannot read is the cause under whatever the tenant reports next.
 */
export function fleetTenantProblems(
  report: DeploymentReport,
  tenant: TenantFacts,
  host: { errors: readonly RailProblem[]; warnings: readonly RailProblem[] } = {
    errors: [],
    warnings: [],
  },
): RailProblem[] {
  const crashLooping = crashLoopingCells(report);
  const cells = report.fleet.cells
    .filter((cell) => cell.tenant.id === tenant.id)
    .map((cell) => cellProblems(cell, crashLooping));
  const doctor = (report.doctor?.report?.tenants ?? []).find(
    (row) => (row.slug !== null && row.slug === tenant.slug) || row.path === tenant.path,
  );
  const checks = doctor === undefined ? [] : currentChecks(report, doctor);

  const problems: RailProblem[] = [...host.errors];
  if (tenant.held) {
    problems.push({ level: "error", text: `held: ${tenant.reason ?? "no reason given"}` });
  }
  if (!tenant.configValid && !tenant.held) {
    problems.push({ level: "error", text: "its config does not load" });
  }
  if (tenant.container) {
    const { problem, fix } = tenant.container;
    problems.push({ level: "error", text: `its container is unavailable: ${problem} ${fix}` });
  }
  for (const cell of cells) problems.push(...cell.errors);
  for (const check of checks) {
    if (check.state === "fail") {
      problems.push({ level: "error", text: `doctor ${check.id}: ${check.detail}` });
    }
  }
  problems.push(...host.warnings);
  if (!tenant.envPresent) problems.push({ level: "warning", text: "no .env beside its config" });
  for (const cell of cells) problems.push(...cell.warnings);
  for (const check of checks) {
    if (check.state === "warn") {
      problems.push({ level: "warning", text: `doctor ${check.id}: ${check.detail}` });
    }
  }
  return problems;
}

/**
 * The children a workspace install lists, read against its latest report. With
 * the container running, the report's fleet says what each tenant is doing:
 * held, wedged, working, waiting, or idle; whether any of its pipelines is
 * switched on; and what is wrong with it, from the fleet, the supervisor and
 * the last doctor run. Stopped, the folder is all there is, so the child is
 * listed and says nothing more. A child on disk the report does not know is
 * "not in the fleet" — a folder the bootstrapper has not picked up yet, or one
 * it skipped.
 *
 * Nothing here is a second opinion. Every word and every problem is a verdict
 * the deployment already reached and wrote down (#501); this only gathers the
 * ones that are about one tenant onto its row.
 */
export function workspaceChildren(
  install: LocalInstall,
  event: LocalReportEvent | null,
): RailChild[] {
  const children = install.workspace?.children ?? [];
  const reading = readReport(renderableReport(install, event));
  const report = reading.kind === "read" ? reading.report : null;
  const crashLooping = report === null ? new Set<string>() : crashLoopingCells(report);

  return children.map((child): RailChild => {
    const base = { dir: child.dir, slug: child.slug, label: child.slug ?? child.name };
    const lockedOut: RailProblem[] =
      tenantEnv(event, child.dir)?.access === "unreadable"
        ? [{ level: "error", text: ENV_UNREADABLE }]
        : [];
    const provider = providerOf(
      event?.directory.tenants?.find((tenant) => tenant.dir === child.dir)?.configFields,
    );
    const noHarness: RailProblem[] =
      provider !== null && harnessPin(event, provider)?.kind === "absent"
        ? [{ level: "warning", text: `its provider (${provider}) has no CLI in the container` }]
        : [];
    const quiet = { active: false, enabled: null, problems: [...lockedOut, ...noHarness] };
    if (report === null || install.state !== "running") {
      return { ...base, ...quiet, tone: "stopped", text: "" };
    }
    const tenant = fleetTenantOf(report, child);
    if (tenant === undefined) {
      return { ...base, ...quiet, tone: "idle", text: "not in the fleet" };
    }

    return tenantChildRow(
      report,
      tenant,
      base,
      { errors: lockedOut, warnings: noHarness },
      crashLooping,
    );
  });
}

/**
 * One tenant's row, read off the fleet: what it is doing and what is wrong
 * with it. The same row under a local workspace and under a remote one (map
 * #690), since the report is the same report whichever way it was read. The
 * host's own findings come in as `host`: a `.env` the container cannot read
 * is an error the row leads with, a missing CLI a warning it carries.
 */
export function tenantChildRow(
  report: DeploymentReport,
  tenant: TenantFacts,
  base: { dir: string; slug: string | null; label: string },
  host: { errors: readonly RailProblem[]; warnings: readonly RailProblem[] },
  crashLooping: ReadonlySet<string> = crashLoopingCells(report),
): RailChild {
  const cells = report.fleet.cells.filter((cell) => cell.tenant.id === tenant.id);
  const problems = fleetTenantProblems(report, tenant, host);

  const active = cells.some((cell) => cell.state === "working");
  const enabled = cells.length === 0 ? null : cells.some((cell) => !cell.disabled);
  const facts = { ...base, active, enabled, problems };

  if (tenant.held) return { ...facts, tone: "attention", text: "held" };
  if (cells.some((cell) => cell.wedged.wedged)) {
    return { ...facts, tone: "attention", text: "wedged" };
  }
  if (cells.some((cell) => crashLooping.has(cell.id))) {
    return { ...facts, tone: "attention", text: "crash-looping" };
  }
  if (host.errors.length > 0) return { ...facts, tone: "attention", text: ".env unreadable" };
  if (tenant.container) return { ...facts, tone: "attention", text: "container unavailable" };
  if (active) return { ...facts, tone: "running", text: "working" };
  if (cells.some((cell) => cell.state === "waiting for slot")) {
    return { ...facts, tone: "running", text: "waiting for a slot" };
  }
  if (cells.length === 0) return { ...facts, tone: "idle", text: "no pipelines" };
  if (enabled === false) return { ...facts, tone: "stopped", text: "disabled" };
  return { ...facts, tone: "idle", text: "idle" };
}

/** The fleet's tenant behind a workspace's child folder, or undefined when it has none. */
export function fleetTenantOf(
  report: DeploymentReport,
  child: { slug: string | null; name: string },
): TenantFacts | undefined {
  return report.fleet.tenants.find(
    (candidate) =>
      (child.slug !== null && candidate.slug === child.slug) || sameFolder(candidate.path, child),
  );
}

/**
 * Whether the tenant `slug` runs its units in a container of its own: its config
 * sets `container`, or its engine reports on one. A solo install has one tenant,
 * so there the slug is not compared.
 */
export function hasOwnContainer(
  install: LocalInstall,
  event: LocalReportEvent | null,
  slug: string | null,
): boolean {
  if (event === null) return false;
  const reading = readReport(event.report);
  const reported = reading.kind === "read" ? tenantsOf(reading.report) : [];
  if (install.workspace === undefined) {
    return (
      event.directory.ownContainer === true ||
      reported.some(({ container }) => container !== undefined)
    );
  }
  const configured = event.directory.tenants ?? [];
  return (
    slug !== null &&
    (configured.some((tenant) => tenant.slug === slug && tenant.ownContainer === true) ||
      reported.some((tenant) => tenant.slug === slug && tenant.container !== undefined))
  );
}

function sameFolder(fleetPath: string, child: { name: string }): boolean {
  const trimmed = fleetPath.replace(/[\\/]+$/, "");
  return trimmed.endsWith(`/${child.name}`) || trimmed.endsWith(`\\${child.name}`);
}

/** A workspace, summed over its children, for the line under its name. */
export type WorkspaceSummary = {
  /** `3 tenants · 1 working · 1 disabled`, with only the clauses that are true. */
  text: string;
  errors: number;
  warnings: number;
};

/**
 * What a workspace's entry says about its fleet without being opened: how many
 * tenants, how many are working, how many are switched off, and how many
 * errors and warnings there are across them. Null for a solo install, and for a
 * workspace with nothing to count.
 */
export function workspaceSummary(children: readonly RailChild[]): WorkspaceSummary | null {
  if (children.length === 0) return null;
  const clauses = [`${children.length} ${children.length === 1 ? "tenant" : "tenants"}`];
  const working = children.filter((child) => child.active).length;
  const disabled = children.filter((child) => child.enabled === false).length;
  if (working > 0) clauses.push(`${working} working`);
  if (disabled > 0) clauses.push(`${disabled} disabled`);
  const { errors, warnings } = problemCounts(children.flatMap((child) => child.problems));
  return { text: clauses.join(" · "), errors, warnings };
}

/**
 * What the overview's connection card says about a local install.
 *
 * The card says how the facts on the page got here. Everything below it renders
 * the report and never asks where it came from.
 */
export function localConnection(install: LocalInstall): ConnectionCard {
  const state =
    install.state === "running"
      ? "its container is up"
      : install.state === "stopped"
        ? "its container is not up"
        : "it has no Phoebe install in it yet";
  return {
    arm: "Local install",
    detail: install.dir,
    note: `Read over the desktop bridge: the companion asks this machine's Docker directly, so ${state}. Nothing listens on a port.`,
  };
}

/**
 * The report this page may render, which is not the same as the last one it was
 * handed.
 *
 * A stopped install shows config and the stopped fact, never a report with an
 * age on it (#526). The loop keeps reading and the window keeps the last event
 * it received, so without this rule a container stopped ten minutes ago would
 * still be drawing pipelines that are not running.
 */
export function renderableReport(
  install: LocalInstall,
  event: LocalReportEvent | null,
): StoredReport | null {
  if (event === null || event.install !== install.dir) return null;
  return install.state === "running" ? event.report : null;
}

/**
 * Which tab an install opens on.
 *
 * A not-initialised folder lands on install, because that is where the button
 * that initialises it is and the rest of the page is empty (#526). A stopped one
 * lands on config, the only tab it can fill. A running one lands on overview.
 */
export function landingTab(install: LocalInstall): DeploymentTab | "install" {
  if (install.state === "not-initialised") return "install";
  return install.state === "running" ? "overview" : "config";
}

/** One workspace child's config, read for the config tab. */
export type TenantConfigReading = {
  dir: string;
  /** The slug when the config states one, else the folder's name. */
  label: string;
  config: ConfigReading;
};

/**
 * The configs under a workspace root, one per child, in the rail's order. Empty
 * on a solo install, before the first read, and from a companion that does
 * not read them.
 */
export function tenantConfigs(event: LocalReportEvent | null): TenantConfigReading[] {
  return (event?.directory.tenants ?? []).map((tenant) => ({
    dir: tenant.dir,
    label: tenant.slug ?? tenant.name,
    config:
      tenant.configText === null || tenant.configFingerprint === null
        ? { kind: "absent", path: tenant.configPath }
        : {
            kind: "file",
            path: tenant.configPath,
            text: tenant.configText,
            fingerprint: tenant.configFingerprint,
            ...(tenant.configFields === undefined ? {} : { fields: tenant.configFields }),
          },
  }));
}

export function localConfig(event: LocalReportEvent | null): ConfigReading | null {
  if (event === null) return null;
  const { configPath, configText, configFingerprint, configFields } = event.directory;
  if (configText === null || configFingerprint === null)
    return { kind: "absent", path: configPath };
  return {
    kind: "file",
    path: configPath,
    text: configText,
    fingerprint: configFingerprint,
    ...(configFields === undefined ? {} : { fields: configFields }),
  };
}
