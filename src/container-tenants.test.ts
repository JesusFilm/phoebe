import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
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
