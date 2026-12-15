import { describe, expect, test } from "vite-plus/test";
import {
  authHeader,
  buildCrashPayload,
  buildEnvelope,
  createCrashReporter,
  parseStackFrames,
  redactConfigDir,
  redactTenantPaths,
  type CrashContext,
} from "./crash-reporter.ts";
import { createRedactor } from "../bootstrap/redact-output.ts";
import { parseDsn, type FetchLike } from "./sentry-protocol.ts";

const context: CrashContext = {
  bootstrapVersion: "0.12.1",
  engineRef: "main",
  engineSha: "abc123",
  deploymentArm: "workspace",
  credentialArm: "app",
};
const NOW = new Date("2026-09-11T12:00:00Z");

describe("redactTenantPaths", () => {
  test("rewrites every per-tenant data path to <tenant>", () => {
    expect(
      redactTenantPaths(
        "at boot (/data/repos/acme/widget/repo/src/x.ts:1:2) and /data/repos/acme/gadget/worktrees/y",
      ),
    ).toBe("at boot (<tenant>/repo/src/x.ts:1:2) and <tenant>/worktrees/y");
  });
});

describe("redactTenantPaths with a non-default data base", () => {
  test("PHOEBE_DATA_DIR's layout is redacted too", () => {
    expect(
      redactTenantPaths(
        "at f (/home/me/phoebe-data/acme/widget/repo/x.ts:1:1)",
        "/home/me/phoebe-data/",
      ),
    ).toBe("at f (<tenant>/repo/x.ts:1:1)");
    expect(redactTenantPaths("/data/repos/acme/widget/x", "/home/me/phoebe-data")).toBe(
      "/data/repos/acme/widget/x",
    );
  });
});

describe("parseStackFrames", () => {
  test("reads named and anonymous frames, innermost last", () => {
    const frames = parseStackFrames(
      "Error: boom\n    at inner (/e/src/a.ts:10:5)\n    at /e/src/b.ts:20:1\n    at new Promise (<anonymous>)",
    );
    expect(frames).toEqual([
      { function: "new Promise (<anonymous>)", filename: "?" },
      { function: "<anonymous>", filename: "/e/src/b.ts", lineno: 20, colno: 1 },
      { function: "inner", filename: "/e/src/a.ts", lineno: 10, colno: 5 },
    ]);
  });
});

describe("buildCrashPayload", () => {
  const error = new Error("clone failed for /data/repos/acme/widget/repo");
  error.stack = "Error: clone failed\n    at run (/data/repos/acme/widget/repo/x.ts:1:1)";

  test("carries the phase and process tags, the error, and a redacted stack", () => {
    const payload = buildCrashPayload(
      {
        phase: "boot",
        level: "error",
        error,
        tenant: "acme/widget",
        ref: "issue:3",
        tags: { stage: "clone", exitCode: 1 },
      },
      context,
      { includeRef: false, now: NOW, eventId: "e1" },
    );
    expect(payload).toEqual({
      event_id: "e1",
      timestamp: "2026-09-11T12:00:00.000Z",
      platform: "node",
      logger: "phoebe",
      level: "error",
      release: "abc123",
      tags: {
        phase: "boot",
        bootstrapVersion: "0.12.1",
        engineRef: "main",
        engineSha: "abc123",
        node: process.version,
        deploymentArm: "workspace",
        credentialArm: "app",
        tenant: "redacted",
        stage: "clone",
        exitCode: "1",
      },
      exception: {
        values: [
          {
            type: "Error",
            value: "clone failed for <tenant>/repo",
            stacktrace: {
              frames: [{ function: "run", filename: "<tenant>/repo/x.ts", lineno: 1, colno: 1 }],
            },
          },
        ],
      },
    });
  });

  test("includeRef opens the tenant slug and the unit ref together", () => {
    const payload = buildCrashPayload(
      {
        phase: "upgrade",
        level: "fatal",
        error: "plain string",
        tenant: "acme/widget",
        ref: "issue:3",
      },
      { ...context, engineSha: null, deploymentArm: null },
      { includeRef: true, now: NOW, eventId: "e2" },
    );
    const tags = payload["tags"] as Record<string, string>;
    expect(tags["tenant"]).toBe("acme/widget");
    expect(tags["ref"]).toBe("issue:3");
    expect(tags["deploymentArm"]).toBe("unknown");
    expect(payload["release"]).toBeUndefined();
    expect(payload["exception"]).toEqual({ values: [{ type: "Error", value: "plain string" }] });
  });
});

