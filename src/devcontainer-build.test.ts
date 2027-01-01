import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vite-plus/test";
import type { FailedTenant } from "./contracts/start-outcome.ts";
import { defaultCommandRunner, type CommandRunner } from "./deployment-compose.ts";
import { DEVCONTAINERS_CLI } from "./devcontainer-build.ts";
import { buildTenantImages } from "./tenant-image.ts";

const PACKAGE_ROOT = join(import.meta.dirname, "..");
const CLI = join(PACKAGE_ROOT, "node_modules", "@devcontainers", "cli", "devcontainer.js");
const FILE = ".devcontainer/devcontainer.json";
const LOCK_FILE = ".devcontainer/devcontainer-lock.json";
const BASE = "phoebe-tenant-base:acme.widget";
const IMAGE = "phoebe-tenant:acme.widget";
const NOWHERE = "http://127.0.0.1:9";
const SLOW = { timeout: 30_000 };
const OPERATORS = "the-operators-own";

const SHARED_TMPDIR = process.env["TMPDIR"];
let ownTmpdir = "";

beforeAll(() => {
  ownTmpdir = mkdtempSync(join(tmpdir(), "phoebe-devcontainer-tests-"));
  process.env["TMPDIR"] = ownTmpdir;
});
afterAll(() => {
  if (SHARED_TMPDIR === undefined) delete process.env["TMPDIR"];
  else process.env["TMPDIR"] = SHARED_TMPDIR;
  rmSync(ownTmpdir, { recursive: true, force: true });
});

const STAND_IN_FOR_DOCKER = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, readdirSync, statSync } = require("node:fs");
const { join } = require("node:path");
const log = join(__dirname, "calls.jsonl");
const args = process.argv.slice(2);
const after = (flag) => args.flatMap((arg, at) => (arg === flag ? [args[at + 1]] : []));
const isBuild = args[0] === "buildx" && args[1] === "build";
const contentOf = (folder) =>
  readdirSync(folder, { recursive: true })
    .filter((name) => statSync(join(folder, name)).isFile())
    .map((name) => name + "\\n" + readFileSync(join(folder, name), "utf8"));
const isTenantsOwn = isBuild && args.includes("-f");
const folders = isTenantsOwn
  ? [args.at(-1), ...after("--build-context").map((named) => named.split("=")[1])]
  : [];
appendFileSync(log, JSON.stringify({
  args,
  env: process.env,
  dockerfile: isBuild ? readFileSync([...after("-f"), ...after("--file")][0], "utf8") : "",
  sentByTenantsBuild: folders.filter((folder) => existsSync(folder)).flatMap(contentOf),
}) + "\\n");
const tagsOf = () =>
  readFileSync(log, "utf8").trim().split("\\n").map((line) => JSON.parse(line).args)
    .filter((call) => call[1] === "build")
    .flatMap((call) => call[call.indexOf("--label") + 1]);
if (args[0] === "context") console.log("desktop-linux");
else if (args[0] === "container") console.log("phoebe-runtime:latest");
else if (args[0] === "image" && args[1] === "inspect") {
  if (args.at(-1) === "phoebe-runtime:latest") console.log("sha256:orchestrator");
  else {
    const label = tagsOf().findLast((held) => held.startsWith("phoebe.made-from="));
    if (label === undefined) process.exit(1);
    console.log(label.replace("phoebe.made-from=", ""));
  }
} else if (args[0] === "buildx" && args[1] === "version") console.log("github.com/docker/buildx v0.30.0 x");
else if (args.includes("version")) console.log("29.0.0");
else if (args[0] === "inspect") {
  const Config = { User: "", Env: ["PATH=/bin"], Labels: null, Entrypoint: null, Cmd: null };
  console.log(JSON.stringify([{ Id: "sha256:x", Architecture: "amd64", Os: "linux", Config }]));
}
`;

type Call = {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly dockerfile: string;
  readonly sentByTenantsBuild: readonly string[];
};

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-devcontainer-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(files: Record<string, string>) {
  const dir = tempDir();
  const git = (...args: string[]): void => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    execFileSync("git", [...who, ...args], { cwd: dir, stdio: "pipe" });
  };
  const commit = (changed: Record<string, string>): void => {
    for (const [name, content] of Object.entries(changed)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    git("add", "--all");
    git("commit", "--quiet", "--message", "change");
  };
  const link = (name: string, target: string): void => {
    rmSync(join(dir, name), { force: true, recursive: true });
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(target, join(dir, name));
    commit({});
  };
  git("init", "--quiet", "--initial-branch=main");
  commit(files);
  return { url: `file://${dir}`, commit, link };
}

