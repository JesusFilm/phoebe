import { describe, expect, test } from "vite-plus/test";
import { createRedactor, REDACTED, redactSecretShapes, SECRET_KEY } from "./redact-output.ts";

describe("learned values", () => {
  test("every value under a key that names a secret is replaced wherever it appears", () => {
    const redactor = createRedactor();
    redactor.learnEnv({
      GH_TOKEN: "ghp_abc123def456ghi789jkl012mno345",
      ANTHROPIC_API_KEY: "sk-ant-api03-verysecretvalue",
      PHOEBE_REPO_SLUG: "JesusFilm/phoebe",
      PHOEBE_INSTALL_COMMAND: "pnpm install --frozen-lockfile",
      GH_APP_PRIVATE_KEY:
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0123456789\nabcdefghijklmnop\n-----END RSA PRIVATE KEY-----",
    });
    expect(
      redactor.redact("git push https://x:ghp_abc123def456ghi789jkl012mno345@github.com/a/b"),
    ).toBe(`git push https://${REDACTED}@github.com/a/b`);
    expect(redactor.redact("[acme:JesusFilm/phoebe:work] cycle: 1 candidate")).toBe(
      "[acme:JesusFilm/phoebe:work] cycle: 1 candidate",
    );
    expect(redactor.redact("running pnpm install --frozen-lockfile")).toBe(
      "running pnpm install --frozen-lockfile",
    );
    expect(redactor.redact("MIIEpAIBAAKCAQEA0123456789")).toBe(REDACTED);
    expect(redactor.redact("key: sk-ant-api03-verysecretvalue done")).toBe(`key: ${REDACTED} done`);
  });

  test("short values are not learned: they would blank prose", () => {
    const redactor = createRedactor();
    redactor.learnEnv({ GH_TOKEN: "main", SECRET_X: "" });
    expect(redactor.size()).toBe(0);
    expect(redactor.redact("on branch main")).toBe("on branch main");
  });

  test("values can be learned outright, as a store's are", () => {
    const redactor = createRedactor();
    redactor.learn(["store-value-one", undefined, null, "short"]);
    expect(redactor.redact("got store-value-one and short")).toBe(`got ${REDACTED} and short`);
  });

  test("a value containing another is replaced whole", () => {
    const redactor = createRedactor();
    redactor.learn(["abcdefgh", "abcdefghijkl"]);
    expect(redactor.redact("x abcdefghijkl y")).toBe(`x ${REDACTED} y`);
  });

  test("values with regex characters are matched literally", () => {
    const redactor = createRedactor();
    redactor.learn(["a.b+c(d)[e]"]);
    expect(redactor.redact("saw a.b+c(d)[e] here")).toBe(`saw ${REDACTED} here`);
    expect(redactor.redact("saw aXb+c(d)[e] here")).toBe("saw aXb+c(d)[e] here");
  });

  test("a token that expires is forgotten at the next one, unless it was also learned outright", () => {
    let now = 0;
    const redactor = createRedactor(() => now);
    redactor.learnUntil("token-number-one", 60);
    redactor.learnUntil("token-number-two", 60);
    redactor.learn(["token-number-two"]);
    expect(redactor.redact("token-number-one token-number-two")).toBe(`${REDACTED} ${REDACTED}`);
    now = 60;
    redactor.learnUntil("token-number-three", 120);
    expect(redactor.redact("token-number-one token-number-two token-number-three")).toBe(
      `token-number-one ${REDACTED} ${REDACTED}`,
    );
    expect(redactor.size()).toBe(2);
  });

  test("the key rule", () => {
    for (const key of [
      "GH_TOKEN",
      "SLACK_SIGNING_SECRET",
      "DB_PASSWORD",
      "GH_APP_PRIVATE_KEY",
      "OPENAI_API_KEY",
      "API_KEY",
      "AWS_CREDENTIALS",
      "KEY",
      "PHOEBE_NOTICE_URL",
    ]) {
      expect(SECRET_KEY.test(key), key).toBe(true);
    }
    for (const key of ["PHOEBE_REPO_SLUG", "PATH", "HOME", "GH_APP_ID", "KEYBOARD"]) {
      expect(SECRET_KEY.test(key), key).toBe(false);
    }
  });
});