describe("buildCrashPayload extra and fingerprint", () => {
  test("both are sent redacted when given", () => {
    const pat = `ghp_${"z".repeat(36)}`;
    const payload = buildCrashPayload(
      {
        phase: "boot",
        level: "error",
        error: new Error("x"),
        extra: { stderr: `boom at /data/repos/acme/widget/x.ts\ntoken ${pat}` },
        fingerprint: ["fast-exit", `cannot read /data/repos/acme/widget with ${pat}`],
      },
      context,
      { includeRef: false, now: NOW, eventId: "e1" },
    );
    expect(payload["extra"]).toEqual({ stderr: "boom at <tenant>/x.ts\ntoken [redacted]" });
    expect(payload["fingerprint"]).toEqual(["fast-exit", "cannot read <tenant> with [redacted]"]);
  });

  test("both are left off when absent or empty", () => {
    for (const extra of [undefined, {}]) {
      for (const fingerprint of [undefined, []]) {
        const payload = buildCrashPayload(
          {
            phase: "boot",
            level: "error",
            error: new Error("x"),
            ...(extra !== undefined ? { extra } : {}),
            ...(fingerprint !== undefined ? { fingerprint } : {}),
          },
          context,
          { includeRef: false, now: NOW, eventId: "e1" },
        );
        expect(payload).not.toHaveProperty("extra");
        expect(payload).not.toHaveProperty("fingerprint");
      }
    }
  });
});

describe("redactConfigDir", () => {
  test("rewrites the directory as a path, not as a prefix of a longer name", () => {
    expect(redactConfigDir("read /etc/phoebe/phoebe.config.ts", "/etc/phoebe/")).toBe(
      "read <config>/phoebe.config.ts",
    );
    expect(redactConfigDir("cwd /etc/phoebe: gone", "/etc/phoebe")).toBe("cwd <config>: gone");
    expect(redactConfigDir("/etc/phoebe-old/x", "/etc/phoebe")).toBe("/etc/phoebe-old/x");
  });

  test("redacts the directory before sentence punctuation but not before a file extension", () => {
    expect(redactConfigDir("config at /srv/fleet.", "/srv/fleet")).toBe("config at <config>.");
    expect(redactConfigDir("/srv/fleet.json /srv/fleet-old", "/srv/fleet")).toBe(
      "/srv/fleet.json /srv/fleet-old",
    );
    expect(redactConfigDir("not in /srv/fleet...", "/srv/fleet")).toBe("not in <config>...");
    expect(redactConfigDir("(/srv/fleet), then", "/srv/fleet")).toBe("(<config>), then");
  });

  test("a root or missing directory rewrites nothing", () => {
    expect(redactConfigDir("/etc/x", "/")).toBe("/etc/x");
    expect(redactConfigDir("/etc/x", undefined)).toBe("/etc/x");
  });
});

describe("buildEnvelope / authHeader", () => {
  test("three newline-separated lines and a v7 auth header naming the public key", () => {
    const dsn = parseDsn("https://key@o1.ingest.sentry.io/42");
    const envelope = buildEnvelope(dsn, { event_id: "e1", level: "error" }, NOW);
    const [header, item, body] = envelope.split("\n");
    expect(JSON.parse(header!)).toEqual({
      event_id: "e1",
      sent_at: "2026-09-11T12:00:00.000Z",
      dsn: "https://key@o1.ingest.sentry.io/42",
    });
    expect(JSON.parse(item!)).toEqual({ type: "event", length: body!.length });
    expect(JSON.parse(body!)).toEqual({ event_id: "e1", level: "error" });
    expect(authHeader(dsn)).toBe(
      "Sentry sentry_version=7, sentry_client=phoebe-crash-reporter/1, sentry_key=key",
    );
  });
});

