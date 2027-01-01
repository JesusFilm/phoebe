import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { app } from "electron";
import type { InstallState, VerbIo } from "phoebe-agent/contracts";
import { LOCAL_OPEN_PATHS } from "./config-fields.ts";
import { deploymentDirOf } from "./deployment-dir.ts";
import { runTargetMigrations, type EnvCommandRunner } from "./engine-migrate.ts";
import { latestLauncherVersion, registryNpm } from "./harness.ts";
import { initSoloBesideTenant } from "./solo-beside-tenant.ts";
import { tenantFilesOf } from "./tenant-files.ts";
import { runConfigSet } from "../../../src/config-set.ts";
import { readHostRemote } from "../../../src/deployment-command.ts";
import { formatResolveFailure, resolveDeploymentCompose } from "../../../src/deployment-compose.ts";
import { runDoctor } from "../../../src/doctor.ts";
import { runInit } from "../../../src/init.ts";
import { runMigrate } from "../../../src/migrate.ts";
import { runPair } from "../../../src/pair.ts";
import { runSessions } from "../../../src/sessions.ts";
import { runStop } from "../../../src/stop.ts";
import { defaultNpm, runUpgrade } from "../../../src/upgrade.ts";
import {
  defaultStdinSpawner,
  secretSetOutcome,
  secretTargetOf,
  secretWriterFor,
  setSecretInContainer,
  setSecretInHostEnv,
} from "./secret-write.ts";
import { startInstall } from "./start-install.ts";
import type { Dispatch, Killable } from "./verb-runs.ts";
import { wslLocationOf, wslRunner, wslStdinSpawner } from "./wsl.ts";

const CONFIG_FILE = "phoebe.config.ts";

/**
 * Where the package's shipped `templates/` and `prompts/` are, for `init`, and the
 * `package.json` and `src/` that `start` builds tenants' images from.
 *
 * Main is a bundle, so the walk-up from a module's own directory that works in a
 * checkout has nothing to walk in a packaged app — the sources are gone and the
 * resources sit beside the executable. Packaging is #561's; this is the hook it
 * fills.
 */
export function packageRoot(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "phoebe-agent")
    : path.join(import.meta.dirname, "..", "..", "..");
}

/**
 * What the dispatch needs from outside itself. One entry, and it is `secret
 * set`'s: which of the two writers takes a value is a reading of the install's
 * state at the moment of the write (#527 §8), and main is the process that
 * derives that state for everything else on screen.
 */
export type DispatchDeps = {
  installState: (dir: string) => Promise<InstallState>;
};

