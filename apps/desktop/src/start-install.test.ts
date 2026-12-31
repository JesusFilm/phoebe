import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import type { CommandRunner } from "../../../src/deployment-compose.ts";
import { startInstall } from "./start-install.ts";

const config = (own: object = {}): string =>
  `export default ${JSON.stringify({
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "true",
    checkCommand: "true",
    testCommand: "true",
    ...own,
  })};`;
const WITH_CONTAINER = config({ container: { dockerfile: "Dockerfile" } });

const unreachableGit: CommandRunner = ({ file, args }) => {
  const answer = (stdout: string) => Promise.resolve({ code: 0, stdout, stderr: "" });
  if (file === "git") return Promise.resolve({ code: 1, stdout: "", stderr: "no such repository" });
  if (args.includes("ps")) {
    return answer(
      JSON.stringify({
        Service: "phoebe",
        Name: "phoebe-phoebe-1",
        Project: "phoebe",
        State: "running",
        Labels: "",
      }),
    );
  }
  if (args.includes("version")) return answer(args[0] === "compose" ? "5.6.0" : "28.0.0");
  return answer("");
};

function installIn(inWsl: boolean) {
  const root = mkdtempSync(join(tmpdir(), "phoebe-start-install-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "container"));
  writeFileSync(join(root, "container", "compose.yml"), "services: {}\n");
  writeFileSync(join(root, ".env"), "GH_TOKEN=x\n");
  const said: string[] = [];
  const io = {
    stdout: (line: string) => void said.push(line),
    stderr: (line: string) => void said.push(line),
  };
  return {
    said,
    write: (text: string) => writeFileSync(join(root, "phoebe.config.ts"), text),
    start: () =>
      startInstall({
        root,
        build: false,
        packageRoot: join(import.meta.dirname, "..", "..", ".."),
        inWsl,
        io,
        deps: {
          runner: unreachableGit,
          inContainer: false,
          dockerAvailable: true,
          waitMs: () => Promise.resolve(),
        },
      }),
  };
}

test("a start builds tenants' images as phoebe start does, from the config as it is now", async () => {
  const install = installIn(false);
  install.write(WITH_CONTAINER);
  expect(await install.start()).toMatchObject({
    failedImages: [
      { tenant: "acme/widget", reason: expect.stringContaining("no such repository") },
    ],
  });

  install.write(config());
  expect(await install.start()).not.toHaveProperty("failedImages");
});

test("on an install in WSL each such tenant is reported, with where to start it", async () => {
  const install = installIn(true);
  install.write(config());
  expect(await install.start()).not.toHaveProperty("failedContainers");

  install.write(WITH_CONTAINER);
  expect(await install.start()).toMatchObject({
    failedContainers: [
      { tenant: "acme/widget", reason: expect.stringContaining("in a terminal of that distro") },
    ],
  });
});

test("a config that does not load does not turn a start in WSL into a failure", async () => {
  const install = installIn(true);
  install.write("export default {");
  expect(await install.start()).toMatchObject({ kind: "already-running" });
  expect(install.said.join("\n")).toContain("Could not read which tenants set `container`");
});
