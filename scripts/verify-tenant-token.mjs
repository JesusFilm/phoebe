#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { readConfigDir } from "../bootstrap/config-dir.ts";
import { parseDotenv } from "../bootstrap/engine-child-env.ts";
import {
  discoverTenants,
  governingConfigFor,
  TENANT_CONFIG_FILE,
  tenantForDir,
} from "../bootstrap/tenants.ts";
import { loadUserConfig } from "../src/load-config.ts";
import { enumerateWorkspaceTenants } from "../src/tenant-commands.ts";
import {
  classifyProbe,
  classifyTokenKind,
  describeExpiry,
  diagnose,
  mintAppJwt,
  parseArgs,
  parseInstallationGrants,
  parseScopes,
  PERMISSION_PROBES,
  probeGrant,
  redact,
  renderReport,
  reportToJson,
  scopeCoverage,
  sweepExitCode,
} from "./token-probe-lib.mjs";

const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(
    readFileSync(new URL(import.meta.url))
      .toString()
      .split("\n")
      .filter((l) => l.startsWith("//"))
      .map((l) => l.slice(3))
      .join("\n"),
  );
  process.exit(0);
}

let opts;
try {
  opts = parseArgs(argv);
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  console.error("Run with --help for usage.");
  process.exit(2);
}

const API = "https://api.github.com";
const PROBE_TIMEOUT_MS = 30_000;
const TOKEN_VAR = "GH_TOKEN";
const APP_ID_VAR = "GH_APP_ID";
const APP_KEY_PATH_VAR = "GH_APP_KEY_PATH";
const cwd = process.cwd();

/**
 * @param {string} deploymentRoot
 * @returns {{ appId: string; keyPath: string | null } | null}
 */
function readDeploymentAppCredentials(deploymentRoot) {
  let fileVars = {};
  const deploymentEnvPath = join(deploymentRoot, ".env");
  if (existsSync(deploymentEnvPath)) {
    try {
      fileVars = parseDotenv(readFileSync(deploymentEnvPath, "utf8"));
    } catch {}
  }
  const appId = fileVars[APP_ID_VAR] ?? process.env[APP_ID_VAR];
  if (!appId || String(appId).trim().length === 0) return null;
  const keyPath = fileVars[APP_KEY_PATH_VAR] ?? process.env[APP_KEY_PATH_VAR] ?? null;
  return { appId: String(appId).trim(), keyPath: keyPath ? String(keyPath).trim() : null };
}

function makeTarget(fields) {
  return {
    display: fields.display,
    slug: null,
    token: undefined,
    source: null,
    error: null,
    arm: "pat",
    appCredentials: null,
    ...fields,
  };
}

/**
 * @param {ReturnType<typeof makeTarget>} target
 * @param {{ appId: string; keyPath: string | null } | null} deploymentAppCredentials
 */
function applyArm(target, deploymentAppCredentials) {
  if (target.error !== null || target.token !== undefined) return target;
  if (deploymentAppCredentials !== null) {
    return { ...target, arm: "app", appCredentials: deploymentAppCredentials };
  }
  return target;
}

function displayPath(dir) {
  const rel = relative(cwd, dir);
  return rel.length > 0 && !rel.startsWith("..") ? rel : dir;
}

function readTenantToken(envPath, { allowAmbient }) {
  const ambient = allowAmbient && process.env[TOKEN_VAR] ? process.env[TOKEN_VAR] : undefined;
  if (envPath !== null && existsSync(envPath)) {
    const value = parseDotenv(readFileSync(envPath, "utf8"))[TOKEN_VAR];
    if (value !== undefined && value.length > 0) {
      return { token: value, source: `.env at ${envPath}` };
    }
    return { token: undefined, source: `no ${TOKEN_VAR} in ${envPath}` };
  }
  if (ambient !== undefined) {
    return { token: ambient, source: `${TOKEN_VAR} in the environment` };
  }
  if (envPath === null) return { token: undefined, source: `no --token and no ${TOKEN_VAR} set` };
  return {
    token: undefined,
    source: allowAmbient
      ? `no .env at ${envPath} and no ${TOKEN_VAR} set`
      : `no .env at ${envPath} (the supervisor scrubs its own env, so this tenant's ` +
        `child would boot with no ${TOKEN_VAR} at all)`,
  };
}