/** The dispatch — one arm per verb. */
export function createDispatchVerb(deps: DispatchDeps): Dispatch {
  return async (request, { io, register }) => {
    const install = request.install;
    const root = deploymentDirOf(install).dir;
    const configPath = path.join(root, CONFIG_FILE);
    const wsl = wslLocationOf(install);
    const host = streamingRunner(io, register);
    const runner = wsl === null ? host : wslRunner(wsl, host);
    const dockerInDistro = wsl === null ? {} : { dockerAvailable: true };

    switch (request.verb) {
      case "init": {
        if (request.beside === "tenant") {
          const outcome = initSoloBesideTenant({
            install,
            io,
            cliVersion: __COMPANION_VERSION__,
            deps: { packageRoot: packageRoot() },
          });
          return { verb: "init", outcome };
        }
        io.stdout(`[phoebe] init ${install}`);
        const outcome = runInit({
          targetDir: install,
          ...(request.profile !== undefined ? { profile: request.profile } : {}),
          params: { cliVersion: __COMPANION_VERSION__ },
          deps: { packageRoot: packageRoot() },
        });
        for (const file of outcome.created) io.stdout(`  created  ${file}`);
        for (const file of outcome.updated) io.stdout(`  updated  ${file}`);
        for (const file of outcome.skipped) io.stdout(`  kept     ${file}`);
        return { verb: "init", outcome };
      }

      case "start": {
        const remote = await hostRemote(root);
        const outcome = await startInstall({
          root,
          build: request.build ?? false,
          packageRoot: packageRoot(),
          inWsl: wsl !== null,
          io,
          deps: { runner, ...dockerInDistro, ...remote },
        });
        return { verb: "start", outcome };
      }

      case "stop": {
        const remote = await hostRemote(root);
        const outcome = await runStop({
          now: request.now ?? false,
          deps: { cwd: root, runner, io, ...dockerInDistro, ...remote },
        });
        return { verb: "stop", outcome };
      }

      case "pair": {
        io.stdout(`[phoebe] pair ${install}${request.operate === true ? " --operate" : ""}`);
        const remote = await hostRemote(root);
        const outcome = await runPair({
          operate: request.operate ?? false,
          deps: { cwd: root, runner, io, inContainer: false, ...dockerInDistro, ...remote },
        });
        return { verb: "pair", outcome };
      }

      case "sessions": {
        io.stdout(`[phoebe] sessions ${install}`);
        const remote = await hostRemote(root);
        const action =
          request.revoke === undefined
            ? ({ action: "list" } as const)
            : "all" in request.revoke
              ? ({ action: "revoke", all: true } as const)
              : ({ action: "revoke", id: request.revoke.id } as const);
        const outcome = await runSessions({
          action,
          deps: { cwd: root, runner, io, inContainer: false, ...dockerInDistro, ...remote },
        });
        return { verb: "sessions", outcome };
      }

      case "upgrade": {
        const check = request.check ?? true;
        const target = request.target ?? "both";
        const asksRegistry = check || target !== "engine";
        const outcome = await runUpgrade({
          check,
          target,
          ...(request.ref !== undefined ? { ref: request.ref } : {}),
          configPath,
          deps: {
            cwd: root,
            io,
            runMigrations: (opts) => runTargetMigrations(opts, { run: host }),
            ...(asksRegistry
              ? { npm: registryNpm(await latestLauncherVersion(), defaultNpm) }
              : {}),
          },
        });
        return { verb: "upgrade", outcome };
      }

      case "migrate": {
        io.stdout(`[phoebe] migrate ${install}`);
        const outcome = await runMigrate({ configPath, check: request.check ?? false });
        return { verb: "migrate", outcome };
      }

      case "doctor": {
        io.stdout(`[phoebe] doctor ${install}`);
        const outcome = await runDoctor({ configDir: root });
        return { verb: "doctor", outcome };
      }

      case "config set": {
        const target =
          request.tenant === undefined ? configPath : tenantConfigPath(install, request.tenant);
        io.stdout(`[phoebe] config set ${request.path} in ${target}`);
        const outcome = await runConfigSet(
          {
            configPath: target,
            path: request.path,
            value: request.value,
            fingerprint: request.fingerprint,
          },
          { ledgerPath: null, open: LOCAL_OPEN_PATHS },
        );
        io.stdout(
          outcome.state === "written"
            ? `  written — the deployment reconciles onto it the way it would a hand edit`
            : `  refused (${outcome.reason}): ${outcome.why}`,
        );
        if (outcome.state === "refused") io.stdout(`  ${outcome.instruction}`);
        return { verb: "config set", outcome };
      }

      case "secret set": {
        const writer = secretWriterFor(await deps.installState(install));
        io.stdout(
          writer === "container"
            ? `[phoebe] secret set ${request.key} — through the container on ${install}`
            : `[phoebe] secret set ${request.key} — into this install's .env on ${install}`,
        );
        let target: string;
        if (writer === "container") {
          const deployment = resolveDeploymentCompose(root);
          if ("kind" in deployment) throw new Error(formatResolveFailure(deployment));
          await setSecretInContainer({
            deployment,
            key: request.key,
            value: request.value,
            ...(request.tenant !== undefined ? { tenant: request.tenant } : {}),
            io,
            ...(wsl === null ? {} : { spawner: wslStdinSpawner(wsl, defaultStdinSpawner) }),
          });
          target = secretTargetOf(writer, null);
        } else {
          target = secretTargetOf(
            writer,
            setSecretInHostEnv({ dir: root, key: request.key, value: request.value, io }),
          );
        }
        io.stdout(
          writer === "container"
            ? "  the running engine picks it up on its next relaunch"
            : "  it reaches the engine the next time this install starts",
        );
        return {
          verb: "secret set",
          outcome: secretSetOutcome({
            key: request.key,
            tenant: request.tenant ?? null,
            writer,
            target,
            at: new Date().toISOString(),
          }),
        };
      }
    }
  };
}

async function hostRemote(
  root: string,
): Promise<{ remote?: Awaited<ReturnType<typeof readHostRemote>> }> {
  const remote = await readHostRemote(root);
  return remote === undefined ? {} : { remote };
}

/**
 * The Compose runner a verb run drives its children through.
 *
 * It answers the same two modes the CLI's runner does, and the difference is
 * where the output goes. A probe (`ps`, inspect) is captured and parsed, and its
 * output is JSON nobody wants in the tab. A lifecycle command asks for inherited
 * stdio because in a terminal the operator watches it scroll — here that same
 * request means "stream this", and each line becomes a `run:line`.
 *
 * Every child it spawns is registered, which is what gives cancel something to
 * signal (#527 §2).
 */
export function streamingRunner(io: VerbIo, register: (child: Killable) => void): EnvCommandRunner {
  return (spec) =>
    new Promise((resolve, reject) => {
      const child = spawn(spec.file, spec.args as string[], {
        cwd: spec.cwd,
        ...(spec.env === undefined ? {} : { env: spec.env }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      register(child);

      const stream = spec.inheritStdio === true;
      let stdout = "";
      let stderr = "";
      let stdoutRest = "";
      let stderrRest = "";

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += String(chunk);
        if (stream) stdoutRest = emitLines(stdoutRest + String(chunk), io.stdout);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
        if (stream) stderrRest = emitLines(stderrRest + String(chunk), io.stderr);
      });

      child.on("error", reject);
      child.on("close", (code) => {
        if (stream) {
          if (stdoutRest.length > 0) io.stdout(stdoutRest);
          if (stderrRest.length > 0) io.stderr(stderrRest);
        }
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
}

function emitLines(buffered: string, emit: (line: string) => void): string {
  const pieces = buffered.split("\n");
  const rest = pieces.pop() ?? "";
  for (const piece of pieces) emit(piece.replace(/\r$/, ""));
  return rest;
}

function tenantConfigPath(install: string, tenant: string): string {
  const inside = path.relative(install, tenant);
  if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) {
    throw new Error(`${tenant} is not a child of ${install}.`);
  }
  const file = path.join(tenant, CONFIG_FILE);
  if (!existsSync(file)) throw new Error(`${tenant} has no ${CONFIG_FILE} to change.`);
  return tenantFilesOf(tenant).configPath;
}
