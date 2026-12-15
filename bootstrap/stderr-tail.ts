import { HEALTHY_RUN_MS } from "./crash-loop.ts";
import type { OutputObserver } from "./output-tap.ts";

/** The most `stderr` lines one engine child's tail holds. */
export const STDERR_TAIL_LINES = 40;

/** The most bytes one engine child's tail holds, across all its lines. */
export const STDERR_TAIL_BYTES = 8 * 1024;

/**
 * How long a child that has exited gets for its `stderr` to close. A grandchild
 * that inherited the pipe can hold it open forever; past this the tail is read
 * as it stands.
 */
export const STDERR_CLOSE_GRACE_MS = 2_000;

/** Stands in for a line too long to hold whole: cutting it could leave a secret's fragment the redactor cannot match. */
export const OVERSIZED_LINE = "[line over the stderr tail limit dropped]";

/** The longest summary line a fast-exit report carries. */
export const STDERR_SUMMARY_MAX = 240;

/**
 * One engine child's `stderr` tail, kept only while the child could still exit
 * fast. Past `keepMs` the child is healthy, the buffer is dropped, and nothing
 * more is kept.
 */
export type StderrTail = {
  /** Hand to the output tap's `source` so the child's lines reach the tail. */
  observer: OutputObserver;
  /**
   * Call once the child has exited: resolves when its streams close, or after
   * the grace, whichever is first.
   */
  settled: () => Promise<void>;
  /** The lines held, oldest first. Empty once the child ran past `keepMs`. */
  lines: () => readonly string[];
};

export function createStderrTail(
  opts: { maxLines?: number; maxBytes?: number; keepMs?: number; graceMs?: number } = {},
): StderrTail {
  const maxLines = opts.maxLines ?? STDERR_TAIL_LINES;
  const maxBytes = opts.maxBytes ?? STDERR_TAIL_BYTES;
  const graceMs = opts.graceMs ?? STDERR_CLOSE_GRACE_MS;
  let held: string[] = [];
  let bytes = 0;
  let released = false;
  let closed = false;
  let markClosed = (): void => {};
  const whenClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  const release = (): void => {
    released = true;
    held = [];
    bytes = 0;
  };
  const keepTimer = setTimeout(release, opts.keepMs ?? HEALTHY_RUN_MS);
  keepTimer.unref?.();

  const keep = (line: string): void => {
    held.push(line);
    bytes += Buffer.byteLength(line, "utf8");
    while (held.length > maxLines || bytes > maxBytes) {
      bytes -= Buffer.byteLength(held.shift()!, "utf8");
    }
  };

  let skipping = false;
  const take = (line: string, continues: boolean): void => {
    const continuation = skipping;
    skipping = continues;
    if (continuation) return;
    if (continues || Buffer.byteLength(line, "utf8") > maxBytes) keep(OVERSIZED_LINE);
    else keep(line);
  };

  return {
    observer: {
      line(stream, line, continues) {
        if (stream === "stderr" && !released) take(line, continues === true);
      },
      end() {
        closed = true;
        markClosed();
      },
    },
    async settled() {
      clearTimeout(keepTimer);
      if (closed || released) return;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, graceMs);
        graceTimer.unref?.();
      });
      await Promise.race([whenClosed, grace]);
      clearTimeout(graceTimer);
    },
    lines: () => [...held],
  };
}

const PHOEBE_LINE = /\[phoebe\]/;
const STACK_FRAME = /^\s*at\s/;
const NODE_FOOTER = /^\s*Node\.js v\d/;
const CARET = /^\s*\^+\s*$/;

/**
 * The one line of a fast-exiting child's `stderr` that names why it died: the
 * last `[phoebe]` line when there is one, else the header of the last stack
 * trace, else the last line that is not a `Node.js v…` footer or a caret.
 * Null when there is nothing but whitespace.
 */
export function stderrSummary(lines: readonly string[]): string | null {
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (nonEmpty.length === 0) return null;
  return capSummary(pickSummary(nonEmpty));
}

function pickSummary(lines: readonly string[]): string {
  const phoebe = lines.findLast((line) => PHOEBE_LINE.test(line));
  if (phoebe !== undefined) return phoebe;
  const lastFrame = lines.findLastIndex((line) => STACK_FRAME.test(line));
  if (lastFrame !== -1) {
    let header = lastFrame;
    while (header >= 0 && STACK_FRAME.test(lines[header]!)) header -= 1;
    if (header >= 0 && !CARET.test(lines[header]!)) return lines[header]!;
  }
  const plain = lines.findLast(
    (line) => !NODE_FOOTER.test(line) && !STACK_FRAME.test(line) && !CARET.test(line),
  );
  return plain ?? lines.at(-1)!;
}

function capSummary(line: string): string {
  return line.length <= STDERR_SUMMARY_MAX ? line : `${line.slice(0, STDERR_SUMMARY_MAX - 1)}…`;
}

/**
 * A summary with what varies between two occurrences of the same fault taken
 * out — commit SHAs, timestamps, durations and every other number — so Sentry
 * files them as one issue while a different message opens another.
 */
export function normalizeSummary(summary: string): string {
  return summary
    .replaceAll(
      /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g,
      "<time>",
    )
    .replaceAll(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi, "<sha>")
    .replaceAll(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|m|min|h)\b/g, "<duration>")
    .replaceAll(/\d+(?:\.\d+)?/g, "<n>")
    .replaceAll(/\s+/g, " ")
    .trim();
}

/** What a `fast-exit` report says about the child's `stderr`, already redacted. */
export type FastExitCause = {
  /** The summary line, or null when `stderr` held nothing. */
  summary: string | null;
  /** The redacted tail, newline-joined, or null when `stderr` held nothing. */
  stderr: string | null;
  fingerprint: readonly [string, string];
};

/**
 * Read a fast-exiting child's tail into the parts of its crash report. Every
 * line is redacted before anything is chosen or normalized, so normalization
 * can never mangle a secret out of the redactor's reach.
 */
export function fastExitCause(
  lines: readonly string[],
  redact: (text: string) => string,
): FastExitCause {
  const redacted = lines.map(redact);
  const summary = stderrSummary(redacted);
  if (summary === null)
    return { summary: null, stderr: null, fingerprint: ["fast-exit", "no-stderr"] };
  return {
    summary,
    stderr: redacted.join("\n"),
    fingerprint: ["fast-exit", normalizeSummary(summary)],
  };
}
