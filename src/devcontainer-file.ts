import { posix, win32 } from "node:path";

const COMMENT_OR_STRING = /"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMA_OR_STRING = /"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g;
const LOCAL_VARIABLE = /\$\{(?:localEnv|env)(?::[^{}:]*(?::([^{}]*))?)?\}/g;
const SET_AT_RUN_TIME =
  /\$\{(?:(?:local|container)WorkspaceFolder(?:Basename)?|devcontainerId|containerEnv:[^}]*)\}/;

const IMAGE_NAME = /^[A-Za-z0-9][\w./:@-]*$/;
const STAGE_NAME = /^[A-Za-z0-9][\w.-]*$/;
const VARIABLE_NAME = /^[A-Za-z_]\w*$/;

const EDITOR_ONLY = [
  "$schema",
  "name",
  "customizations",
  "extensions",
  "settings",
  "devPort",
  "forwardPorts",
  "portsAttributes",
  "otherPortsAttributes",
];
const USED_WITH_ANY_BASE = ["features", "overrideFeatureInstallOrder", "containerEnv"];
const USED_IN_BUILD = ["dockerfile", "context", "args", "target", "cacheFrom"];

/** What Phoebe takes from a `devcontainer.json`. Paths are relative to the repository root. */
export type DevcontainerFile = {
  /** The Dockerfile that `build` names, or null for a file that names an `image`. */
  readonly dockerfile: string | null;
  /** The build context, or null when the file sets none. */
  readonly context: string | null;
  readonly hasFeatures: boolean;
  readonly containerEnv: Readonly<Record<string, string>>;
  /** Fields that have no effect, apart from those that only an editor reads. */
  readonly ignored: readonly string[];
  /** The file for the Dev Containers CLI to build: the fields Phoebe uses and no others. */
  readonly reduced: string;
};

type Fields = Readonly<Record<string, unknown>>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutLocalVariables(text: string): string {
  let before: string;
  let after = text;
  do {
    before = after;
    after = before.replace(LOCAL_VARIABLE, (_, fallback: string | undefined) => fallback ?? "");
  } while (after !== before);
  return after;
}

function parsed(text: string): unknown {
  const plain = text
    .replace(/^\uFEFF/, "")
    .replace(COMMENT_OR_STRING, (found) => (found.startsWith('"') ? found : " "))
    .replace(TRAILING_COMMA_OR_STRING, (found) => (found === "," ? "" : found));
  return JSON.parse(plain, (_, value: unknown) =>
    typeof value === "string" ? withoutLocalVariables(value) : value,
  );
}

/** Where the Dev Containers CLI keeps the lock file of the `devcontainer.json` at `path`. */
export function lockFileOf(path: string): string {
  const name = posix.basename(path).startsWith(".")
    ? ".devcontainer-lock.json"
    : "devcontainer-lock.json";
  return posix.join(posix.dirname(path), name);
}

/**
 * Read the `devcontainer.json` at `path` in a repository. Throws an error that
 * names the field and the fix when it holds something Phoebe refuses. The
 * operator's variables read as empty, or as the default the file gives.
 */
