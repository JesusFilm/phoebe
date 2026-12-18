import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { InitScaffoldOutcome, VerbIo } from "phoebe-agent/contracts";
import { TENANT_CONFIG_FILE, TENANT_ENV_FILE } from "../../../bootstrap/tenants.ts";
import {
  editConfigGetField,
  editConfigInsertFieldSource,
  editConfigRemoveField,
  editConfigSetField,
} from "../../../src/config-handle.ts";
import { runInit, type InitDeps } from "../../../src/init.ts";
import { SETTINGS } from "../../../src/settings-catalogue.ts";
import { compareVersions, readDockerfilePin } from "../../../src/upgrade.ts";
import { NESTED_DEPLOYMENT_DIR } from "./deployment-dir.ts";
import { tenantFilesOf } from "./tenant-files.ts";
import { workspaceBlockOf } from "./workspace-children.ts";

const CARRIED = SETTINGS.filter(
  (setting) => setting.envOnly !== true && setting.kindOnly !== true && !setting.path.includes("."),
).map((setting) => setting.path);

const DEPLOYMENT_FIELDS = ["engine", "reporting"] as const;

const RELATIVE_SPECIFIER = /["'`](\.{1,2}\/[^"'`]*)["'`]/;

const WORKSPACE_SEARCH_DEPTH = 3;

const NESTED_CONFIG = `${NESTED_DEPLOYMENT_DIR}/${TENANT_CONFIG_FILE}`;

/** The root a moved config leaves behind. */
export const POINTER_SOURCE = `// The config this repository runs on is ${NESTED_CONFIG}.
//
// This file is a pointer to it. A workspace that lists this folder as a tenant
// finds the folder by this file, reads \`configDir\`, and runs the tenant on the
// config in that directory: the same file the deployment in ${NESTED_DEPLOYMENT_DIR}/
// runs on. Change settings there. Nothing else written here is read.
// See docs/configuration.md, "One config for a repo deployed two ways".
export default { configDir: "${NESTED_DEPLOYMENT_DIR}" };
`;

/** The disk, as this module reaches it. Real by default; a test hands in its own. */
export type SoloBesideTenantFs = {
  exists: (file: string) => boolean;
  read: (file: string) => string;
  write: (file: string, text: string) => void;
  copy: (from: string, to: string) => void;
};

const REAL_FS: SoloBesideTenantFs = {
  exists: existsSync,
  read: (file) => readFileSync(file, "utf8"),
  write: (file, text) => writeFileSync(file, text),
  copy: copyFileSync,
};

export function initSoloBesideTenant(opts: {
  install: string;
  io: VerbIo;
  cliVersion: string;
  deps?: InitDeps;
  fs?: SoloBesideTenantFs;
}): InitScaffoldOutcome {
  const fs = opts.fs ?? REAL_FS;
  const tenantConfigPath = path.join(opts.install, TENANT_CONFIG_FILE);
  if (!fs.exists(tenantConfigPath)) {
    throw new Error(
      `${opts.install} carries no ${TENANT_CONFIG_FILE}, so there is no tenant here.`,
    );
  }
  const nested = path.join(opts.install, NESTED_DEPLOYMENT_DIR);
  const soloPath = path.join(nested, TENANT_CONFIG_FILE);
  const hadNestedConfig = fs.exists(soloPath);

  opts.io.stdout(`[phoebe] init ${nested}`);
  const outcome = runInit({
    targetDir: nested,
    profile: "solo",
    params: { cliVersion: opts.cliVersion },
    ...(opts.deps === undefined ? {} : { deps: opts.deps }),
  });
  for (const file of outcome.created) opts.io.stdout(`  created  ${file}`);
  for (const file of outcome.updated) opts.io.stdout(`  updated  ${file}`);
  for (const file of outcome.skipped) opts.io.stdout(`  kept     ${file}`);

  const tenantSource = fs.read(tenantConfigPath);
  const governing = tenantFilesOf(opts.install, { exists: fs.exists, read: fs.read }).configPath;
  if (governing !== tenantConfigPath) {
    opts.io.stdout(`  kept     ${TENANT_CONFIG_FILE}: it already points at ${NESTED_CONFIG}`);
  } else {
    const blocker = hadNestedConfig
      ? `${NESTED_CONFIG} was already there`
      : moveBlocker({ tenantSource, install: opts.install, cliVersion: opts.cliVersion, fs });
    const moved: MoveResult =
      blocker === null ? moveConfig(tenantSource, fs.read(soloPath)) : { ok: false };
    if (moved.ok) {
      fs.write(soloPath, moved.content);
      const fault = faultOf(() => fs.write(tenantConfigPath, POINTER_SOURCE));
      opts.io.stdout(
        `  ${fault === null ? "moved " : "copied"}   ${TENANT_CONFIG_FILE} into ${NESTED_CONFIG}`,
      );
      if (moved.added.length > 0) {
        opts.io.stdout(`  added    ${moved.added.join(", ")} from the scaffold`);
      }
      if (fault === null) {
        opts.io.stdout(
          `  wrote    ${TENANT_CONFIG_FILE} as a pointer: configDir: "${NESTED_DEPLOYMENT_DIR}"`,
        );
      } else {
        opts.io.stderr(
          `  left     ${TENANT_CONFIG_FILE} where it is: the pointer could not be written (${fault}).`,
        );
        opts.io.stderr(
          `           The folder has two configs now, and the root still governs the tenant. ` +
            `${NESTED_CONFIG} already holds the config; to finish, replace the root with ` +
            `\`export default { configDir: "${NESTED_DEPLOYMENT_DIR}" };\`.`,
        );
      }
    } else {
      const why = blocker ?? `it could not be edited (${moved.reason ?? "unknown"})`;
      copySettings({ tenantSource, tenantConfigPath, soloPath, outcome, fs, io: opts.io });
      const say = hadNestedConfig ? opts.io.stdout : opts.io.stderr;
      say(`  left     ${TENANT_CONFIG_FILE} where it is: ${why}.`);
      say(
        `           The folder has two configs now. To keep one, move what the root says ` +
          `into ${NESTED_CONFIG} and leave \`export default { configDir: "${NESTED_DEPLOYMENT_DIR}" };\` at the root.`,
      );
    }
  }

  const rootEnv = path.join(opts.install, TENANT_ENV_FILE);
  const nestedEnv = path.join(nested, TENANT_ENV_FILE);
  if (fs.exists(rootEnv) && !fs.exists(nestedEnv)) {
    fs.copy(rootEnv, nestedEnv);
    opts.io.stdout(`  copied   ${TENANT_ENV_FILE} into ${NESTED_DEPLOYMENT_DIR}/`);
  }

  return outcome;
}

