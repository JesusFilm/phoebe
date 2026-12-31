import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { ContainerTenant } from "./container-tenants.ts";
import type { FailedTenant } from "./contracts/start-outcome.ts";
import { defaultCommandRunner, type CommandRunner } from "./deployment-compose.ts";
import { gitHubAuthEnv } from "./git-auth.ts";
import { buildTenantImages, tenantImageName } from "./tenant-image.ts";

const DOCKERFILE = "docker/dev.Dockerfile";
const ORCHESTRATOR = { container: "phoebe-phoebe-1", image: "phoebe-runtime:latest" };
const WIDGET = "phoebe-tenant:acme.widget";

type Repository = {
  readonly url: string;
  commit(files: Record<string, string>): void;
  git(...args: string[]): string;
};

function repository(files: Record<string, string>): Repository {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-tenant-image-repo-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
    });
  const commit = (changed: Record<string, string>): void => {
    for (const [name, content] of Object.entries(changed)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    git("add", "--all");
    git("commit", "--quiet", "--message", "change");
  };
  git("init", "--quiet", "--initial-branch=main");
  commit(files);
  return { url: `file://${dir}`, commit, git };
}

type Build = {
  readonly tag: string;
  readonly args: readonly string[];
  readonly contextFiles: readonly string[];
};

type Spec = Parameters<CommandRunner>[0];
function realGitAndFakeDocker(opts: { failing?: readonly string[] } = {}) {
  const images = new Map([[ORCHESTRATOR.image, { id: "sha256:orchestrator-1", label: "" }]]);
  const builds: Build[] = [];
  const specs: Spec[] = [];
  const said = { code: 0, stderr: "" };
  const unknown = { code: 1, stdout: "", stderr: "No such image" };

  const valueOf = (args: readonly string[], flag: string): string =>
    args[args.indexOf(flag) + 1] ?? "";
  const docker = ({ args }: Spec) => {
    const [command, action] = args;
    if (command === "context") return { ...said, stdout: "desktop-linux\n" };
    if (command === "container") return { ...said, stdout: `${ORCHESTRATOR.image}\n` };
    if (command === "image" && action === "rm") {
      return images.delete(args[2]!) ? { ...said, stdout: "" } : unknown;
    }
    if (command === "image") {
      const image = images.get(args.at(-1)!);
      if (image === undefined) return unknown;
      return { ...said, stdout: valueOf(args, "--format") === "{{.Id}}" ? image.id : image.label };
    }
    const tag = valueOf(args, "--tag");
    const isTenants = tag.startsWith("phoebe-tenant-base:");
    const context = args.at(-1)!;
    if (isTenants) expect(existsSync(valueOf(args, "--file"))).toBe(true);
    const contextFiles = isTenants
      ? (readdirSync(context, { recursive: true }) as string[]).sort()
      : [];
    builds.push({ tag, args, contextFiles });
    if (opts.failing?.includes(tag) === true) return { code: 1, stdout: "", stderr: "" };
    const label = valueOf(args, "--label").replace("phoebe.made-from=", "");
    images.set(tag, { id: `sha256:${tag}`, label });
    return { ...said, stdout: "" };
  };
  const runner: CommandRunner = async (spec) => {
    specs.push(spec);
    return spec.file === "docker" ? docker(spec) : await defaultCommandRunner(spec);
  };

  const out: string[] = [];
  const build = async (
    tenants: readonly ContainerTenant[],
    rebuild = false,
    env?: NodeJS.ProcessEnv,
    packageRoot?: string,
  ): Promise<{ failed: FailedTenant[]; built: string[] }> => {
    const before = builds.length;
    const failed = await buildTenantImages({
      tenants,
      orchestratorContainer: ORCHESTRATOR.container,
      rebuild,
      runner,
      ...(env === undefined ? {} : { env }),
      ...(packageRoot === undefined ? {} : { packageRoot }),
      io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
    });
    return { failed, built: builds.slice(before).map(({ tag }) => tag) };
  };
  return { images, builds, specs, out, build };
}

function tenantOf(url: string, own: Partial<ContainerTenant> = {}): ContainerTenant {
  return {
    slug: "acme/widget",
    repoUrl: url,
    defaultBranch: "main",
    container: { dockerfile: DOCKERFILE },
    ...own,
  };
}

const WHOLE_BUILD = ["phoebe-tenant-base:acme.widget", WIDGET];
const NO_BUILD: string[] = [];

test("the image keeps a record of the file, the stage and the blob it was made from", async () => {
  const { url, git } = repository({ [DOCKERFILE]: "FROM debian:12 AS dev\n" });
  const host = realGitAndFakeDocker();
  await host.build([
    tenantOf(url, { container: { dockerfile: `./${DOCKERFILE}`, target: "dev" } }),
  ]);
  const { args } = host.builds.at(-1)!;
  const record = args.find((arg) => arg.startsWith("CONTAINER_ENV_0="))!.slice(16);
  expect(JSON.parse(record)).toEqual({
    file: DOCKERFILE,
    target: "dev",
    files: { [DOCKERFILE]: git("rev-parse", `main:${DOCKERFILE}`).trim() },
  });
});

