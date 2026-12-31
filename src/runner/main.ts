import { IMAGE_RECORD_ENV } from "../image-record.ts";
import { openCloneStore } from "./clone-store.ts";
import { imageProblem, missingFromImage } from "./image-requirements.ts";
import { imageVariables } from "./image-variables.ts";
import { readMemoryKills } from "./memory-kills.ts";
import { DEFAULT_RUNNER_DIR, DEFAULT_RUNNER_PORT, parseRunnerKey } from "./protocol.ts";
import { startRunner, startRunnerWithoutUnits, type Runner } from "./serve.ts";
import { createUnitUsers } from "./unit-users.ts";

const log = (line: string): void => console.log(`[phoebe-runner] ${line}`);

process.on("uncaughtException", (error: NodeJS.ErrnoException) => {
  log(`Stopped by an unexpected error (${error.code ?? error.name}).`);
  process.exit(1);
});

function setting<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    log((error as Error).message);
    process.exit(1);
  }
}

const key = setting(() => parseRunnerKey(process.env["PHOEBE_RUNNER_KEY"] ?? ""));
const port = setting(() => {
  const value = Number(process.env["PHOEBE_RUNNER_PORT"] ?? DEFAULT_RUNNER_PORT);
  if (Number.isInteger(value) && value >= 0 && value <= 65_535) return value;
  throw new Error("PHOEBE_RUNNER_PORT must be a port number.");
});

const group = process.env["PHOEBE_RUNNER_GROUP"] || undefined;
const missing = setting(() => {
  if (process.getuid?.() === 0) return missingFromImage({ path: process.env["PATH"] ?? "", group });
  throw new Error("The runner has to start as root, so that it can give each unit its own user.");
});

function startForUnits(): Promise<Runner> {
  const users = setting(() => createUnitUsers({ group, log }));
  const dir = process.env["PHOEBE_RUNNER_DIR"] || DEFAULT_RUNNER_DIR;
  const clones = setting(() => {
    try {
      return openCloneStore(dir);
    } catch (error) {
      const why = (error as Error).message;
      throw new Error(`The runner cannot keep the repository in ${dir}: ${why}`, { cause: error });
    }
  });
  const variables = imageVariables(process.env);
  const madeFrom = process.env[IMAGE_RECORD_ENV];
  return startRunner({
    key,
    port,
    log,
    users,
    clones,
    variables,
    madeFrom,
    memoryKills: () => readMemoryKills(),
  });
}

if (missing.length > 0) {
  log(imageProblem(missing));
  log(
    "Add it in the Dockerfile or devcontainer.json the image is built from. No unit runs until then.",
  );
}
const runner = await (missing.length > 0
  ? startRunnerWithoutUnits({ key, port, log, missing })
  : startForUnits());
const exit = (): void => process.exit(0);
process.on("SIGTERM", () => void runner.finish().then(exit));
process.on("SIGINT", () => void runner.close().then(exit));
