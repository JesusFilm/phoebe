import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { cleanUpAs, type Ids } from "./clean-up-process.ts";
import { isCloneId, type ClonePlace, type ListedClone } from "./protocol.ts";

const GIT_ENV = { PATH: process.env["PATH"], GIT_CONFIG_NOSYSTEM: "1" };
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const TIDY_FROM_LOOSE_OBJECTS = 6_700;

/** The runner's copy of the repository, and the clones that borrow from it. */
export type CloneStore = {
  /** The ids of the users that have a clone here. */
  owners(): ReadonlySet<number>;
  list(): ListedClone[];
  /** Make an empty folder for a new clone and give it to `owner`. The clone is open until {@link letGo}. */
  make(id: string, owner: Ids | null): ClonePlace;
  /** Open a clone that is there, and say whose it is. */
  reopen(id: string): ClonePlace & { readonly owner: Ids };
  letGo(id: string): void;
  /** Remove a clone that is not open, as the user it belongs to. One that is not there is fine. */
  remove(id: string): Promise<void>;
  /** Carry out one push into the copy. Pushes take turns. */
  receive(stream: Duplex): Promise<void>;
  /** What carries out one fetch from a clone, as the user it belongs to. Throws when it is not there. */
  sender(id: string): (stream: Duplex) => Promise<void>;
};

function leftByAKilledGit(repository: string): string[] {
  const inFolder = (folder: string, isLeft: (name: string) => boolean): string[] =>
    readdirSync(folder, { withFileTypes: true, recursive: folder.endsWith("refs") })
      .filter(({ name }) => isLeft(name))
      .map((entry) => join(entry.parentPath, entry.name));
  const isLock = (name: string): boolean => name.endsWith(".lock");
  return [
    ...inFolder(repository, isLock),
    ...inFolder(join(repository, "refs"), isLock),
    ...inFolder(join(repository, "objects"), (name) => /^(tmp_objdir-)?incoming-/.test(name)),
  ];
}

function serveGit(
  stream: Duplex,
  args: readonly string[],
  opts: { readonly ids: Ids | null; readonly killWhenCutOff: boolean },
): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed) return resolve();
    const { ids, killWhenCutOff } = opts;
    const git = spawn("git", args, {
      ...(ids !== null ? { uid: ids.uid, gid: ids.gid } : {}),
      cwd: "/",
      env: GIT_ENV,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    git.stdin.on("error", () => {});
    git.stdout.on("error", () => {});
    stream.pipe(git.stdin);
    git.stdout.pipe(stream);
    stream.on("close", () => {
      git.stdin.destroy();
      git.stdout.destroy();
      if (!killWhenCutOff || git.pid === undefined || git.exitCode !== null) return;
      try {
        process.kill(-git.pid, "SIGKILL");
      } catch {}
    });
    git.on("error", () => {
      stream.destroy();
      resolve();
    });
    git.on("close", () => resolve());
  });
}

/**
 * The copy and the clones in `dir`, which are made when they are not there.
 * Units can read the copy and not write to it, since it belongs to the runner's
 * user. Each clone belongs to its unit's user alone. Nothing is pruned from the
 * copy while there is a clone. Throws when `dir` cannot be used.
 */
