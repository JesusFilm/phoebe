#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const API = "https://api.github.com";
const UA = "phoebe-probe-bot-ci";

function parseArgs(argv) {
  const out = { keep: false, iKnow: false, protect: false, timeout: 150 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--app-id") out.appId = next();
    else if (a === "--key") out.key = next();
    else if (a === "--installation") out.installation = next();
    else if (a === "--repo") out.repo = next();
    else if (a === "--timeout") {
      const seconds = Number(next());
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error("--timeout requires a positive number of seconds");
      }
      out.timeout = seconds;
    } else if (a === "--protect") out.protect = true;
    else if (a === "--keep") out.keep = true;
    else if (a === "--i-know") out.iKnow = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

const expandHome = (p) => (p.startsWith("~/") ? homedir() + p.slice(1) : p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, { token, jwt, method = "GET", body } = {}) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
      ...(token ? { authorization: `token ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json };
}

function mintJwt({ appId, keyPath }) {
  const key = readFileSync(expandHome(keyPath), "utf8");
  const seg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${seg({ alg: "RS256", typ: "JWT" })}.${seg({ iat: now - 60, exp: now + 540, iss: appId })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  return `${unsigned}.${signer.sign(key, "base64url")}`;
}

async function mint(installationId, jwt, body) {
  return call(`/app/installations/${installationId}/access_tokens`, {
    jwt,
    method: "POST",
    ...(body ? { body } : {}),
  });
}

async function waitForRuns({ token, repo, sha, timeoutSeconds, label, event }) {
  const started = Date.now();
  const deadline = started + timeoutSeconds * 1000;
  const satisfied = (runs) => (event ? runs.some((r) => r.event === event) : runs.length > 0);
  let runs = [];
  while (Date.now() < deadline) {
    const res = await call(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=20`, { token });
    if (res.status !== 200) {
      return { label, sha, error: { status: res.status, message: res.json?.message } };
    }
    runs = res.json.workflow_runs ?? [];
    if (satisfied(runs)) break;
    await sleep(5000);
  }
  const hit = event ? runs.some((r) => r.event === event) : runs.length > 0;
  return {
    label,
    sha,
    looking_for_event: event,
    triggered: hit,
    appeared_after_seconds: hit ? Math.round((Date.now() - started) / 1000) : undefined,
    waited_seconds: hit ? undefined : timeoutSeconds,
    runs: runs.map((r) => ({
      id: r.id,
      event: r.event,
      status: r.status,
      actor: r.actor?.login,
      actor_type: r.actor?.type,
      triggering_actor: r.triggering_actor?.login,
      head_branch: r.head_branch,
    })),
  };
}