async function targetForDir(dir, { allowAmbient }) {
  const absolute = resolve(dir);
  const display = displayPath(absolute);
  const configPath = join(absolute, TENANT_CONFIG_FILE);
  if (!existsSync(configPath)) {
    return makeTarget({
      display,
      error:
        `no ${TENANT_CONFIG_FILE} at ${absolute} — point at a tenant directory, ` +
        `or pass --slug/--token to verify a token with no files at all`,
    });
  }
  let user;
  try {
    user = await loadUserConfig(configPath);
  } catch (error) {
    return makeTarget({ display, error: error instanceof Error ? error.message : String(error) });
  }
  let configDir;
  let governingPath;
  let governing = user;
  try {
    const root = /** @type {Record<string, unknown>} */ (user);
    configDir = readConfigDir(root);
    governingPath = governingConfigFor(configPath, root);
    if (governingPath !== configPath) governing = await loadUserConfig(governingPath);
  } catch (error) {
    return makeTarget({ display, error: error instanceof Error ? error.message : String(error) });
  }
  const slug = typeof governing.repoSlug === "string" ? governing.repoSlug.trim() : "";
  if (slug.length === 0) {
    return makeTarget({ display, error: `missing or empty repoSlug in ${governingPath}` });
  }
  const tenant = tenantForDir(absolute, slug, configDir, governingPath);
  return makeTarget({ display, slug, ...readTenantToken(tenant.envPath, { allowAmbient }) });
}

async function allTargets() {
  const appCredentials = readDeploymentAppCredentials(cwd);
  const workspace = await enumerateWorkspaceTenants({ configDir: cwd });
  if (workspace !== null) {
    const held = workspace.holds.map((hold) =>
      makeTarget({
        display: displayPath(hold.dir),
        slug: hold.slug,
        error: `held by discovery — ${hold.reason}`,
      }),
    );
    const live = workspace.tenants.map((tenant) =>
      applyArm(
        makeTarget({
          display: displayPath(tenant.dir),
          slug: tenant.slug,
          ...readTenantToken(tenant.envPath, { allowAmbient: false }),
        }),
        appCredentials,
      ),
    );
    return [...live, ...held];
  }

  const discovery = discoverTenants(cwd);
  const allowAmbient = discovery.mode === "solo";
  const targets = [];
  for (const tenant of discovery.tenants) {
    const resolved = applyArm(await targetForDir(tenant.dir, { allowAmbient }), appCredentials);
    targets.push(
      resolved.slug === null && tenant.slug !== null
        ? { ...resolved, slug: tenant.slug }
        : resolved,
    );
  }
  if (targets.length === 0) {
    return [
      makeTarget({ display: displayPath(cwd), error: "no tenants discovered under this root" }),
    ];
  }
  return targets;
}

async function resolveTargets() {
  if (opts.all) return allTargets();

  const appCredentials = readDeploymentAppCredentials(cwd);

  if (opts.slug !== undefined && opts.dirs.length === 0) {
    const explicit =
      opts.token !== undefined
        ? { token: opts.token, source: "--token" }
        : readTenantToken(null, { allowAmbient: true });
    return [
      applyArm(makeTarget({ display: opts.slug, slug: opts.slug, ...explicit }), appCredentials),
    ];
  }
  const dirs = opts.dirs.length > 0 ? opts.dirs : [cwd];
  const resolved = [];
  for (const dir of dirs) {
    const one = await targetForDir(dir, { allowAmbient: true });
    const withToken =
      opts.token !== undefined ? { ...one, token: opts.token, source: "--token" } : one;
    resolved.push(applyArm(withToken, appCredentials));
  }
  return resolved;
}

