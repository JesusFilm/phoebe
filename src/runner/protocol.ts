import type { SecureServerOptions } from "node:http2";
import type { Duplex } from "node:stream";
import { OutsideUnitError, type UnitEntry, type UnitFolder } from "../execution-backend.ts";
import type { OpenedFolder } from "../local-files.ts";

/** The version a runner says it has. It goes up with each addition to the protocol, and nothing is ever taken out. */
export const RUNNER_VERSION = 7;

/** The oldest runner that an engine works with. */
export const OLDEST_RUNNER = 6;

/** The port a runner listens on unless it is told another. */
export const DEFAULT_RUNNER_PORT = 7464;

/** Where a runner keeps the repository and the clones unless it is told another folder. */
export const DEFAULT_RUNNER_DIR = "/data";

/** How long either side of a connection hears nothing before it treats the connection as lost. */
export const SILENCE_MS = 30_000;

/** What a runner answers to {@link HELLO_PATH}. */
export type Hello = {
  readonly version: number;
  /** Tells one start of the runner from the next. Version 4 does not say. */
  readonly start?: string;
  /** What units need and the image does not have. Such a runner answers nothing but this. */
  readonly missing?: readonly string[];
  /** The runner is stopping and takes no engine that is not connected yet. */
  readonly stopping?: boolean;
  /** What the runner was told about the files it was made from. It passes the text on unread. */
  readonly madeFrom?: string;
};

export const HELLO_PATH = "/hello";

/** Names the engine a connection belongs to, so that the runner knows which of them are one engine's. */
export const ENGINE_HEADER = "phoebe-engine";

/**
 * Says that a connection only shows its engine is alive. A thread of its own
 * holds it, so the runner goes on hearing from an engine whose main thread is
 * held up. Whatever arrives on it counts for the engine's other connection.
 */
export const KEEP_ALIVE_PATH = "/keep-alive";

/**
 * The engine keeps one stream open on this path. The runner sends something on
 * it once it is stopping. The engine then starts nothing new, and drops its
 * connection when its units are done. The runner waits for that.
 */
export const STOPPING_PATH = "/stopping";

/**
 * One stream on this path is one open unit. All that is asked of the unit goes
 * over it in {@link Frame}s, so a cancel cannot be overtaken by the close that
 * follows it. The engine ends its side to close the unit.
 */
export const UNIT_PATH = "/unit";

/** Names the clone to make for the unit that is opened. */
export const NEW_CLONE_HEADER = "phoebe-new-clone";

/** Names a clone that an earlier unit left, for the unit that is opened to work in. */
export const KEPT_CLONE_HEADER = "phoebe-kept-clone";

/** Carries what the runner says about a unit it opens, a {@link OpenedUnit} as JSON in a URI component. */
export const OPENED_UNIT_HEADER = "phoebe-opened-unit";

/** What the runner says about a unit it opens. */
export type OpenedUnit = {
  /** The user the unit runs as, for a later {@link Leftover}. Null when units have the runner's own. */
  readonly user: number | null;
  /** The unit's clone, when it has one. */
  readonly clone: ClonePlace | null;
};

/** Where a clone is, and the folder of objects in the runner's copy that it borrows from. */
export type ClonePlace = { readonly dir: string; readonly borrowFrom: string };

/** A push into the runner's copy of the repository. The stream carries git's own protocol. */
export const REPOSITORY_PATH = "/repository";

/** The clones there are. A DELETE of one, by its name, removes it. */
export const CLONES_PATH = "/clones";

/** A fetch from one clone. The stream carries git's own protocol. */
export const clonePath = (id: string): string => `${CLONES_PATH}/${id}`;

/** One clone on the runner. */
export type ListedClone = { readonly id: string; readonly open: boolean };

/** Removes one of the files a unit left, once that unit is closed. */
export const LEFTOVER_PATH = "/leftover";

/** What to remove, the user it belongs to, and the folders that were the unit's. */
export type Leftover = {
  readonly user: number | null;
  readonly path: string;
  readonly folders: readonly OpenedFolder[];
};

/** Answers with the runner's {@link MemoryKills}, or null when it cannot tell. Version 7 added it. */
export const MEMORY_PATH = "/memory";

/** What the kernel did about memory where units run. */
export type MemoryKills = {
  /** How many processes it has killed because memory ran out, whichever unit they were of. */
  readonly kills: number;
  /** The most memory that everything there may use together. Null without a limit. */
  readonly limitBytes: number | null;
};

/** The refs that keep what a clone started from in the runner's copy. */
export const clonePins = (id: string): string => `refs/clones/${id}/`;

const CLONE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** Whether `id` can name a clone, and with it a folder and a ref. */
export function isCloneId(id: string): boolean {
  return CLONE_ID.test(id);
}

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
  files: 8,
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
  filesDone: 11,
  filesFailed: 12,
} as const;

/** A use of the unit's files, as a `files` frame carries it. What to write comes after it. */
export type FileRequest =
  | { readonly use: "read" | "write" | "list" | "remove"; readonly path: string }
  | { readonly use: "openFolder"; readonly folder: UnitFolder };

/** What a `filesDone` frame answers, by the use. What was read comes after it. */
export type FileAnswer = {
  readonly found?: boolean;
  readonly entries?: readonly UnitEntry[];
  readonly path?: string;
  readonly folders?: readonly OpenedFolder[];
};

/**
 * One message on a unit's or a relay's stream. `process` is the engine's number
 * for a process, its number for a use of files, or 0 for the unit or the relay.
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

type SentError = { readonly message: string; readonly code?: string; readonly outside?: string };

/** An error as text, for the other side to read with {@link receivedError}. */
export function sentError(error: unknown): string {
  const { message, code } = error as NodeJS.ErrnoException;
  return JSON.stringify({
    message,
    ...(code !== undefined ? { code } : {}),
    ...(error instanceof OutsideUnitError ? { outside: error.path } : {}),
  } satisfies SentError);
}

/** The error that {@link sentError} made `text` from. */
export function receivedError(text: string): Error {
  const { message, code, outside } = JSON.parse(text) as SentError;
  if (outside !== undefined) return new OutsideUnitError(outside);
  return Object.assign(new Error(message), code === undefined ? {} : { code });
}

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

const NEWLINE = 0x0a;

/** The body of a frame that carries JSON and then bytes. */
export function withBytes(json: FileRequest | FileAnswer, bytes: Uint8Array | string = ""): Buffer {
  return Buffer.concat([Buffer.from(`${JSON.stringify(json)}\n`), Buffer.from(bytes)]);
}

/** The two parts of a body that {@link withBytes} made. */
export function partsOf<T extends FileRequest | FileAnswer>({
  body,
}: Frame): { json: T; bytes: Buffer } {
  const end = body.indexOf(NEWLINE);
  return { json: JSON.parse(body.toString("utf8", 0, end)) as T, bytes: body.subarray(end + 1) };
}

/** The error that a `refused`, `error` or `filesFailed` frame carries. */
export function errorOf({ body }: Frame): Error {
  return receivedError(body.toString("utf8"));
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
