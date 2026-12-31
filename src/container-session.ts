import { join } from "node:path";
import type { OpenExecution } from "./execution-backend.ts";
import { runForBytes } from "./run-to-end.ts";

/** The longest a session folder may take to pack or to unpack. */
export const SESSION_COPY_MS = 60_000;

/** The most a packed session may hold. The engine has all of it in memory at once. */
export const SESSION_MAX_BYTES = 128 * 1024 * 1024;

const PACKED = "phoebe-session.tar";

async function tar(
  { start, env = {} }: OpenExecution,
  args: readonly string[],
  opts: { readonly dir: string; readonly maxBytes: number },
): Promise<Buffer> {
  const { dir, maxBytes } = opts;
  const { code, stdout, stderr } = await runForBytes(
    start,
    { file: "tar", args, cwd: dir, env },
    { timeoutMs: SESSION_COPY_MS, maxBytes },
  );
  if (code !== 0) throw new Error(stderr.trim() || `tar exited with status ${code}`);
  return stdout;
}

/**
 * Everything in a session folder that is in a tenant's own container, as one
 * archive. An agent wrote those files, so the engine stores the archive and
 * never opens it. Rejects when it holds more than `maxBytes`.
 */
export async function packSession(
  execution: OpenExecution,
  dir: string,
  maxBytes: number = SESSION_MAX_BYTES,
): Promise<Buffer> {
  return await tar(execution, ["-cf", "-", "."], { dir, maxBytes });
}

/**
 * Put what {@link packSession} answered with into an empty session folder. When
 * that fails, the folder is emptied again for a fresh run, and this rejects.
 */
export async function unpackSession(
  execution: OpenExecution,
  dir: string,
  packed: Uint8Array,
): Promise<void> {
  const { files, openFolder } = execution;
  await openFolder({ dir });
  try {
    await files.write(join(dir, PACKED), packed);
    await tar(execution, ["-xof", PACKED], { dir, maxBytes: SESSION_MAX_BYTES });
    await files.remove(join(dir, PACKED));
  } catch (error) {
    for (const { name } of await files.list(dir)) await files.remove(join(dir, name));
    throw error;
  }
}
