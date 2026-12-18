import { randomBytes } from "node:crypto";
import { askDrop, type DropAnswer } from "../bootstrap/file-drop.ts";
import { pausedAckDir, pausedDropDir, type PausedDropAsk } from "../bootstrap/paused.ts";
import type {
  PausedListResponse,
  PausedUnitRow,
  PausedVerbResponse,
} from "./contracts/remote-protocol.ts";
import { runningDeployment, type ContainerExecDeps } from "./container-exec.ts";
import { runCompose } from "./deployment-compose.ts";
import { isInsideContainer } from "./execution-gate.ts";
import { resolveDataBase } from "./paths.ts";
import { PHOEBE_SERVICE } from "./status.ts";

/**
 * How long the shell waits for the bootstrapper's ack. Longer than the
 * bootstrapper's own wait on the pipeline, so its `unavailable` answer arrives
 * before the shell gives up.
 */
export const PAUSED_ACK_WAIT_MS = 45_000;

/** The three verbs, by the name each is typed as. */
export type PausedVerbName = "paused" | "answer" | "cancel-paused";

export const PAUSED_HELP_TEXT = `phoebe paused — the units waiting for a person's answer

Usage:
  phoebe paused [--json]
  phoebe answer <questionId> <text> [--json]
  phoebe cancel-paused <questionId> [--json]

A unit pauses when its agent asks a question it cannot answer itself. It
waits, its slot free, until someone answers: on its issue or PR, through the
deployment API, or here.

  paused          List every waiting unit across tenants and pipelines,
                  oldest question first, with the id each is answered by.
  answer          Answer one. The first answer wins: if someone already
                  replied on GitHub, this is refused and names their reply.
                  Otherwise the answer is noted on the issue or PR,
                  phoebe:paused comes off, and the pipeline resumes the unit
                  at once. A reply that opens with a choice's number picks
                  that choice.
  cancel-paused   Drop the paused work without resuming it. phoebe:paused
                  comes off, and the unit's saved state and checkpoint go.

Options:
  --json   Print the answer as JSON, the shape the deployment API returns

Run it either side of the container wall: on the host it execs itself in the
running container.
`;

export type ParsedPausedArgs = {
  verb: PausedVerbName;
  help: boolean;
  json: boolean;
  questionId: string | null;
  text: string | null;
};

