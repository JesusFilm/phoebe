import { IMAGE_RECORD_ENV } from "../image-record.ts";
import { openCloneStore } from "./clone-store.ts";
import { imageProblem } from "./image-requirements.ts";
import { imageVariables } from "./image-variables.ts";
import { DEFAULT_RUNNER_DIR, DEFAULT_RUNNER_PORT, parseRunnerKey } from "./protocol.ts";
import { startRunner } from "./serve.ts";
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

const users = setting(() => {
  if (process.getuid?.() !== 0) {
    throw new Error("The runner has to start as root, so that it can give each unit its own user.");
  }
  const problem = imageProblem({ path: process.env["PATH"] ?? "" });
  if (problem !== null) throw new Error(problem);
  return createUnitUsers({ group: process.env["PHOEBE_RUNNER_GROUP"] || undefined, log });
});

const dir = process.env["PHOEBE_RUNNER_DIR"] || DEFAULT_RUNNER_DIR;
const clones = setting(() => {
  try {
    return openCloneStore(dir);
  } catch (error) {
    const why = (error as Error).message;
    throw new Error(`The runner cannot keep the repository in ${dir}: ${why}`, { cause: error });
  }
});

const runner = await startRunner({
  key,
  port,
  log,
  users,
  clones,
  variables: imageVariables(process.env),
  madeFrom: process.env[IMAGE_RECORD_ENV],
});
const exit = (): void => process.exit(0);
process.on("SIGTERM", () => void runner.finish().then(exit));
process.on("SIGINT", () => void runner.close().then(exit));
