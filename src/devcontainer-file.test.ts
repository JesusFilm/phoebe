import { describe, expect, test } from "vite-plus/test";
import { lockFileOf, readDevcontainerFile } from "./devcontainer-file.ts";

const PATH = ".devcontainer/devcontainer.json";

const read = (file: unknown, path = PATH) => readDevcontainerFile(JSON.stringify(file), path);
const reduced = (file: unknown): unknown => JSON.parse(read(file).reduced);

describe("what Phoebe takes from a devcontainer.json", () => {
  test("an image, its features and their order", () => {
    const features = { "ghcr.io/devcontainers/features/node:1": { version: "24" }, "./own": {} };
    const file = { image: "debian:12", features, overrideFeatureInstallOrder: ["./own"] };
    expect(reduced(file)).toEqual(file);
    expect(read(file)).toMatchObject({ dockerfile: null, context: null, ignored: [] });
  });

  test("a build, with paths from the file's own folder", () => {
    const build = {
      dockerfile: "../docker/Dockerfile",
      context: "..",
      args: { VARIANT: "24" },
      target: "dev",
      cacheFrom: "ghcr.io/acme/widget:cache",
    };
    expect(read({ build })).toMatchObject({ dockerfile: "docker/Dockerfile", context: "." });
    expect(reduced({ build })).toEqual({
      build: { ...build, cacheFrom: [build.cacheFrom] },
      features: {},
    });
  });

  test("the older names for a build's Dockerfile and context", () => {
    const file = { dockerFile: "Dockerfile", context: "app/" };
    expect(read(file)).toMatchObject({
      dockerfile: ".devcontainer/Dockerfile",
      context: ".devcontainer/app",
      ignored: [],
    });
  });

  test("comments and trailing commas, but not inside a string", () => {
    const text = `\uFEFF{
      // a comment, with a "quote"
      "image": "debian:12", /* another, */
      "containerEnv": { "URL": "http://x/*y*/", "LIST": "a,]", "QUOTE": "\\"//,}", },
    }`;
    expect(readDevcontainerFile(text, PATH).containerEnv).toEqual({
      URL: "http://x/*y*/",
      LIST: "a,]",
      QUOTE: '"//,}',
    });
  });

  test("none of the operator's variables, only the defaults the file gives", () => {
    const file = {
      build: { dockerfile: "Dockerfile", args: { A: "${localEnv:HOME}", B: "${env:HOME:x}" } },
      features: { "./own": { token: "${localEnv:GH_TOKEN}" } },
      containerEnv: {
        PLAIN: "a-${localEnv:HOME}-b",
        DEFAULT: "${localEnv:URL:http://host:1}",
        NESTED: "${localEnv:A:${localEnv:HOME}}",
        REBUILT: "${local${localEnv:NONE}Env:HOME}",
        OTHER: "${HOME} $HOME",
      },
    };
    expect(read(file).containerEnv).toEqual({
      PLAIN: "a--b",
      DEFAULT: "http://host:1",
      NESTED: "",
      REBUILT: "",
      OTHER: "${HOME} $HOME",
    });
    expect(reduced(file)).toMatchObject({
      build: { args: { A: "", B: "x" } },
      features: { "./own": { token: "" } },
    });
  });
});

test("fields without effect are named, apart from those only an editor reads", () => {
  const { ignored, reduced, containerEnv } = read({
    $schema: "x",
    name: "Widget",
    customizations: {},
    forwardPorts: [3000],
    image: "debian:12",
    initializeCommand: "touch /tmp/ran",
    postCreateCommand: "pnpm install",
    remoteUser: "node",
    runArgs: ["--privileged"],
    containerEnv: { KEPT: "1", WHERE: "${containerWorkspaceFolder}/x" },
  });
  expect(ignored).toEqual([
    "initializeCommand",
    "postCreateCommand",
    "remoteUser",
    "runArgs",
    "containerEnv.WHERE",
  ]);
  expect(containerEnv).toEqual({ KEPT: "1" });
  expect(reduced).not.toMatch(/Command|privileged/);
  expect(read({ image: "x", build: { dockerfile: "Dockerfile", other: 1 } }).ignored).toEqual([
    "image",
    "build.other",
  ]);
});

describe("a devcontainer.json is refused, naming the field and the fix", () => {
  test.each<[string, unknown, RegExp]>([
    [
      "several containers",
      { dockerComposeFile: "docker-compose.yml", service: "app" },
      /`dockerComposeFile` describes several containers.*uses `image` or `build.dockerfile`/,
    ],
    [
      "options for Docker",
      { build: { dockerfile: "Dockerfile", options: ["--network=host"] } },
      /`build.options` can give.*Remove it/,
    ],
    [
      "options beside an image",
      { image: "debian:12", build: { options: [] } },
      /`build.options` can give/,
    ],
    ["nothing to build", { features: {} }, /Set `image` or `build.dockerfile`/],
    ["an image that is an option", { image: "--config=/x" }, /`image` has to name an image/],
    [
      "a cache in a folder of the host",
      { build: { dockerfile: "Dockerfile", cacheFrom: ["type=local,src=/home"] } },
      /`build.cacheFrom` has to name images/,
    ],
    [
      "a value that is not text",
      { image: "debian:12", containerEnv: { PORT: 3000 } },
      /`containerEnv.PORT` has to be a string. Put its value in quotes/,
    ],
    [
      "a name that is no variable",
      { image: "debian:12", containerEnv: { "A=1\nRUN x": "" } },
      /`containerEnv` has to name variables/,
    ],
    ["a list", [], /one JSON object/],
  ])("%s", (_, file, message) => {
    expect(() => read(file)).toThrow(message);
    expect(() => read(file)).toThrow(`${PATH} cannot be used.`);
  });

  test("text that is not JSON", () => {
    expect(() => readDevcontainerFile('{ "image": ', PATH)).toThrow(/not valid JSON/);
  });

  test.each(["../../Dockerfile", "/etc/Dockerfile", "C:\\Dockerfile", "..\\..\\x", "a/../../.."])(
    "a path outside the repository: %s",
    (outside) => {
      const refusal = (field: string): string => `\`${field}\` leads outside the repository`;
      expect(() => read({ build: { dockerfile: outside } })).toThrow(refusal("build.dockerfile"));
      expect(() => read({ dockerFile: outside })).toThrow(refusal("build.dockerfile"));
      expect(() => read({ build: { dockerfile: "Dockerfile", context: outside } })).toThrow(
        refusal("build.context"),
      );
    },
  );

  test("a local feature outside the repository", () => {
    for (const feature of ["../../feature", "/feature"]) {
      expect(() => read({ image: "debian:12", features: { [feature]: {} } })).toThrow(
        `\`features["${feature}"]\` leads outside the repository`,
      );
    }
  });
});

test("the lock file is beside the file, and hidden when the file is", () => {
  expect(lockFileOf(PATH)).toBe(".devcontainer/devcontainer-lock.json");
  expect(lockFileOf(".devcontainer.json")).toBe(".devcontainer-lock.json");
});
