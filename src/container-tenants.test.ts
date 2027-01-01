import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { readDeploymentLimits } from "./container-limits.ts";
import { readContainerTenants } from "./container-tenants.ts";
import { loadUserConfig } from "./load-config.ts";

const CONTAINER = { dockerfile: "Dockerfile" };

function deployment(files: Record<string, object | string>): string {
  const root = mkdtempSync(join(tmpdir(), "phoebe-container-tenants-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(
      join(root, name),
      typeof content === "string" ? content : `export default ${JSON.stringify(content)};`,
    );
  }
  return root;
}

function tenant(name: string, own: object = {}): object {
  return {
    repoSlug: `acme/${name}`,
    repoUrl: `https://github.com/acme/${name}.git`,
    installCommand: "true",
    checkCommand: "true",
    testCommand: "true",
    ...own,
  };
}

test("a deployment that runs alone is the tenant, with the token in its .env", async () => {
  const root = deployment({
    "phoebe.config.ts": tenant("solo", { container: CONTAINER, defaultBranch: "trunk" }),
    ".env": "GH_TOKEN=own-token\n",
  });
  expect(await readContainerTenants(root)).toEqual({
    tenants: [
      {
        slug: "acme/solo",
        repoUrl: "https://github.com/acme/solo.git",
        defaultBranch: "trunk",
        container: CONTAINER,
        token: "own-token",
      },
    ],
    refused: [],
    skipped: [],
  });
});

test("a workspace's tenants are those that set the block, and a refused one is named", async () => {
  const root = deployment({
    "phoebe.config.ts": { workspace: { tenants: ["one", "two", "shared", "wrong"] } },
    ".env": "GH_TOKEN=deployments-token\n",
    "one/phoebe.config.ts": tenant("one", { container: CONTAINER }),
    "one/.env": "GH_TOKEN=\n",
    "two/phoebe.config.ts": tenant("two", { container: CONTAINER }),
    "two/.env": "GH_TOKEN=token-of-two\n",
    "shared/phoebe.config.ts": tenant("shared"),
    "wrong/phoebe.config.ts": tenant("wrong", { container: { dockerfile: "../Dockerfile" } }),
  });
  const { tenants, refused } = await readContainerTenants(root);
  expect(tenants.map(({ slug, token }) => [slug, token])).toEqual([
    ["acme/one", undefined],
    ["acme/two", "token-of-two"],
  ]);
  expect(refused).toEqual([
    { tenant: "acme/wrong", reason: expect.stringContaining("must stay inside the repository") },
  ]);
});

test("a deployment where nobody sets the block, or with no config, has none", async () => {
  const none = { tenants: [], refused: [], skipped: [] };
  expect(await readContainerTenants(deployment({}))).toEqual(none);
  const shared = deployment({ "phoebe.config.ts": tenant("solo") });
  expect(await readContainerTenants(shared)).toEqual(none);
});

test("the branch and address in a tenant's .env win over its config, as they do in its engine", async () => {
  const root = deployment({
    "phoebe.config.ts": { workspace: { tenants: ["one"] } },
    "one/phoebe.config.ts": tenant("one", { container: CONTAINER, defaultBranch: "main" }),
    "one/.env": "PHOEBE_DEFAULT_BRANCH=trunk\nPHOEBE_REPO_URL=https://github.com/acme/moved.git\n",
  });
  expect((await readContainerTenants(root)).tenants).toMatchObject([
    { defaultBranch: "trunk", repoUrl: "https://github.com/acme/moved.git" },
  ]);
});

test("a tenant whose config cannot be read is listed as skipped", async () => {
  const root = deployment({
    "phoebe.config.ts": { workspace: { tenants: ["one", "unreadable"] } },
    "one/phoebe.config.ts": tenant("one", { container: CONTAINER }),
    "unreadable/phoebe.config.ts": "export default {{{",
  });
  const { tenants, skipped } = await readContainerTenants(root);
  expect(tenants).toHaveLength(1);
  expect(skipped).toMatchObject([{ dir: join(root, "unreadable") }]);
});

