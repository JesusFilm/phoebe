import type { AgentRunResult } from "./providers/types.ts";
import { agentLogPrefix, runAgent, type RunAgentOptions } from "./providers/run-agent.ts";
import type { AgentRunTrack } from "./unit-record.ts";

export type TrackedAgentOptions = Omit<RunAgentOptions, "meter"> & {
  track: AgentRunTrack;
  now: () => Date;
  /**
   * Ends the agent early, as `signal` does, in a run that goes on afterwards:
   * its session's usage is still read.
   */
  stop?: AbortSignal;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the agent `track` was made for and leaves on the track how it ended.
 * When the provider keeps its own record of a session's usage, that is read
 * once the agent's process has exited and left there too. A record that cannot
 * be read costs the run nothing but a log line and its complete usage.
 */
export async function runTrackedAgent(opts: TrackedAgentOptions): Promise<AgentRunResult> {
  const { track, now, stop, ...run } = opts;
  const { provider, signal } = run;
  const signals = [signal, stop].filter((given) => given !== undefined);
  if (provider.readSessionUsage !== undefined) track.sessionUsage = null;
  let result: AgentRunResult;
  try {
    result = await runAgent({ ...run, signal: AbortSignal.any(signals), meter: track.meter });
    track.exitCode = result.exitCode;
  } finally {
    track.endedAt = now();
  }
  if (provider.readSessionUsage === undefined) return result;
  try {
    if (signal?.aborted) throw new Error("the run was stopped before it finished");
    if (result.sessionId === null) throw new Error("the run reported no session");
    track.sessionUsage = await provider.readSessionUsage({
      sessionId: result.sessionId,
      env: run.env,
      ...(signal !== undefined ? { signal } : {}),
      ...(run.spawn !== undefined ? { spawn: run.spawn } : {}),
    });
  } catch (error) {
    const log = run.log ?? ((line: string) => console.log(line));
    log(`${agentLogPrefix(run)} Recording this run's usage as incomplete: ${errorText(error)}.`);
  } finally {
    track.usageReadAt = now();
  }
  return result;
}
