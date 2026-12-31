import { spawn } from "node:child_process";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { OpenedFolder } from "../local-files.ts";
import { receivedError } from "./protocol.ts";

const CLEAN_UP = join(import.meta.dirname, "clean-up.ts");

/** The ids a process gets. */
export type Ids = { readonly uid: number; readonly gid: number };

/** A folder to empty, or one path to remove from the folders a unit had. */
export type CleanUpTask =
  | { readonly empty: string }
  | { readonly remove: string; readonly folders: readonly OpenedFolder[] };

/**
 * Remove what a unit left, in a process of the user that owns it. Null keeps
 * this process's own user. Rejects with what could not be removed.
 */
export async function cleanUpAs(ids: Ids | null, task: CleanUpTask): Promise<void> {
  const child = spawn(process.execPath, [CLEAN_UP], {
    ...(ids !== null ? { uid: ids.uid, gid: ids.gid } : {}),
    cwd: "/",
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
  });
  const code = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(task));
  const [said, exit] = await Promise.all([text(child.stdout), code]);
  if (exit === 0) return;
  throw said === "" ? new Error("The process that removes files was killed.") : receivedError(said);
}