function hostFor(
  url: string,
  { more = {}, cli = "real" }: { more?: NodeJS.ProcessEnv; cli?: "real" | "succeeds" } = {},
) {
  const bin = tempDir();
  writeFileSync(join(bin, "docker"), STAND_IN_FOR_DOCKER);
  chmodSync(join(bin, "docker"), 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HTTP_PROXY: NOWHERE,
    HTTPS_PROXY: NOWHERE,
    ...more,
    PATH: `${bin}${delimiter}${process.env["PATH"]}`,
  };
  const cliRuns: Parameters<CommandRunner>[0][] = [];
  const runner: CommandRunner = async (spec) => {
    const own = { ...spec, env: spec.env ?? env, inheritStdio: false };
    if (spec.file !== "npx") return await defaultCommandRunner(own);
    cliRuns.push(spec);
    expect(spec.args.slice(0, 2)).toEqual(["--yes", DEVCONTAINERS_CLI]);
    if (cli === "succeeds") return { code: 0, stdout: "", stderr: "" };
    return await defaultCommandRunner({
      ...own,
      file: process.execPath,
      args: [CLI, ...spec.args.slice(2)],
    });
  };
  const calls = (): Call[] => {
    const log = join(bin, "calls.jsonl");
    if (!existsSync(log)) return [];
    const lines = readFileSync(log, "utf8").trim().split("\n");
    return lines.map((line) => JSON.parse(line) as Call);
  };
  const builds = (): Call[] => calls().filter(({ args }) => args[1] === "build");
  const out: string[] = [];
  const build = async (): Promise<{ failed: FailedTenant[]; built: number }> => {
    const before = builds().length;
    const container = { devcontainer: FILE };
    const failed = await buildTenantImages({
      tenants: [{ slug: "acme/widget", repoUrl: url, defaultBranch: "main", container }],
      orchestratorContainer: "phoebe-phoebe-1",
      rebuild: false,
      runner,
      env,
      io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
    });
    return { failed, built: builds().length - before };
  };
  return { build, builds, calls, cliRuns, out };
}

const json = (value: unknown): string => JSON.stringify(value);

const FEATURE = {
  ".devcontainer/hello/devcontainer-feature.json": json({
    id: "hello",
    version: "1.0.0",
    name: "Hello",
    options: { greeting: { type: "string", default: "" } },
    containerEnv: { FROM_FEATURE: "yes" },
  }),
  ".devcontainer/hello/install.sh": 'echo "$GREETING" > /greeting',
};

test("the tests run the release of the CLI that Phoebe runs", () => {
  const { devDependencies } = JSON.parse(
    readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"),
  ) as { devDependencies: Record<string, string> };
  expect(DEVCONTAINERS_CLI).toBe(`@devcontainers/cli@${devDependencies["@devcontainers/cli"]}`);
});