export function readDevcontainerFile(text: string, path: string): DevcontainerFile {
  const refuse = (message: string): never => {
    throw new Error(`${path} cannot be used. ${message}`);
  };

  const fieldsIn = (value: unknown, field: string): Fields => {
    if (value === undefined) return {};
    return isFields(value) ? value : refuse(`\`${field}\` has to be an object.`);
  };
  const stringsIn = (value: unknown, field: string): Record<string, string> => {
    const entries = Object.entries(fieldsIn(value, field)).map(([name, held]) =>
      typeof held === "string"
        ? ([name, held] as const)
        : refuse(`\`${field}.${name}\` has to be a string. Put its value in quotes.`),
    );
    return Object.fromEntries(entries);
  };
  const matching = (value: unknown, field: string, shape: RegExp, what: string): string =>
    typeof value === "string" && shape.test(value)
      ? value
      : refuse(`\`${field}\` has to name ${what} (got ${JSON.stringify(value)}).`);
  const insideRepository = (value: unknown, field: string): string => {
    if (typeof value !== "string" || value.trim() === "") {
      return refuse(`\`${field}\` has to be a path (got ${JSON.stringify(value)}).`);
    }
    const resolved = posix.join(posix.dirname(path), value);
    if (win32.isAbsolute(value) || value.includes("\\") || /^\.\.(?:\/|$)/.test(resolved)) {
      return refuse(
        `\`${field}\` leads outside the repository (${JSON.stringify(value)}). Move what it names ` +
          `into the repository, and give its path relative to ${path}, with "/" between folders.`,
      );
    }
    return resolved.replace(/(?<=.)\/$/, "");
  };

  let file: unknown;
  try {
    file = parsed(text);
  } catch (error) {
    return refuse(`It is not valid JSON: ${(error as Error).message}`);
  }
  if (!isFields(file)) return refuse("It has to hold one JSON object.");

  if (file["dockerComposeFile"] !== undefined) {
    refuse(
      `\`dockerComposeFile\` describes several containers, and a tenant has one. Point ` +
        `\`container.devcontainer\` at a file that uses \`image\` or \`build.dockerfile\`, or set ` +
        `\`container.dockerfile\` in its place.`,
    );
  }
  const build: Fields = {
    ...(file["dockerFile"] === undefined ? {} : { dockerfile: file["dockerFile"] }),
    ...(file["context"] === undefined ? {} : { context: file["context"] }),
    ...fieldsIn(file["build"], "build"),
  };
  if (build["options"] !== undefined) {
    refuse(
      `\`build.options\` can give the build access to the host. Remove it, and set what the build ` +
        `needs in the Dockerfile or in \`build.args\`.`,
    );
  }

  const features = fieldsIn(file["features"], "features");
  for (const feature of Object.keys(features)) {
    const isPath = feature.startsWith(".") || win32.isAbsolute(feature) || feature.includes("\\");
    if (isPath) insideRepository(feature, `features["${feature}"]`);
  }

  const hasDockerfile = build["dockerfile"] !== undefined;
  if (!hasDockerfile && file["image"] === undefined) {
    refuse("It names nothing to build from. Set `image` or `build.dockerfile`.");
  }
  const dockerfile = hasDockerfile
    ? insideRepository(build["dockerfile"], "build.dockerfile")
    : null;
  const hasContext = hasDockerfile && build["context"] !== undefined;
  const context = hasContext ? insideRepository(build["context"], "build.context") : null;
  const base = hasDockerfile
    ? {
        build: {
          dockerfile: build["dockerfile"],
          context: build["context"],
          args: stringsIn(build["args"], "build.args"),
          ...(build["target"] === undefined
            ? {}
            : { target: matching(build["target"], "build.target", STAGE_NAME, "a build stage") }),
          cacheFrom: [build["cacheFrom"] ?? []]
            .flat()
            .map((image) => matching(image, "build.cacheFrom", IMAGE_NAME, "images")),
        },
      }
    : { image: matching(file["image"], "image", IMAGE_NAME, "an image") };

  const containerEnv: Record<string, string> = {};
  const unset: string[] = [];
  for (const [name, value] of Object.entries(stringsIn(file["containerEnv"], "containerEnv"))) {
    matching(name, "containerEnv", VARIABLE_NAME, "variables with letters, digits and _ alone");
    if (SET_AT_RUN_TIME.test(value)) unset.push(`containerEnv.${name}`);
    else containerEnv[name] = value;
  }

  const used = [
    ...EDITOR_ONLY,
    ...USED_WITH_ANY_BASE,
    ...(hasDockerfile ? ["build", "dockerFile", "context"] : ["image"]),
  ];
  const ignored = [
    ...Object.keys(file).filter((field) => !used.includes(field)),
    ...(hasDockerfile ? Object.keys(build) : [])
      .filter((field) => !USED_IN_BUILD.includes(field))
      .map((field) => `build.${field}`),
    ...unset,
  ];

  const { overrideFeatureInstallOrder } = file;
  return {
    dockerfile,
    context,
    hasFeatures: Object.keys(features).length > 0,
    containerEnv,
    ignored,
    reduced: JSON.stringify({ ...base, features, overrideFeatureInstallOrder }, null, 2),
  };
}