test("a process that reads twice sees an edit when its load reads the files again", async () => {
  const root = deployment({
    "phoebe.config.ts": { workspace: { tenants: ["one"] } },
    "one/phoebe.config.ts": tenant("one"),
  });
  const read = (reloadKey: string) =>
    readContainerTenants(root, (configPath) => loadUserConfig(configPath, { reloadKey }));
  expect((await read("first")).tenants).toEqual([]);

  const edited = `export default ${JSON.stringify(tenant("one", { container: CONTAINER }))};`;
  writeFileSync(join(root, "one/phoebe.config.ts"), edited);
  expect((await read("second")).tenants).toMatchObject([{ slug: "acme/one" }]);
});

test("limits come from the root config, field by field, and never from a tenant's own", async () => {
  const containers = { memory: "8g", cpus: 4, tenants: { "./one": { memory: "12g" } } };
  const root = deployment({
    "phoebe.config.ts": { workspace: { tenants: ["one", "two"] }, deployment: { containers } },
    "one/phoebe.config.ts": tenant("one", { container: CONTAINER }),
    "two/phoebe.config.ts": tenant("two", {
      container: CONTAINER,
      deployment: { containers: { memory: "64g", cpus: 32 } },
    }),
  });
  const { tenants, unknownLimits } = await readContainerTenants(root);
  expect(tenants.map(({ slug, limits }) => [slug, limits])).toEqual([
    ["acme/one", { memory: "12g", cpus: 4 }],
    ["acme/two", { memory: "8g", cpus: 4 }],
  ]);
  expect(unknownLimits).toBeUndefined();
});

test("a tenant cannot take another's limits with the slug in its own config", async () => {
  const containers = { tenants: { "acme/big": { memory: "64g" } } };
  const root = deployment({
    "phoebe.config.ts": { workspace: { tenants: ["small"] }, deployment: { containers } },
    "small/phoebe.config.ts": tenant("big", { container: CONTAINER }),
  });
  const { tenants, unknownLimits } = await readContainerTenants(root);
  expect(tenants[0]).not.toHaveProperty("limits");
  expect(unknownLimits).toEqual(["acme/big"]);
});

test("a tenant that runs alone sets its limits in its one config", async () => {
  const deploymentBlock = { containers: { memory: "2g" } };
  const root = deployment({
    "phoebe.config.ts": tenant("solo", { container: CONTAINER, deployment: deploymentBlock }),
  });
  expect((await readContainerTenants(root)).tenants).toMatchObject([{ limits: { memory: "2g" } }]);
});

test("limits for a tenant that is skipped are known, and a malformed block is refused", async () => {
  const files = (containers: object) => ({
    "phoebe.config.ts": { workspace: { tenants: ["absent"] }, deployment: { containers } },
  });
  const held = await readContainerTenants(
    deployment(files({ tenants: { absent: { memory: "1g" } } })),
  );
  expect(held.unknownLimits).toBeUndefined();
  await expect(readContainerTenants(deployment(files({ memory: "8" })))).rejects.toThrow(
    "`deployment.containers.memory` must be a number",
  );
});

test("an undefined field in a tenant's entry keeps the limit for every tenant", () => {
  const containers = { memory: "8g", tenants: { one: { memory: undefined, cpus: 2 } } };
  const limits = readDeploymentLimits({ deployment: { containers } }, "/deploy");
  expect(limits.of("/deploy/one")).toEqual({ memory: "8g", cpus: 2 });
});

test("a tenant's entry may name its directory with a trailing slash", () => {
  const containers = { tenants: { "/deploy/one/": { memory: "1g" }, "two/": { memory: "2g" } } };
  const limits = readDeploymentLimits({ deployment: { containers } }, "/deploy");
  expect(limits.of("/deploy/one")).toEqual({ memory: "1g" });
  expect(limits.of("/deploy/two")).toEqual({ memory: "2g" });
  expect(limits.namesOutside(["/deploy/one", "/deploy/two"])).toEqual([]);
});

test("a memory limit too large to be a number is refused", () => {
  const containers = { memory: `${"9".repeat(309)}g` };
  expect(() => readDeploymentLimits({ deployment: { containers } }, "/deploy")).toThrow(
    "`deployment.containers.memory` must be a number",
  );
});