async function callProbe(probe, slug, token) {
  const init = {
    method: probe.method,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "phoebe-verify-tenant-token",
      authorization: `Bearer ${token}`,
    },
  };
  if (probe.body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(probe.body);
  }
  let res;
  let text;
  try {
    res = await fetch(`${API}${probe.path(slug)}`, init);
    text = await res.text();
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`timed out after ${PROBE_TIMEOUT_MS / 1000}s`);
    }
    throw error;
  }
  let message = "";
  try {
    message = String(JSON.parse(text)?.message ?? "");
  } catch {
    message = "";
  }
  return {
    status: res.status,
    headers: res.headers,
    context: {
      message,
      ssoHeader: res.headers.get("x-github-sso"),
      rateLimitRemaining: res.headers.get("x-ratelimit-remaining"),
    },
  };
}

function unverified(subject, error) {
  return { ...subject, target: subject.display, grants: [], advice: [], error };
}

async function callInstallationApi(jwt, slug) {
  let res;
  let text;
  try {
    res = await fetch(`${API}/repos/${slug}/installation`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "phoebe-verify-tenant-token",
        authorization: `Bearer ${jwt}`,
      },
    });
    text = await res.text();
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`timed out after ${PROBE_TIMEOUT_MS / 1000}s`);
    }
    throw error;
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  return { status: res.status, body };
}

async function verifyApp(subject) {
  const { appCredentials } = subject;

  if (appCredentials === null) {
    return {
      ...subject,
      target: subject.display,
      arm: "app",
      verdict: "unverifiable",
      ok: false,
      grants: [],
      missing: [],
      unknown: [],
      advice: [
        `GH_APP_ID is not set in the deployment env (${cwd}/.env or process.env). ` +
          `Run this script from the deployment host, or set GH_APP_ID and GH_APP_KEY_PATH.`,
      ],
      error: null,
    };
  }

  const { appId, keyPath } = appCredentials;

  if (keyPath === null) {
    return {
      ...subject,
      target: subject.display,
      arm: "app",
      verdict: "unverifiable",
      ok: false,
      grants: [],
      missing: [],
      unknown: [],
      advice: [
        `GH_APP_ID=${appId} is set but GH_APP_KEY_PATH is missing from the deployment env. ` +
          `Set GH_APP_KEY_PATH to the path of the App's RSA private key PEM file.`,
      ],
      error: null,
    };
  }

  let privateKey;
  try {
    privateKey = readFileSync(keyPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ...subject,
      target: subject.display,
      arm: "app",
      verdict: "unverifiable",
      ok: false,
      grants: [],
      missing: [],
      unknown: [],
      advice: [`GH_APP_KEY_PATH=${keyPath} — could not read the private key: ${reason}`],
      error: null,
    };
  }

  let jwt;
  try {
    jwt = mintAppJwt({ appId, privateKey });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return unverified(subject, `could not mint App JWT (app id: ${appId}): ${reason}`);
  }

  let installationStatus;
  let installationBody;
  try {
    ({ status: installationStatus, body: installationBody } = await callInstallationApi(
      jwt,
      subject.slug,
    ));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return unverified(subject, `could not reach ${API}: ${reason}`);
  }

  if (installationStatus === 404) {
    const grants = parseInstallationGrants({});
    const noAccessGrants = grants.map((g) =>
      g.id === "metadata" ? { ...g, state: "missing" } : { ...g, state: "unknown" },
    );
    const verdict = diagnose({ grants: noAccessGrants, metadataStatus: 404 });
    return {
      ...subject,
      target: subject.display,
      arm: "app",
      tokenSource: `GitHub App (app id: ${appId})`,
      tokenKind: { id: "installation", label: "GitHub App installation", note: null },
      scopes: null,
      expiry: null,
      grants: noAccessGrants,
      ...verdict,
      advice: [
        `The App (id: ${appId}) is not installed on ${subject.slug}. ` +
          `Install it at the repository settings or via the organization, ` +
          `then confirm the installation has been approved by an org owner.`,
        ...verdict.advice.slice(1),
      ],
    };
  }

  if (installationStatus !== 200) {
    const message = String(installationBody?.message ?? installationStatus);
    return unverified(
      subject,
      `GET /repos/${subject.slug}/installation → ${installationStatus}: ${message}`,
    );
  }

  const installationId = installationBody?.id ?? null;
  const permissions = installationBody?.permissions ?? {};
  const grants = parseInstallationGrants(permissions);
  const verdict = diagnose({ grants, metadataStatus: 200 });

  return {
    ...subject,
    target: subject.display,
    arm: "app",
    tokenSource: `GitHub App installation ${installationId} (app id: ${appId})`,
    tokenKind: { id: "installation", label: "GitHub App installation", note: null },
    scopes: null,
    expiry: null,
    grants,
    ...verdict,
  };
}

