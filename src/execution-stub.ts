import type { WorkKindExecution } from "./work-kinds/definition.ts";

function unexpected(what: string): Promise<never> {
  return Promise.reject(
    new Error(`stubExecution: ctx.execution.${what} was called, and this test expects no call.`),
  );
}

/** A `ctx.execution` for a test whose kind should not reach for it. */
export function stubExecution(): WorkKindExecution {
  return {
    run: ({ file }) => unexpected(`run(${file})`),
    files: {
      read: (path) => unexpected(`files.read(${path})`),
      write: (path) => unexpected(`files.write(${path})`),
      list: (path) => unexpected(`files.list(${path})`),
      remove: (path) => unexpected(`files.remove(${path})`),
    },
  };
}
