import type { WorkKindExecution } from "./work-kinds/definition.ts";

function unexpectedCall(what: string): Error {
  return new Error(
    `stubExecution: ctx.execution.${what} was called, and this test expects no call.`,
  );
}

function unexpected(what: string): Promise<never> {
  return Promise.reject(unexpectedCall(what));
}

/** A `ctx.execution` for a test whose kind should not reach for it. */
export function stubExecution(): WorkKindExecution {
  return {
    start: ({ file }) => {
      throw unexpectedCall(`start(${file})`);
    },
    openFolder: () => unexpected("openFolder"),
    openCheckout: () => unexpected("openCheckout"),
    run: ({ file }) => unexpected(`run(${file})`),
    files: {
      read: (path) => unexpected(`files.read(${path})`),
      write: (path) => unexpected(`files.write(${path})`),
      list: (path) => unexpected(`files.list(${path})`),
      remove: (path) => unexpected(`files.remove(${path})`),
    },
  };
}
