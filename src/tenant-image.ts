import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { ContainerTenant } from "./container-tenants.ts";
import type { FailedTenant } from "./contracts/start-outcome.ts";
import type { VerbIo } from "./contracts/verb-io.ts";
import type { CommandRunner } from "./deployment-compose.ts";
import { buildDevcontainer, withVariables } from "./devcontainer-build.ts";
import { lockFileOf, readDevcontainerFile } from "./devcontainer-file.ts";
import { gitHubAuthEnv, stripUrlCredentials } from "./git-auth.ts";
import { IMAGE_RECORD_ENV, type ImageRecord } from "./image-record.ts";
import { moduleDirOf, resolvePackageResource } from "./package-resource.ts";

const MADE_FROM_LABEL = "phoebe.made-from";
const MAX_TAG_LENGTH = 128;
const REGULAR_FILE = /^100(?:644|755) blob ([0-9a-f]+)\t/;

export type TenantImageBuild = {
  readonly tenants: readonly ContainerTenant[];
  /** The orchestrator's container. The provider CLIs are copied from the image it names. */
  readonly orchestratorContainer: string;
  /** Build every image, also one that is up to date. */
  readonly rebuild: boolean;
  readonly runner: CommandRunner;
  readonly io: VerbIo;
  readonly env?: NodeJS.ProcessEnv;
  /** The folder with Phoebe's `package.json` and `src`. Default is the package this module is in. */
  readonly packageRoot?: string;
};