async function verify(subject, nowMs) {
  if (subject.error !== null) return unverified(subject, subject.error);

  if (subject.arm === "app") return verifyApp(subject);

  if (subject.token === undefined) {
    return unverified(
      subject,
      `${subject.source} — Phoebe cannot act on this repo without one. ` +
        `Mint it per docs/phoebe-core-onboarding.md §2.`,
    );
  }

  const [metadataProbe, ...rest] = PERMISSION_PROBES;
  let first;
  try {
    first = await callProbe(metadataProbe, subject.slug, subject.token);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return unverified(subject, `could not reach ${API}: ${redact(message, subject.token)}`);
  }

  const tokenKind = classifyTokenKind(subject.token);
  const scopes = parseScopes(first.headers.get("x-oauth-scopes"));
  const expiry = describeExpiry(first.headers.get("github-authentication-token-expiration"), nowMs);
  const metadataState = classifyProbe(metadataProbe, first.status, first.context);
  const grants = [
    { id: metadataProbe.id, ui: metadataProbe.ui, state: metadataState, status: first.status },
  ];

  for (const probe of rest) {
    if (metadataState !== "granted") {
      grants.push({ id: probe.id, ui: probe.ui, state: "unknown", status: null });
      continue;
    }
    if (scopes !== null) {
      grants.push({
        id: probe.id,
        ui: probe.ui,
        state: scopeCoverage(scopes)[probe.id],
        status: null,
      });
      continue;
    }
    try {
      const answer = await probeGrant(probe, async (call) => {
        const res = await callProbe(call, subject.slug, subject.token);
        return { state: classifyProbe(call, res.status, res.context), status: res.status };
      });
      grants.push({ id: probe.id, ui: probe.ui, ...answer });
    } catch {
      grants.push({ id: probe.id, ui: probe.ui, state: "unknown", status: null });
    }
  }

  const verdict = diagnose({ grants, metadataStatus: first.status, expiry, tokenKind });
  return {
    ...subject,
    target: subject.display,
    tokenKind,
    tokenSource: subject.source,
    scopes,
    expiry,
    grants,
    ...verdict,
  };
}

let targets;
try {
  targets = await resolveTargets();
} catch (error) {
  console.error(
    `[phoebe] ${redact(error instanceof Error ? error.message : String(error), opts.token)}`,
  );
  process.exit(2);
}

const now = Date.now();
const reports = [];
for (const subject of targets) {
  reports.push(await verify(subject, now));
}

if (opts.json) {
  const verifiable = reports.filter((r) => r.verdict !== "unverifiable");
  process.stdout.write(
    `${JSON.stringify({
      ok: verifiable.every((r) => r.error == null && r.ok),
      tenants: reports.map(reportToJson),
    })}\n`,
  );
} else {
  const unverifiable = reports.filter((r) => r.verdict === "unverifiable").length;
  const failing = reports.filter(
    (r) => r.verdict !== "unverifiable" && (r.error != null || !r.ok),
  ).length;
  const verifiable = reports.length - unverifiable;
  console.log(`[phoebe] verify-tenant-token — ${reports.length} tenant(s)\n`);
  console.log(reports.map(renderReport).join("\n\n"));
  const summaryOk =
    failing === 0
      ? `\n${verifiable} of ${verifiable} verifiable tenant(s) hold every permission Phoebe needs to run.`
      : `\n${failing} of ${verifiable} verifiable tenant(s) need attention.` +
        (opts.check ? "" : " Re-run with --check to make that an exit code.");
  const summaryUnverifiable =
    unverifiable > 0
      ? ` ${unverifiable} tenant(s) unverifiable (App key source not reachable — not a failure).`
      : "";
  console.log(summaryOk + summaryUnverifiable);
}

process.exitCode = sweepExitCode(reports, opts.check);
