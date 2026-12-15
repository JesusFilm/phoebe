import { StringDecoder } from "node:string_decoder";
import { MAX_LOG_LINES } from "../src/contracts/container-logs.ts";

/** A partial line past this is taken as a line: a runaway writer must not grow memory. */
export const MAX_PARTIAL_BYTES = 64 * 1024;

/** Hears one child's lines as they are cut, and the moment its streams close. */
export type OutputObserver = {
  line?: (stream: "stdout" | "stderr", line: string, continues?: boolean) => void;
  end?: () => void;
};

/** One child's two streams, as the spawner feeds them. */
export type OutputSource = {
  write: (stream: "stdout" | "stderr", chunk: string | Uint8Array) => void;
  /** The child is gone: a last partial line is a line. */
  end: () => void;
};

export type OutputTap = {
  /** The lines held, oldest first, at most `max`. */
  lines: () => string[];
  /** Every line as it is kept. Returns the unsubscribe. */
  onLine: (listener: (line: string) => void) => () => void;
  /**
   * A source for one child: lines go to the real descriptor and into the ring,
   * and to `observer` when one is given.
   */
  source: (observer?: OutputObserver) => OutputSource;
  /**
   * Wrap the process's own stdout and stderr so what the bootstrapper prints
   * is kept too. Returns the undo. The real write is captured here, and it is
   * what a child's lines are written through, so a wrapped stream never sees
   * a child's bytes twice.
   */
  install: () => () => void;
};

type Streams = { stdout: NodeJS.WriteStream; stderr: NodeJS.WriteStream };

export function createOutputTap(
  opts: { max?: number; streams?: Streams; maxPartialBytes?: number } = {},
): OutputTap {
  const max = opts.max ?? MAX_LOG_LINES;
  const maxPartial = opts.maxPartialBytes ?? MAX_PARTIAL_BYTES;
  const streams = opts.streams ?? { stdout: process.stdout, stderr: process.stderr };
  const held: string[] = [];
  const listeners = new Set<(line: string) => void>();

  const real = {
    stdout: streams.stdout.write.bind(streams.stdout),
    stderr: streams.stderr.write.bind(streams.stderr),
  };

  const keep = (line: string): void => {
    held.push(line);
    if (held.length > max) held.splice(0, held.length - max);
    for (const listener of listeners) {
      try {
        listener(line);
      } catch {}
    }
  };

  const cutter = (
    onLine: (line: string, continues?: boolean) => void,
  ): { feed: (chunk: string | Uint8Array) => void; flush: () => void } => {
    const decoder = new StringDecoder("utf8");
    let rest = "";
    return {
      feed(chunk) {
        rest += typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk));
        let newline = rest.indexOf("\n");
        while (newline !== -1) {
          onLine(rest.slice(0, newline).replace(/\r$/, ""));
          rest = rest.slice(newline + 1);
          newline = rest.indexOf("\n");
        }
        if (rest.length > maxPartial) {
          onLine(rest, true);
          rest = "";
        }
      },
      flush() {
        rest += decoder.end();
        if (rest.length > 0) onLine(rest);
        rest = "";
      },
    };
  };

  return {
    lines: () => [...held],
    onLine(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    source(observer) {
      const out = cutter((line, continues) => {
        real.stdout(`${line}\n`);
        keep(line);
        observer?.line?.("stdout", line, continues === true);
      });
      const err = cutter((line, continues) => {
        real.stderr(`${line}\n`);
        keep(line);
        observer?.line?.("stderr", line, continues === true);
      });
      return {
        write: (stream, chunk) => (stream === "stdout" ? out : err).feed(chunk),
        end: () => {
          out.flush();
          err.flush();
          observer?.end?.();
        },
      };
    },
    install() {
      const out = cutter(keep);
      const err = cutter(keep);
      const wrap = (
        stream: NodeJS.WriteStream,
        write: (chunk: string | Uint8Array, ...rest: unknown[]) => boolean,
        feed: (chunk: string | Uint8Array) => void,
      ): (() => void) => {
        const wrapped = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
          feed(chunk);
          return write(chunk, ...rest);
        };
        stream.write = wrapped as typeof stream.write;
        return () => {
          if (stream.write === (wrapped as typeof stream.write)) {
            stream.write = write as typeof stream.write;
          }
        };
      };
      const undoOut = wrap(streams.stdout, real.stdout as never, out.feed);
      const undoErr = wrap(streams.stderr, real.stderr as never, err.feed);
      return () => {
        undoOut();
        undoErr();
        out.flush();
        err.flush();
      };
    },
  };
}
