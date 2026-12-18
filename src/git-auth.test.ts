import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import {
  GITHUB_EXTRAHEADER_KEY,
  gitHubAuthEnv,
  gitSubcommand,
  hasUrlCredentials,
  scrubRemoteCredentials,
  stripUrlCredentials,
  withGitHubAuth,
} from "./git-auth.ts";
import { defaultGit, ensureClone, type GitRunner } from "./git-model.ts";

const FAKE_TOKEN = "ghs_fakeTokenForTests";
const TOKENISED_URL = `https://x-access-token:${FAKE_TOKEN}@github.com/acme/widget.git`;
const BARE_URL = "https://github.com/acme/widget.git";

function decodedHeader(env: Readonly<Record<string, string>> | undefined): string {
  const index = Number(env?.["GIT_CONFIG_COUNT"] ?? 0) - 1;
  expect(env?.[`GIT_CONFIG_KEY_${index}`]).toBe(GITHUB_EXTRAHEADER_KEY);
  const value = env?.[`GIT_CONFIG_VALUE_${index}`] ?? "";
  const basic = value.replace(/^AUTHORIZATION: basic /, "");
  return Buffer.from(basic, "base64").toString("utf8");
}

function spyGit(): {
  runner: GitRunner;
  calls: Array<{ args: string[]; env: Readonly<Record<string, string>> | undefined }>;
} {
  const calls: Array<{ args: string[]; env: Readonly<Record<string, string>> | undefined }> = [];
  return {
    calls,
    runner: (args, opts) => {
      calls.push({ args, env: opts?.env });
      return "";
    },
  };
}

describe("stripUrlCredentials", () => {
  test("removes userinfo from http(s) URLs so tokens never persist", () => {
    expect(stripUrlCredentials(TOKENISED_URL)).toBe(BARE_URL);
    expect(stripUrlCredentials("https://user:pw@github.com/acme/widget.git")).toBe(BARE_URL);
  });

  test("leaves credential-free https and ssh remotes unchanged", () => {
    expect(stripUrlCredentials(BARE_URL)).toBe(BARE_URL);
    expect(stripUrlCredentials("git@github.com:acme/widget.git")).toBe(
      "git@github.com:acme/widget.git",
    );
  });
});

describe("hasUrlCredentials", () => {
  test("is true only for an http(s) URL with userinfo", () => {
    expect(hasUrlCredentials(TOKENISED_URL)).toBe(true);
    expect(hasUrlCredentials(BARE_URL)).toBe(false);
    expect(hasUrlCredentials("https://github.com")).toBe(false);
    expect(hasUrlCredentials("git@github.com:acme/widget.git")).toBe(false);
  });
});

describe("gitSubcommand", () => {
  test("skips -C, -c and flags before the subcommand", () => {
    expect(gitSubcommand(["fetch", "origin"])).toBe("fetch");
    expect(gitSubcommand(["-C", "/w", "fetch", "origin", "main"])).toBe("fetch");
    expect(gitSubcommand(["-c", "a=b", "--no-pager", "push", "origin"])).toBe("push");
    expect(gitSubcommand(["--version"])).toBeNull();
  });
});

describe("gitHubAuthEnv", () => {
  test("carries the token as a github.com-scoped basic extraheader", () => {
    const env = gitHubAuthEnv(FAKE_TOKEN, {});
    expect(env["GIT_CONFIG_COUNT"]).toBe("1");
    expect(decodedHeader(env)).toBe(`x-access-token:${FAKE_TOKEN}`);
  });

  test("appends after config entries the environment already carries", () => {
    const env = gitHubAuthEnv(FAKE_TOKEN, { GIT_CONFIG_COUNT: "2" });
    expect(env["GIT_CONFIG_COUNT"]).toBe("3");
    expect(decodedHeader(env)).toBe(`x-access-token:${FAKE_TOKEN}`);
  });

  test("reaches the git process as config, with nothing on argv", () => {
    const value = defaultGit(["config", "--get", GITHUB_EXTRAHEADER_KEY], {
      env: gitHubAuthEnv(FAKE_TOKEN, {}),
    });
    expect(value.trim()).toMatch(/^AUTHORIZATION: basic /);
  });
});

describe("withGitHubAuth", () => {
  test("authenticates fetch, push, ls-remote, clone and pull, per command", () => {
    const { runner, calls } = spyGit();
    const git = withGitHubAuth(runner, () => FAKE_TOKEN);
    git(["fetch", "--prune", "origin"]);
    git(["-C", "/w", "push", "--force-with-lease", "origin", "b"]);
    git(["ls-remote", "origin"]);
    git(["clone", BARE_URL, "/r"]);
    git(["pull", "origin"]);
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(decodedHeader(call.env)).toBe(`x-access-token:${FAKE_TOKEN}`);
      expect(call.args.join(" ")).not.toContain(FAKE_TOKEN);
    }
  });

  test("leaves local commands without the header", () => {
    const { runner, calls } = spyGit();
    const git = withGitHubAuth(runner, () => FAKE_TOKEN);
    git(["worktree", "add", "/w", "origin/main"]);
    git(["config", "--get", "remote.origin.url"]);
    git(["rev-list", "--count", "a..b"]);
    expect(calls.every((call) => call.env === undefined)).toBe(true);
  });

  test("sends no header when there is no token", () => {
    const { runner, calls } = spyGit();
    withGitHubAuth(runner, () => undefined)(["fetch", "origin"]);
    withGitHubAuth(runner, () => "")(["push", "origin", "b"]);
    expect(calls.every((call) => call.env === undefined)).toBe(true);
  });

  test("reads the token on every call, so a rotated lease is used", () => {
    const { runner, calls } = spyGit();
    let token = "ghs_first";
    const git = withGitHubAuth(runner, () => token);
    git(["fetch", "origin"]);
    token = "ghs_second";
    git(["fetch", "origin"]);
    expect(calls.map((call) => decodedHeader(call.env))).toEqual([
      "x-access-token:ghs_first",
      "x-access-token:ghs_second",
    ]);
  });

  test("keeps env the caller already set on the command", () => {
    const { runner, calls } = spyGit();
    withGitHubAuth(runner, () => FAKE_TOKEN)(["fetch", "origin"], { env: { EXTRA: "1" } });
    expect(calls[0]?.env?.["EXTRA"]).toBe("1");
  });
});

