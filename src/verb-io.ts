import type { VerbIo } from "./contracts/verb-io.ts";

/**
 * Write each line to the real streams, newline-terminated. The CLI wrappers'
 * binding — this is what makes `phoebe stop` print.
 */
export const PROCESS_IO: VerbIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

/**
 * Drop every line. The default a verb falls back to when its caller passed no
 * sink: silence is the honest default for an in-process call, where there is no
 * terminal to write to and a stray write would land in whatever stream the host
 * process happens to own.
 */
export const SILENT_IO: VerbIo = {
  stdout: () => {},
  stderr: () => {},
};
