import type { SecureServerOptions } from "node:http2";
import type { Duplex } from "node:stream";

/** The version a runner says it has. It goes up with each addition to the protocol, and nothing is ever taken out. */
export const RUNNER_VERSION = 2;

/** The port a runner listens on unless it is told another. */
export const DEFAULT_RUNNER_PORT = 7464;

/** How long either side of a connection hears nothing before it treats the connection as lost. */
export const SILENCE_MS = 30_000;

/** What a runner answers to {@link HELLO_PATH}. */
export type Hello = { readonly version: number };

export const HELLO_PATH = "/hello";

/**
 * One stream on this path is one open unit. All that is asked of the unit goes
 * over it in {@link Frame}s, so a cancel cannot be overtaken by the close that
 * follows it. The engine ends its side to close the unit.
 */
export const UNIT_PATH = "/unit";

/**
 * One stream on this path is one agent run's relay. The runner opens as many
 * loopback ports as it is asked for and tells of each call that arrives. The
 * engine ends its side to close the ports.
 */
export const RELAY_PATH = "/relay";

/** One stream on this path carries the bytes of the call that {@link CALL_HEADER} names. */
export const CALL_PATH = "/call";

export const CALL_HEADER = "phoebe-call";

/** How many calls one agent run may have open at once. */
export const MAX_CALLS_PER_RUN = 64;

/** What the engine sends on a unit's or a relay's stream. A runner skips a type it does not know. */
export const ToRunner = {
  open: 1,
  start: 2,
  input: 3,
  inputEnd: 4,
  kill: 5,
  drop: 6,
  listen: 7,
} as const;

/** What the runner sends on a unit's or a relay's stream. An engine skips a type it does not know. */
export const ToEngine = {
  opened: 1,
  refused: 2,
  stdout: 3,
  stderr: 4,
  exit: 5,
  close: 6,
  error: 7,
  closed: 8,
  listening: 9,
  call: 10,
} as const;

/**
 * One message on a unit's or a relay's stream. `process` is the engine's number
 * for a process, or 0 for the unit or the relay.
 */
export type Frame = { readonly type: number; readonly process: number; readonly body: Buffer };

/** How a process ended, as `exit` and `close` carry it. */
export type ProcessEnd = { readonly code: number | null; readonly signal: NodeJS.Signals | null };

/** How many ports a relay needs, as `listen` carries it. The runner is not told what they are for. */
export type Listen = { readonly count: number };

/** The ports a relay has, as `listening` carries them. */
export type Listening = { readonly ports: readonly number[] };

/** A call that arrived, as `call` carries it. `portIndex` counts in {@link Listening.ports}. */
export type ArrivedCall = { readonly id: string; readonly portIndex: number };

/** An error, as `refused` and `error` carry it. */
export type SentError = { readonly message: string; readonly code?: string };

const HEADER_BYTES = 9;

/** Send one frame. False asks the sender to wait for `drain`. A stream that is over takes nothing. */
export function sendFrame(
  stream: Duplex,
  type: number,
  process: number,
  body: Buffer | string = "",
): boolean {
  if (!stream.writable) return true;
  const data = Buffer.from(body);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(process, 1);
  header.writeUInt32BE(data.length, 5);
  return stream.write(Buffer.concat([header, data]));
}

function frameBytes(data: Buffer): number {
  return data.length < HEADER_BYTES ? HEADER_BYTES : HEADER_BYTES + data.readUInt32BE(5);
}

/** Hand `onFrame` every frame that arrives, in order. */
export function readFrames(stream: Duplex, onFrame: (frame: Frame) => void): void {
  let chunks: Buffer[] = [];
  let held = 0;
  let needed = HEADER_BYTES;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    held += chunk.length;
    if (held < needed) return;
    let rest = Buffer.concat(chunks);
    while (rest.length >= (needed = frameBytes(rest))) {
      onFrame({
        type: rest.readUInt8(0),
        process: rest.readUInt32BE(1),
        body: rest.subarray(HEADER_BYTES, needed),
      });
      rest = rest.subarray(needed);
    }
    chunks = [rest];
    held = rest.length;
  });
}

/** A frame's body, for the types that carry JSON. */
export function bodyOf<T>({ body }: Frame): T {
  return JSON.parse(body.toString("utf8")) as T;
}

/** `error` as a frame's body. */
export function sentError(error: unknown): string {
  const { message, code } = error as NodeJS.ErrnoException;
  return JSON.stringify({ message, ...(code !== undefined ? { code } : {}) } satisfies SentError);
}

/** The error that a `refused` or `error` frame carries. */
export function errorOf(frame: Frame): Error {
  const { message, code } = bodyOf<SentError>(frame);
  return Object.assign(new Error(message), code === undefined ? {} : { code });
}

/**
 * What both sides set on the connection. TLS 1.3 adds a fresh key exchange to
 * the shared key, so a key that leaks later opens no recorded connection. The
 * cipher's hash has to be SHA-256: https://nodejs.org/api/tls.html#pre-shared-keys
 */
export const CONNECTION_OPTIONS = {
  minVersion: "TLSv1.3",
  ciphers: "TLS_AES_128_GCM_SHA256:TLS_CHACHA20_POLY1305_SHA256",
  maxSessionMemory: 1_024,
} as const satisfies SecureServerOptions;

/** The key a tenant's engine and runner share, from its 64 hexadecimal digits. */
export function parseRunnerKey(text: string): Buffer {
  if (!/^[0-9a-f]{64}$/i.test(text)) {
    throw new Error("The runner's key must be 64 hexadecimal digits.");
  }
  return Buffer.from(text, "hex");
}
