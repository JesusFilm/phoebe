import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { CommandRunner } from "./deployment-compose.ts";
import type { DevcontainerFile } from "./devcontainer-file.ts";

/** The release of the Dev Containers CLI that builds a tenant's `devcontainer.json`. */
export const DEVCONTAINERS_CLI = "@devcontainers/cli@0.93.0";

const LOCAL_FEATURES = ".devcontainer";

const NEEDED_BY_DOCKER = [
  "PATH",
  "HOME",
  "ProgramFiles",
  "XDG_RUNTIME_DIR",
  "SSH_AUTH_SOCK",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS",
  "DOCKER_TLS_VERIFY",
  "DOCKER_API_VERSION",
  "BUILDX_CONFIG",
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
];

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function leadsOutside(files: string, path: string): boolean {
  const real = realPath(join(files, path));
  if (real === null) return false;
  const way = relative(realpathSync(files), real);
  return way === ".." || way.startsWith(`..${sep}`) || isAbsolute(way);
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function linksIn(files: string, folder: string): string[] {
  if (!isFolder(join(files, folder))) return [];
  return readdirSync(join(files, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink())
    .map((entry) => relative(files, join(entry.parentPath, entry.name)));
}

function assertStaysInside(files: string, { context, hasFeatures }: DevcontainerFile): void {
  const folders = [
    ...(context === null ? [] : [context]),
    ...(hasFeatures ? [LOCAL_FEATURES] : []),
  ];
  const outside = folders.find((path) => leadsOutside(files, path));
  const link = hasFeatures
    ? linksIn(files, LOCAL_FEATURES).find(
        (path) => leadsOutside(files, path) || isFolder(join(files, path)),
      )
    : undefined;
  const refused = outside ?? link;
  if (refused === undefined) return;
  throw new Error(
    `${refused} is a link to a folder or to something outside the repository. The build could read ` +
      `this machine's files through it. Put the files themselves there in place of the link.`,
  );
}

/**
 * Build the `devcontainer.json` at `path` in `files`, a download of the
 * repository, as the image `tag`. The CLI gets a file with nothing but what
 * Phoebe uses, and an environment with nothing but what Docker needs. `scratch`
 * is a folder to make for what the CLI and npm write, and `builder` is the Buildx
 * builder to use.
 */
export async function buildDevcontainer(opts: {
  readonly file: DevcontainerFile;
  readonly path: string;
  readonly files: string;
  readonly scratch: string;
  readonly tag: string;
  readonly builder: string;
  readonly runner: CommandRunner;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const { file, path, files, scratch, tag, builder, runner, env } = opts;
  assertStaysInside(files, file);
  writeFileSync(join(files, path), file.reduced);
  mkdirSync(scratch);
  writeFileSync(join(scratch, "package.json"), "{}\n");

  const needed = NEEDED_BY_DOCKER.filter((name) => env[name] !== undefined);
  const build = runner({
    file: "npx",
    args: [
      "--yes",
      DEVCONTAINERS_CLI,
      "build",
      "--oci-auth-hardening",
      "--workspace-folder",
      files,
      "--config",
      join(files, path),
      "--image-name",
      tag,
    ],
    cwd: scratch,
    env: {
      ...Object.fromEntries(needed.map((name) => [name, env[name]])),
      TMPDIR: scratch,
      BUILDX_BUILDER: builder,
    },
    inheritStdio: true,
  });
  const { code } = await build.catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    throw new Error(
      "`npx` is not on this machine's PATH, and Phoebe runs the Dev Containers CLI with it. " +
        "Install npm and run `phoebe start` again.",
      { cause: error },
    );
  });
  if (code !== 0) throw new Error(`${path} did not build. The output above says why.`);
}

/**
 * The arguments that name `dockerfile` for a build, with `variables` set in the
 * image it makes. Values go in as build arguments, so that Docker takes them as
 * they are. `folder` holds the changed Dockerfile when there is one.
 */
export function withVariables(
  dockerfile: string,
  variables: Readonly<Record<string, string>>,
  folder: string,
): string[] {
  const entries = Object.entries(variables);
  if (entries.length === 0) return ["--file", dockerfile];
  const lines = entries.map(
    ([name], at) => `ARG CONTAINER_ENV_${at}\nENV ${name}="\${CONTAINER_ENV_${at}}"\n`,
  );
  const changed = join(folder, "Dockerfile");
  writeFileSync(changed, `${readFileSync(dockerfile, "utf8")}\n${lines.join("")}`);
  copyFileSync(`${dockerfile}.dockerignore`, `${changed}.dockerignore`);
  return [
    ...["--file", changed],
    ...entries.flatMap(([, value], at) => ["--build-arg", `CONTAINER_ENV_${at}=${value}`]),
  ];
}