describe("shapes caught on sight", () => {
  const redactor = createRedactor();

  test("the well-known token prefixes", () => {
    expect(redactor.redact("token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 used")).toBe(
      `token ${REDACTED} used`,
    );
    expect(redactor.redact("github_pat_11ABCDEFG0123456789_abcdefghijklmnop")).toBe(REDACTED);
    expect(redactor.redact("sk-ant-api03-AbCdEfGhIjKlMnOpQrSt")).toBe(REDACTED);
    expect(redactor.redact("tskey-auth-kABCDEF1234-xyz")).toBe(REDACTED);
    expect(redactor.redact("xoxb-123456789012-abcdefghij")).toBe(REDACTED);
    expect(redactor.redact("AKIAIOSFODNN7EXAMPLE")).toBe(REDACTED);
    expect(
      redactor.redact(
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
      ),
    ).toBe(REDACTED);
  });

  test("a bearer and an authorization header keep their scheme", () => {
    expect(redactor.redact("authorization: Bearer abcdefghijklmnop")).toBe(
      `authorization: Bearer ${REDACTED}`,
    );
    expect(redactor.redact("Authorization: Basic dXNlcjpwYXNz")).toBe(
      `Authorization: Basic ${REDACTED}`,
    );
  });

  test("an assignment to a secret-named key keeps the key", () => {
    expect(redactor.redact("GH_TOKEN=abcdefghijkl DEBUG=1")).toBe(`GH_TOKEN=${REDACTED} DEBUG=1`);
    expect(redactor.redact('export DB_PASSWORD="hunter22"')).toBe(`export DB_PASSWORD=${REDACTED}`);
  });

  test("a git SHA, a branch and a tag are left alone", () => {
    const line =
      "[phoebe] boot: engine at 2114a26c5a8f1b0e9d7c6b5a4f3e2d1c0b9a8f7e on main (v0.15.0)";
    expect(redactor.redact(line)).toBe(line);
  });
});

const FAKE_PAT = `github_pat_${"x".repeat(30)}_${"y".repeat(40)}`;
const FAKE_OPAQUE = "not-a-known-prefix-but-secret";

describe("URL credentials", () => {
  test("a token in a git URL goes, whatever its shape; scheme and host stay", () => {
    const line = `Command failed: git ls-remote https://x-access-token:${FAKE_OPAQUE}@github.com/acme/widget.git v1`;
    expect(redactSecretShapes(line)).toBe(
      `Command failed: git ls-remote https://${REDACTED}@github.com/acme/widget.git v1`,
    );
  });

  test("a fine-grained PAT in a git URL leaves nothing of the token behind", () => {
    const out = redactSecretShapes(`https://x-access-token:${FAKE_PAT}@github.com/a/b.git`);
    expect(out).not.toContain("github_pat_");
    expect(out).toContain("@github.com/a/b.git");
  });

  test("a URL with no password, or no userinfo, is left alone", () => {
    const line = "https://git@github.com/a/b.git and https://sentry.io/acme/issues/9/";
    expect(redactSecretShapes(line)).toBe(line);
  });

  test("an empty username still loses its password", () => {
    expect(redactSecretShapes(`https://:${FAKE_OPAQUE}@host/repo`)).toBe(
      `https://${REDACTED}@host/repo`,
    );
  });

  test("an @ in a query or fragment is not read as userinfo", () => {
    const line = "https://example.com:443?email=alice@example.net/help and https://h:1#a:b@c";
    expect(redactSecretShapes(line)).toBe(line);
  });
});

describe("redactSecretShapes", () => {
  test("catches the shapes with nothing learned, across lines", () => {
    const text = [
      "first",
      `GH_TOKEN=${FAKE_OPAQUE}`,
      `Authorization: Bearer ${FAKE_OPAQUE}`,
      FAKE_PAT,
    ].join("\n");
    const out = redactSecretShapes(text);
    expect(out).not.toContain(FAKE_OPAQUE);
    expect(out).not.toContain(FAKE_PAT);
    expect(out.split("\n")[0]).toBe("first");
  });
});