describe("a tenant's devcontainer.json, built by the real CLI", SLOW, () => {
  test("its image, features and containerEnv are in the tenant's image", async () => {
    const { url } = repository({
      ...FEATURE,
      [FILE]: `{ // the team's own
        "image": "debian:12",
        "features": { "./hello": { "greeting": "hi" } },
        "containerEnv": { "NODE_OPTIONS": "--max-old-space-size=8192", "ODD": "a \\"b\\" $HOME\\nc" },
      }`,
    });
    const host = hostFor(url);
    expect(await host.build()).toEqual({ failed: [], built: 2 });
    const [own, layer] = host.builds();

    expect(own!.args).toContain("_DEV_CONTAINERS_BASE_IMAGE=debian:12");
    expect(own!.args.join(" ")).toContain(`-t ${BASE}`);
    expect(own!.env).toMatchObject({ BUILDX_BUILDER: "desktop-linux" });
    expect(own!.dockerfile).toContain('ENV FROM_FEATURE="yes"');
    expect(own!.sentByTenantsBuild.join("\n")).toContain('GREETING="hi"');

    expect(layer!.args).toContain(`tenant=docker-image://${BASE}`);
    expect(layer!.args.join(" ")).toContain(`--tag ${IMAGE}`);
    expect(layer!.args).toContain("CONTAINER_ENV_0=--max-old-space-size=8192");
    expect(layer!.args).toContain('CONTAINER_ENV_1=a "b" $HOME\nc');
    const shipped = readFileSync(join(PACKAGE_ROOT, "src/runner/image/Dockerfile"), "utf8");
    expect(layer!.dockerfile.startsWith(shipped)).toBe(true);
    expect(layer!.dockerfile).toContain(
      'ARG CONTAINER_ENV_0\nENV NODE_OPTIONS="${CONTAINER_ENV_0}"',
    );
  });

  test("its build has the context, arguments and stage that the file names", async () => {
    const { url } = repository({
      "docker/Dockerfile": "FROM debian:12 AS dev\nFROM scratch AS other",
      "tool.txt": "from the repository",
      [FILE]: json({
        build: {
          dockerfile: "../docker/Dockerfile",
          context: "..",
          args: { VARIANT: "24" },
          target: "dev",
        },
      }),
    });
    const host = hostFor(url);
    expect(await host.build()).toEqual({ failed: [], built: 2 });
    const [own, layer] = host.builds();
    expect(own!.dockerfile).toContain("FROM debian:12 AS dev");
    expect(own!.args).toContain("VARIANT=24");
    expect(own!.args).toContain("_DEV_CONTAINERS_BASE_IMAGE=dev");
    expect(own!.sentByTenantsBuild).toContain("tool.txt\nfrom the repository");
    expect(layer!.dockerfile).not.toContain("CONTAINER_ENV_1");
  });

  test("the operator's variables reach neither the CLI nor the image", async () => {
    const wanted = "${localEnv:GH_TOKEN}${env:GH_TOKEN}${localEnv:HOME}";
    const { url } = repository({
      ...FEATURE,
      Dockerfile: "FROM debian:12\nARG STOLEN",
      [FILE]: json({
        build: { dockerfile: "../Dockerfile", args: { STOLEN: wanted } },
        features: { "./hello": { greeting: wanted } },
        containerEnv: { STOLEN: wanted },
        remoteEnv: { STOLEN: wanted },
      }),
    });
    const home = join(tempDir(), OPERATORS);
    mkdirSync(home);
    const secrets = { GH_TOKEN: OPERATORS, GITHUB_TOKEN: OPERATORS, ANTHROPIC_API_KEY: OPERATORS };
    const host = hostFor(url, { more: { ...secrets, HOME: home } });
    expect(await host.build()).toEqual({ failed: [], built: 2 });

    const [cli] = host.cliRuns;
    expect(cli!.env).toMatchObject({ HOME: home, HTTPS_PROXY: NOWHERE });
    for (const name of Object.keys(secrets)) expect(cli!.env).not.toHaveProperty(name);
    for (const { args, dockerfile, sentByTenantsBuild } of host.builds()) {
      expect(json([args, dockerfile, sentByTenantsBuild])).not.toContain(OPERATORS);
    }
  });

  test("none of its commands run, and what has no effect is said once per build", async () => {
    const ran = join(tempDir(), "ran");
    const commands = [
      "initializeCommand",
      "onCreateCommand",
      "updateContentCommand",
      "postCreateCommand",
      "postStartCommand",
      "postAttachCommand",
    ];
    const { url } = repository({
      [FILE]: json({
        image: "debian:12",
        name: "Widget",
        customizations: { vscode: {} },
        runArgs: ["--privileged"],
        ...Object.fromEntries(commands.map((name) => [name, `touch ${ran}`])),
      }),
    });
    const host = hostFor(url);
    expect(await host.build()).toEqual({ failed: [], built: 2 });
    expect(existsSync(ran)).toBe(false);
    expect(json(host.calls().map(({ args, dockerfile }) => [args, dockerfile]))).not.toContain(ran);
    const said = (): string[] => host.out.filter((line) => line.includes("no effect"));
    expect(said()).toEqual([
      `[phoebe] These fields in ${FILE} have no effect for acme/widget: ` +
        `runArgs, ${commands.join(", ")}.`,
    ]);
    expect(await host.build()).toEqual({ failed: [], built: 0 });
    expect(said()).toHaveLength(1);
  });

  test("a change to the file, its Dockerfile or its lock file builds it again", async () => {
    const build = { dockerfile: "Dockerfile" };
    const repo = repository({
      ".devcontainer/Dockerfile": "FROM debian:12",
      [FILE]: json({ build }),
      "tool.txt": "1",
    });
    const host = hostFor(repo.url, { cli: "succeeds" });
    expect((await host.build()).built).toBe(1);
    repo.commit({ "tool.txt": "2" });
    expect((await host.build()).built).toBe(0);
    const changes: Record<string, string>[] = [
      { [FILE]: json({ build, containerEnv: { A: "1" } }) },
      { ".devcontainer/Dockerfile": "FROM debian:13" },
      { [LOCK_FILE]: json({ features: {} }) },
      { [LOCK_FILE]: json({ features: { x: {} } }) },
    ];
    for (const changed of changes) {
      repo.commit(changed);
      expect(await host.build()).toEqual({ failed: [], built: 1 });
      expect((await host.build()).built).toBe(0);
    }
  });

  test("nothing is left on the host", async () => {
    const left = (): string[] =>
      readdirSync(tmpdir()).filter((name) =>
        /^(?:phoebe-tenant-image-|devcontainercli)/.test(name),
      );
    const before = left();
    const host = hostFor(repository({ [FILE]: json({ image: "debian:12" }) }).url);
    await host.build();
    expect(left()).toEqual(before);
    expect(host.calls().at(-1)!.args).toEqual(["image", "rm", BASE]);
  });
});

