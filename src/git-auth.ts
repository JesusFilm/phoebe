import type { GitRunner } from "./git-model.ts";

/**
 * Strip `user[:password]@` userinfo from an http(s) URL so a tokenised origin
 * (e.g. `https://x-access-token:ghs_…@github.com/owner/repo.git`) never lands in
 * a committed `phoebe.config.ts`, a printed init report, or a hub clone's
 * `.git/config`. SSH scp-like remotes carry no secret and are returned
 * unchanged; unparseable input is returned as-is.
 */
export function stripUrlCredentials(url: string): string {
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Whether `url` carries `user[:password]@` userinfo that {@link stripUrlCredentials} would drop. */
export function hasUrlCredentials(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.username !== "" || parsed.password !== "";
  } catch {
    return false;
  }
}

/**
 * The git config key the engine's per-command GitHub auth sits under. Scoped to
 * `https://github.com/` so the header never reaches another host a fetch might
 * be redirected to or a submodule might name.
 */
export const GITHUB_EXTRAHEADER_KEY = "http.https://github.com/.extraheader";

const AUTHENTICATED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "clone",
  "fetch",
  "ls-remote",
  "pull",
  "push",
]);

/**
 * The git subcommand `args` runs, past any leading global options (`-C <dir>`,
 * `-c <key=value>`, flags). Null when there is none.
 */
export function gitSubcommand(args: readonly string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "-C" || arg === "-c") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    return arg;
  }
  return null;
}

/**
 * The env that hands one git process GitHub auth as an `http.extraheader`
 * (`AUTHORIZATION: basic <x-access-token:token>`), through `GIT_CONFIG_COUNT`
 * rather than `-c`: a `-c` value sits in argv, and git's failure messages
 * print argv. Appended after any `GIT_CONFIG_*` entries `baseEnv` already
 * carries, so those still apply.
 */
export function gitHubAuthEnv(
  token: string,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const existing = Number.parseInt(baseEnv["GIT_CONFIG_COUNT"] ?? "", 10);
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0;
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: GITHUB_EXTRAHEADER_KEY,
    [`GIT_CONFIG_VALUE_${index}`]: `AUTHORIZATION: basic ${basic}`,
  };
}

/**
 * The same runner, with GitHub auth supplied per command on every call that
 * talks to a remote (`clone`, `fetch`, `ls-remote`, `pull`, `push`). Nothing is
 * written to the clone's `.git/config`, so the remote URL stays credential-free
 * and a coding agent working in a worktree finds no token there.
 *
 * `token` is read on each call, because the engine rewrites `GH_TOKEN` in
 * place at every credential lease. No token means no header: a public repo
 * still answers anonymously.
 */
export function withGitHubAuth(git: GitRunner, token: () => string | undefined): GitRunner {
  return (args, opts) => {
    const subcommand = gitSubcommand(args);
    const value = token();
    if (subcommand === null || !AUTHENTICATED_SUBCOMMANDS.has(subcommand) || !value) {
      return git(args, opts);
    }
    return git(args, { ...opts, env: { ...opts?.env, ...gitHubAuthEnv(value) } });
  };
}

const GIT_CONFIG_NO_MATCH_STATUS = 1;

function exitStatusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("status" in error)) return null;
  return typeof error.status === "number" ? error.status : null;
}

/**
 * Rewrite every `remote.<name>.url` / `remote.<name>.pushurl` in the clone at
 * `repoDir` that embeds credentials to the same URL without them. Returns the
 * config keys it rewrote. A clone with no remotes, or none tokenised, is left
 * untouched. A listing that fails for any other reason throws, so startup never
 * takes an unread config for a clean one.
 */
export function scrubRemoteCredentials(repoDir: string, git: GitRunner): string[] {
  let listing: string;
  try {
    listing = git(["config", "--local", "--get-regexp", String.raw`^remote\..*\.(url|pushurl)$`], {
      cwd: repoDir,
    });
  } catch (error) {
    if (exitStatusOf(error) === GIT_CONFIG_NO_MATCH_STATUS) return [];
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not list the remote URLs in ${repoDir} to check them for credentials: ${message}`,
    );
  }
  const scrubbed: string[] = [];
  for (const line of listing.split("\n")) {
    const space = line.indexOf(" ");
    if (space === -1) continue;
    const key = line.slice(0, space);
    const stored = line.slice(space + 1);
    const value = stored.trim();
    if (!hasUrlCredentials(value)) continue;
    try {
      git(
        [
          "config",
          "--local",
          "--fixed-value",
          "--replace-all",
          key,
          stripUrlCredentials(value),
          stored,
        ],
        { cwd: repoDir },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        message
          .split(stored)
          .join(stripUrlCredentials(value))
          .split(value)
          .join(stripUrlCredentials(value)),
      );
    }
    scrubbed.push(key);
  }
  return scrubbed;
}