export function openCloneStore(dir: string): CloneStore {
  const root = resolve(dir);
  const repository = join(root, "repository.git");
  const clones = join(root, "clones");
  const borrowFrom = join(repository, "objects");
  const open = new Set<string>();
  let lastTurn: Promise<unknown> = Promise.resolve();

  const git = (args: readonly string[], input = ""): string =>
    execFileSync("git", [...NO_HOOKS, "-C", repository, ...args], {
      env: GIT_ENV,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    });
  const pins = (): string[] =>
    git(["for-each-ref", "--format=%(refname)", "refs/clones"])
      .split("\n")
      .filter((ref) => ref !== "");
  const dropPins = (isDropped: (id: string) => boolean): void => {
    const dropped = pins().filter((ref) => isDropped(ref.split("/")[2]!));
    if (dropped.length === 0) return;
    git(["update-ref", "--stdin"], dropped.map((ref) => `delete ${ref}\n`).join(""));
  };
  const tidy = (): Promise<void> =>
    new Promise((resolve) => {
      const gc = spawn(
        "git",
        [
          ...NO_HOOKS,
          "-C",
          repository,
          "-c",
          `gc.auto=${TIDY_FROM_LOOSE_OBJECTS}`,
          "-c",
          "gc.autoDetach=false",
          "gc",
          "--auto",
          "--quiet",
        ],
        { env: GIT_ENV, stdio: "ignore" },
      );
      gc.on("error", () => resolve());
      gc.on("close", () => resolve());
    });
  const inTurn = (work: () => Promise<void>): Promise<void> => {
    const turn = lastTurn.then(work);
    lastTurn = turn.catch(() => {});
    return turn;
  };

  const dirOf = (id: string): string => {
    if (!isCloneId(id)) throw new Error("That does not name a clone.");
    return join(clones, id);
  };
  const ownerOf = (id: string): Ids | null =>
    lstatSync(dirOf(id), { throwIfNoEntry: false }) ?? null;
  const ownerOfKept = (id: string): Ids => {
    const owner = ownerOf(id);
    if (owner === null) throw new Error(`There is no clone ${id}.`);
    return owner;
  };
  const ownerToActAs = (owner: Ids): Ids | null =>
    owner.uid === process.getuid!() ? null : { uid: owner.uid, gid: owner.gid };
  const claim = (id: string): void => {
    if (open.has(id)) throw new Error(`The clone ${id} is in use.`);
    open.add(id);
  };

  mkdirSync(clones, { recursive: true });
  chmodSync(root, 0o755);
  chmodSync(clones, 0o711);
  execFileSync("git", ["init", "--quiet", "--bare", "--shared=0644", "--template=", repository], {
    env: GIT_ENV,
    stdio: "ignore",
  });
  chmodSync(repository, 0o755);
  for (const path of leftByAKilledGit(repository)) rmSync(path, { recursive: true, force: true });
  git(["config", "gc.auto", "0"]);
  git(["config", "receive.autogc", "false"]);
  dropPins((id) => !isCloneId(id) || ownerOf(id) === null);

  return {
    owners: () =>
      new Set(
        readdirSync(clones)
          .filter(isCloneId)
          .map((id) => ownerOf(id)?.uid)
          .filter((uid) => uid !== undefined),
      ),
    list: () =>
      readdirSync(clones)
        .filter(isCloneId)
        .map((id) => ({ id, open: open.has(id) })),
    make: (id, owner) => {
      const made = dirOf(id);
      mkdirSync(made, { mode: 0o700 });
      if (owner !== null) chownSync(made, owner.uid, owner.gid);
      claim(id);
      return { dir: made, borrowFrom };
    },
    reopen: (id) => {
      const owner = ownerOfKept(id);
      claim(id);
      return { dir: dirOf(id), borrowFrom, owner };
    },
    letGo: (id) => void open.delete(id),
    remove: async (id) => {
      const owner = ownerOf(id);
      claim(id);
      try {
        if (owner !== null) {
          await cleanUpAs(ownerToActAs(owner), { empty: dirOf(id) });
          rmdirSync(dirOf(id));
        }
      } finally {
        open.delete(id);
      }
      await inTurn(async () => {
        dropPins((pinned) => pinned === id);
        const isBorrowedFrom = readdirSync(clones).length > 0 || pins().length > 0;
        if (!isBorrowedFrom) await tidy();
      });
    },
    receive: (stream) =>
      inTurn(() =>
        serveGit(stream, [...NO_HOOKS, "receive-pack", repository], {
          ids: null,
          killWhenCutOff: false,
        }),
      ),
    sender: (id) => {
      const ids = ownerToActAs(ownerOfKept(id));
      const args = ["upload-pack", "--strict", join(dirOf(id), ".git")];
      return (stream) => serveGit(stream, args, { ids, killWhenCutOff: true });
    },
  };
}