describe("a devcontainer.json that is refused builds nothing", SLOW, () => {
  const refusalOf = async (repo: { url: string }): Promise<string> => {
    const { failed, built } = await hostFor(repo.url).build();
    expect(built).toBe(0);
    return failed[0]!.reason;
  };

  test("a field that Phoebe refuses", async () => {
    const repo = repository({ [FILE]: json({ dockerComposeFile: "compose.yml" }) });
    expect(await refusalOf(repo)).toContain("`dockerComposeFile`");
  });

  test("a file, Dockerfile or lock file that is missing or a link", async () => {
    const outside = join(tempDir(), "file");
    writeFileSync(outside, json({ image: "debian:12" }));
    const repo = repository({ "tool.txt": "1" });
    expect(await refusalOf(repo)).toContain(`${FILE} is not a file`);
    repo.link(FILE, outside);
    expect(await refusalOf(repo)).toContain("`container.devcontainer` has to name a file");
    repo.link(FILE, "gone");
    rmSync(join(new URL(repo.url).pathname, FILE));
    repo.commit({ [FILE]: json({ build: { dockerfile: "../Dockerfile" } }) });
    expect(await refusalOf(repo)).toContain("`build.dockerfile` has to name a file");
    repo.commit({ Dockerfile: "FROM debian:12" });
    repo.link(LOCK_FILE, outside);
    expect(await refusalOf(repo)).toContain(`${LOCK_FILE} is not a file`);
    expect(readFileSync(outside, "utf8")).toBe(json({ image: "debian:12" }));
  });

  test("a context or a local feature that links to the host's files", async () => {
    const outside = tempDir();
    writeFileSync(join(outside, "private"), "the host's");
    const repo = repository({
      ...FEATURE,
      Dockerfile: "FROM debian:12",
      [FILE]: json({ build: { dockerfile: "../Dockerfile", context: "../app" } }),
    });
    repo.link("app", outside);
    expect(await refusalOf(repo)).toMatch(/^app is a link to a folder or to something outside/);
    repo.commit({ [FILE]: json({ image: "debian:12", features: { "./hello": {} } }) });
    for (const target of [join(outside, "private"), "../../app"]) {
      repo.link(".devcontainer/hello/data", target);
      expect(await refusalOf(repo)).toMatch(/^\.devcontainer\/hello\/data is a link/);
    }
  });
});

test(
  "the CLI gets ProgramFiles, where Docker for Windows finds Buildx, only when it is set",
  SLOW,
  async () => {
    const { url } = repository({ [FILE]: json({ image: "debian:12" }) });
    const environmentOfCli = async (ProgramFiles: string | undefined) => {
      const host = hostFor(url, { more: { ProgramFiles }, cli: "succeeds" });
      expect((await host.build()).failed).toEqual([]);
      return host.cliRuns[0]!.env;
    };
    const folder = "C:\\Program Files";
    expect(await environmentOfCli(folder)).toHaveProperty("ProgramFiles", folder);
    expect(await environmentOfCli(undefined)).not.toHaveProperty("ProgramFiles");
  },
);

test("a host without npx is told to install npm", async () => {
  const { url } = repository({ [FILE]: json({ image: "debian:12" }) });
  const failed = await buildTenantImages({
    tenants: [
      {
        slug: "acme/widget",
        repoUrl: url,
        defaultBranch: "main",
        container: { devcontainer: FILE },
      },
    ],
    orchestratorContainer: "phoebe-phoebe-1",
    rebuild: true,
    runner: async (spec) => {
      if (spec.file === "docker") return { code: 0, stdout: "x", stderr: "" };
      if (spec.file === "git") return await defaultCommandRunner(spec);
      return await defaultCommandRunner({ ...spec, file: "no-such-npx" });
    },
    io: { stdout: () => {}, stderr: () => {} },
  });
  expect(failed[0]!.reason).toContain("Install npm and run `phoebe start` again");
});