/** Parse the argv after the verb. */
export function parsePausedArgs(verb: PausedVerbName, argv: readonly string[]): ParsedPausedArgs {
  const parsed: ParsedPausedArgs = { verb, help: false, json: false, questionId: null, text: null };
  const positional: string[] = [];
  let literal = false;
  for (const arg of argv) {
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (!literal && (arg === "--help" || arg === "-h")) {
      parsed.help = true;
      continue;
    }
    if (!literal && arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (!literal && arg.startsWith("-") && arg.length > 1) {
      throw new Error(
        `Unknown flag \`${arg}\` for \`phoebe ${verb}\`. See \`phoebe ${verb} --help\`.`,
      );
    }
    positional.push(arg);
  }
  if (parsed.help) return parsed;
  const wants = verb === "paused" ? 0 : verb === "answer" ? 2 : 1;
  if (verb === "answer" && positional.length > 2) {
    positional.splice(1, positional.length - 1, positional.slice(1).join(" "));
  }
  if (positional.length !== wants) {
    const usage =
      verb === "paused"
        ? "`phoebe paused` takes no arguments"
        : verb === "answer"
          ? "`phoebe answer` takes a question id and the answer"
          : "`phoebe cancel-paused` takes a question id";
    throw new Error(`${usage}. See \`phoebe ${verb} --help\`.`);
  }
  parsed.questionId = positional[0] ?? null;
  parsed.text = positional[1] ?? null;
  return parsed;
}

/** The argv the in-container run is handed, rebuilt rather than forwarded raw. */
export function pausedExecArgv(parsed: ParsedPausedArgs): string[] {
  const argv = ["exec", "-T", PHOEBE_SERVICE, "phoebe", parsed.verb];
  if (parsed.json) argv.push("--json");
  if (parsed.questionId !== null) argv.push("--", parsed.questionId);
  if (parsed.text !== null) argv.push(parsed.text);
  return argv;
}

/** The drop file's ask for a parsed command line. */
export function pausedDropAsk(parsed: ParsedPausedArgs): PausedDropAsk {
  if (parsed.verb === "paused") return { verb: "list" };
  if (parsed.verb === "answer") {
    return { verb: "answer", questionId: parsed.questionId!, text: parsed.text! };
  }
  return { verb: "cancel", questionId: parsed.questionId! };
}

export type PausedDeps = Partial<ContainerExecDeps> & {
  inContainer?: boolean;
  env?: NodeJS.ProcessEnv;
  ask?: (nonce: string, content: string) => Promise<DropAnswer>;
  random?: (n: number) => Buffer;
  stdout?: (text: string) => void;
};

/** What the bootstrapper answered: the list, or a verb's outcome. */
export type PausedAnswer =
  | { kind: "list"; list: PausedListResponse }
  | { kind: "verb"; response: PausedVerbResponse };

function parseJson(detail: string): unknown {
  try {
    return JSON.parse(detail);
  } catch {
    return null;
  }
}

/** Read the ack's detail as the answer to `ask`, or null when it is not one. */
export function parsePausedAnswer(ask: PausedDropAsk, detail: string): PausedAnswer | null {
  const parsed = parseJson(detail);
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (ask.verb === "list") {
    return Array.isArray(record["paused"])
      ? { kind: "list", list: parsed as PausedListResponse }
      : null;
  }
  if (typeof record["outcome"] !== "string" || typeof record["detail"] !== "string") return null;
  return { kind: "verb", response: parsed as PausedVerbResponse };
}

/** The in-container arm: drop the ask, wait for the ack, and return the answer. */
export async function runPausedInContainer(
  parsed: ParsedPausedArgs,
  deps: PausedDeps = {},
): Promise<PausedAnswer> {
  const dataBase = resolveDataBase(deps.env ?? process.env);
  const nonce = (deps.random ?? randomBytes)(12).toString("base64url");
  const ask =
    deps.ask ??
    ((n: string, content: string) =>
      askDrop(n, content, {
        dir: pausedDropDir(dataBase),
        ackDir: pausedAckDir(dataBase),
        waitMs: PAUSED_ACK_WAIT_MS,
      }));
  const dropped = pausedDropAsk(parsed);
  let answer: DropAnswer;
  try {
    answer = await ask(nonce, JSON.stringify(dropped));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notRunning();
    throw error;
  }
  if (answer.kind === "unanswered") throw notRunning();
  if (answer.kind === "refused") throw new Error(`the bootstrapper refused: ${answer.detail}`);
  const result = parsePausedAnswer(dropped, answer.detail);
  if (result === null) {
    throw new Error(`the bootstrapper's answer was not a paused-unit answer: ${answer.detail}`);
  }
  return result;
}

function notRunning(): Error {
  return new Error(
    `the bootstrapper did not answer within ${PAUSED_ACK_WAIT_MS / 1000} s — is \`phoebe boot\` ` +
      "running on an engine that has `phoebe paused`?",
  );
}

function formatRow(row: PausedUnitRow): string {
  const on =
    row.target === null
      ? `${row.kind} ${row.unit}`
      : `${row.target.type === "pr" ? "PR" : "issue"} #${row.target.number}` +
        (row.target.title === null ? "" : ` ${row.target.title}`);
  const lines = [
    `${row.questionId}  ${row.tenant}:${row.pipeline}  ${on}`,
    `  asked ${row.askedAt} (question ${row.questionIndex} of ${row.maxQuestionsPerUnit}), ` +
      `lapses ${row.expiresAt}`,
    `  ${row.question.replace(/\n/g, "\n  ")}`,
  ];
  if (row.context !== undefined) lines.push(`  ${row.context.replace(/\n/g, "\n  ")}`);
  row.choices.forEach((choice, i) => lines.push(`  ${i + 1}. ${choice}`));
  if (row.choices.length > 0 && !row.allowFreeform) lines.push("  (answer with a choice's number)");
  return lines.join("\n");
}

/** The answer as the shell prints it. */
export function formatPausedAnswer(answer: PausedAnswer): string {
  if (answer.kind === "list") {
    const rows = answer.list.paused;
    if (rows.length === 0) return "[phoebe] no unit is waiting for an answer.\n";
    return `${rows.map(formatRow).join("\n\n")}\n`;
  }
  const { response } = answer;
  const where =
    response.tenant !== undefined ? ` (${response.tenant}:${response.pipeline ?? "?"})` : "";
  const lines = [`[phoebe] ${response.outcome}${where}: ${response.detail}.`];
  if (response.winner !== undefined) {
    lines.push(
      `  ${response.winner.author ?? "someone"} replied at ${response.winner.createdAt}` +
        (response.winner.url === null ? "" : `: ${response.winner.url}`),
    );
  }
  if (response.wake !== undefined) {
    lines.push(`  wake ${response.wake.outcome}: ${response.wake.detail ?? ""}`.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

/** Whether the answer is a failure the shell should exit 1 on. */
export function pausedAnswerFailed(answer: PausedAnswer): boolean {
  return (
    answer.kind === "verb" &&
    answer.response.outcome !== "answered" &&
    answer.response.outcome !== "cancelled"
  );
}

/** `phoebe paused`, `phoebe answer` and `phoebe cancel-paused`. */
export async function runPausedCli(
  verb: PausedVerbName,
  argv: readonly string[],
  deps: PausedDeps = {},
): Promise<void> {
  const parsed = parsePausedArgs(verb, argv);
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  if (parsed.help) {
    stdout(PAUSED_HELP_TEXT);
    return;
  }
  if (deps.inContainer ?? isInsideContainer()) {
    const answer = await runPausedInContainer(parsed, deps);
    const body = answer.kind === "list" ? answer.list : answer.response;
    stdout(parsed.json ? `${JSON.stringify(body, null, 2)}\n` : formatPausedAnswer(answer));
    if (pausedAnswerFailed(answer)) process.exitCode = 1;
    return;
  }
  const execDeps: ContainerExecDeps = { ...deps, cwd: deps.cwd ?? process.cwd() };
  const deployment = await runningDeployment(verb, execDeps);
  const result = await runCompose({
    deployment,
    args: pausedExecArgv(parsed),
    inheritStdio: true,
    ...(deps.runner !== undefined ? { runner: deps.runner } : {}),
  });
  if (result.code !== 0) process.exitCode = result.code;
}
