import { describe, expect, test } from "vite-plus/test";
import { repoSlugArg, verifyGithubToken } from "./github-token.ts";

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

function github(answers: Record<string, Answer>) {
  const asked: { method: string; url: string; body: string | null; auth: string | null }[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
    const headers = new Headers(init?.headers);
    asked.push({
      method: init?.method ?? "GET",
      url,
      body: typeof init?.body === "string" ? init.body : null,
      auth: headers.get("authorization"),
    });
    const path = url.replace("https://api.github.com", "");
    const answer = Object.entries(answers).find(([prefix]) => path.startsWith(prefix))?.[1];
    if (answer === undefined) return Promise.reject(new Error(`ENOTFOUND ${url}`));
    return Promise.resolve(
      new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status,
        headers: { "content-type": "application/json", ...answer.headers },
      }),
    );
  };
  return { fetchFn, asked };
}

const SLUG = "JesusFilm/phoebe";
const TOKEN = "github_pat_11AAAA_example";

describe("verifyGithubToken", () => {
  test("a refusal whose body is cut off by the deadline is unknown, not limited", async () => {
    const { fetchFn } = github({ "/repos/JesusFilm/phoebe": { status: 200 } });
    const cutOff: typeof fetch = async (input, init) => {
      if (!(typeof input === "string" && input.endsWith("/rerun-failed-jobs"))) {
        return fetchFn(input, init);
      }
      const response = new Response(null, { status: 403 });
      const aborted = new DOMException("aborted", "AbortError");
      Object.defineProperty(response, "json", { value: () => Promise.reject(aborted) });
      return response;
    };

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn: cutOff });

    const actions = verdict.grants.find((grant) => grant.id === "actions")!;
    expect(actions.state).toBe("unknown");
    expect(verdict.ok).toBe(false);
  });

  test("a token with every grant is ok, and no probe writes anything real", async () => {
    const { fetchFn, asked } = github({
      "/repos/JesusFilm/phoebe/git/refs": {
        status: 422,
        body: { message: "Object does not exist" },
      },
      "/repos/JesusFilm/phoebe/pulls/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/issues/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs/": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs": { status: 200 },
      "/repos/JesusFilm/phoebe/contents/.github/workflows/": {
        status: 404,
        body: { message: "Branch phoebe-token-probe-never-created not found" },
      },
      "/repos/JesusFilm/phoebe": { status: 200 },
    });

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn });

    expect(verdict.ok).toBe(true);
    expect(verdict.slug).toBe(SLUG);
    expect(verdict.kind).toEqual({
      id: "fine-grained",
      label: "fine-grained personal access token",
      note: null,
    });
    expect(verdict.grants.map((grant) => [grant.id, grant.state, grant.detail])).toEqual([
      ["metadata", "granted", "HTTP 200"],
      ["contents", "granted", "HTTP 422"],
      ["pull_requests", "granted", "HTTP 404"],
      ["issues", "granted", "HTTP 404"],
      ["actions", "granted", "HTTP 404"],
      ["workflows", "granted", "HTTP 404"],
    ]);
    expect(verdict.grants[1]!.label).toBe("Contents: Read and write");
    expect(verdict.grants[5]!.label).toBe("Workflows: Read and write");

    const refs = asked.find((call) => call.url.endsWith("/git/refs"))!;
    expect(refs.method).toBe("POST");
    expect(refs.body).toContain("0000000000000000000000000000000000000000");
    const workflow = asked.find((call) => call.url.includes("/contents/.github/workflows/"))!;
    expect(workflow.method).toBe("DELETE");
    expect(JSON.parse(workflow.body!)).toMatchObject({
      sha: "0000000000000000000000000000000000000000",
      branch: "phoebe-token-probe-never-created",
    });
    expect(asked.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("a 403 on a probe is that grant missing, and the verdict is not ok", async () => {
    const { fetchFn } = github({
      "/repos/JesusFilm/phoebe/git/refs": { status: 422 },
      "/repos/JesusFilm/phoebe/pulls/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/issues/999999999": {
        status: 403,
        body: { message: "Resource not accessible by personal access token" },
      },
      "/repos/JesusFilm/phoebe/actions/runs": { status: 403 },
      "/repos/JesusFilm/phoebe/contents/.github/workflows/": { status: 404 },
      "/repos/JesusFilm/phoebe": { status: 200 },
    });

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn });

    expect(verdict.ok).toBe(false);
    expect(verdict.grants.find((grant) => grant.id === "issues")).toMatchObject({
      state: "missing",
      detail: "HTTP 403",
    });
    expect(verdict.grants.find((grant) => grant.id === "actions")!.state).toBe("missing");
  });

  test("a token that reads Actions but cannot write it is ok, with a note on that grant", async () => {
    const answers = (rerun: Answer) => ({
      "/repos/JesusFilm/phoebe/git/refs": { status: 422 },
      "/repos/JesusFilm/phoebe/pulls/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/issues/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs/": rerun,
      "/repos/JesusFilm/phoebe/actions/runs": { status: 200 },
      "/repos/JesusFilm/phoebe/contents/.github/workflows/": { status: 404 },
      "/repos/JesusFilm/phoebe": { status: 200 },
    });
    const { fetchFn, asked } = github(
      answers({
        status: 403,
        body: { message: "Resource not accessible by personal access token" },
      }),
    );

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn });

    expect(verdict.ok).toBe(true);
    expect(verdict.grants.find((grant) => grant.id === "actions")).toMatchObject({
      state: "limited",
      detail: "HTTP 403",
      note: expect.stringContaining("Flaky re-runs are off"),
    });
    expect(verdict.grants.filter((grant) => grant.note !== undefined)).toHaveLength(1);
    expect(asked.find((call) => call.url.endsWith("/rerun-failed-jobs"))).toMatchObject({
      method: "POST",
      url: `https://api.github.com/repos/${SLUG}/actions/runs/9007199254740991/rerun-failed-jobs`,
    });

    const rateLimited = await verifyGithubToken(SLUG, TOKEN, {
      fetchFn: github(answers({ status: 403, body: { message: "API rate limit exceeded" } }))
        .fetchFn,
    });
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.grants.find((grant) => grant.id === "actions")).toMatchObject({
      state: "unknown",
      detail: "HTTP 403: API rate limit exceeded",
    });
  });

  test("a token short only the Workflows grant is not ok, and says which one", async () => {
    const { fetchFn } = github({
      "/repos/JesusFilm/phoebe/git/refs": { status: 422 },
      "/repos/JesusFilm/phoebe/pulls/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/issues/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs/": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs": { status: 200 },
      "/repos/JesusFilm/phoebe/contents/.github/workflows/": {
        status: 403,
        body: { message: "Resource not accessible by personal access token" },
      },
      "/repos/JesusFilm/phoebe": { status: 200 },
    });

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn });

    expect(verdict.ok).toBe(false);
    expect(verdict.grants.filter((grant) => grant.state !== "granted")).toMatchObject([
      { id: "workflows", label: "Workflows: Read and write", state: "missing", detail: "HTTP 403" },
    ]);
  });

  test("a classic token's workflow scope is read off the header, since its 404 proves nothing", async () => {
    const answers = (scopes: string) => ({
      "/repos/JesusFilm/phoebe/git/refs": { status: 422 },
      "/repos/JesusFilm/phoebe/pulls/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/issues/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs/": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs": { status: 200 },
      "/repos/JesusFilm/phoebe/contents/.github/workflows/": {
        status: 404,
        headers: { "x-oauth-scopes": scopes },
      },
      "/repos/JesusFilm/phoebe": { status: 200 },
    });

    const without = await verifyGithubToken(SLUG, "ghp_example", {
      fetchFn: github(answers("gist, repo")).fetchFn,
    });
    expect(without.ok).toBe(false);
    expect(without.grants.find((grant) => grant.id === "workflows")).toMatchObject({
      state: "missing",
      detail: "the token has no `workflow` scope",
    });

    const withScope = await verifyGithubToken(SLUG, "ghp_example", {
      fetchFn: github(answers("gist, repo, workflow")).fetchFn,
    });
    expect(withScope.grants.find((grant) => grant.id === "workflows")!.state).toBe("granted");
  });

  test("a 403 that is about rate limits or SSO is unknown, with the message", async () => {
    const { fetchFn } = github({
      "/repos/JesusFilm/phoebe/git/refs": {
        status: 403,
        body: { message: "API rate limit exceeded" },
        headers: { "x-ratelimit-remaining": "0" },
      },
      "/repos/JesusFilm/phoebe/pulls/999999999": {
        status: 403,
        headers: { "x-github-sso": "required" },
      },
      "/repos/JesusFilm/phoebe/issues/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs/": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs": { status: 200 },
      "/repos/JesusFilm/phoebe/contents/.github/workflows/": { status: 404 },
      "/repos/JesusFilm/phoebe": { status: 200 },
    });

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn });

    expect(verdict.grants.find((grant) => grant.id === "contents")).toMatchObject({
      state: "unknown",
      detail: "HTTP 403: API rate limit exceeded",
    });
    expect(verdict.grants.find((grant) => grant.id === "pull_requests")!.state).toBe("unknown");
  });

  test("a repo the token cannot see is metadata missing, and a classic token carries a note", async () => {
    const { fetchFn } = github({
      "/repos/JesusFilm/phoebe/git/refs": { status: 404 },
      "/repos/JesusFilm/phoebe/pulls/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/issues/999999999": { status: 404 },
      "/repos/JesusFilm/phoebe/actions/runs": { status: 404 },
      "/repos/JesusFilm/phoebe": { status: 404 },
    });

    const verdict = await verifyGithubToken(SLUG, "ghp_example", { fetchFn });

    expect(verdict.grants[0]).toMatchObject({ id: "metadata", state: "missing" });
    expect(verdict.kind.id).toBe("classic");
    expect(verdict.kind.note).not.toBeNull();
  });

  test("a network failure is unknown with the reason, never a verdict on the token", async () => {
    const { fetchFn } = github({});

    const verdict = await verifyGithubToken(SLUG, TOKEN, { fetchFn });

    expect(verdict.ok).toBe(false);
    expect(verdict.grants.every((grant) => grant.state === "unknown")).toBe(true);
    expect(verdict.grants[0]!.detail).toContain("ENOTFOUND");
  });
});

describe("repoSlugArg", () => {
  test("passes a plain owner/repo and refuses anything that would move the probe", () => {
    expect(repoSlugArg("JesusFilm/phoebe")).toBe("JesusFilm/phoebe");
    expect(repoSlugArg("some_org/my.repo-2")).toBe("some_org/my.repo-2");
    for (const bad of [
      "owner/repo?x=1",
      "owner/repo#frag",
      "owner/..",
      "../repo",
      "owner/repo/extra",
      "owner",
      "",
      42,
      undefined,
    ]) {
      expect(() => repoSlugArg(bad), String(bad)).toThrow("owner/repo slug");
    }
  });
});
