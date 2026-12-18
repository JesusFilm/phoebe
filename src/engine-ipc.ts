import { createCredentialClient, type CredentialClient } from "./credential-client.ts";
import { createProxyClient, type ProxyClient } from "./credential-proxy-client.ts";
import { createManualRunInbox, type ManualRunInbox } from "./manual-run.ts";
import { createPausedVerbServer, type PausedVerbServer } from "./paused-verbs.ts";
import { createReportClient, type ReportClient } from "./report-client.ts";
import { createSlotClient, type ParentChannel, type SlotClient } from "./slot-client.ts";
import { createSpendHoldState, type SpendHoldState } from "./spend-hold.ts";
import { createWakeListener, type WakeListener } from "./wake.ts";

/** Every client the engine keeps on its channel to the bootstrapper. */
export type EngineIpc = {
  /** Asks the bootstrapper for a fleet slot, or null with no channel. */
  slotClient: SlotClient | null;
  /** Leases credentials from the bootstrapper, or null with no channel. */
  credentialClient: CredentialClient | null;
  /** Mints and revokes per-run credential proxy tokens, or null with no channel. */
  proxyClient: ProxyClient | null;
  /** Reports passes, snapshots and records, or null with no channel. */
  reportClient: ReportClient | null;
  /** Holds the manual runs the bootstrapper asked for, or null with no channel. */
  manualRuns: ManualRunInbox | null;
  /** Tracks the spend hold the bootstrapper set, or null with no channel. */
  spendHold: SpendHoldState | null;
  /** Hears the bootstrapper's wakes, or null with no channel. */
  wakes: WakeListener | null;
  /** Answers the bootstrapper's asks to answer or cancel a paused unit, or null with no channel. */
  pausedVerbs: PausedVerbServer | null;
  /**
   * Removes every listener the clients left on the channel. Node keeps a child's
   * IPC channel referenced while `process` has a `message` listener, so an engine
   * that skips this never exits after its loop returns.
   */
  dispose: () => void;
};

/** The channel `process` offers a child forked with IPC. */
export function processChannel(proc: NodeJS.Process = process): ParentChannel {
  return {
    send:
      proc.send === undefined
        ? undefined
        : (message: unknown, callback?: (error: Error | null) => void): void => {
            proc.send?.(message, undefined, undefined, callback);
          },
    on: (event, listener) => {
      proc.on(event, listener);
    },
    off: (event, listener) => {
      proc.off(event, listener);
    },
    connected: proc.connected,
  };
}

/** Build the engine's IPC clients on `channel`. */
export function createEngineIpc(
  channel: ParentChannel,
  opts: { schedules: (kind: string) => boolean; log: (line: string) => void },
): EngineIpc {
  const manualRuns = createManualRunInbox(channel, opts);
  const spendHold = createSpendHoldState(channel, { log: opts.log });
  const wakes = createWakeListener(channel);
  const pausedVerbs = createPausedVerbServer(channel, { log: opts.log });
  return {
    slotClient: createSlotClient(channel),
    credentialClient: createCredentialClient(channel),
    proxyClient: createProxyClient(channel),
    reportClient: createReportClient(channel),
    manualRuns,
    spendHold,
    wakes,
    pausedVerbs,
    dispose() {
      manualRuns?.dispose();
      spendHold?.dispose();
      wakes?.dispose();
      pausedVerbs?.dispose();
    },
  };
}
