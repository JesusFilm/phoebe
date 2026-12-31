import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { imageVariables } from "./image-variables.ts";

test("units get what the image sets, and nothing of Phoebe's or the shell's", () => {
  const started = {
    PATH: "/opt/phoebe/bin:/usr/bin",
    JAVA_HOME: "/opt/java",
    PHOEBE_RUNNER_KEY: "key",
    PWD: "/",
    SHLVL: "0",
  };
  expect(imageVariables(started)).toEqual({
    PATH: "/opt/phoebe/bin:/usr/bin",
    JAVA_HOME: "/opt/java",
  });
});

test("the image's NODE_OPTIONS reach units through the start script, and not the runner", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-start-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const node = join(dir, "node");
  writeFileSync(node, '#!/bin/sh\n[ "$1" = --version ] || env\n');
  chmodSync(node, 0o755);
  const shipped = readFileSync(join(import.meta.dirname, "image", "start.sh"), "utf8");
  const script = join(dir, "start.sh");
  writeFileSync(script, shipped.replace("/opt/phoebe/node/bin/node", node));

  const startedWith = (env: Record<string, string>): Record<string, string> => {
    const lines = execFileSync("/bin/sh", [script], { env, encoding: "utf8" }).trim().split("\n");
    return Object.fromEntries(lines.map((line) => [line.split("=")[0], line.replace(/^\w+=/, "")]));
  };
  const options = "--max-old-space-size=8192 --no-warnings";
  const started = startedWith({ PATH: "/usr/bin:/bin", NODE_OPTIONS: options });
  expect(started).not.toHaveProperty("NODE_OPTIONS");
  expect(imageVariables(started)).toMatchObject({ NODE_OPTIONS: options });
  expect(imageVariables(startedWith({ PATH: "/usr/bin:/bin" }))).not.toHaveProperty("NODE_OPTIONS");
});
