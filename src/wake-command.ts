import { randomBytes } from "node:crypto";
import { askDrop, type DropAnswer } from "../bootstrap/file-drop.ts";
import { wakeAckDir, wakeDropDir } from "../bootstrap/wake.ts";
import type { WakeResponse } from "./contracts/remote-protocol.ts";
import { runningDeployment, type ContainerExecDeps } from "./container-exec.ts";
import { runCompose } from "./deployment-compose.ts";
import { isInsideContainer } from "./execution-gate.ts";
import { resolveDataBase } from "./paths.ts";
import { PHOEBE_SERVICE } from "./status.ts";

/** How long the shell waits for the bootstrapper's ack. */
export const WAKE_ACK_WAIT_MS = 10_000;

export const WAKE_HELP_TEXT = `phoebe wake — start the next pass now instead of at the next poll

Usage:
  phoebe wake [--tenant <owner/repo>] [--pipeline <name>] [--json]

Options:
  --tenant <owner/repo>   Wake only this tenant's pipelines. Default: every tenant
  --pipeline <name>       Wake only the pipelines with this name. Default: every
                          pipeline
  --json                  Print the answer as JSON, the shape POST /api/wake returns

A wake carries no work. Each woken pipeline starts its next pass at once, or
right after the pass it is in, and reads GitHub for what to do, the same as on
its poll timer. A stopped fleet, a spend ceiling and a disabled pipeline stay
as they are: the wake does nothing there and says why. Naming a tenant or
pipeline the deployment does not have is an error. Run it either side of the
container wall: on the host it execs itself in the running container.
`;

export type ParsedWakeArgs = {
  help: boolean;
  json: boolean;
  tenant: string | null;
  pipeline: string | null;
};

/** Parse the argv after `wake`. */
export function parseWakeArgs(argv: readonly string[]): ParsedWakeArgs {
  const parsed: ParsedWakeArgs = { help: false, json: false, tenant: null, pipeline: null };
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
    const name = (["tenant", "pipeline"] as const).find(
      (flag) => arg === `--${flag}` || arg.startsWith(`--${flag}=`),
    );
    if (name === undefined) {
      throw new Error(
        `Unknown ${arg.startsWith("-") ? "flag" : "argument"} \`${arg}\` for \`phoebe wake\`. ` +
          "See `phoebe wake --help`.",
      );
    }
    const inline = arg.startsWith(`--${name}=`) ? arg.slice(name.length + 3) : undefined;
    const value = inline ?? argv[i + 1];
    if (
      value === undefined ||
      value.length === 0 ||
      (inline === undefined && value.startsWith("-"))
    ) {
      throw new Error(`\`--${name}\` needs a value. See \`phoebe wake --help\`.`);
    }
    if (inline === undefined) i += 1;
    parsed[name] = value;
  }
  return parsed;
}

/** The flags the in-container run is handed, rebuilt rather than forwarded raw. */
export function wakeExecArgv(parsed: ParsedWakeArgs): string[] {
  const argv = ["exec", "-T", PHOEBE_SERVICE, "phoebe", "wake"];
  if (parsed.tenant !== null) argv.push(`--tenant=${parsed.tenant}`);
  if (parsed.pipeline !== null) argv.push(`--pipeline=${parsed.pipeline}`);
  if (parsed.json) argv.push("--json");
  return argv;
}

export type WakeDeps = Partial<ContainerExecDeps> & {
  inContainer?: boolean;
  env?: NodeJS.ProcessEnv;
  ask?: (nonce: string, content: string) => Promise<DropAnswer>;
  random?: (n: number) => Buffer;
  stdout?: (text: string) => void;
};

/** Read the ack's detail as the router's answer, or null when it is not one. */
export function parseWakeAnswer(detail: string): WakeResponse | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { outcome, targets, detail: said } = parsed as Record<string, unknown>;
  if (outcome !== "woken" && outcome !== "noop" && outcome !== "refused") return null;
  if (!Array.isArray(targets)) return null;
  if (said !== undefined && typeof said !== "string") return null;
  return parsed as WakeResponse;
}

/** The in-container arm: drop the ask, wait for the ack, and return the answer. */
export async function runWakeInContainer(
  parsed: ParsedWakeArgs,
  deps: WakeDeps = {},
): Promise<WakeResponse> {
  const dataBase = resolveDataBase(deps.env ?? process.env);
  const nonce = (deps.random ?? randomBytes)(12).toString("base64url");
  const ask =
    deps.ask ??
    ((n: string, content: string) =>
      askDrop(n, content, {
        dir: wakeDropDir(dataBase),
        ackDir: wakeAckDir(dataBase),
        waitMs: WAKE_ACK_WAIT_MS,
      }));
  let answer: DropAnswer;
  try {
    answer = await ask(nonce, JSON.stringify({ tenant: parsed.tenant, pipeline: parsed.pipeline }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notRunning();
    throw error;
  }
  if (answer.kind === "unanswered") throw notRunning();
  if (answer.kind === "refused") return { outcome: "refused", targets: [], detail: answer.detail };
  const response = parseWakeAnswer(answer.detail);
  if (response === null) {
    throw new Error(`the bootstrapper's answer was not a wake answer: ${answer.detail}`);
  }
  return response;
}

function notRunning(): Error {
  return new Error(
    `the bootstrapper did not answer within ${WAKE_ACK_WAIT_MS / 1000} s — is \`phoebe boot\` ` +
      "running on an engine that has `phoebe wake`?",
  );
}

/** The answer as `phoebe wake` prints it. */
export function formatWakeAnswer(answer: WakeResponse): string {
  const detail = answer.detail === undefined ? "" : ` ${answer.detail}`;
  if (answer.outcome === "woken") return `[phoebe] woken:${detail}\n`;
  if (answer.outcome === "noop") return `[phoebe] nothing to wake:${detail}\n`;
  return `[phoebe] wake refused:${detail}\n`;
}

/** `phoebe wake`. */
export async function runWakeCli(argv: readonly string[], deps: WakeDeps = {}): Promise<void> {
  const parsed = parseWakeArgs(argv);
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  if (parsed.help) {
    stdout(WAKE_HELP_TEXT);
    return;
  }
  if (deps.inContainer ?? isInsideContainer()) {
    const answer = await runWakeInContainer(parsed, deps);
    stdout(parsed.json ? `${JSON.stringify(answer, null, 2)}\n` : formatWakeAnswer(answer));
    if (answer.outcome === "refused") process.exitCode = 1;
    return;
  }
  const execDeps: ContainerExecDeps = { ...deps, cwd: deps.cwd ?? process.cwd() };
  const deployment = await runningDeployment("wake", execDeps);
  const result = await runCompose({
    deployment,
    args: wakeExecArgv(parsed),
    inheritStdio: true,
    ...(deps.runner !== undefined ? { runner: deps.runner } : {}),
  });
  if (result.code !== 0) process.exitCode = result.code;
}
