#!/usr/bin/env node
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const API = "https://api.github.com";
const UA = "phoebe-probe-app-token";

function parseArgs(argv) {
  const out = { repos: [], json: false, keep: false, iKnow: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--app-id") out.appId = next();
    else if (a === "--key") out.key = next();
    else if (a === "--installation") out.installation = next();
    else if (a === "--repo") out.repos.push(next());
    else if (a === "--expired-check") out.expiredCheck = next();
    else if (a === "--json") out.json = true;
    else if (a === "--keep") out.keep = true;
    else if (a === "--i-know") out.iKnow = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

const expandHome = (p) => (p.startsWith("~/") ? homedir() + p.slice(1) : p);

async function call(path, { token, jwt, method = "GET", body, accept } = {}) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method,
    headers: {
      accept: accept ?? "application/vnd.github+json",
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
  return { status: res.status, headers: res.headers, json, text };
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
  const res = await call(`/app/installations/${installationId}/access_tokens`, {
    jwt,
    method: "POST",
    ...(body ? { body } : {}),
  });
  return res;
}

async function probeNarrowing({ installationId, jwt, repos, granted }) {
  const names = repos.map((r) => r.full.split("/")[1]);
  const ids = repos.map((r) => r.id);

  const cases = [
    { name: "no body (full installation grant)", body: undefined },
    { name: "permissions: subset (issues read only)", body: { permissions: { issues: "read" } } },
    {
      name: "permissions: MORE than granted (administration write)",
      body: { permissions: { administration: "write" } },
    },
    {
      name: "permissions: escalate a held grant (issues read → admin write)",
      body: { permissions: { issues: "read", administration: "write" } },
    },
    { name: "repositories: by name (one repo)", body: { repositories: [names[0]] } },
    { name: "repositories: by name (both)", body: { repositories: names } },
    { name: "repository_ids: by id (one repo)", body: { repository_ids: [ids[0]] } },
    {
      name: "repositories: a name NOT in the installation",
      body: { repositories: ["definitely-not-installed"] },
    },
  ];

  const results = [];
  for (const c of cases) {
    const res = await mint(installationId, jwt, c.body);
    results.push({
      case: c.name,
      status: res.status,
      granted_permissions: res.json?.permissions,
      repository_selection: res.json?.repository_selection,
      repositories: res.json?.repositories?.map((r) => r.full_name),
      expires_at: res.json?.expires_at,
      token_prefix: res.json?.token ? res.json.token.slice(0, 4) : undefined,
      message: res.json?.message,
      asked_for: c.body?.permissions,
      verdict:
        res.status === 422
          ? "REJECTED (422)"
          : res.status === 201
            ? JSON.stringify(res.json?.permissions) ===
              JSON.stringify({ ...granted, ...c.body?.permissions })
              ? "granted as asked"
              : "granted — compare map above against asked_for"
            : `unexpected ${res.status}`,
    });
  }
  return results;
}

async function probeIdentity({ token, repo, keep }) {
  const obs = {};

  const me = await call("/user", { token });
  obs.user_endpoint = { status: me.status, message: me.json?.message };

  const issue = await call(`/repos/${repo}/issues`, { token });
  const issueNumber = issue.json?.find?.((i) => !i.pull_request)?.number;
  const pr = await call(`/repos/${repo}/pulls`, { token });
  const prNumber = pr.json?.[0]?.number;
  const headSha = pr.json?.[0]?.head?.sha;
  obs.targets = { issueNumber, prNumber, headSha };

  if (issueNumber) {
    const c = await call(`/repos/${repo}/issues/${issueNumber}/comments`, {
      token,
      method: "POST",
      body: { body: "probe: installation-token identity check (phoebe#157)" },
    });
    obs.issue_comment = {
      status: c.status,
      login: c.json?.user?.login,
      id: c.json?.user?.id,
      type: c.json?.user?.type,
      author_association: c.json?.author_association,
      url: c.json?.html_url,
    };
    if (!keep && c.json?.id) {
      await call(`/repos/${repo}/issues/comments/${c.json.id}`, { token, method: "DELETE" });
      obs.issue_comment.cleaned_up = true;
    }
  }

  if (prNumber) {
    const c = await call(`/repos/${repo}/issues/${prNumber}/comments`, {
      token,
      method: "POST",
      body: { body: "probe: installation-token identity check on a PR (phoebe#157)" },
    });
    obs.pr_comment = {
      status: c.status,
      login: c.json?.user?.login,
      author_association: c.json?.author_association,
    };
    if (!keep && c.json?.id) {
      await call(`/repos/${repo}/issues/comments/${c.json.id}`, { token, method: "DELETE" });
      obs.pr_comment.cleaned_up = true;
    }
  }

  const branch = "probe/identity";
  const main = await call(`/repos/${repo}/git/ref/heads/main`, { token });
  if (main.status === 200) {
    await call(`/repos/${repo}/git/refs`, {
      token,
      method: "POST",
      body: { ref: `refs/heads/${branch}`, sha: main.json.object.sha },
    });
    const put = await call(`/repos/${repo}/contents/probe-identity.txt`, {
      token,
      method: "PUT",
      body: {
        message: "probe: who does an installation token commit as? (phoebe#157)",
        content: Buffer.from("probe\n").toString("base64"),
        branch,
      },
    });
    obs.commit = {
      status: put.status,
      author: put.json?.commit?.author,
      committer: put.json?.commit?.committer,
      github_author: put.json?.commit?.author?.name,
      verification: put.json?.commit?.verification,
    };
    if (!keep) {
      await call(`/repos/${repo}/git/refs/heads/${branch}`, { token, method: "DELETE" });
      obs.commit.cleaned_up = true;
    }
  }

  return obs;
}

async function probeRollup({ token, repo, prNumber }) {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$name:String!,$pr:Int!){
    repository(owner:$owner,name:$name){
      pullRequest(number:$pr){
        commits(last:1){ nodes { commit {
          oid
          statusCheckRollup { state contexts(first:10){ nodes {
            __typename
            ... on CheckRun { name conclusion status }
            ... on StatusContext { context state }
          } } }
        } } }
      }
    }
  }`;
  const res = await call("https://api.github.com/graphql", {
    token,
    method: "POST",
    body: { query, variables: { owner, name, pr: prNumber } },
  });
  const commit = res.json?.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
  return {
    status: res.status,
    errors: res.json?.errors?.map((e) => ({ type: e.type, message: e.message })),
    rollup_state: commit?.statusCheckRollup?.state ?? null,
    contexts: commit?.statusCheckRollup?.contexts?.nodes,
    verdict: res.json?.errors
      ? "ERROR — cannot query"
      : commit?.statusCheckRollup
        ? "CAN read the rollup"
        : "queried fine but rollup is null (indistinguishable from no checks)",
  };
}

async function probeStatusTaxonomy({ installationId, jwt, repos }) {
  const [a, b] = repos;
  const out = {};

  const narrowRes = await mint(installationId, jwt, { permissions: { issues: "read" } });
  const narrow = narrowRes.json.token;
  out.ungranted_permission = {
    probe: `GET /repos/${a.full}/actions/runs with an issues-read-only token`,
    ...(await call(`/repos/${a.full}/actions/runs`, { token: narrow }).then((r) => ({
      status: r.status,
      message: r.json?.message,
    }))),
  };
  out.granted_permission = {
    probe: `GET /repos/${a.full}/issues with the same token`,
    status: (await call(`/repos/${a.full}/issues`, { token: narrow })).status,
  };

  if (b) {
    const scopedRes = await mint(installationId, jwt, { repositories: [a.full.split("/")[1]] });
    const scoped = scopedRes.json.token;
    out.out_of_scope_repo = {
      probe: `GET /repos/${b.full} with a token narrowed to ${a.full}`,
      ...(await call(`/repos/${b.full}`, { token: scoped }).then((r) => ({
        status: r.status,
        message: r.json?.message,
      }))),
    };
  }

  const doomedRes = await mint(installationId, jwt);
  const doomed = doomedRes.json.token;
  const before = await call("/installation/repositories", { token: doomed });
  const del = await call("/installation/token", { token: doomed, method: "DELETE" });
  const after = await call("/installation/repositories", { token: doomed });
  out.revoked = {
    before_status: before.status,
    delete_status: del.status,
    after_status: after.status,
    after_message: after.json?.message,
  };

  const bogus = await call("/installation/repositories", {
    token: `ghs_${"0".repeat(36)}`,
  });
  out.never_valid = { status: bogus.status, message: bogus.json?.message };
  out.verdict =
    out.revoked.after_status === out.never_valid.status
      ? "revoked and never-valid are INDISTINGUISHABLE (same status + message)"
      : "revoked and never-valid differ — see statuses";

  return out;
}

async function probeRateLimit({ token, repos }) {
  const per = [];
  for (const repo of repos) {
    const res = await call(`/repos/${repo}`, { token });
    per.push({
      repo,
      limit: res.headers.get("x-ratelimit-limit"),
      remaining: res.headers.get("x-ratelimit-remaining"),
      used: res.headers.get("x-ratelimit-used"),
      resource: res.headers.get("x-ratelimit-resource"),
      reset: res.headers.get("x-ratelimit-reset"),
    });
  }
  return {
    per_repo: per,
    verdict:
      per.length > 1 && Number(per[0].remaining) > Number(per[1].remaining)
        ? "SHARED across repos in one installation"
        : "inconclusive — remaining did not decrement as expected",
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.expiredCheck) {
    const res = await call("/installation/repositories", { token: args.expiredCheck });
    console.log(
      JSON.stringify({ expired_token_status: res.status, message: res.json?.message }, null, 2),
    );
    return;
  }

  if (!args.iKnow) {
    console.error(
      "This script writes to the repos it is pointed at (comments, a branch, a commit).\n" +
        "Point it at scratch repos and pass --i-know.",
    );
    process.exit(2);
  }
  if (!args.appId || !args.key) throw new Error("--app-id and --key are required");

  const jwt = mintJwt({ appId: args.appId, keyPath: args.key });

  const app = await call("/app", { jwt });
  if (app.status !== 200) throw new Error(`GET /app → ${app.status}: ${app.json?.message}`);

  let installationId = args.installation;
  const installs = await call("/app/installations", { jwt });
  const install = installationId
    ? installs.json.find((i) => String(i.id) === String(installationId))
    : installs.json[0];
  installationId = install.id;

  const base = await mint(installationId, jwt);
  const token = base.json.token;

  const repoList = await call("/installation/repositories", { token });
  const repos = repoList.json.repositories.map((r) => ({ full: r.full_name, id: r.id }));
  const targets = args.repos.length ? args.repos : repos.map((r) => r.full);

  const observations = {
    app: { id: app.json.id, slug: app.json.slug, owner: app.json.owner.login },
    installation: {
      id: installationId,
      account: install.account?.login,
      repository_selection: install.repository_selection,
      permissions: install.permissions,
      repositories: repos,
    },
    token_shape: {
      prefix: token.slice(0, 4),
      length: token.length,
      expires_at: base.json.expires_at,
      ttl_minutes: Math.round((Date.parse(base.json.expires_at) - Date.now()) / 60000),
    },
  };

  observations.narrowing = await probeNarrowing({
    installationId,
    jwt,
    repos,
    granted: install.permissions,
  });

  const primary = targets[0];
  observations.identity = await probeIdentity({ token, repo: primary, keep: args.keep });
  observations.rollup = await probeRollup({
    token,
    repo: primary,
    prNumber: observations.identity.targets.prNumber,
  });
  observations.status_taxonomy = await probeStatusTaxonomy({ installationId, jwt, repos });
  observations.rate_limit = await probeRateLimit({ token, repos: targets });

  if (args.json) {
    console.log(JSON.stringify(observations, null, 2));
  } else {
    console.log(JSON.stringify(observations, null, 2));
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