test("a caller that is a bundle names the folder that Phoebe's part is built from", async () => {
  const { url } = repository({ [DOCKERFILE]: "FROM debian:12" });
  const packageRoot = mkdtempSync(join(tmpdir(), "phoebe-package-"));
  onTestFinished(() => rmSync(packageRoot, { recursive: true, force: true }));
  writeFileSync(join(packageRoot, "package.json"), "{}");
  const image = join("src", "runner", "image");
  cpSync(join(import.meta.dirname, "runner", "image"), join(packageRoot, image), {
    recursive: true,
  });
  const host = realGitAndFakeDocker();
  expect((await host.build([tenantOf(url)], false, undefined, packageRoot)).built).toEqual(
    WHOLE_BUILD,
  );
  expect(host.builds.at(-1)!.args.at(-1)).toBe(packageRoot);
});

describe("what a tenant's image is built from", () => {
  test("the files on the default branch alone, with nothing of git", async () => {
    const repo = repository({ [DOCKERFILE]: "FROM debian:12", "tool.txt": "1" });
    repo.git("switch", "--quiet", "--create", "feature");
    repo.commit({ "only-on-feature.txt": "x", [DOCKERFILE]: "FROM evil" });
    writeFileSync(join(new URL(repo.url).pathname, ".env"), "GH_TOKEN=operators");

    const host = realGitAndFakeDocker();
    expect(await host.build([tenantOf(repo.url)])).toEqual({ failed: [], built: WHOLE_BUILD });
    expect(host.builds[0]!.contextFiles).toEqual(["docker", DOCKERFILE, "tool.txt"]);
  });

  test("a download that asks for all the files at once", async () => {
    const files = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`file-${n}`, `content ${n}`]));
    const repo = repository({ [DOCKERFILE]: "FROM debian:12", ...files });
    repo.git("config", "uploadpack.allowFilter", "true");
    repo.git("config", "uploadpack.allowAnySHA1InWant", "true");
    const trace = join(new URL(repo.url).pathname, "trace.log");
    const host = realGitAndFakeDocker();
    await host.build([tenantOf(repo.url)], false, { ...process.env, GIT_TRACE: trace });
    expect(host.builds[0]!.contextFiles).toEqual(["docker", DOCKERFILE, ...Object.keys(files)]);
    const downloads = readFileSync(trace, "utf8").match(/built-in: git fetch /g);
    expect(downloads).toHaveLength(2);
  });

  test("the stage that the config names", async () => {
    const repo = repository({ [DOCKERFILE]: "FROM debian:12 AS dev" });
    const host = realGitAndFakeDocker();
    await host.build([
      tenantOf(repo.url, { container: { dockerfile: DOCKERFILE, target: "dev" } }),
    ]);
    expect(host.builds[0]!.args.join(" ")).toContain("--target dev");
    expect(host.builds[1]!.args).not.toContain("--target");
  });

  test("the CLIs of the finished orchestrator image, which is neither built nor changed", async () => {
    const host = realGitAndFakeDocker();
    const before = host.images.get(ORCHESTRATOR.image);
    await host.build([tenantOf(repository({ [DOCKERFILE]: "FROM debian:12" }).url)]);
    const [, layer] = host.builds;
    expect(layer!.args).toContain("tenant=docker-image://phoebe-tenant-base:acme.widget");
    expect(layer!.args).toContain(`orchestrator=docker-image://${ORCHESTRATOR.image}`);
    expect(host.images.get(ORCHESTRATOR.image)).toBe(before);
    expect(host.specs.some(({ args }) => args.includes("compose"))).toBe(false);
  });

  test("the builder that sees this machine's images, whichever one is selected", async () => {
    const host = realGitAndFakeDocker();
    await host.build([tenantOf(repository({ [DOCKERFILE]: "FROM debian:12" }).url)]);
    for (const { args } of host.builds) {
      expect(args.slice(0, 4)).toEqual(["buildx", "build", "--builder", "desktop-linux"]);
    }
  });

  test("a download that uses the tenant's token and keeps it out of the arguments", async () => {
    const repo = repository({ [DOCKERFILE]: "FROM debian:12" });
    const host = realGitAndFakeDocker();
    await host.build([tenantOf(repo.url, { token: "tenants-own" })]);
    const fetch = host.specs.find(({ args }) => args.includes("fetch"))!;
    expect(fetch.env).toMatchObject(gitHubAuthEnv("tenants-own"));
    expect(JSON.stringify(host.specs.map(({ args }) => args))).not.toContain("tenants-own");
    for (const { file, env } of host.specs) {
      if (file === "docker") expect(env).toBeUndefined();
    }
  });

  test("nothing is left behind but the image", async () => {
    const own = mkdtempSync(join(tmpdir(), "phoebe-own-tmp-"));
    vi.stubEnv("TMPDIR", own);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(own, { recursive: true, force: true });
    });
    const folders = (): string[] =>
      readdirSync(own).filter((name) => /^phoebe-tenant-image-(?!repo-)/.test(name));
    const host = realGitAndFakeDocker({ failing: ["phoebe-tenant:acme.broken"] });
    const { url } = repository({ [DOCKERFILE]: "FROM debian:12" });
    await host.build([tenantOf(url), tenantOf(url, { slug: "acme/broken" })]);
    expect([...host.images.keys()]).toEqual([ORCHESTRATOR.image, WIDGET]);
    expect(folders()).toEqual([]);
  });
});