function faultOf(step: () => void): string | null {
  try {
    step();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function moveBlocker(opts: {
  tenantSource: string;
  install: string;
  cliVersion: string;
  fs: SoloBesideTenantFs;
}): string | null {
  const configDir = editConfigGetField(opts.tenantSource, "configDir");
  if (configDir.ok && configDir.found && configDir.literal !== NESTED_DEPLOYMENT_DIR) {
    return `it names \`configDir: ${configDir.raw}\`, and the deployment is scaffolded into ${NESTED_DEPLOYMENT_DIR}/`;
  }
  const relative = RELATIVE_SPECIFIER.exec(opts.tenantSource);
  if (relative !== null) {
    return `it names a file relative to itself (\`${relative[1]}\`), and one directory down those words name a different file`;
  }
  const workspace = olderWorkspaceAbove(opts.install, opts.cliVersion, opts.fs);
  if (workspace !== null) {
    return (
      `the workspace in ${workspace.dir} runs phoebe-agent ${workspace.version}, older than this ` +
      `companion (${opts.cliVersion}), and may hold a tenant whose root is a pointer. Update it first`
    );
  }
  return null;
}

type MoveResult = { ok: true; content: string; added: string[] } | { ok: false; reason?: string };

function moveConfig(tenantSource: string, scaffoldSource: string): MoveResult {
  const removed = editConfigRemoveField(tenantSource, "configDir");
  if (!removed.ok) return removed;
  let content = removed.content;
  const added: string[] = [];
  for (const key of DEPLOYMENT_FIELDS) {
    const scaffolded = editConfigGetField(scaffoldSource, key);
    if (!scaffolded.ok || !scaffolded.found) continue;
    const inserted = editConfigInsertFieldSource(content, key, scaffolded.raw);
    if (!inserted.ok) return inserted;
    if (inserted.inserted === true) added.push(key);
    content = inserted.content;
  }
  return { ok: true, content, added };
}

function copySettings(opts: {
  tenantSource: string;
  tenantConfigPath: string;
  soloPath: string;
  outcome: InitScaffoldOutcome;
  fs: SoloBesideTenantFs;
  io: VerbIo;
}): void {
  const { fs, io, tenantSource } = opts;
  const scaffolded = opts.outcome.created.some((file) => file.endsWith(TENANT_CONFIG_FILE));
  let soloSource = fs.read(opts.soloPath);
  const carried: string[] = [];
  for (const key of CARRIED) {
    const from = editConfigGetField(tenantSource, key);
    if (!from.ok || !from.found || from.literal === undefined || from.literal === null) continue;
    const at = editConfigGetField(soloSource, key);
    if (at.ok && at.found && !scaffolded) continue;
    const set = editConfigSetField(soloSource, key, from.literal);
    if (!set.ok) {
      io.stderr(`  left     ${key}: ${set.reason}`);
      continue;
    }
    soloSource = set.content;
    carried.push(key);
  }
  if (carried.length > 0) {
    fs.write(opts.soloPath, soloSource);
    io.stdout(`  carried  ${carried.join(", ")} into ${NESTED_CONFIG}`);
  }

  const configDir = editConfigGetField(tenantSource, "configDir");
  if (configDir.ok && !configDir.found) {
    const set = editConfigSetField(tenantSource, "configDir", NESTED_DEPLOYMENT_DIR);
    if (set.ok) {
      fs.write(opts.tenantConfigPath, set.content);
      io.stdout(`  set      configDir: "${NESTED_DEPLOYMENT_DIR}" in ${TENANT_CONFIG_FILE}`);
    } else {
      io.stderr(`  left     configDir: ${set.reason}`);
    }
  } else if (configDir.ok && configDir.found) {
    io.stdout(`  kept     configDir as ${TENANT_CONFIG_FILE} already sets it`);
  }
}

function olderWorkspaceAbove(
  install: string,
  cliVersion: string,
  fs: SoloBesideTenantFs,
): { dir: string; version: string } | null {
  const mine = versionOf(cliVersion);
  if (mine === null) return null;
  let dir = install;
  for (let level = 0; level < WORKSPACE_SEARCH_DEPTH; level++) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
    try {
      const config = path.join(dir, TENANT_CONFIG_FILE);
      if (!fs.exists(config) || workspaceBlockOf(fs.read(config)) === null) continue;
      const dockerfile = path.join(dir, "container", "Dockerfile");
      if (!fs.exists(dockerfile)) return null;
      const pin = readDockerfilePin(fs.read(dockerfile));
      if (pin.kind !== "pinned") return null;
      const theirs = versionOf(pin.version);
      return theirs !== null && compareVersions(theirs, mine) < 0
        ? { dir, version: pin.version }
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function versionOf(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}
