import { createLocalBackend } from "./local-backend.ts";
import type { WorkKindExecution } from "./work-kinds/definition.ts";
import { kindExecution } from "./work-kinds/kind-execution.ts";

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

/** A `ctx.execution` that works on this machine, in `dir` and in the folders that `folders` holds. */
export async function localKindExecution(opts: {
  dir: string;
  folders: ReadonlySet<string>;
  env?: Readonly<NodeJS.ProcessEnv>;
  signal?: AbortSignal;
}): Promise<WorkKindExecution> {
  const execution = await createLocalBackend().openUnit({
    unit: { kind: "test", id: "unit" },
    workspace: "readonly",
  });
  return kindExecution({
    execution,
    folders: () => new Set([opts.dir, ...opts.folders]),
    workspaceDir: () => opts.dir,
    checkout: () => {
      throw unexpectedCall("openCheckout()");
    },
    env: () => opts.env ?? process.env,
    signal: opts.signal ?? new AbortController().signal,
  });
}