describe("when a tenant's image is built again", () => {
  async function builtOnce() {
    const repo = repository({ [DOCKERFILE]: "FROM debian:12", "tool.txt": "1" });
    const host = realGitAndFakeDocker();
    const tenant = tenantOf(repo.url);
    await host.build([tenant]);
    return { repo, host, tenant };
  }

  test("not when nothing changed, or only a file beside the Dockerfile", async () => {
    const { repo, host, tenant } = await builtOnce();
    expect((await host.build([tenant])).built).toEqual(NO_BUILD);
    repo.commit({ "tool.txt": "2" });
    expect((await host.build([tenant])).built).toEqual(NO_BUILD);
    expect(host.out.at(-1)).toContain("up to date");
  });

  test("when it is missing", async () => {
    const { host, tenant } = await builtOnce();
    host.images.delete(WIDGET);
    expect((await host.build([tenant])).built).toEqual(WHOLE_BUILD);
  });

  test("when the Dockerfile changed on the default branch", async () => {
    const { repo, host, tenant } = await builtOnce();
    repo.commit({ [DOCKERFILE]: "FROM debian:13" });
    expect((await host.build([tenant])).built).toEqual(WHOLE_BUILD);
    expect((await host.build([tenant])).built).toEqual(NO_BUILD);
  });

  test("when the orchestrator's image changed", async () => {
    const { host, tenant } = await builtOnce();
    host.images.set(ORCHESTRATOR.image, { id: "sha256:orchestrator-2", label: "" });
    expect((await host.build([tenant])).built).toEqual(WHOLE_BUILD);
  });

  test("when the config names another stage", async () => {
    const { host, tenant } = await builtOnce();
    const container = { dockerfile: DOCKERFILE, target: "dev" };
    expect((await host.build([{ ...tenant, container }])).built).toEqual(WHOLE_BUILD);
  });

  test("when a rebuild is asked for", async () => {
    const { host, tenant } = await builtOnce();
    expect((await host.build([tenant], true)).built).toEqual(WHOLE_BUILD);
  });
});

describe("a tenant whose image cannot be built", () => {
  test("is named with the reason, and the next one is built", async () => {
    const { url } = repository({ [DOCKERFILE]: "FROM debian:12" });
    const host = realGitAndFakeDocker({ failing: ["phoebe-tenant-base:acme.broken"] });
    const { failed, built } = await host.build([
      tenantOf(url, { slug: "acme/broken" }),
      tenantOf(url),
    ]);
    expect(failed).toEqual([
      { tenant: "acme/broken", reason: expect.stringContaining(`${DOCKERFILE} did not build`) },
    ]);
    expect(built).toEqual(["phoebe-tenant-base:acme.broken", ...WHOLE_BUILD]);
  });

  test("fails when the default branch has no such file, or a link in its place", async () => {
    const repo = repository({ "Dockerfile.real": "FROM debian:12" });
    execFileSync("ln", ["-s", "/etc/hostname", join(new URL(repo.url).pathname, "Dockerfile")]);
    repo.commit({});
    const host = realGitAndFakeDocker();
    for (const dockerfile of ["Dockerfile", "missing/Dockerfile"]) {
      const { failed, built } = await host.build([
        tenantOf(repo.url, { container: { dockerfile } }),
      ]);
      expect(failed[0]!.reason).toContain(`${dockerfile} is not a file on acme/widget's default`);
      expect(built).toEqual(NO_BUILD);
    }
  });

  test("fails when the default branch does not exist, also when a tag has its name", async () => {
    const repo = repository({ [DOCKERFILE]: "FROM debian:12" });
    repo.git("tag", "release");
    const { failed, built } = await realGitAndFakeDocker().build([
      tenantOf(repo.url, { defaultBranch: "release" }),
    ]);
    expect(failed[0]!.reason).toContain("refs/heads/release");
    expect(built).toEqual(NO_BUILD);
  });
});

test("an image's tag is a valid one for any repository GitHub allows", () => {
  const valid = /^phoebe-tenant:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
  for (const slug of ["Acme/.github", "acme/a__b..c-", `${"a".repeat(39)}/${"b".repeat(100)}`]) {
    expect(tenantImageName(slug)).toMatch(valid);
  }
});
