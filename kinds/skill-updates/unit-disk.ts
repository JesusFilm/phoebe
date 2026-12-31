import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CommandEnd } from "../../src/run-to-end.ts";
import type { SkillDisk } from "../../src/skill-lock.ts";
import type { WorkKindExecution } from "../../src/work-kinds/definition.ts";
import { GIT_TIMEOUT_MS } from "./upstream.ts";

/** Runs git in the unit's checkout and answers with its stdout. Rejects with its stderr on failure. */
export type UnitGit = (args: readonly string[]) => Promise<string>;

type UnitExecutionAccess = Pick<WorkKindExecution, "run" | "files">;

function stdoutOf(command: string, { code, stdout, stderr }: CommandEnd): string {
  if (code === 0) return stdout;
  const ending = code === null ? "killed" : `exit ${code}`;
  throw new Error(`Command failed: ${command} (${ending})\n${stderr.trim()}`);
}

/** Git in the checkout at `dir`, run where the unit's work runs. */
export function unitGit(execution: UnitExecutionAccess, dir: string): UnitGit {
  return async (args) =>
    stdoutOf(
      `git ${args.join(" ")}`,
      await execution.run({
        file: "git",
        args,
        cwd: dir,
        env: { GIT_TERMINAL_PROMPT: "0" },
        timeoutMs: GIT_TIMEOUT_MS,
      }),
    );
}

/** The unit's files, as the skill sync reads and replaces them. */
export type UnitSkillDisk = SkillDisk & {
  exists(path: string): Promise<boolean>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
  /**
   * Put a copy of the engine's folder `from` at `to`, in place of what is
   * there. Files keep their modes, and links stay links. `.git` is left out.
   */
  replaceFolder(from: string, to: string): Promise<void>;
};

type FolderContents = {
  files: { from: string; to: string; mode: number }[];
  links: { target: string; to: string }[];
};

async function contentsOf(from: string, to: string): Promise<FolderContents> {
  const found: FolderContents = { files: [], links: [] };
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) {
      const inner = await contentsOf(source, target);
      found.files.push(...inner.files);
      found.links.push(...inner.links);
    } else if (entry.isSymbolicLink()) {
      found.links.push({ target: await readlink(source), to: target });
    } else if (entry.isFile()) {
      const { mode } = await lstat(source);
      found.files.push({ from: source, to: target, mode: mode & 0o777 });
    }
  }
  return found;
}

/** The files of the unit whose checkout is at `dir`. */
export function unitDisk(execution: UnitExecutionAccess, dir: string): UnitSkillDisk {
  const { files } = execution;
  const run = async (file: string, args: readonly string[]): Promise<string> =>
    stdoutOf(`${file} ${args.join(" ")}`, await execution.run({ file, args, cwd: dir }));

  return {
    list: (path) => files.list(path),
    read: async (path) => {
      const content = await files.read(path);
      if (content === null) throw new Error(`${path} is not there.`);
      return content;
    },
    realPath: async (path) => {
      const args = ["-f", "--", path];
      const { code, stdout } = await execution.run({ file: "readlink", args, cwd: dir });
      return code === 0 ? stdout.replace(/\n$/, "") : null;
    },
    exists: async (path) =>
      (await files.list(dirname(path))).some(({ name }) => name === basename(path)),
    write: (path, data) => files.write(path, data),
    remove: (path) => files.remove(path),
    replaceFolder: async (from, to) => {
      const contents = await contentsOf(from, to);
      await files.remove(to);
      const byMode = new Map<number, string[]>();
      for (const file of contents.files) {
        await files.write(file.to, await readFile(file.from));
        byMode.set(file.mode, [...(byMode.get(file.mode) ?? []), file.to]);
      }
      for (const [mode, paths] of byMode) {
        await run("chmod", [mode.toString(8), "--", ...paths]);
      }
      for (const link of contents.links) {
        await run("mkdir", ["-p", "--", dirname(link.to)]);
        await run("ln", ["-s", "--", link.target, link.to]);
      }
    },
  };
}
