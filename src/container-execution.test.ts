import { describe, expect, test } from "vite-plus/test";
import { acrossCheckouts, envInContainer } from "./container-execution.ts";
import type { OpenExecution, UnitCommand } from "./execution-backend.ts";

describe("envInContainer", () => {
  const engine = {
    PATH: "/engine/bin",
    HOME: "/home/phoebe",
    TMPDIR: "/engine/tmp",
    USER: "phoebe",
  };
  const place = { PATH: "/image/bin", HOME: "/home/unit", TMPDIR: "/home/unit/tmp" };

  test("takes the container's place over what was copied from the engine", () => {
    const env = { ...engine, CI: "true", UNSET: undefined };
    expect(envInContainer(env, { engine, place })).toEqual({ ...place, CI: "true" });
  });

  test("keeps what the command set for itself", () => {
    const env = { ...engine, HOME: "/stage" };
    expect(envInContainer(env, { engine, place })).toEqual({ ...place, HOME: "/stage" });
  });

  test("carries no GitHub credential", () => {
    const env = { GH_TOKEN: "t", GITHUB_TOKEN: "t", GH_APP_PRIVATE_KEY: "k", OTHER: "o" };
    expect(envInContainer(env, { engine, place: {} })).toEqual({ OTHER: "o" });
  });
});

describe("acrossCheckouts", () => {
  test("a command and a file go to the checkout that holds them", async () => {
    const seen: string[] = [];
    const at = (name: string): OpenExecution => ({
      start: ({ cwd }: UnitCommand) => {
        seen.push(`${name} starts in ${cwd}`);
        return {} as ReturnType<OpenExecution["start"]>;
      },
      files: {
        read: (path) => {
          seen.push(`${name} reads ${path}`);
          return Promise.resolve(null);
        },
        write: () => Promise.resolve(),
        list: () => Promise.resolve([]),
        remove: () => Promise.resolve(),
      },
      openFolder: () => Promise.resolve(name),
    });
    const unit = acrossCheckouts(at("own"), new Map([["/clones/a", at("a")]]));
    unit.start({ file: "x", args: [], cwd: "/clones/a", env: {} });
    unit.start({ file: "x", args: [], cwd: "/clones/ab", env: {} });
    await unit.files.read("/clones/a/file");
    await unit.files.read("/scratch/file");
    expect(seen).toEqual([
      "a starts in /clones/a",
      "own starts in /clones/ab",
      "a reads /clones/a/file",
      "own reads /scratch/file",
    ]);
    expect(await unit.openFolder({ dir: "/clones/a" })).toBe("a");
    expect(await unit.openFolder({ temporary: "t" })).toBe("own");
  });
});
