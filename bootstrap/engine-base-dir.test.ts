import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { engineBaseDir } from "./engine-base-dir.mjs";

describe("engineBaseDir", () => {
  test("is PHOEBE_ENGINE_DIR when it is set", () => {
    expect(engineBaseDir({ PHOEBE_ENGINE_DIR: "/srv/engine" })).toBe("/srv/engine");
  });

  test("falls back to phoebe-agent under the OS temp dir", () => {
    expect(engineBaseDir({})).toBe(join(tmpdir(), "phoebe-agent"));
  });
});
