import { appendFileSync, chownSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { killAllOfUser } from "./unit-processes.ts";

const PASSWD = "/etc/passwd";
const GROUP = "/etc/group";
const HOMES = "/home";
const FIRST_ID = 20_000;

/** The user a unit's processes run as. No other open unit has it. */
export type UnitUser = {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  /** Groups the user is in besides its own. */
  readonly groups: readonly number[];
  readonly home: string;
};

/** The users that open units get. */
export type UnitUsers = {
  /** A user that no open unit has. One is added to the system when all are taken. */
  take(): UnitUser;
  /**
   * Kill everything the user runs, and let the next unit have it. A user that
   * is not `reusable`, or that something still runs as, is given to no unit again.
   */
  release(user: UnitUser, reusable: boolean): Promise<void>;
};

function entriesOf(file: string): string[][] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(":"));
}

function addEntry(file: string, entry: readonly (string | number)[]): void {
  const startsALine = !existsSync(file) || /(^|\n)$/.test(readFileSync(file, "utf8"));
  appendFileSync(file, `${startsALine ? "" : "\n"}${entry.join(":")}\n`);
}

function unusedId(): number {
  const used = new Set([...entriesOf(PASSWD), ...entriesOf(GROUP)].map(([, , id]) => Number(id)));
  let id = FIRST_ID;
  while (used.has(id)) id += 1;
  return id;
}

function groupId(name: string): number {
  const id = entriesOf(GROUP).find(([group]) => group === name)?.[2];
  if (id !== undefined) return Number(id);
  throw new Error(`Units cannot join the group "${name}", because the image has no such group.`);
}

function userOnSystem(name: string, groups: readonly number[]): UnitUser {
  const home = join(HOMES, name);
  if (!entriesOf(PASSWD).some(([user]) => user === name)) {
    const id = unusedId();
    addEntry(GROUP, [name, "*", id, ""]);
    addEntry(PASSWD, [name, "*", id, id, "Phoebe unit", home, "/bin/sh"]);
  }
  const [, , uid, gid] = entriesOf(PASSWD)
    .find(([user]) => user === name)!
    .map(Number);
  mkdirSync(HOMES, { recursive: true });
  if (!existsSync(home)) mkdirSync(home, { mode: 0o700 });
  chownSync(home, uid!, gid!);
  return { name, uid: uid!, gid: gid!, groups, home };
}

/**
 * Users for a runner that is root to give to units. Each keeps its home from
 * one unit to the next, and a runner that starts again finds the users that are
 * there. `group` is a group in the image that all of them are in. Throws when
 * there is no such group.
 */
export function createUnitUsers(opts: {
  readonly group?: string;
  readonly log: (line: string) => void;
}): UnitUsers {
  const groups = opts.group === undefined ? [] : [groupId(opts.group)];
  const users: { readonly user: UnitUser; free: boolean }[] = [];
  return {
    take: () => {
      const known = users.find(({ free }) => free);
      if (known !== undefined) {
        known.free = false;
        return known.user;
      }
      const user = userOnSystem(`phoebe-unit-${users.length + 1}`, groups);
      users.push({ user, free: false });
      return user;
    },
    release: async (user, reusable) => {
      const allEnded = await killAllOfUser(user);
      if (!allEnded)
        opts.log(`Something still runs as ${user.name}. No unit gets that user again.`);
      else if (!reusable) {
        opts.log(`The home of ${user.name} cannot be emptied. No unit gets that user again.`);
      }
      const known = users.find((candidate) => candidate.user === user);
      if (known !== undefined) known.free = allEnded && reusable;
    },
  };
}