function gitSeam({ token, repo, branch, botIdentity, keep }) {
  const home = mkdtempSync(join(tmpdir(), "phoebe-probe-home-"));
  const work = mkdtempSync(join(tmpdir(), "phoebe-probe-work-"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GH_TOKEN: token,
    GIT_TERMINAL_PROMPT: "0",
    GH_CONFIG_DIR: join(home, ".config", "gh"),
  };
  const run = (cmd, cmdArgs, cwd) =>
    execFileSync(cmd, cmdArgs, { env, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const out = { home_was_throwaway: true, branch, home };
  try {
    out.setup_git = run("gh", ["auth", "setup-git", "--hostname", "github.com"]) || "ok (exit 0)";
    run("git", ["clone", "--depth", "1", `https://github.com/${repo}.git`, work]);
    run("git", ["config", "user.name", botIdentity.name], work);
    run("git", ["config", "user.email", botIdentity.email], work);
    run("git", ["checkout", "-b", branch], work);
    writeFileSync(join(work, `probe-${branch.replace(/\//g, "-")}.txt`), `phoebe #197\n`);
    run("git", ["add", "-A"], work);
    run(
      "git",
      ["commit", "-m", "probe: does an installation-token push trigger CI? (phoebe#197)"],
      work,
    );
    run("git", ["push", "-u", "origin", branch], work);
    out.pushed_sha = run("git", ["rev-parse", "HEAD"], work).trim();
    out.push_ok = true;
    out.work = work;
    out.env = env;
  } catch (e) {
    out.push_ok = false;
    out.error = String(e.stderr || e.message).slice(0, 800);
  } finally {
    if (!keep) rmSync(home, { recursive: true, force: true });
  }
  return out;
}

function gitSeamSecondCommit({ seam, branch }) {
  const run = (cmd, cmdArgs) =>
    execFileSync(cmd, cmdArgs, {
      env: seam.env,
      cwd: seam.work,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  writeFileSync(join(seam.work, "probe-second.txt"), "phoebe #197 second commit\n");
  run("git", ["add", "-A"]);
  run("git", ["commit", "-m", "probe: second commit on an open bot PR (phoebe#197)"]);
  run("git", ["push", "origin", branch]);
  return run("git", ["rev-parse", "HEAD"]).trim();
}

function ghAsHuman(cmdArgs) {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  try {
    return {
      ok: true,
      out: execFileSync("gh", cmdArgs, {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    };
  } catch (e) {
    return { ok: false, error: String(e.stderr || e.message).slice(0, 600) };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.iKnow) {
    console.error(
      "This script writes to the repo it is pointed at (a branch, commits, a PR,\n" +
        "and with --protect a branch-protection rule). Point it at a scratch repo\n" +
        "and pass --i-know.",
    );
    process.exit(2);
  }
  if (!args.appId || !args.key || !args.repo) {
    throw new Error("--app-id, --key and --repo are required");
  }

  const jwt = mintJwt({ appId: args.appId, keyPath: args.key });
  const app = await call("/app", { jwt });
  if (app.status !== 200) throw new Error(`GET /app → ${app.status}: ${app.json?.message}`);

  const installs = await call("/app/installations", { jwt });
  const install = args.installation
    ? installs.json.find((i) => String(i.id) === String(args.installation))
    : installs.json[0];

  const repoName = args.repo.split("/")[1];
  const minted = await mint(install.id, jwt, {
    repositories: [repoName],
    permissions: { contents: "write", pull_requests: "write", actions: "read", checks: "read" },
  });
  if (minted.status !== 201) {
    throw new Error(`mint → ${minted.status}: ${minted.json?.message}`);
  }
  const token = minted.json.token;

  const slug = app.json.slug;
  const botUser = await call(`/users/${slug}[bot]`, { token });
  if (botUser.status !== 200 || typeof botUser.json?.id !== "number") {
    throw new Error(`GET /users/${slug}[bot] → ${botUser.status}: ${botUser.json?.message}`);
  }
  const botIdentity = {
    name: `${slug}[bot]`,
    email: `${botUser.json.id}+${slug}[bot]@users.noreply.github.com`,
  };

  const stamp = Date.now().toString(36);
  const branch = `probe/ci-${stamp}`;

  const observations = {
    app: { id: app.json.id, slug },
    installation: { id: install.id, permissions_granted: install.permissions },
    token: { prefix: token.slice(0, 4), expires_at: minted.json.expires_at },
    bot_identity: botIdentity,
    repo: args.repo,
    branch,
  };

  let seam;
  let prNumber;
  let protectionCreatedByProbe = false;
  let failed = false;

  try {
    seam = gitSeam({ token, repo: args.repo, branch, botIdentity, keep: true });
    observations.git_seam_push = {
      setup_git: seam.setup_git?.trim?.() ?? seam.setup_git,
      push_ok: seam.push_ok,
      error: seam.error,
      sha: seam.pushed_sha,
    };
    if (!seam.push_ok) {
      failed = true;
      return;
    }
    observations.push_runs = await waitForRuns({
      token,
      repo: args.repo,
      sha: seam.pushed_sha,
      timeoutSeconds: args.timeout,
      label: "push over the gh credential helper, branch has no PR yet",
    });

    const pr = await call(`/repos/${args.repo}/pulls`, {
      token,
      method: "POST",
      body: {
        title: `Probe: bot-opened PR for #197 (${stamp})`,
        head: branch,
        base: "main",
        body: "Opened by an installation token to observe whether `pull_request` events fire.",
      },
    });
    observations.pr_open = {
      status: pr.status,
      number: pr.json?.number,
      author: pr.json?.user?.login,
      author_type: pr.json?.user?.type,
      author_association: pr.json?.author_association,
      message: pr.json?.message,
      errors: pr.json?.errors,
    };
    prNumber = pr.json?.number;

    if (prNumber) {
      observations.pr_open_runs = await waitForRuns({
        token,
        repo: args.repo,
        sha: seam.pushed_sha,
        timeoutSeconds: args.timeout,
        event: "pull_request",
        label: "same sha, re-read after the bot opened a PR — look for event: pull_request",
      });

      let secondSha;
      try {
        secondSha = gitSeamSecondCommit({ seam, branch });
      } catch (e) {
        observations.second_commit_runs = {
          error: String(e.stderr || e.message).slice(0, 800),
          note: "second commit failed; earlier observations stand",
        };
      }
      if (secondSha) {
        observations.second_commit_runs = await waitForRuns({
          token,
          repo: args.repo,
          sha: secondSha,
          timeoutSeconds: args.timeout,
          label: "second commit pushed onto an open bot PR",
        });

        const checkRuns = await call(`/repos/${args.repo}/commits/${secondSha}/check-runs`, {
          token,
        });
        observations.bot_can_read_own_checks = {
          status: checkRuns.status,
          total: checkRuns.json?.total_count,
          names: checkRuns.json?.check_runs?.map((c) => c.name),
        };
      }
    }

    if (args.protect && prNumber) {
      const protection = {};

      const existing = ghAsHuman(["api", `repos/${args.repo}/branches/main/protection`]);
      if (existing.ok) {
        protection.skipped =
          "main is already protected — refusing to touch a rule this probe did not create";
      } else {
        protection.enable = (() => {
          const env = { ...process.env };
          delete env.GH_TOKEN;
          delete env.GITHUB_TOKEN;
          const payload = JSON.stringify({
            required_status_checks: null,
            enforce_admins: true,
            required_pull_request_reviews: {
              required_approving_review_count: 1,
              dismiss_stale_reviews: false,
            },
            restrictions: null,
          });
          try {
            execFileSync(
              "gh",
              [
                "api",
                "--method",
                "PUT",
                `repos/${args.repo}/branches/main/protection`,
                "--input",
                "-",
              ],
              { env, input: payload, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
            );
            return { ok: true };
          } catch (e) {
            return { ok: false, error: String(e.stderr || e.message).slice(0, 600) };
          }
        })();
        protectionCreatedByProbe = protection.enable.ok;
      }

      if (protection.enable?.ok) {
        const before = await call(`/repos/${args.repo}/pulls/${prNumber}`, { token });
        protection.before_review = {
          mergeable_state: before.json?.mergeable_state,
          mergeable: before.json?.mergeable,
        };

        const review = ghAsHuman([
          "api",
          "--method",
          "POST",
          `repos/${args.repo}/pulls/${prNumber}/reviews`,
          "-f",
          "event=APPROVE",
          "-f",
          "body=probe: human approval of a bot-authored PR (phoebe#197)",
        ]);
        protection.human_approval = review.ok
          ? {
              ok: true,
              state: JSON.parse(review.out).state,
              user: JSON.parse(review.out).user?.login,
            }
          : review;

        await sleep(4000);
        const after = await call(`/repos/${args.repo}/pulls/${prNumber}`, { token });
        protection.after_review = {
          mergeable_state: after.json?.mergeable_state,
          mergeable: after.json?.mergeable,
        };
        const decision = ghAsHuman([
          "pr",
          "view",
          String(prNumber),
          "-R",
          args.repo,
          "--json",
          "reviewDecision,reviews",
        ]);
        protection.review_decision = decision.ok
          ? JSON.parse(decision.out).reviewDecision
          : decision;

        const merge = await call(`/repos/${args.repo}/pulls/${prNumber}/merge`, {
          token,
          method: "PUT",
          body: { merge_method: "squash" },
        });
        protection.bot_merge_attempt = { status: merge.status, message: merge.json?.message };
      }
      observations.branch_protection = protection;
    }
  } catch (e) {
    failed = true;
    observations.aborted = { error: String(e.stack || e.message).slice(0, 1200) };
  } finally {
    if (!args.keep) {
      const cleanup = {};
      if (protectionCreatedByProbe) {
        const del = ghAsHuman([
          "api",
          "--method",
          "DELETE",
          `repos/${args.repo}/branches/main/protection`,
        ]);
        cleanup.protection_removed = del.ok;
        if (!del.ok) cleanup.protection_remove_error = del.error;
      }
      if (prNumber) {
        const closed = await call(`/repos/${args.repo}/pulls/${prNumber}`, {
          token,
          method: "PATCH",
          body: { state: "closed" },
        });
        cleanup.pr_closed = closed.status === 200 || closed.json?.state === "closed";
        if (!cleanup.pr_closed) cleanup.pr_close_error = closed.json?.message;
      }
      if (seam?.push_ok) {
        const delRef = await call(`/repos/${args.repo}/git/refs/heads/${branch}`, {
          token,
          method: "DELETE",
        });
        cleanup.branch_deleted = delRef.status === 204;
        if (!cleanup.branch_deleted) cleanup.branch_delete_error = delRef.json?.message;
      }
      if (seam?.home) rmSync(seam.home, { recursive: true, force: true });
      if (seam?.work) rmSync(seam.work, { recursive: true, force: true });
      observations.cleanup = cleanup;
    } else {
      observations.kept = { branch, pr: prNumber, worktree: seam?.work, home: seam?.home };
    }

    console.log(JSON.stringify(observations, null, 2));
  }

  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
