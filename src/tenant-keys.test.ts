import { expect, test } from "vite-plus/test";
import {
  containerSecretId,
  isContainerSecret,
  newContainerSecret,
  runnerKeyOf,
  takeContainerSecret,
  tenantServiceName,
  withRunnerEnv,
} from "./tenant-keys.ts";

const SECRET = "a".repeat(64);
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

test("each tenant has a key of its own, whatever case its slug is written in", () => {
  const key = runnerKeyOf(SECRET, "Acme/Widget");
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(runnerKeyOf(SECRET, "acme/widget")).toBe(key);
  expect(runnerKeyOf(SECRET, "acme/other")).not.toBe(key);
  expect(runnerKeyOf("b".repeat(64), "acme/widget")).not.toBe(key);
});

test("a new secret is a valid one, and its id does not hold it", () => {
  const secret = newContainerSecret();
  expect(isContainerSecret(secret)).toBe(true);
  expect(newContainerSecret()).not.toBe(secret);
  expect(secret).not.toContain(containerSecretId(secret));
});

test.each(["acme/widget", "Acme/My_Repo.js", `acme/${"long-".repeat(20)}`, "acme/-.-", "a/____"])(
  "the service of %s can be a host name",
  (slug) => expect(tenantServiceName(slug)).toMatch(DNS_LABEL),
);

test("slugs that read the same still get services of their own", () => {
  const names = ["acme/a.b", "acme/a-b", "acme/a_b", "acme-a/b"].map(tenantServiceName);
  expect(new Set(names).size).toBe(names.length);
});

test("the secret is taken out of the environment, and one that is not valid is none", () => {
  const env: Record<string, string | undefined> = { PHOEBE_CONTAINER_SECRET: SECRET, PATH: "/bin" };
  expect(takeContainerSecret(env)).toBe(SECRET);
  expect(env).toEqual({ PATH: "/bin" });
  expect(takeContainerSecret(env)).toBeNull();
  expect(takeContainerSecret({ PHOEBE_CONTAINER_SECRET: "" })).toBeNull();
});

test("an engine gets its own tenant's key and no secret", () => {
  const env = withRunnerEnv(
    { PHOEBE_CONTAINER_SECRET: SECRET, PHOEBE_RUNNER_HOST: "elsewhere", PATH: "/bin" },
    { secret: SECRET, slug: "acme/widget" },
  );
  expect(env).toEqual({
    PATH: "/bin",
    PHOEBE_RUNNER_KEY: runnerKeyOf(SECRET, "acme/widget"),
    PHOEBE_RUNNER_HOST: tenantServiceName("acme/widget"),
  });
});

test("a slug the tenant's environment sets is the one its engine runs as", () => {
  const { PHOEBE_RUNNER_KEY } = withRunnerEnv(
    { PHOEBE_REPO_SLUG: "acme/moved" },
    { secret: SECRET, slug: "acme/widget" },
  );
  expect(PHOEBE_RUNNER_KEY).toBe(runnerKeyOf(SECRET, "acme/moved"));
});

test("without a secret or a slug an engine gets no key, not even one the tenant set", () => {
  const env = { PHOEBE_RUNNER_KEY: "own", PATH: "/bin" };
  expect(withRunnerEnv(env, { secret: null, slug: "acme/widget" })).toEqual({ PATH: "/bin" });
  expect(withRunnerEnv(env, { secret: SECRET, slug: null })).toEqual({ PATH: "/bin" });
});