describe("createCrashReporter", () => {
  function capturing() {
    const posts: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn: FetchLike = async (url, init) => {
      posts.push({ url, init });
      return new Response("", { status: 200 });
    };
    return { posts, fetchFn };
  }

  test("no block, or both switches off, builds no client and posts nothing", async () => {
    const { posts, fetchFn } = capturing();
    for (const reporting of [undefined, {}, { maintainers: false }]) {
      const reporter = createCrashReporter({
        reporting,
        context,
        fetchFn,
        maintainersDsn: "https://k@h/1",
      });
      expect(reporter.enabled).toBe(false);
      await reporter.report({ phase: "doctor", level: "error", error: new Error("x") });
    }
    expect(posts).toEqual([]);
  });

  test("both set means both targets get the same envelope", async () => {
    const { posts, fetchFn } = capturing();
    const reporter = createCrashReporter({
      reporting: { maintainers: true, dsn: "https://mine@my.host/7" },
      context,
      fetchFn,
      now: () => NOW,
      maintainersDsn: "https://k@o1.ingest.sentry.io/1",
    });
    expect(reporter.enabled).toBe(true);
    await reporter.report({
      phase: "migrate",
      level: "error",
      error: new Error("m001 verify failed"),
    });
    expect(posts.map((p) => p.url)).toEqual([
      "https://o1.ingest.sentry.io/api/1/envelope/",
      "https://my.host/api/7/envelope/",
    ]);
    const headers = posts[0]!.init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/x-sentry-envelope");
    expect(headers["X-Sentry-Auth"]).toContain("sentry_key=k");
    const [first, second] = posts.map((p) => p.init.body as string);
    expect(first).toBe(
      second!.replace("https://mine@my.host/7", "https://k@o1.ingest.sentry.io/1"),
    );
  });

  test("maintainers on with no baked-in DSN is a debug line, not a client", () => {
    const lines: string[] = [];
    const reporter = createCrashReporter({
      reporting: { maintainers: true },
      context,
      debug: (l) => lines.push(l),
      maintainersDsn: null,
    });
    expect(reporter.enabled).toBe(false);
    expect(lines[0]).toContain("carries no maintainers DSN");
  });

  test("an unparseable consumer DSN is dropped at debug level", () => {
    const lines: string[] = [];
    const reporter = createCrashReporter({
      reporting: { dsn: "nope" },
      context,
      debug: (l) => lines.push(l),
    });
    expect(reporter.enabled).toBe(false);
    expect(lines[0]).toContain("reporting.dsn DSN ignored");
  });

  test("a failed or rejected send is logged at debug and never thrown; flush waits it out", async () => {
    const lines: string[] = [];
    let calls = 0;
    const fetchFn: FetchLike = async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNREFUSED");
      return new Response("", { status: 429 });
    };
    const reporter = createCrashReporter({
      reporting: { dsn: "https://k@h/1" },
      context,
      fetchFn,
      debug: (l) => lines.push(l),
    });
    void reporter.report({ phase: "boot", level: "fatal", error: new Error("a") });
    void reporter.report({ phase: "boot", level: "fatal", error: new Error("b") });
    await reporter.flush();
    expect(lines).toEqual([
      "crash reporter: could not reach h — ECONNREFUSED",
      "crash reporter: h answered 429.",
    ]);
  });
});

