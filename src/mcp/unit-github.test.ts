import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { classifyGhError } from "../gh-error.ts";
import { createAsyncGh, createUnitToolGitHub } from "./unit-github.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeGhEnv(stderr: string): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-fake-gh-"));
  dirs.push(dir);
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/bin/sh\necho '${stderr}' >&2\nexit 1\n`);
  chmodSync(bin, 0o755);
  return { PATH: `${dir}:${process.env["PATH"] ?? ""}` };
}

describe("createAsyncGh", () => {
  test.each([
    ["Resource not accessible by personal access token", "permission"],
    ["API rate limit exceeded for user ID 1.", "rate-limit"],
  ])("a failure can be classified: %s", async (answer, kind) => {
    const github = createUnitToolGitHub(
      "acme/widgets",
      createAsyncGh(fakeGhEnv(`gh: ${answer} (HTTP 403)`)),
    );
    const error: unknown = await github
      .rerunFailedJobs(110, new AbortController().signal)
      .catch((thrown: unknown) => thrown);
    expect(classifyGhError(error)?.kind).toBe(kind);
    expect((error as Error).message).toBe(`gh api failed: gh: ${answer} (HTTP 403)`);
  });
});
