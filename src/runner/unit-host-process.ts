import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { Socket } from "node:net";
import { keepMarked, MARK_FD } from "./memory-mark.ts";
import { temporaryFolderIn } from "./unit-home.ts";
import type { UnitUser } from "./unit-users.ts";

const UNIT_HOST = join(import.meta.dirname, "unit-host.ts");

/** Where a unit's host finds the stream that carries the unit's frames. */
export const UNIT_STREAM_FD = 3;

/** How a unit's host exits when it could not get its user or home ready. */
export const REFUSED_EXIT_CODE = 3;

/** Holds the image's variables, as JSON, for the unit's host to give to the unit's commands. */
export const IMAGE_VARIABLES = "PHOEBE_IMAGE_VARIABLES";

/** A unit's host in flight, and the runner's end of the stream to it. */
export type UnitHost = { readonly process: ChildProcess; readonly stream: Socket };

function environmentOf(user: UnitUser | null): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR } = process.env;
  if (user === null) return { PATH, HOME, TMPDIR };
  return { PATH, HOME: user.home, TMPDIR: temporaryFolderIn(user.home) };
}

/**
 * Start the process that carries out one unit's work. The environment it has is
 * what the unit's commands get where they do not bring their own: the image's
 * `PATH`, and the user's home and temporary folder. The image's other
 * `variables` go to the commands alone, because one such as `LD_PRELOAD` or
 * `NODE_OPTIONS` would change this process while it is still root. It becomes
 * `user` before it reads anything from the engine, so that no file is opened and
 * no command is started as root. With no user it stays the user this process has.
 */
export function startUnitHost(
  user: UnitUser | null,
  variables: Readonly<Record<string, string>> = {},
): UnitHost {
  const ids = user === null ? [] : [user.uid, user.gid, ...user.groups];
  const host = spawn(process.execPath, [UNIT_HOST, ...ids.map(String)], {
    cwd: "/",
    env: { ...environmentOf(user), [IMAGE_VARIABLES]: JSON.stringify(variables) },
    stdio: ["ignore", "ignore", "ignore", "pipe", user === null ? "ignore" : "pipe"],
  });
  host.on("error", () => {});
  const stream = host.stdio?.[UNIT_STREAM_FD];
  if (!(stream instanceof Socket)) throw new Error("The runner could not start a process.");
  const requests = host.stdio[MARK_FD];
  if (requests instanceof Socket) keepMarked(host, requests);
  return { process: host, stream };
}