describe("secrets never leave in a report", () => {
  const pat = `github_pat_${"x".repeat(30)}_${"y".repeat(40)}`;
  const opaque = "an-opaque-secret-value-123";

  test("the payload scrubs a token-bearing git URL from the message, stack and tags", () => {
    const error = new Error(
      `Command failed: git ls-remote https://x-access-token:${pat}@github.com/a/b.git v1`,
    );
    error.stack = `${error.message}\n    at f (/opt/x.ts:1:1)`;
    const payload = buildCrashPayload(
      { phase: "boot", level: "error", error, tags: { url: `https://u:${opaque}@h/x` } },
      context,
      { includeRef: false, now: NOW, eventId: "e1" },
    );
    const sent = JSON.stringify(payload);
    expect(sent).not.toContain(pat);
    expect(sent).not.toContain(opaque);
    expect(sent).toContain("@github.com/a/b.git");
  });

  test("the error class, context tags and release are scrubbed too", () => {
    const error = new Error("x");
    error.name = `Leak ${pat}`;
    const payload = buildCrashPayload(
      { phase: "boot", level: "error", error, tenant: `t-${pat}` },
      { ...context, engineRef: `https://u:${opaque}@h/r`, engineSha: pat },
      { includeRef: true, now: NOW, eventId: "e1" },
    );
    const sent = JSON.stringify(payload);
    expect(sent).not.toContain(pat);
    expect(sent).not.toContain(opaque);
  });

  test("a secret value this process holds is scrubbed in any shape", async () => {
    const posts: string[] = [];
    const fetchFn: FetchLike = async (_url, init) => {
      posts.push(typeof init?.body === "string" ? init.body : "");
      return new Response("", { status: 200 });
    };
    const reporter = createCrashReporter({
      reporting: { maintainers: true },
      context,
      fetchFn,
      now: () => NOW,
      maintainersDsn: "https://k@o1.ingest.sentry.io/1",
      env: { GH_TOKEN: opaque, HOME: "/home/phoebe" },
    });
    await reporter.report({ phase: "boot", level: "error", error: new Error(`saw ${opaque} raw`) });
    expect(posts).toHaveLength(1);
    expect(posts[0]).not.toContain(opaque);
    expect(posts[0]).toContain("saw [redacted] raw");
  });

  test("a shared redactor's later lessons and the config directory reach every sent string", async () => {
    const posts: string[] = [];
    const fetchFn: FetchLike = async (_url, init) => {
      posts.push(typeof init?.body === "string" ? init.body : "");
      return new Response("", { status: 200 });
    };
    const shared = createRedactor();
    const reporter = createCrashReporter({
      reporting: { maintainers: true },
      context,
      fetchFn,
      now: () => NOW,
      maintainersDsn: "https://k@o1.ingest.sentry.io/1",
      env: {},
      redactor: shared,
      configDir: "/srv/fleet",
    });
    shared.learnEnv({ OPENAI_API_KEY: "tenant-only-secret-42" });
    shared.learn(["store-held-secret-99"]);
    const leak = "tenant-only-secret-42 store-held-secret-99 /srv/fleet/acme/.env";
    expect(reporter.redact(leak)).toBe("[redacted] [redacted] <config>/acme/.env");
    await reporter.report({
      phase: "boot",
      level: "error",
      error: new Error(leak),
      extra: { stderr: leak },
      fingerprint: ["fast-exit", leak],
    });
    expect(posts[0]).not.toContain("tenant-only-secret-42");
    expect(posts[0]).not.toContain("store-held-secret-99");
    expect(posts[0]).not.toContain("/srv/fleet");
  });

  test("a host secret inside a longer tenant secret cannot split it before it is matched", () => {
    const shared = createRedactor();
    shared.learn(["prefix-abcdefghij-suffix"]);
    const reporter = createCrashReporter({
      reporting: { maintainers: true },
      context,
      now: () => NOW,
      maintainersDsn: "https://k@o1.ingest.sentry.io/1",
      env: { GH_TOKEN: "abcdefghij" },
      redactor: shared,
    });
    expect(reporter.redact("saw prefix-abcdefghij-suffix and abcdefghij")).toBe(
      "saw [redacted] and [redacted]",
    );
  });
});
