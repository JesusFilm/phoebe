import { constants, type Dirent } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { OutsideUnitError, type UnitEntry, type UnitExecution } from "./execution-backend.ts";

const { O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;

function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException).code ?? "");
}

async function unlessMissing<T>(found: Promise<T>, missing: T): Promise<T> {
  try {
    return await found;
  } catch (error) {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return missing;
    throw error;
  }
}

async function isLink(path: string): Promise<boolean> {
  return await unlessMissing(
    lstat(path).then((stats) => stats.isSymbolicLink()),
    false,
  );
}

function unitEntry(entry: Dirent): UnitEntry {
  const kind = entry.isFile() ? "file" : entry.isDirectory() ? "folder" : "other";
  return { name: entry.name, kind };
}

const MAX_LINK_HOPS = 40;

function tooManyLinks(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ELOOP: too many symbolic links, ${path}`), { code: "ELOOP" });
}

async function followLinksEvenIfMissing(path: string, hops = 0): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  const parent = await followLinksEvenIfMissing(dirname(path), hops);
  if (!(await isLink(path))) return join(parent, basename(path));
  if (hops === MAX_LINK_HOPS) throw tooManyLinks(path);
  return await followLinksEvenIfMissing(resolve(parent, await readlink(path)), hops + 1);
}

async function withFile<T>(
  path: string,
  flags: number,
  use: (file: FileHandle) => Promise<T>,
): Promise<T> {
  const file = await open(path, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    if (!(await file.stat()).isFile()) throw new Error(`${path} is not a file.`);
    return await use(file);
  } finally {
    await file.close();
  }
}

/** A folder as it was when it was first opened: where its path led, and the link its path was, if any. */
export type OpenedFolder = {
  readonly path: string;
  readonly real: string;
  readonly link?: string;
};

/** A unit's folders on this machine, and which of them were opened. */
export type LocalFiles = Pick<UnitExecution, "files" | "openFolder"> & {
  openedFolders(): OpenedFolder[];
};

/**
 * One unit's folders on this machine. `assertOpen` throws once the unit is
 * over, and is told what is being refused. A folder is the one its path led to
 * when it was first opened, so a unit cannot swap it for a link later. `opened`
 * are folders that were opened before, by a process that has ended since.
 */
export function createLocalFiles(
  assertOpen: (refused: string) => void,
  opened: readonly OpenedFolder[] = [],
): LocalFiles {
  const folders = new Map(opened.map(({ path, real }) => [path, real]));
  const openedLinks = new Map(
    opened.flatMap(({ path, link }) => (link === undefined ? [] : [[path, link] as const])),
  );

  const inside = (path: string, real: string): string => {
    for (const folder of folders.values()) {
      if (real === folder || real.startsWith(`${folder}${sep}`)) return real;
    }
    throw new OutsideUnitError(path);
  };
  const locate = async (path: string): Promise<string> =>
    inside(path, await followLinksEvenIfMissing(resolve(path)));

  return {
    openedFolders: () =>
      [...folders].map(([path, real]) => {
        const link = openedLinks.get(path);
        return { path, real, ...(link !== undefined ? { link } : {}) };
      }),
    openFolder: async (folder) => {
      if ("temporary" in folder) {
        assertOpen(`making a folder for ${folder.temporary}`);
        const made = await mkdtemp(join(tmpdir(), folder.temporary));
        folders.set(made, await realpath(made));
        return made;
      }
      assertOpen(`opening ${folder.dir}`);
      const dir = resolve(folder.dir);
      if (!folders.has(dir)) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        folders.set(dir, await realpath(dir));
        if (await isLink(dir)) {
          openedLinks.set(dir, join(await realpath(dirname(dir)), basename(dir)));
        }
      }
      return folder.dir;
    },
    files: {
      read: async (path) => {
        assertOpen(`reading ${path}`);
        const real = await locate(path);
        return await unlessMissing<Buffer | null>(
          withFile(real, O_RDONLY, (file) => file.readFile()),
          null,
        );
      },
      write: async (path, data) => {
        assertOpen(`writing ${path}`);
        const real = await locate(path);
        await mkdir(dirname(real), { recursive: true, mode: 0o700 });
        await withFile(real, O_WRONLY | O_CREAT, async (file) => {
          await file.truncate();
          await file.writeFile(data);
        });
      },
      list: async (path) => {
        assertOpen(`listing ${path}`);
        const real = await locate(path);
        const entries = await unlessMissing<Dirent[]>(readdir(real, { withFileTypes: true }), []);
        return entries.map(unitEntry).sort((a, b) => (a.name < b.name ? -1 : 1));
      },
      remove: async (path) => {
        const named = resolve(path);
        const real =
          openedLinks.get(named) ??
          folders.get(named) ??
          inside(path, join(await followLinksEvenIfMissing(dirname(named)), basename(named)));
        await rm(real, { recursive: true, force: true });
      },
    },
  };
}