describe("against real git", () => {
  let root: string;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-git-auth-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("scrubRemoteCredentials rewrites tokenised url and pushurl, and leaves clean ones", () => {
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-q", repo]);
    git(repo, "remote", "add", "origin", TOKENISED_URL);
    git(repo, "config", "remote.origin.pushurl", TOKENISED_URL);
    git(repo, "remote", "add", "upstream", "https://github.com/acme/upstream.git");

    expect(scrubRemoteCredentials(repo, defaultGit).sort()).toEqual([
      "remote.origin.pushurl",
      "remote.origin.url",
    ]);
    expect(git(repo, "config", "--get", "remote.origin.url").trim()).toBe(BARE_URL);
    expect(git(repo, "config", "--get", "remote.origin.pushurl").trim()).toBe(BARE_URL);
    expect(git(repo, "config", "--get", "remote.upstream.url").trim()).toBe(
      "https://github.com/acme/upstream.git",
    );
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain(FAKE_TOKEN);
    expect(scrubRemoteCredentials(repo, defaultGit)).toEqual([]);
  });

  test("scrubRemoteCredentials throws when it cannot read the clone's config", () => {
    const repo = join(root, "corrupt");
    execFileSync("git", ["init", "-q", repo]);
    git(repo, "remote", "add", "origin", TOKENISED_URL);
    writeFileSync(join(repo, ".git", "config"), '[remote "origin"\n\turl = broken\n');

    expect(() => scrubRemoteCredentials(repo, defaultGit)).toThrow(
      /Could not list the remote URLs/,
    );
  });

  test("scrubRemoteCredentials throws when the listing fails without an exit status", () => {
    const runner: GitRunner = () => {
      throw new Error("spawn git ENOENT");
    };
    expect(() => scrubRemoteCredentials(root, runner)).toThrow(/spawn git ENOENT/);
  });

  test("scrubRemoteCredentials replaces a stored value with trailing whitespace", () => {
    const repo = join(root, "spaced");
    execFileSync("git", ["init", "-q", repo]);
    git(repo, "remote", "add", "origin", BARE_URL);
    git(repo, "config", "remote.origin.url", `${TOKENISED_URL} `);

    expect(scrubRemoteCredentials(repo, defaultGit)).toEqual(["remote.origin.url"]);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain(FAKE_TOKEN);
  });

  test("scrubRemoteCredentials keeps the token out of the error when the write fails", () => {
    const repo = join(root, "locked");
    execFileSync("git", ["init", "-q", repo]);
    git(repo, "remote", "add", "origin", TOKENISED_URL);
    writeFileSync(join(repo, ".git", "config.lock"), "");

    let message = "";
    try {
      scrubRemoteCredentials(repo, defaultGit);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(FAKE_TOKEN);
  });

  test("scrubRemoteCredentials on a clone with no remotes changes nothing", () => {
    const repo = join(root, "bare-init");
    execFileSync("git", ["init", "-q", repo]);
    expect(scrubRemoteCredentials(repo, defaultGit)).toEqual([]);
  });

  test("ensureClone adopts a clone whose origin embeds a token and scrubs it", () => {
    const repo = join(root, "hub");
    execFileSync("git", ["init", "-q", repo]);
    git(repo, "remote", "add", "origin", TOKENISED_URL);

    expect(ensureClone({ repoUrl: BARE_URL, repoDir: repo }, defaultGit)).toEqual([
      "remote.origin.url",
    ]);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain(FAKE_TOKEN);
  });

  test("ensureClone with a tokenised repoUrl clones the bare URL", () => {
    const { runner, calls } = spyGit();
    ensureClone({ repoUrl: TOKENISED_URL, repoDir: join(root, "fresh") }, runner);
    expect(calls.map((call) => call.args)).toEqual([["clone", BARE_URL, join(root, "fresh")]]);
  });

  test("an authenticated fetch and push leave .git/config credential-free", () => {
    const origin = join(root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    const seed = join(root, "seed");
    execFileSync("git", ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "README.md"), "seed\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", origin, "main");

    const hub = join(root, "hub");
    const authed = withGitHubAuth(defaultGit, () => FAKE_TOKEN);
    authed(["clone", "-q", origin, hub]);
    writeFileSync(join(hub, "work.txt"), "unit\n");
    git(hub, "add", ".");
    git(hub, "commit", "-q", "-m", "unit");
    authed(["push", "-q", "origin", "HEAD:refs/heads/unit"], { cwd: hub });
    authed(["fetch", "-q", "--prune", "origin"], { cwd: hub });

    expect(git(hub, "rev-parse", "origin/unit").trim()).toBe(git(hub, "rev-parse", "HEAD").trim());
    expect(readFileSync(join(hub, ".git", "config"), "utf8")).not.toContain(FAKE_TOKEN);
    expect(readFileSync(join(hub, ".git", "config"), "utf8")).not.toContain("extraheader");
  });
});
