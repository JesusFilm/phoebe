import type { AgentChild, SpawnAgent } from "./providers/types.ts";
import { RunnerError, type RunnerConnection } from "./runner/connect.ts";
import type { MemoryKills } from "./runner/protocol.ts";

const EXIT_CODE_OF_SIGKILL = 137;
const MIB = 1024 ** 2;
const MIB_PER_GIB = 1024;

/** The runs of one unit whose agent was killed because memory ran out. */
export type MemoryLosses = {
  readonly count: number;
  /** The container's limit at the last of them. Null when it has none. */
  readonly limitBytes: number | null;
};

/** The runner's count, or null when it cannot be had. Never rejects. */
export async function memoryKillsOf(
  connection: Pick<RunnerConnection, "memoryKills"> | undefined,
): Promise<MemoryKills | null> {
  try {
    return (await connection?.memoryKills()) ?? null;
  } catch {
    return null;
  }
}

/** How many processes were killed for memory between two answers of one runner. */
export function killsBetween(before: MemoryKills | null, after: MemoryKills | null): number {
  return before === null || after === null ? 0 : Math.max(0, after.kills - before.kills);
}

/** A memory limit for people to read, such as `8 GiB`. */
export function describeMemoryLimit(bytes: number): string {
  const mib = Math.round(bytes / MIB);
  return mib < MIB_PER_GIB ? `${mib} MiB` : `${Number((mib / MIB_PER_GIB).toFixed(2))} GiB`;
}

/** The sentence that names a container's memory limit, or says that it has none. */
export function memoryLimitSentence(limitBytes: number | null): string {
  return limitBytes === null
    ? "The container has no memory limit, so the machine itself ran out."
    : `The container's memory limit is ${describeMemoryLimit(limitBytes)}.`;
}

/** Why a unit is lost whose agent was killed because memory ran out. */
export const agentKilledMessage = (limitBytes: number | null): string =>
  `The agent was killed, because memory ran out. ${memoryLimitSentence(limitBytes)}`;

/** Thrown out of an agent's run when the agent was killed because memory ran out. */
export class AgentOutOfMemoryError extends Error {
  readonly limitBytes: number | null;

  constructor(limitBytes: number | null) {
    super(agentKilledMessage(limitBytes));
    this.name = "AgentOutOfMemoryError";
    this.limitBytes = limitBytes;
  }
}

/** An agent's process under watch, see {@link watchAgent}. */
export type WatchedAgent = {
  readonly spawn: SpawnAgent;
  /** Whether something other than Phoebe ended the agent the way running out of memory does. */
  wasKilled(): boolean;
};

/**
 * Watch the first process that `spawn` starts, which is the agent, for a
 * SIGKILL that Phoebe did not ask for. The loss of what carries the unit out
 * counts too, because the agent dies with it. What a killed agent leaves
 * running is ended, since it could hold the agent's output open.
 */
export function watchAgent(spawn: SpawnAgent): WatchedAgent {
  let isWatching = false;
  let killed = false;

  const watch = (child: AgentChild): AgentChild => {
    const kill = child.kill?.bind(child);
    let isOver = false;
    const end = (wasKilled: boolean): void => {
      if (isOver) return;
      isOver = true;
      killed = wasKilled;
      if (wasKilled) kill?.("SIGKILL");
    };
    const onEnd = (code: number | null, signal?: NodeJS.Signals | null): void =>
      end(signal === "SIGKILL" || code === EXIT_CODE_OF_SIGKILL);
    child.on("exit", onEnd);
    child.on("close", onEnd);
    child.on("error", (error) => end(error instanceof RunnerError && error.problem === "lost"));
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      on: child.on.bind(child) as AgentChild["on"],
      ...(kill === undefined
        ? {}
        : {
            kill: (signal) => {
              isOver = true;
              return kill(signal);
            },
          }),
    };
  };

  return {
    spawn: (...command) => {
      const child = spawn(...command);
      if (isWatching) return child;
      isWatching = true;
      return watch(child);
    },
    wasKilled: () => killed,
  };
}