type Tools = {
  readonly outputOf: (
    file: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => Promise<string>;
  readonly localBuilder: () => Promise<string>;
  readonly buildImage: (what: string, args: readonly string[]) => Promise<void>;
};

type Download = {
  readonly blobAt: (path: string, namedBy: string) => Promise<string | null>;
  readonly requiredBlobAt: (path: string, namedBy: string) => Promise<string>;
  readonly textOf: (blob: string) => Promise<string>;
  readonly exportFiles: () => Promise<string>;
};

type TenantsOwnImage = {
  readonly madeFrom: ImageRecord;
  readonly variables: Readonly<Record<string, string>>;
  readonly ignored: readonly string[];
  readonly build: (files: string, tag: string) => Promise<void>;
};

type OrchestratorImage = { readonly name: string; readonly id: string };

function tagOf(slug: string): string {
  return slug.replace("/", ".").slice(0, MAX_TAG_LENGTH);
}

/** The image a tenant's container runs. */
export function tenantImageName(slug: string): string {
  return `phoebe-tenant:${tagOf(slug)}`;
}

function toolsOf({ runner, env }: TenantImageBuild): Tools {
  const withEnv = (set: NodeJS.ProcessEnv | undefined) => (set === undefined ? {} : { env: set });
  const outputOf: Tools["outputOf"] = async (file, args, commandEnv = env) => {
    const { code, stdout, stderr } = await runner({ file, args, ...withEnv(commandEnv) });
    if (code === 0) return stdout.trim();
    throw new Error(stderr.trim() || stdout.trim() || `\`${file} ${args[0]}\` exited ${code}.`);
  };
  const localBuilder = (): Promise<string> => outputOf("docker", ["context", "show"]);
  return {
    outputOf,
    localBuilder,
    buildImage: async (what, args) => {
      const { code } = await runner({
        file: "docker",
        args: ["buildx", "build", "--builder", await localBuilder(), ...args],
        inheritStdio: true,
        ...withEnv(env),
      });
      if (code !== 0) throw new Error(`${what} did not build. Docker's output above says why.`);
    },
  };
}

async function downloadDefaultBranch(
  { outputOf }: Tools,
  tenant: ContainerTenant,
  folder: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<Download> {
  const { slug, defaultBranch, token } = tenant;
  const gitDir = join(folder, "repository.git");
  const env = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: "0",
    ...(token === undefined ? {} : gitHubAuthEnv(token, baseEnv)),
  };
  const git = (...args: string[]): Promise<string> =>
    outputOf(
      "git",
      [
        "--git-dir",
        gitDir,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        ...args,
      ],
      env,
    );

  await git("init", "--quiet", "--bare");
  await git("remote", "add", "origin", stripUrlCredentials(tenant.repoUrl));
  await git(
    "fetch",
    "--quiet",
    "--depth=1",
    "--no-tags",
    "--filter=blob:none",
    "origin",
    `refs/heads/${defaultBranch}`,
  );
  const blobAt: Download["blobAt"] = async (path, namedBy) => {
    const entry = await git("ls-tree", "FETCH_HEAD", "--", posix.normalize(path));
    if (entry === "") return null;
    const blob = REGULAR_FILE.exec(entry)?.[1];
    if (blob !== undefined) return blob;
    throw new Error(notAFile(path, namedBy));
  };
  const notAFile = (path: string, namedBy: string): string =>
    `${posix.normalize(path)} is not a file on ${slug}'s default branch, ${defaultBranch}. ` +
    `${namedBy} has to name a file that is there, and not a link to one.`;
  return {
    blobAt,
    requiredBlobAt: async (path, namedBy) => {
      const blob = await blobAt(path, namedBy);
      if (blob === null) throw new Error(notAFile(path, namedBy));
      return blob;
    },
    textOf: (blob) => git("cat-file", "blob", blob),
    exportFiles: async () => {
      const files = join(folder, "files");
      mkdirSync(files);
      await git(
        "-c",
        "core.autocrlf=false",
        "--work-tree",
        files,
        "read-tree",
        "--reset",
        "-u",
        "FETCH_HEAD",
      );
      return files;
    },
  };
}

async function finishedOrchestratorImage(
  { outputOf }: Tools,
  container: string,
): Promise<OrchestratorImage> {
  const inspect = (kind: string, format: string, name: string): Promise<string> =>
    outputOf("docker", [kind, "inspect", "--format", format, name]);
  const name = await inspect("container", "{{.Config.Image}}", container);
  return { name, id: await inspect("image", "{{.Id}}", name) };
}

async function fromDockerfile(
  { buildImage }: Tools,
  download: Download,
  { dockerfile, target }: { readonly dockerfile: string; readonly target?: string },
): Promise<TenantsOwnImage> {
  const path = posix.normalize(dockerfile);
  const blob = await download.requiredBlobAt(path, "`container.dockerfile`");
  return {
    madeFrom: { file: path, target: target ?? null, files: { [path]: blob } },
    variables: {},
    ignored: [],
    build: async (files, tag) =>
      await buildImage(dockerfile, [
        ...["--tag", tag, "--file", join(files, dockerfile)],
        ...(target === undefined ? [] : ["--target", target]),
        files,
      ]),
  };
}

async function fromDevcontainer(
  tools: Tools,
  download: Download,
  devcontainer: string,
  opts: Pick<TenantImageBuild, "runner" | "env"> & { readonly scratch: string },
): Promise<TenantsOwnImage> {
  const path = posix.normalize(devcontainer);
  const blob = await download.requiredBlobAt(path, "`container.devcontainer`");
  const file = readDevcontainerFile(await download.textOf(blob), path);
  const { dockerfile, containerEnv, ignored } = file;
  const lockFile = lockFileOf(path);
  return {
    madeFrom: {
      file: path,
      target: null,
      files: {
        [path]: blob,
        ...(dockerfile && {
          [posix.normalize(dockerfile)]: await download.requiredBlobAt(
            dockerfile,
            "`build.dockerfile`",
          ),
        }),
        [lockFile]: await download.blobAt(lockFile, "The lock file's path"),
      },
    },
    variables: containerEnv,
    ignored,
    build: async (files, tag) =>
      await buildDevcontainer({
        file,
        path,
        files,
        tag,
        scratch: opts.scratch,
        builder: await tools.localBuilder(),
        runner: opts.runner,
        env: opts.env ?? process.env,
      }),
  };
}

async function reasonToBuild(
  { outputOf }: Tools,
  image: string,
  wanted: string,
  rebuild: boolean,
): Promise<string | null> {
  if (rebuild) return "--build was given";
  const format = `{{index .Config.Labels "${MADE_FROM_LABEL}"}}`;
  try {
    const actual = await outputOf("docker", ["image", "inspect", "--format", format, image]);
    return actual === wanted ? null : "what it is made from changed";
  } catch {
    return "there is none yet";
  }
}

async function bringUpToDate(
  tenant: ContainerTenant,
  opts: TenantImageBuild,
  folder: string,
): Promise<void> {
  const { slug, defaultBranch, container } = tenant;
  const { io } = opts;
  const tools = toolsOf(opts);
  const packageRoot =
    opts.packageRoot ??
    dirname(resolvePackageResource("package.json", moduleDirOf(import.meta.url)));

  io.stdout(`[phoebe] Checking the image of ${slug} against its default branch, ${defaultBranch}.`);
  const orchestrator = await finishedOrchestratorImage(tools, opts.orchestratorContainer);
  const download = await downloadDefaultBranch(tools, tenant, folder, opts.env ?? process.env);
  const image = tenantImageName(slug);
  const own =
    container.devcontainer === undefined
      ? await fromDockerfile(tools, download, container)
      : await fromDevcontainer(tools, download, container.devcontainer, {
          ...opts,
          scratch: join(folder, "scratch"),
        });
  const parts = [
    own.madeFrom,
    orchestrator.id,
    readFileSync(join(packageRoot, "package.json"), "utf8"),
  ];
  const wanted = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const reason = await reasonToBuild(tools, image, wanted, opts.rebuild);
  if (reason === null) {
    io.stdout(`[phoebe] The image of ${slug} is up to date.`);
    return;
  }

  if (own.ignored.length > 0) {
    io.stdout(
      `[phoebe] These fields in ${container.devcontainer} have no effect for ${slug}: ` +
        `${own.ignored.join(", ")}.`,
    );
  }
  io.stdout(`[phoebe] Building the image of ${slug}, because ${reason}. Docker's output follows:`);
  const base = `phoebe-tenant-base:${tagOf(slug)}`;
  const files = await download.exportFiles();
  try {
    await own.build(files, base);
    await tools.buildImage("What Phoebe adds to the image", [
      ...["--tag", image, "--label", `${MADE_FROM_LABEL}=${wanted}`],
      ...withVariables(
        join(packageRoot, "src", "runner", "image", "Dockerfile"),
        { ...own.variables, [IMAGE_RECORD_ENV]: JSON.stringify(own.madeFrom) },
        folder,
      ),
      ...["--build-context", `tenant=docker-image://${base}`],
      ...["--build-context", `orchestrator=docker-image://${orchestrator.name}`],
      packageRoot,
    ]);
  } finally {
    await opts.runner({ file: "docker", args: ["image", "rm", base] });
  }
  io.stdout(`[phoebe] Built the image of ${slug}.`);
}

/**
 * Bring the image of each tenant with a container of its own up to date: the
 * tenant's Dockerfile or `devcontainer.json`, built from its default branch on
 * GitHub, with the runner and the provider CLIs on top. Each is built by itself,
 * so one that fails does not stop the next. Returns those that failed.
 */
export async function buildTenantImages(opts: TenantImageBuild): Promise<FailedTenant[]> {
  const failed: FailedTenant[] = [];
  for (const tenant of opts.tenants) {
    const folder = mkdtempSync(join(tmpdir(), "phoebe-tenant-image-"));
    try {
      await bringUpToDate(tenant, opts, folder);
    } catch (error) {
      failed.push({ tenant: tenant.slug, reason: (error as Error).message });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  return failed;
}
