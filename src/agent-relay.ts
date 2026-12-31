import {
  RELAY_TARGETS,
  type RelayTarget,
  type StartProcess,
  type UnitExecution,
} from "./execution-backend.ts";

/** How one agent run reaches the engine's listeners from where its unit runs. */
export type AgentRelay = {
  /** The URL the agent calls `target` at. */
  urlFor(target: RelayTarget): string;
  /** Starts the agent. Its addresses close as soon as it exits. */
  readonly start: StartProcess;
  /** Close the run's addresses and cut its calls. Safe to call more than once. */
  close(): Promise<void>;
};

/**
 * Give one agent run its own addresses for the engine's listeners at `urls`.
 * On a backend whose units share the engine's loopback, those are the
 * listeners' own.
 */
export async function openAgentRelay(
  execution: Pick<UnitExecution, "start" | "openRelay">,
  urls: Readonly<Record<RelayTarget, string | undefined>>,
): Promise<AgentRelay> {
  const ownUrl = (target: RelayTarget): string => {
    const url = urls[target];
    if (url === undefined) throw new Error(`This agent run has no "${target}" to call.`);
    return url;
  };
  const targets = RELAY_TARGETS.filter((target) => urls[target] !== undefined);
  if (execution.openRelay === undefined || targets.length === 0) {
    return { urlFor: ownUrl, start: execution.start, close: () => Promise.resolve() };
  }

  const relay = await execution.openRelay(
    Object.fromEntries(targets.map((target) => [target, Number(new URL(ownUrl(target)).port)])),
  );
  return {
    urlFor: (target) => {
      const url = ownUrl(target);
      return url.replace(new URL(url).origin, `http://127.0.0.1:${relay.ports[target]}`);
    },
    start: (command) => {
      const agent = execution.start(command);
      agent.on("exit", () => void relay.close());
      return agent;
    },
    close: () => relay.close(),
  };
}
