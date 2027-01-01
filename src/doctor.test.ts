import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { derivePaths } from "./paths.ts";
import { emptyStatus, statusPathFor, writeStatus } from "./unit-event.ts";
import { writeSecretStore } from "./secret-store.ts";
import {
  buildDoctorReport,
  readTenantSecretStore,
  secretStoreCheck,
  crashLoopCheck,
  declaredEnvCheck,
  describeRepoProbe,
  fetchRepoLabels,
  formatDoctorReport,
  labelsCheck,
  configPenCheck,
  launcherFloorCheck,
  promptDriftCheck,
  staleStateCheck,
  strayMembersCheck,
  tenantCredential,
  tenantRow,
  LEGACY_AGENT_GITHUB_TOKEN_CHECK,
  tenantTokenCheck,
  remoteCheck,
  telemetryCheck,
  wakeCheck,
  gatherWakeFacts,
  scanDeclaredEnv,
  providerKeyCheck,
  credentialIsolationCheck,
  containerCheck,
  containerImageCheck,
  containerKindsCheck,
  scanContainerKinds,
  scanProviderKeys,
  scanStepUps,
  stepUpsCheck,
  tenantKnobEnv,
} from "./doctor.ts";
import { createDeadline, DEADLINE_DETAIL } from "./doctor-deadline.ts";
import { relayStatusPath, writeRelayStatus, type RelayStatus } from "../bootstrap/github-relay.ts";

describe("describeRepoProbe", () => {
  test("200 is reachable", () => {
    expect(describeRepoProbe(200, "acme/widget").ok).toBe(true);
  });

  test("401/403/404 are token verdicts", () => {
    for (const status of [401, 403, 404]) {
      const probe = describeRepoProbe(status, "acme/widget");
      expect(probe.ok).toBe(false);
      expect(probe.detail).toMatch(/token cannot see the repo/);
    }
  });

  test("429 and 5xx fail without blaming the token", () => {
    for (const status of [429, 500, 502, 503]) {
      const probe = describeRepoProbe(status, "acme/widget");
      expect(probe.ok).toBe(false);
      expect(probe.detail).not.toMatch(/token cannot see/);
      expect(probe.detail).toMatch(/not a token verdict/);
    }
  });
});

describe("buildDoctorReport", () => {
  test("warn and unknown do not fail the report; fail does", () => {
    const ok = buildDoctorReport(
      [
        { id: "cli", state: "warn", detail: "behind" },
        { id: "supervisor", state: "unknown", detail: "not in container" },
      ],
      [],
    );
    expect(ok.ok).toBe(true);

    const failing = buildDoctorReport([{ id: "config", state: "fail", detail: "missing" }], []);
    expect(failing.ok).toBe(false);
  });

  test("a failing tenant check fails the whole report", () => {
    const report = buildDoctorReport(
      [{ id: "config", state: "ok", detail: "loads" }],
      [
        {
          path: "core",
          slug: "acme/core",
          checks: [{ id: "token", state: "fail", detail: "no GH_TOKEN" }],
        },
      ],
    );
    expect(report.ok).toBe(false);
    expect(formatDoctorReport(report)).toMatch(/1 failing check/);
  });
});

describe("tenantTokenCheck", () => {
  test("App arm is always ok regardless of token presence", () => {
    const withToken = tenantTokenCheck({
      arm: "app",
      token: "ghp_abc",
      envLabel: "/etc/phoebe/tenant/.env",
      inContainer: true,
    });
    expect(withToken.state).toBe("ok");
    expect(withToken.detail).toMatch(/App arm/);

    const noToken = tenantTokenCheck({
      arm: "app",
      token: undefined,
      envLabel: "/etc/phoebe/tenant/.env",
      inContainer: true,
    });
    expect(noToken.state).toBe("ok");
    expect(noToken.detail).toMatch(/App arm/);
  });

  test("App arm outside the container is still ok, not unverifiable", () => {
    const check = tenantTokenCheck({
      arm: "app",
      token: undefined,
      envLabel: "/etc/phoebe/tenant/.env",
      inContainer: false,
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/App arm/);
  });

  test("PAT arm with a token is ok", () => {
    const check = tenantTokenCheck({
      arm: "pat",
      token: "ghp_abc",
      envLabel: "/etc/phoebe/tenant/.env",
      inContainer: true,
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/GH_TOKEN present/);
  });

  test("PAT arm with no token inside the container is a real failure", () => {
    const check = tenantTokenCheck({
      arm: "pat",
      token: undefined,
      envLabel: "/etc/phoebe/tenant/.env",
      inContainer: true,
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/no GH_TOKEN/);
  });

  test("PAT arm with no token outside the container is unverifiable, not a failure", () => {
    const check = tenantTokenCheck({
      arm: "pat",
      token: undefined,
      envLabel: "/etc/phoebe/tenant/.env",
      inContainer: false,
    });
    expect(check.state).toBe("unknown");
    expect(check.detail).toMatch(/unverifiable/);
  });

  test("unverifiable state does not fail the report (AC: --check must not fail on it)", () => {
    const report = buildDoctorReport(
      [{ id: "config", state: "ok", detail: "loads" }],
      [
        {
          path: "tenant",
          slug: "acme/core",
          checks: [
            { id: "token", state: "unknown", detail: "unverifiable — ..." },
            { id: "repo", state: "unknown", detail: "not probed (unverifiable)" },
          ],
        },
      ],
    );
    expect(report.ok).toBe(true);
  });
});

describe("configPenCheck", () => {
  const configPath = "/etc/phoebe/phoebe.config.ts";

  test("a read-write mount is the pen, and the check says so", () => {
    const check = configPenCheck({ configPath, inContainer: true, writable: () => true });
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("read-write");
  });

  test("a read-only root config warns, with the mount line and the restart", () => {
    const check = configPenCheck({ configPath, inContainer: true, writable: () => false });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("read-write file mount");
    expect(check.detail).toContain("phoebe stop && phoebe start");
  });

  test("from the host the answer is unknown, never a pass", () => {
    const check = configPenCheck({ configPath, inContainer: false, writable: () => true });
    expect(check.state).toBe("unknown");
  });
});

describe("launcherFloorCheck", () => {
  test("no floor declared — ok, says check does not apply", () => {
    const check = launcherFloorCheck({
      minBootstrap: null,
      launcherVersion: "0.3.0",
      launcherSource: "dockerfile",
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/does not apply/);
  });

  test("launcher below floor (Dockerfile source) — fail with deadlock warning and fix hint", () => {
    const check = launcherFloorCheck({
      minBootstrap: "0.5.0",
      launcherVersion: "0.3.0",
      launcherSource: "dockerfile",
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toContain("0.3.0");
    expect(check.detail).toContain("0.5.0");
    expect(check.detail).toMatch(/not a staleness warning/);
    expect(check.detail).toMatch(/does no work/);
    expect(check.detail).toMatch(/ARG PHOEBE_AGENT_VERSION=0\.5\.0/);
    expect(check.detail).toMatch(/Dockerfile/);
  });

  test("launcher below floor (npm-global source) — fail with npm install fix hint", () => {
    const check = launcherFloorCheck({
      minBootstrap: "0.5.0",
      launcherVersion: "0.3.0",
      launcherSource: "npm-global",
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/npm install -g phoebe-agent@0\.5\.0/);
  });

  test("launcher exactly at floor — ok", () => {
    const check = launcherFloorCheck({
      minBootstrap: "0.5.0",
      launcherVersion: "0.5.0",
      launcherSource: "dockerfile",
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/meets the engine floor/);
  });

  test("launcher above floor — ok", () => {
    const check = launcherFloorCheck({
      minBootstrap: "0.5.0",
      launcherVersion: "0.7.1",
      launcherSource: "npm-global",
    });
    expect(check.state).toBe("ok");
  });

  test("floor declared but launcher version unknown (unpinned Dockerfile) — unknown", () => {
    const check = launcherFloorCheck({
      minBootstrap: "0.5.0",
      launcherVersion: null,
      launcherSource: "dockerfile",
    });
    expect(check.state).toBe("unknown");
    expect(check.detail).toMatch(/0\.5\.0/);
    expect(check.detail).toMatch(/ARG PHOEBE_AGENT_VERSION/);
  });

  test("floor declared but launcher unknown (no npm global) — unknown", () => {
    const check = launcherFloorCheck({
      minBootstrap: "0.5.0",
      launcherVersion: null,
      launcherSource: "npm-global",
    });
    expect(check.state).toBe("unknown");
    expect(check.detail).toMatch(/not installed globally/);
  });

  test("a floor-violating launcher fails the whole doctor report", () => {
    const report = buildDoctorReport(
      [
        { id: "config", state: "ok", detail: "loads" },
        {
          id: "launcher-floor",
          state: "fail",
          detail: "launcher 0.3.0 is below the engine floor 0.5.0 — ...",
        },
      ],
      [],
    );
    expect(report.ok).toBe(false);
  });
});

describe("crashLoopCheck", () => {
  test("an active quarantine warns and names both commits", () => {
    const check = crashLoopCheck(
      { lastGoodSha: "g".repeat(40), failingSha: "b".repeat(40), failureCount: 3 },
      3,
    );
    expect(check.state).toBe("warn");
    expect(check.detail).toMatch(/quarantined/);
    expect(check.detail).toContain("b".repeat(12));
    expect(check.detail).toContain("g".repeat(12));
  });

  test("crashes below the threshold warn without claiming quarantine", () => {
    const check = crashLoopCheck(
      { lastGoodSha: null, failingSha: "b".repeat(40), failureCount: 1 },
      3,
    );
    expect(check.state).toBe("warn");
    expect(check.detail).not.toMatch(/quarantined/);
  });

  test("a clean record is ok", () => {
    expect(
      crashLoopCheck({ lastGoodSha: "g".repeat(40), failingSha: null, failureCount: 0 }).state,
    ).toBe("ok");
    expect(crashLoopCheck({ lastGoodSha: null, failingSha: null, failureCount: 0 }).state).toBe(
      "ok",
    );
  });
});

describe("labelsCheck", () => {
  test("all labels present — ok, names the repo and every label it checked", () => {
    const check = labelsCheck({
      missing: [],
      present: [
        "ready-for-agent",
        "processing",
        "merged-to-feature",
        "ready-for-human",
        "phoebe:quarantined",
      ],
      slug: "acme/widget",
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/acme\/widget/);
    expect(check.detail).toMatch(/mergedLabel/);
    expect(check.detail).toContain("phoebe:quarantined");
  });

  test("one label missing — fail, names the label and the fix command", () => {
    const check = labelsCheck({
      missing: ["processing"],
      present: ["ready-for-agent", "ready-for-human"],
      slug: "acme/widget",
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/processing/);
    expect(check.detail).toMatch(/gh label create/);
    expect(check.detail).toMatch(/--repo acme\/widget/);
  });

  test("multiple labels missing — fail, fix command for each", () => {
    const check = labelsCheck({
      missing: ["processing", "ready-for-human"],
      present: ["ready-for-agent"],
      slug: "acme/widget",
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/processing/);
    expect(check.detail).toMatch(/ready-for-human/);
    expect(check.detail).toMatch(/gh label create/);
  });

  test("a missing mergedLabel fails with its own create command (#449)", () => {
    const check = labelsCheck({
      missing: ["merged-to-feature"],
      present: ["ready-for-agent", "processing", "ready-for-human"],
      slug: "acme/widget",
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toContain(`gh label create "merged-to-feature" --repo acme/widget`);
  });

  test("a missing-labels fail fails the tenant row", () => {
    const report = buildDoctorReport(
      [{ id: "config", state: "ok", detail: "loads" }],
      [
        {
          path: "tenant",
          slug: "acme/widget",
          checks: [
            { id: "token", state: "ok", detail: "present" },
            { id: "repo", state: "ok", detail: "reachable" },
            labelsCheck({
              missing: ["processing"],
              present: ["ready-for-agent", "ready-for-human"],
              slug: "acme/widget",
            }),
          ],
        },
      ],
    );
    expect(report.ok).toBe(false);
  });
});

describe("promptDriftCheck", () => {
  test("shipped default path — ok, says using shipped default", () => {
    const check = promptDriftCheck({
      issuePromptPath: "prompts/issues-prompt.md",
      defaultIssuePromptPath: "prompts/issues-prompt.md",
      promptContent: null,
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/shipped default/);
  });

  test("override with blocker rule — ok", () => {
    const check = promptDriftCheck({
      issuePromptPath: "vendor/prompts/issues.md",
      defaultIssuePromptPath: "prompts/issues-prompt.md",
      promptContent: "If blocked by another issue, edit the body to include `Blocked by #N`.",
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/blocker-recording rule/);
  });

  test("override that calls mark_blocked_by — ok", () => {
    const check = promptDriftCheck({
      issuePromptPath: "vendor/issues.md",
      defaultIssuePromptPath: "prompts/issues-prompt.md",
      promptContent: "If another issue blocks this one, call `mark_blocked_by`.",
    });
    expect(check.state).toBe("ok");
  });

  test("override with 'Blocked By' (mixed case) — ok", () => {
    const check = promptDriftCheck({
      issuePromptPath: "vendor/issues.md",
      defaultIssuePromptPath: "prompts/issues-prompt.md",
      promptContent: "Record blocker: Blocked By #N in the body.",
    });
    expect(check.state).toBe("ok");
  });

  test("override without blocker rule — warn, explains consequence and fix", () => {
    const check = promptDriftCheck({
      issuePromptPath: "vendor/prompts/issues.md",
      defaultIssuePromptPath: "prompts/issues-prompt.md",
      promptContent: "You are a coding agent. Work on the issue assigned to you.",
    });
    expect(check.state).toBe("warn");
    expect(check.detail).toMatch(/no blocker-recording rule/);
    expect(check.detail).toMatch(/quarantine/);
    expect(check.detail).toMatch(/mark_blocked_by/);
    expect(check.detail).toMatch(/Blocked by #N/);
    expect(check.detail).toMatch(/prompts\/issues-prompt\.md/);
  });

  test("override but file unreadable — warn", () => {
    const check = promptDriftCheck({
      issuePromptPath: "vendor/prompts/issues.md",
      defaultIssuePromptPath: "prompts/issues-prompt.md",
      promptContent: null,
    });
    expect(check.state).toBe("warn");
    expect(check.detail).toMatch(/could not be read/);
  });

  test("prompt-drift warn does not fail the report (warn is not fail)", () => {
    const report = buildDoctorReport(
      [{ id: "config", state: "ok", detail: "loads" }],
      [
        {
          path: "tenant",
          slug: "acme/widget",
          checks: [
            { id: "token", state: "ok", detail: "present" },
            promptDriftCheck({
              issuePromptPath: "vendor/issues.md",
              defaultIssuePromptPath: "prompts/issues-prompt.md",
              promptContent: "no blocker rule here",
            }),
          ],
        },
      ],
    );
    expect(report.ok).toBe(true);
  });
});

describe("fetchRepoLabels", () => {
  test("returns label names on 200", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify([{ name: "ready-for-agent" }, { name: "processing" }]), {
        status: 200,
      });
    const names = await fetchRepoLabels("acme/widget", "ghp_tok", mockFetch as typeof fetch);
    expect(names).toEqual(["ready-for-agent", "processing"]);
  });

  test("returns null when label list is denied (403)", async () => {
    const mockFetch = async () => new Response(null, { status: 403 });
    const names = await fetchRepoLabels("acme/widget", "ghp_tok", mockFetch as typeof fetch);
    expect(names).toBeNull();
  });

  test("returns null on network error", async () => {
    const mockFetch = async (): Promise<Response> => {
      throw new Error("ECONNREFUSED");
    };
    const names = await fetchRepoLabels("acme/widget", "ghp_tok", mockFetch as typeof fetch);
    expect(names).toBeNull();
  });
});

describe("containerImageCheck (#1316)", () => {
  const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-container-image-"));
  const { stateDir } = derivePaths("acme/widget", dir);
  const configPath = join(dir, "phoebe.config.mjs");
  const found = (container?: object) => {
    const user = { repoSlug: "acme/widget", repoUrl: "https://x.test/r.git", container };
    const commands = {
      installCommand: "i",
      checkCommand: "c",
      testCommand: "t",
      readyCommand: "r",
    };
    const path = configPath.replace("config", container === undefined ? "without" : "with");
    writeFileSync(path, `export default ${JSON.stringify({ ...user, ...commands })};`);
    return containerImageCheck({ configPath: path, dataBase: dir, env: {} });
  };
  const note = (containerOutOfDate?: string) =>
    writeStatus(statusPathFor(stateDir, "work"), {
      ...emptyStatus("acme/widget", "work"),
      ...(containerOutOfDate === undefined ? {} : { containerOutOfDate }),
    });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("warns with what the engine noted, for as long as it does", async () => {
    const container = { dockerfile: "Dockerfile" };
    expect(await found(container)).toBeNull();
    note("Dockerfile changed on main");
    expect(await found(container)).toEqual({
      id: "container-image",
      state: "warn",
      detail: "Dockerfile changed on main",
    });
    expect(await found()).toBeNull();
    note();
    expect(await found(container)).toBeNull();
  });
});

describe("tenantRow label access regression", () => {
  test("repo probe ok but label list denied — labels unknown with permission guidance", async () => {
    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/labels")) return new Response(null, { status: 403 });
      return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    };
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: mockFetch as typeof fetch,
      inContainer: false,
    });
    const labelsResult = row.checks.find((c) => c.id === "labels");
    expect(labelsResult?.state).toBe("unknown");
    expect(labelsResult?.detail).toMatch(/Issues:read/);
  });
});

describe("tenantRow landed-member label (#449)", () => {
  test("a repo without mergedLabel fails labels and prints the create command", async () => {
    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/labels")) {
        return new Response(
          JSON.stringify(
            ["ready-for-agent", "processing", "ready-for-human", "phoebe:quarantined"].map(
              (name) => ({ name }),
            ),
          ),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    };
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: mockFetch as typeof fetch,
      inContainer: false,
    });
    const labelsResult = row.checks.find((c) => c.id === "labels");
    expect(labelsResult?.state).toBe("fail");
    expect(labelsResult?.detail).toContain("merged-to-feature");
    expect(labelsResult?.detail).toContain(
      `gh label create "merged-to-feature" --repo acme/widget`,
    );
  });
});

describe("the container check (#1307)", () => {
  const container = { dockerfile: "Dockerfile" };

  test("a tenant without the block gets no check", () => {
    expect(containerCheck({}, null)).toBeNull();
  });

  test("an accepted block warns that it is not ready for general use", () => {
    const check = containerCheck({ container }, { workspace: {}, deployment: { slotCap: 2 } });
    expect(check).toMatchObject({ id: "container", state: "warn" });
    expect(check?.detail).toContain("not ready for general use yet");
  });

  test("a refused block fails with the fix, and the root's lifecycle commands count", () => {
    expect(containerCheck({ container: {} }, null)).toMatchObject({ state: "fail" });
    const commands = { startCommand: "./up.sh", stopCommand: "./down.sh" };
    const check = containerCheck({ container }, { workspace: {}, deployment: commands });
    expect(check?.state).toBe("fail");
    expect(check?.detail).toMatch(/in the root config.*Remove `startCommand`, `stopCommand`/);
  });
});

describe("the container-kinds check (#1305)", () => {
  const scan = (kinds: string, block = `container: { dockerfile: "Dockerfile" },`) => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-container-kinds-"));
    const configPath = join(dir, "phoebe.config.ts");
    writeFileSync(
      configPath,
      `export default {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  ${block}
  pipelines: { apart: { kinds: { ${kinds} } } },
};
`,
    );
    return scanContainerKinds({ configPath });
  };
  const check = async (kinds: string, block?: string) =>
    containerKindsCheck(await scan(kinds, block));
  const BENCH = `path: "phoebe-agent/kinds/bench", suite: "bench.json"`;

  test("a scheduled kind the container cannot run fails with the fix", async () => {
    const found = await check(`bench: { ${BENCH} }`);
    expect(found).toMatchObject({ id: "container-kinds", state: "fail" });
    expect(found?.detail).toMatch(/^kinds\.bench .*Set `disabled: true` in its block/);
  });

  test.each([
    ["observer", "kinds/observer"],
    ["dependency-updates", "kinds/dependency-updates"],
    ["dependency-security", "kinds/dependency-security"],
    ["dependencies", "kinds/dependencies-work"],
    ["plan", "kinds/plan"],
    ["flaky-tests", "kinds/flaky-tests"],
    ["doc-updates", "kinds/doc-updates"],
    ["skill-updates", "kinds/skill-updates"],
    ["sentry", "kinds/sentry", `org: "acme", project: 123`],
  ])("is absent for %s", async (name, path, options = "") => {
    expect(await scan(`"${name}": { path: "phoebe-agent/${path}", ${options} }`)).toEqual([]);
  });

  test("is absent for a disabled kind and without the block", async () => {
    expect(await check(`bench: { ${BENCH}, disabled: true }`)).toBeNull();
    expect(await check(`bench: { ${BENCH} }`, "")).toBeNull();
  });

  test("a scan that could not read the config leaves the finding to provider-key", () => {
    expect(containerKindsCheck({ error: "boom" })).toBeNull();
    expect(containerKindsCheck(null)).toBeNull();
  });
});

describe("tenantRow quarantine label (#823)", () => {
  test("a repo without phoebe:quarantined fails labels and prints the create command", async () => {
    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/labels")) {
        return new Response(
          JSON.stringify(
            ["ready-for-agent", "processing", "merged-to-feature", "ready-for-human"].map(
              (name) => ({ name }),
            ),
          ),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    };
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: mockFetch as typeof fetch,
      inContainer: false,
    });
    const labelsResult = row.checks.find((c) => c.id === "labels");
    expect(labelsResult?.state).toBe("fail");
    expect(labelsResult?.detail).toContain(
      `gh label create "phoebe:quarantined" --repo acme/widget`,
    );
  });
});

describe("tenantRow applies the PHOEBE_* env overlay to label names", () => {
  test("PHOEBE_MERGED_LABEL overrides the config file's mergedLabel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-env-overlay-"));
    writeFileSync(
      join(dir, "phoebe.config.ts"),
      `export const config = {\n  repoSlug: "acme/widget",\n  mergedLabel: "config-label",\n};\n`,
    );
    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/labels")) {
        return new Response(
          JSON.stringify(
            [
              "ready-for-agent",
              "processing",
              "env-label",
              "ready-for-human",
              "phoebe:quarantined",
            ].map((name) => ({
              name,
            })),
          ),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    };
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: mockFetch as typeof fetch,
      inContainer: false,
      configPath: join(dir, "phoebe.config.ts"),
      env: { PHOEBE_MERGED_LABEL: "env-label" },
    });
    const labelsResult = row.checks.find((c) => c.id === "labels");
    expect(labelsResult?.state).toBe("ok");
    expect(labelsResult?.detail).not.toContain("config-label");
  });

  test("the doctor process's own env does not leak into a tenant row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-env-isolation-"));
    writeFileSync(
      join(dir, "phoebe.config.ts"),
      `export const config = {\n  repoSlug: "acme/widget",\n  mergedLabel: "config-label",\n};\n`,
    );
    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/labels")) {
        return new Response(
          JSON.stringify(
            [
              "ready-for-agent",
              "processing",
              "config-label",
              "ready-for-human",
              "phoebe:quarantined",
            ].map((name) => ({
              name,
            })),
          ),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    };
    const previous = process.env.PHOEBE_MERGED_LABEL;
    process.env.PHOEBE_MERGED_LABEL = "ambient-label";
    try {
      const row = await tenantRow({
        path: "tenant",
        slug: "acme/widget",
        arm: "pat",
        token: "ghp_tok",
        envLabel: "/etc/phoebe/.env",
        fetchFn: mockFetch as typeof fetch,
        inContainer: false,
        configPath: join(dir, "phoebe.config.ts"),
        env: {},
      });
      const labelsResult = row.checks.find((c) => c.id === "labels");
      expect(labelsResult?.state).toBe("ok");
      expect(labelsResult?.detail).not.toContain("ambient-label");
    } finally {
      if (previous === undefined) delete process.env.PHOEBE_MERGED_LABEL;
      else process.env.PHOEBE_MERGED_LABEL = previous;
    }
  });
});

describe("tenantRow legacyAgentGitHubToken (#1140)", () => {
  const okFetch = async () =>
    new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });

  async function agentTokenCheckFor(configBody: string) {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-agent-token-"));
    writeFileSync(
      join(dir, "phoebe.config.ts"),
      `export const config = {\n  repoSlug: "acme/widget",\n${configBody}};\n`,
    );
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: okFetch as typeof fetch,
      inContainer: false,
      configPath: join(dir, "phoebe.config.ts"),
      env: {},
    });
    return row.checks.find((c) => c.id === LEGACY_AGENT_GITHUB_TOKEN_CHECK.id);
  }

  test("warns while the escape hatch is on", async () => {
    const check = await agentTokenCheckFor("  legacyAgentGitHubToken: true,\n");
    expect(check?.state).toBe("warn");
    expect(check?.detail).toMatch(/legacyAgentGitHubToken/);
    expect(check?.detail).toMatch(/GH_TOKEN/);
  });

  test("says nothing when it is off or unset", async () => {
    expect(await agentTokenCheckFor("  legacyAgentGitHubToken: false,\n")).toBeUndefined();
    expect(await agentTokenCheckFor("")).toBeUndefined();
  });
});

describe("tenantRow notice (#1200)", () => {
  async function noticeCheckFor(notice: string, env: NodeJS.ProcessEnv = {}) {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-notice-"));
    writeFileSync(
      join(dir, "phoebe.config.ts"),
      `export const config = {\n  repoSlug: "acme/widget",\n  ${notice}\n};\n`,
    );
    const asked: string[] = [];
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: (async (url: string | URL | Request) => {
        asked.push(String(url));
        return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
      }) as typeof fetch,
      inContainer: false,
      configPath: join(dir, "phoebe.config.ts"),
      env,
    });
    expect(asked.filter((url) => url.includes("hooks.example.test"))).toEqual([]);
    expect(JSON.stringify(row)).not.toContain("url-path-token");
    return row.checks.find((check) => check.id === "notice");
  }

  const URL_VALUE = "https://hooks.example.test/url-path-token";

  test("says nothing without the block", async () => {
    expect(await noticeCheckFor("", { PHOEBE_NOTICE_URL: URL_VALUE })).toBeUndefined();
  });

  test("fails on a URL no notice can go to, naming the variable", async () => {
    for (const [value, why] of [
      ["", "is not set"],
      ["url-path-token", "is not a URL"],
      ["http://hooks.example.test/url-path-token", "is not an https URL"],
    ] as const) {
      const check = await noticeCheckFor("notice: {},", { PHOEBE_NOTICE_URL: value });
      expect(check?.state).toBe("fail");
      expect(check?.detail).toContain(`PHOEBE_NOTICE_URL ${why}`);
    }
  });

  test("passes with a URL, noting a secret that is not set", async () => {
    const block = `notice: { urlEnv: "ACME_HOOK", events: ["paused"] },`;
    const unsigned = await noticeCheckFor(block, { ACME_HOOK: URL_VALUE });
    expect(unsigned?.state).toBe("ok");
    expect(unsigned?.detail).toContain("unsigned, because PHOEBE_NOTICE_SECRET is not set");
    const signed = await noticeCheckFor(block, {
      ACME_HOOK: URL_VALUE,
      PHOEBE_NOTICE_SECRET: "signing-value",
    });
    expect(signed?.state).toBe("ok");
    expect(signed?.detail).toContain("signed with PHOEBE_NOTICE_SECRET");
    expect(signed?.detail).not.toContain("signing-value");
  });

  test("fails on a malformed block, saying what is wrong with it", async () => {
    const check = await noticeCheckFor(`notice: { events: ["answered"] },`);
    expect(check?.state).toBe("fail");
    expect(check?.detail).toContain('"answered"');
  });
});

describe("tenantRow config load failure regression", () => {
  test("config import failure — labels and prompt-drift both unknown", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: mockFetch as typeof fetch,
      inContainer: false,
      configPath: `/tmp/phoebe-nonexistent-config-${Date.now()}.ts`,
    });
    const labelsResult = row.checks.find((c) => c.id === "labels");
    const driftResult = row.checks.find((c) => c.id === "prompt-drift");
    expect(labelsResult?.state).toBe("unknown");
    expect(labelsResult?.detail).toMatch(/config load failed/);
    expect(driftResult?.state).toBe("unknown");
    expect(driftResult?.detail).toMatch(/config load failed/);
  });
});

describe("tenantRow prompt-drift source (#419)", () => {
  const okFetch = async () =>
    new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });

  function scaffoldTenant(configBody: string): string {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-drift-"));
    writeFileSync(join(dir, "vendored-issues.md"), "# Issues\n\nDo the work.\n");
    writeFileSync(
      join(dir, "phoebe.config.ts"),
      `export const config = {\n  repoSlug: "acme/widget",\n${configBody}};\n`,
    );
    return join(dir, "phoebe.config.ts");
  }

  async function driftCheckFor(configBody: string) {
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: okFetch as typeof fetch,
      inContainer: false,
      configPath: scaffoldTenant(configBody),
    });
    return row.checks.find((c) => c.id === "prompt-drift");
  }

  test("reads the kind block's promptFile", async () => {
    const check = await driftCheckFor(
      `  pipelines: { work: { kinds: { issues: { promptFile: "./vendored-issues.md" } } } },\n`,
    );
    expect(check?.state).toBe("warn");
    expect(check?.detail).toMatch(/vendored-issues\.md/);
    expect(check?.detail).toMatch(/no blocker-recording rule/);
  });

  test("still reads the deprecated promptFiles alias", async () => {
    const check = await driftCheckFor(`  promptFiles: { issue: "./vendored-issues.md" },\n`);
    expect(check?.state).toBe("warn");
    expect(check?.detail).toMatch(/vendored-issues\.md/);
  });

  test("a config declaring neither is on the shipped default", async () => {
    const check = await driftCheckFor("");
    expect(check?.state).toBe("ok");
    expect(check?.detail).toMatch(/shipped default/);
  });
});

describe("declaredEnvCheck", () => {
  test("a scheduled kind's missing key is a tenant finding", () => {
    const check = declaredEnvCheck(
      [{ pipeline: "intake", kind: "slack-intake", key: "SLACK_BOT_TOKEN" }],
      "/etc/phoebe/repos/acme/widget/.env",
    );
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/intake\/slack-intake declares SLACK_BOT_TOKEN/);
    expect(check.detail).toMatch(/repos\/acme\/widget\/\.env/);
  });

  test("nothing missing passes", () => {
    expect(declaredEnvCheck([], "/etc/phoebe/.env").state).toBe("ok");
  });

  test("a config that would not load is unknown, not a shortfall", () => {
    expect(declaredEnvCheck(null, "/etc/phoebe/.env").state).toBe("unknown");
  });

  test("an unknown names the error that stopped the scan", () => {
    const check = declaredEnvCheck(
      { error: "phoebe.config.ts is missing required field(s): repoSlug." },
      "/etc/phoebe/.env",
    );
    expect(check.state).toBe("unknown");
    expect(check.detail).toContain("missing required field(s): repoSlug");
  });

  test("the check only appears when the caller ran the scan", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    const row = await tenantRow({
      path: "tenant",
      slug: "acme/widget",
      arm: "pat",
      token: "ghp_tok",
      envLabel: "/etc/phoebe/.env",
      fetchFn: mockFetch as typeof fetch,
      inContainer: false,
    });
    expect(row.checks.find((check) => check.id === "declared-env")).toBeUndefined();
  });
});

describe("scanDeclaredEnv", () => {
  const DECLARING_KIND = `export default {
  name: "nudge",
  oneShotEligible: true,
  promptFile: "prompts/custom.md",
  workspace: "scratch",
  requiredEnv: ["SLACK_BOT_TOKEN"],
  report: { noun: "nudge(s)", describe: (unit) => unit.ref },
  fetch: () => Promise.resolve([]),
  select: () => ({ unit: null, skipped: [], total: 0 }),
  run: () => Promise.resolve(),
};
`;
  const GOVERNING_CONFIG = `export default {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  pipelines: { intake: { kinds: { nudge: "./nudge.ts" } } },
};
`;

  test("a pointer tenant is scanned on the config it points at (#821)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-pointer-"));
    const root = join(dir, "phoebe.config.ts");
    writeFileSync(root, `export default { configDir: ".phoebe" };\n`);
    mkdirSync(join(dir, ".phoebe"));
    writeFileSync(join(dir, ".phoebe", "phoebe.config.ts"), GOVERNING_CONFIG);
    writeFileSync(join(dir, ".phoebe", "nudge.ts"), DECLARING_KIND);

    expect(await scanDeclaredEnv({ configPath: root, env: {} })).toEqual([
      { pipeline: "intake", kind: "nudge", key: "SLACK_BOT_TOKEN" },
    ]);
    expect(await scanDeclaredEnv({ configPath: root, env: { SLACK_BOT_TOKEN: "x" } })).toEqual([]);
  });

  test("a config that will not resolve answers with the first line of its error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-unresolved-"));
    const root = join(dir, "phoebe.config.ts");
    writeFileSync(root, `export default { repoSlug: "acme/widget" };\n`);

    const scan = await scanDeclaredEnv({ configPath: root, env: {} });
    expect(Array.isArray(scan)).toBe(false);
    const { error } = scan as { error: string };
    expect(error).toMatch(/missing required field\(s\)/);
    expect(error).not.toContain("\n");
  });
});

describe("credentialIsolationCheck", () => {
  test("a proxied provider reports ok", () => {
    const check = credentialIsolationCheck([
      {
        provider: "claude",
        key: "CLAUDE_CODE_OAUTH_TOKEN",
        kinds: ["default/issues"],
        state: "set",
      },
      { provider: "codex", key: "CODEX_API_KEY", kinds: ["default/reviews"], state: "set" },
    ]);
    expect(check).toEqual({
      id: "credential-isolation",
      state: "ok",
      detail:
        "claude: proxied; codex: proxied (proxied runs need a supervising bootstrapper; without one the agent holds the key directly)",
    });
  });

  test("a login file or a key the agent holds warns, naming the posture of each", () => {
    const check = credentialIsolationCheck([
      {
        provider: "claude",
        key: "ANTHROPIC_API_KEY",
        kinds: ["default/issues"],
        state: "login-file",
      },
      { provider: "cursor", key: "CURSOR_API_KEY", kinds: ["default/reviews"], state: "set" },
      { provider: "codex", key: "CODEX_API_KEY", kinds: ["default/checks"], state: "set" },
    ]);
    expect(check?.state).toBe("warn");
    expect(check?.detail).toContain(
      "claude: direct-file-login; cursor: direct-env; codex: proxied",
    );
    expect(check?.detail).toContain("cursor holds its key in the agent's environment");
    expect(check?.detail).toContain("claude can sign in from a login file");
  });

  test("every provider that holds its key in the agent's environment is named (#1318)", () => {
    const uses = (["cursor", "pi", "opencode", "antigravity", "grok"] as const).map((provider) => ({
      provider,
      key: "KEY",
      kinds: ["default/issues"],
      state: "set" as const,
    }));
    expect(credentialIsolationCheck(uses)?.detail).toContain(
      "cursor, pi, opencode, antigravity, grok hold their key in the agent's environment",
    );
  });

  test("a Claude key under a var the proxy cannot present is direct-env", () => {
    const check = credentialIsolationCheck([
      { provider: "claude", key: "MY_KEY", kinds: ["default/issues"], state: "set" },
    ]);
    expect(check?.detail).toContain("claude: direct-env");
  });

  test("says nothing when no provider can sign in or the scan failed", () => {
    expect(
      credentialIsolationCheck([
        {
          provider: "claude",
          key: "ANTHROPIC_API_KEY",
          kinds: ["default/issues"],
          state: "missing",
        },
      ]),
    ).toBeNull();
    expect(credentialIsolationCheck({ error: "boom" })).toBeNull();
    expect(credentialIsolationCheck(null)).toBeNull();
  });
});

describe("providerKeyCheck", () => {
  const envLabel = "/etc/phoebe/repos/acme/widget/.env";

  test("a provider whose key is unset fails, naming the key and the env file (#886)", () => {
    const check = providerKeyCheck(
      [
        {
          provider: "claude",
          key: "ANTHROPIC_API_KEY",
          kinds: ["default/issues", "default/reviews"],
          state: "missing",
        },
      ],
      envLabel,
    );
    expect(check.id).toBe("provider-key");
    expect(check.state).toBe("fail");
    expect(check.detail).toContain(
      `providerEnv.claude names ANTHROPIC_API_KEY, which is unset in ${envLabel}`,
    );
    expect(check.detail).toContain("default/issues, default/reviews");
    expect(check.detail).toMatch(/Not logged in/);
  });

  test("a pi pipeline whose key is empty fails (#1251)", () => {
    const check = providerKeyCheck(
      [{ provider: "pi", key: "ANTHROPIC_API_KEY", kinds: ["default/issues"], state: "missing" }],
      envLabel,
    );
    expect(check.state).toBe("fail");
    expect(check.detail).toContain("providerEnv.pi names ANTHROPIC_API_KEY, which is unset");
  });

  test("a grok pipeline with no key and no login file fails, naming both ways to sign in", () => {
    const check = providerKeyCheck(
      [{ provider: "grok", key: "XAI_API_KEY", kinds: ["default/issues"], state: "missing" }],
      envLabel,
    );
    expect(check.state).toBe("fail");
    expect(check.detail).toContain("providerEnv.grok names XAI_API_KEY, which is unset");
    expect(check.detail).toContain("~/.grok/auth.json");
    expect(check.detail).toContain("grok login --device-code");
  });

  test.each([
    ["login-file", "grok: signs in from ~/.grok/auth.json"],
    ["set", "grok: XAI_API_KEY set"],
  ] as const)("a grok pipeline passes when its state is %s", (state, detail) => {
    const check = providerKeyCheck(
      [{ provider: "grok", key: "XAI_API_KEY", kinds: ["default/issues"], state }],
      envLabel,
    );
    expect(check).toMatchObject({ state: "ok", detail });
  });

  test("a set key passes and never prints the value", () => {
    const check = providerKeyCheck(
      [{ provider: "claude", key: "ANTHROPIC_API_KEY", kinds: ["default/issues"], state: "set" }],
      envLabel,
    );
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("ANTHROPIC_API_KEY");
  });

  test("a codex key read from OPENAI_KEY passes and asks for the rename (#1130)", () => {
    const check = providerKeyCheck(
      [
        {
          provider: "codex",
          key: "CODEX_API_KEY",
          kinds: ["default/issues"],
          state: "set",
          legacyKey: "OPENAI_KEY",
        },
      ],
      envLabel,
    );
    expect(check.state).toBe("ok");
    expect(check.detail).toBe(
      "codex: CODEX_API_KEY unset, read from OPENAI_KEY (rename it to CODEX_API_KEY)",
    );
  });

  test("a login file passes", () => {
    const check = providerKeyCheck(
      [
        {
          provider: "claude",
          key: "ANTHROPIC_API_KEY",
          kinds: ["default/issues"],
          state: "login-file",
        },
      ],
      envLabel,
    );
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/\.credentials\.json/);
  });

  test("a login file doctor cannot look for warns", () => {
    const check = providerKeyCheck(
      [
        {
          provider: "claude",
          key: "ANTHROPIC_API_KEY",
          kinds: ["default/issues"],
          state: "unverifiable",
        },
      ],
      envLabel,
    );
    expect(check.state).toBe("warn");
    expect(check.detail).toMatch(/outside the container/);
  });

  test("a scan that did not run is unknown", () => {
    expect(providerKeyCheck(null, envLabel).state).toBe("unknown");
    const check = providerKeyCheck({ error: "boom" }, envLabel);
    expect(check.state).toBe("unknown");
    expect(check.detail).toContain("boom");
  });
});

describe("scanProviderKeys", () => {
  const config = (extra: string) => `export default {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
${extra}};
`;

  const write = (extra: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-provider-key-"));
    const path = join(dir, "phoebe.config.ts");
    writeFileSync(path, config(extra));
    return path;
  };

  test("the default provider's key, unset, is missing on every scheduled kind", async () => {
    const scan = await scanProviderKeys({
      configPath: write(""),
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" },
      loginFile: () => false,
    });
    expect(Array.isArray(scan)).toBe(true);
    const uses = scan as Exclude<typeof scan, { error: string }>;
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      provider: "claude",
      key: "ANTHROPIC_API_KEY",
      state: "missing",
    });
    expect(uses[0]?.kinds).toContain("work/issues");
  });

  test("a key no agent in the tenant's own container could use fails with the fix (#1312)", async () => {
    const scan = await scanProviderKeys({
      configPath: write(
        `  providerEnv: { claude: "MY_CLAUDE_KEY" },\n  container: { dockerfile: "Dockerfile" },\n`,
      ),
      env: { MY_CLAUDE_KEY: "a-key" },
      loginFile: () => false,
    });
    const check = providerKeyCheck(scan, "the tenant's .env");
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/names MY_CLAUDE_KEY.*set providerEnv\.claude to that name/);
    expect(check.detail).not.toContain("a-key");
  });

  test("providerEnv decides the key", async () => {
    const scan = await scanProviderKeys({
      configPath: write(`  providerEnv: { claude: "CLAUDE_CODE_OAUTH_TOKEN" },\n`),
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" },
      loginFile: () => false,
    });
    expect(scan).toEqual([
      expect.objectContaining({ key: "CLAUDE_CODE_OAUTH_TOKEN", state: "set" }),
    ]);
  });

  test("opencode with an empty key is reported missing", async () => {
    const scan = await scanProviderKeys({
      configPath: write(`  defaultProvider: "opencode",\n`),
      env: { ANTHROPIC_API_KEY: "" },
      loginFile: () => false,
    });
    expect(scan).toEqual([
      expect.objectContaining({
        provider: "opencode",
        key: "ANTHROPIC_API_KEY",
        state: "missing",
      }),
    ]);
  });

  test("antigravity with an empty key is reported missing", async () => {
    const scan = await scanProviderKeys({
      configPath: write(`  defaultProvider: "antigravity",\n`),
      env: { GEMINI_API_KEY: "" },
      loginFile: () => false,
    });
    expect(scan).toEqual([
      expect.objectContaining({
        provider: "antigravity",
        key: "GEMINI_API_KEY",
        state: "missing",
      }),
    ]);
  });

  test.each([
    ["step-up's", `stepUps: [{ provider: "codex" }]`],
    ["pre-review's", `preReview: { provider: "codex" }`],
  ])("a %s provider is reported against its kind (#1170, #1182)", async (_name, knob) => {
    const scan = await scanProviderKeys({
      configPath: write(`  pipelines: { work: { kinds: { issues: { ${knob} } } } },\n`),
      env: { ANTHROPIC_API_KEY: "sk-test" },
      loginFile: () => false,
    });
    expect(scan).toContainEqual({
      provider: "codex",
      key: "CODEX_API_KEY",
      kinds: ["work/issues"],
      state: "missing",
    });
  });

  test("a config that will not resolve answers with its error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-provider-key-"));
    const path = join(dir, "phoebe.config.ts");
    writeFileSync(path, `export default { repoSlug: "acme/widget" };\n`);
    const scan = await scanProviderKeys({ configPath: path, env: {}, loginFile: () => false });
    expect((scan as { error: string }).error).toMatch(/missing required field\(s\)/);
  });
});

describe("the step-ups check (#1170)", () => {
  const check = async (stepUps: string, env: Record<string, string> = {}, extra = "") => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-step-ups-"));
    const configPath = join(dir, "phoebe.config.ts");
    writeFileSync(
      configPath,
      `export default {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  ${extra}
  pipelines: { work: { kinds: { issues: { ${stepUps} } } } },
};
`,
    );
    return stepUpsCheck(await scanStepUps({ configPath, env }));
  };
  const THREE = `stepUps: [{ model: "a" }, { model: "b" }, { model: "c", effort: "high" }]`;

  test("is absent when no kind steps up, and ok when every entry can run", async () => {
    expect(await check(`stepUps: [{ model: "a" }, { model: "b" }]`)).toEqual({
      id: "step-ups",
      state: "ok",
      detail: "work/issues: 2 step-up(s)",
    });
  });

  test("warns about each entry maxUnproductiveRuns keeps from running", async () => {
    const third = await check(THREE);
    expect(third).toMatchObject({ id: "step-ups", state: "warn" });
    expect(third?.detail).toContain(
      "work/issues: `stepUps[2]` can never run, since maxUnproductiveRuns is 3",
    );
    expect((await check(THREE, { PHOEBE_MAX_UNPRODUCTIVE_RUNS: "2" }))?.detail).toContain(
      "`stepUps[1]`, `stepUps[2]` can never run, since maxUnproductiveRuns is 2",
    );
    expect((await check(THREE, {}, "maxUnproductiveRuns: 4,"))?.state).toBe("ok");
  });

  test("warns about the step-up fields a per-kind env name silences", async () => {
    const silenced = await check(`stepUps: [{ model: "a" }, { effort: "high" }]`, {
      PHOEBE_ISSUES_MODEL: "pinned",
      PHOEBE_ISSUES_PROVIDER: "claude",
    });
    expect(silenced?.state).toBe("warn");
    expect(silenced?.detail).toContain(
      "work/issues: PHOEBE_ISSUES_MODEL silences `stepUps[0].model`",
    );
    expect(silenced?.detail).not.toContain("PHOEBE_ISSUES_PROVIDER");
  });

  test("a pinned provider silences every field of an entry for another provider", async () => {
    const silenced = await check(
      `stepUps: [{ provider: "codex", model: "gpt-big" }, { model: "a" }]`,
      { PHOEBE_ISSUES_PROVIDER: "claude" },
    );
    expect(silenced?.detail).toBe(
      "work/issues: PHOEBE_ISSUES_PROVIDER silences `stepUps[0].provider`, `stepUps[0].model`.",
    );
  });

  test("a scan that could not read the config leaves the finding to provider-key", () => {
    expect(stepUpsCheck({ error: "boom" })).toBeNull();
    expect(stepUpsCheck(null)).toBeNull();
  });
});

describe("tenantKnobEnv", () => {
  test("a container-wide provider flip reaches the tenant, under its own value", () => {
    expect(tenantKnobEnv({ PHOEBE_AGENT: "cursor" }, {})["PHOEBE_AGENT"]).toBe("cursor");
    expect(tenantKnobEnv({ PHOEBE_AGENT: "cursor" }, { PHOEBE_AGENT: "codex" })).toMatchObject({
      PHOEBE_AGENT: "codex",
    });
  });

  test("a blank tenant value overrides nothing, and the container's secrets stay out", () => {
    const env = tenantKnobEnv(
      { PHOEBE_AGENT: "cursor", ANTHROPIC_API_KEY: "container-key" },
      { PHOEBE_AGENT: "", ANTHROPIC_API_KEY: "" },
    );
    expect(env["PHOEBE_AGENT"]).toBe("cursor");
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
  });
});

describe("staleStateCheck", () => {
  const dataDir = "/data/repos/acme/widget";

  test("a clean data directory is ok", () => {
    expect(staleStateCheck({ dataDir, items: [] })).toEqual({
      id: "stale-state",
      state: "ok",
      detail: `nothing orphaned under ${dataDir}`,
    });
  });

  test("orphans are a warn, counted by tier, never a fail", () => {
    const check = staleStateCheck({
      dataDir,
      items: [
        { tier: "state", path: `${dataDir}/state/intake`, detail: "no pipeline", reclaim: null },
        { tier: "scratch", path: `${dataDir}/scratch/triage`, detail: "no kind", reclaim: null },
      ],
    });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("2 orphan(s)");
    expect(check.detail).toContain("state 1, scratch 1");
    expect(check.detail).toContain("2 the next sweep reclaims");
  });

  test("a worktree the sweep refused names its path and how to reclaim it", () => {
    const path = `${dataDir}/worktrees/phoebe-issue-9`;
    const check = staleStateCheck({
      dataDir,
      items: [{ tier: "worktree", path, detail: "not clean", reclaim: "git worktree remove it" }],
    });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain(path);
    expect(check.detail).toContain("git worktree remove it");
    expect(check.detail).toContain("none of it auto-reclaimable");
  });

  test("warn findings leave the report exiting 0", () => {
    const report = buildDoctorReport(
      [],
      [
        {
          path: "tenant",
          slug: "acme/widget",
          checks: [
            staleStateCheck({
              dataDir,
              items: [
                {
                  tier: "state",
                  path: `${dataDir}/state/intake`,
                  detail: "no pipeline",
                  reclaim: null,
                },
              ],
            }),
          ],
        },
      ],
    );
    expect(report.ok).toBe(true);
  });
});

describe("strayMembersCheck", () => {
  const slug = "acme/widget";
  const stray = {
    issueNumber: 20,
    issueTitle: "Landed member",
    labels: ["merged-to-feature"],
    featureIssueNumber: 448,
    featureTitle: "Feature-member lifecycle",
    end: "merged" as const,
    hint: "close #20",
  };

  test("a repo with no strays is ok", () => {
    expect(strayMembersCheck({ slug, strays: [] })).toEqual({
      id: "stray-members",
      state: "ok",
      detail: `no open member of a retired feature is still labelled in ${slug}`,
    });
  });

  test("a stray is a warn naming the member, the feature and the repair", () => {
    const check = strayMembersCheck({ slug, strays: [stray] });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("1 stray member(s)");
    expect(check.detail).toContain(`#20 "Landed member"`);
    expect(check.detail).toContain(`#448 "Feature-member lifecycle" merged`);
    expect(check.detail).toContain("close #20");
  });

  test("a cancelled feature's stray offers the label strip as well as the close", () => {
    const check = strayMembersCheck({
      slug,
      strays: [
        {
          ...stray,
          labels: ["processing"],
          end: "cancelled",
          hint: `close #20, or strip "processing" to re-route it onto the default branch`,
        },
      ],
    });
    expect(check.detail).toContain("was cancelled");
    expect(check.detail).toContain("re-route it onto the default branch");
  });

  test("strays leave the report exiting 0, and --json carries them", () => {
    const report = buildDoctorReport(
      [],
      [{ path: "tenant", slug, checks: [strayMembersCheck({ slug, strays: [stray] })] }],
    );
    expect(report.ok).toBe(true);
    expect(JSON.parse(JSON.stringify(report))).toMatchObject({
      tenants: [{ checks: [{ id: "stray-members", state: "warn" }] }],
    });
  });
});

describe("tenantRow stray members (#487)", () => {
  function trackerFetch(overrides: { parentClosed?: boolean; prState?: string } = {}) {
    return async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (href.includes("/labels?")) {
        return json(
          [
            "ready-for-agent",
            "processing",
            "merged-to-feature",
            "ready-for-human",
            "phoebe:quarantined",
          ].map((name) => ({
            name,
          })),
        );
      }
      if (href.includes("/issues?")) {
        return json(
          href.includes(encodeURIComponent("merged-to-feature"))
            ? [{ number: 20, title: "Landed member", labels: [{ name: "merged-to-feature" }] }]
            : [],
        );
      }
      if (href.endsWith("/issues/20")) {
        return json({
          number: 20,
          title: "Landed member",
          state: "open",
          body: "",
          labels: [{ name: "merged-to-feature" }],
          parent_issue_url: "https://api.github.com/repos/acme/widget/issues/448",
        });
      }
      if (href.endsWith("/issues/448")) {
        return json({
          number: 448,
          title: "Feature-member lifecycle",
          state: overrides.parentClosed === true ? "closed" : "open",
          body: "",
          labels: [{ name: "phoebe:feature" }],
        });
      }
      if (href.includes("/pulls?")) {
        expect(href).toContain(encodeURIComponent("acme:phoebe/feature-448"));
        const state = overrides.prState ?? "MERGED";
        return json([
          {
            number: 99,
            state: state === "MERGED" ? "closed" : state.toLowerCase(),
            merged_at: state === "MERGED" ? "2026-01-01T00:00:00Z" : null,
          },
        ]);
      }
      return json({ id: 1, name: "widget" });
    };
  }

  const tenant = {
    path: "tenant",
    slug: "acme/widget",
    arm: "pat" as const,
    token: "ghp_tok",
    envLabel: "/etc/phoebe/.env",
    inContainer: false,
  };

  test("a member left labelled by a merged feature is a warn naming both", async () => {
    const row = await tenantRow({ ...tenant, fetchFn: trackerFetch() as typeof fetch });
    const check = row.checks.find((c) => c.id === "stray-members");
    expect(check?.state).toBe("warn");
    expect(check?.detail).toContain(`#20 "Landed member"`);
    expect(check?.detail).toContain(`#448 "Feature-member lifecycle" merged`);
    expect(check?.detail).toContain("close #20");
  });

  test("a cancelled feature's member gets the strip-the-label repair", async () => {
    const row = await tenantRow({
      ...tenant,
      fetchFn: trackerFetch({ prState: "CLOSED" }) as typeof fetch,
    });
    const check = row.checks.find((c) => c.id === "stray-members");
    expect(check?.state).toBe("warn");
    expect(check?.detail).toContain("was cancelled");
    expect(check?.detail).toContain(`strip "merged-to-feature"`);
  });

  test("a member of a live feature is not reported", async () => {
    const row = await tenantRow({
      ...tenant,
      fetchFn: trackerFetch({ prState: "OPEN" }) as typeof fetch,
    });
    expect(row.checks.find((c) => c.id === "stray-members")?.state).toBe("ok");
  });

  test("an issue list the token cannot read is unknown, not a finding", async () => {
    const denied = async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("/issues?")) return new Response(null, { status: 403 });
      if (href.includes("/labels?")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ id: 1, name: "widget" }), { status: 200 });
    };
    const row = await tenantRow({ ...tenant, fetchFn: denied as typeof fetch });
    const check = row.checks.find((c) => c.id === "stray-members");
    expect(check?.state).toBe("unknown");
    expect(check?.detail).toMatch(/Issues:read/);
  });

  test("a label with more open issues than the page cap is unknown, not a short list", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `Issue ${i + 1}`,
      labels: [{ name: "merged-to-feature" }],
    }));
    const capped = async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (href.includes("/labels?")) {
        return json(
          [
            "ready-for-agent",
            "processing",
            "merged-to-feature",
            "ready-for-human",
            "phoebe:quarantined",
          ].map((name) => ({
            name,
          })),
        );
      }
      if (href.includes("/issues?")) {
        return href.includes(encodeURIComponent("merged-to-feature")) ? json(fullPage) : json([]);
      }
      return json({ id: 1, name: "widget" });
    };
    const row = await tenantRow({ ...tenant, fetchFn: capped as typeof fetch });
    const check = row.checks.find((c) => c.id === "stray-members");
    expect(check?.state).toBe("unknown");
    expect(check?.detail).toMatch(/more than \d+ open issues/);
  });

  test("not probed when the repo check did not pass", async () => {
    const unreachable = async () => new Response(null, { status: 404 });
    const row = await tenantRow({ ...tenant, fetchFn: unreachable as typeof fetch });
    expect(row.checks.find((c) => c.id === "stray-members")).toEqual({
      id: "stray-members",
      state: "unknown",
      detail: "not probed (repo check did not pass)",
    });
  });
});

describe("tenantCredential (#507 §5)", () => {
  test("a tenant's own token wins — a PAT-arm tenant is leased nothing", () => {
    expect(
      tenantCredential({ own: "ghp_own", slug: "acme/widget", leases: { "acme/widget": "ghs_l" } }),
    ).toEqual({ token: "ghp_own", leased: false });
  });

  test("an App-arm tenant runs on the lease the supervisor handed over", () => {
    expect(
      tenantCredential({ own: undefined, slug: "acme/widget", leases: { "acme/widget": "ghs_l" } }),
    ).toEqual({ token: "ghs_l", leased: true });
  });

  test("a manual run leases nothing, so there is no token to probe with", () => {
    expect(tenantCredential({ own: undefined, slug: "acme/widget", leases: {} })).toEqual({
      token: undefined,
      leased: false,
    });
  });

  test("a tenant with no slug has nothing to look a lease up by", () => {
    expect(
      tenantCredential({ own: undefined, slug: null, leases: { "acme/widget": "ghs_l" } }),
    ).toEqual({ token: undefined, leased: false });
  });
});

describe("the App arm with a lease (#507 §5)", () => {
  const leased = {
    path: "tenant",
    slug: "acme/widget",
    arm: "app" as const,
    token: "ghs_leased",
    leased: true,
    envLabel: "/etc/phoebe/tenant/.env",
    inContainer: true,
  };

  const reachable = async (url: string | URL | Request) => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (href.includes("/labels?")) {
      return json(
        [
          "ready-for-agent",
          "processing",
          "merged-to-feature",
          "ready-for-human",
          "phoebe:quarantined",
        ].map((name) => ({
          name,
        })),
      );
    }
    if (href.includes("/issues?")) return json([]);
    return json({ id: 1, name: "widget" });
  };

  test("repo and labels are real checks, not `not probed (App arm)`", async () => {
    const row = await tenantRow({ ...leased, fetchFn: reachable as typeof fetch });
    expect(row.checks.find((c) => c.id === "repo")?.state).toBe("ok");
    expect(row.checks.find((c) => c.id === "labels")?.state).toBe("ok");
    expect(row.checks.find((c) => c.id === "stray-members")?.state).toBe("ok");
  });

  test("the token check says the credential was leased to this run", async () => {
    const row = await tenantRow({ ...leased, fetchFn: reachable as typeof fetch });
    expect(row.checks.find((c) => c.id === "token")?.detail).toMatch(/leased to this run/);
  });

  test("without a lease the App arm still defers to the runtime mint", async () => {
    const row = await tenantRow({
      ...leased,
      token: undefined,
      leased: false,
      fetchFn: reachable as typeof fetch,
    });
    expect(row.checks.find((c) => c.id === "repo")).toEqual({
      id: "repo",
      state: "unknown",
      detail: "not probed (App arm — repo access verified at runtime when the token is minted)",
    });
  });
});

describe("the run's deadline (#507 §7)", () => {
  const tenant = {
    path: "tenant",
    slug: "acme/widget",
    arm: "pat" as const,
    token: "ghp_tok",
    envLabel: "/etc/phoebe/.env",
    inContainer: false,
  };

  test("a tenant whose GitHub never answers goes unknown, not pending forever", async () => {
    const hangs = () => new Promise<Response>(() => {});
    const row = await tenantRow({
      ...tenant,
      fetchFn: hangs as unknown as typeof fetch,
      deadline: createDeadline(5),
    });
    const repo = row.checks.find((c) => c.id === "repo");
    expect(repo?.state).toBe("unknown");
    expect(repo?.detail).toBe(DEADLINE_DETAIL);
  });

  test("the checks behind the one that ran out of time are still reported", async () => {
    const hangs = () => new Promise<Response>(() => {});
    const row = await tenantRow({
      ...tenant,
      fetchFn: hangs as unknown as typeof fetch,
      deadline: createDeadline(5),
    });
    expect(row.checks.map((check) => check.id)).toEqual([
      "token",
      "repo",
      "labels",
      "stray-members",
    ]);
    expect(row.checks.find((c) => c.id === "token")?.state).toBe("ok");
  });
});

describe("the secret-store check (#504)", () => {
  const path = "/data/repos/acme/widget/state/secrets.json";

  test("no console-set secrets is an ok nobody has to read twice", () => {
    expect(secretStoreCheck({ store: {}, shadowed: [], envLabel: ".env", path })).toEqual({
      id: "secret-store",
      state: "ok",
      detail: "no console-set secrets",
    });
  });

  test("a store that shadows nothing is ok, and says how much it holds", () => {
    const check = secretStoreCheck({
      store: { GH_TOKEN: "x", CURSOR_API_KEY: "y" },
      shadowed: [],
      envLabel: "/etc/phoebe/widget/.env",
      path,
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("2 key(s)");
  });

  test("a collision warns, names the keys, and names the remedy", () => {
    const check = secretStoreCheck({
      store: { GH_TOKEN: "x", CURSOR_API_KEY: "y" },
      shadowed: ["CURSOR_API_KEY", "GH_TOKEN"],
      envLabel: "/etc/phoebe/widget/.env",
      path,
    });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("CURSOR_API_KEY, GH_TOKEN");
    expect(check.detail).toContain("/etc/phoebe/widget/.env");
    expect(check.detail).toContain("phoebe secret clear");
  });

  test("shadowing warns; it never fails the report", () => {
    const report = buildDoctorReport(
      [],
      [
        {
          path: "/etc/phoebe/widget",
          slug: "acme/widget",
          checks: [
            secretStoreCheck({
              store: { GH_TOKEN: "x" },
              shadowed: ["GH_TOKEN"],
              envLabel: ".env",
              path,
            }),
          ],
        },
      ],
    );
    expect(report.ok).toBe(true);
  });

  test("a store that will not parse is its own warn — nothing else would say so", () => {
    const check = secretStoreCheck({ store: null, shadowed: [], envLabel: ".env", path });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("will not parse");
  });

  test("the check never carries a value", () => {
    const check = secretStoreCheck({
      store: { GH_TOKEN: "ghp_secret_value" },
      shadowed: ["GH_TOKEN"],
      envLabel: ".env",
      path,
    });
    expect(JSON.stringify(check)).not.toContain("ghp_secret_value");
  });
});

describe("a tenant row over a secret store (#504)", () => {
  const base = {
    path: "tenant",
    slug: "acme/widget",
    arm: "pat" as const,
    token: "ghp_x",
    envLabel: "/etc/phoebe/tenant/.env",
    inContainer: true,
    fetchFn: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
  };

  test("a caller that never looked gets no check at all", async () => {
    const row = await tenantRow(base);
    expect(row.checks.find((check) => check.id === "secret-store")).toBeUndefined();
  });

  test("a tenant with no slug has no store, so still no check", async () => {
    const row = await tenantRow({
      ...base,
      secrets: { values: {}, path: null, shadowed: [] },
    });
    expect(row.checks.find((check) => check.id === "secret-store")).toBeUndefined();
  });

  test("the store's collisions ride in the row, beside the token they may explain", async () => {
    const row = await tenantRow({
      ...base,
      secrets: {
        values: { GH_TOKEN: "ghp_x" },
        path: "/data/repos/acme/widget/state/secrets.json",
        shadowed: ["GH_TOKEN"],
      },
    });
    const ids = row.checks.map((check) => check.id);
    expect(ids.indexOf("secret-store")).toBeLessThan(ids.indexOf("token"));
    expect(row.checks.find((check) => check.id === "secret-store")?.state).toBe("warn");
  });
});

describe("reading one tenant's store (#504)", () => {
  test("a slug-less tenant has nowhere to keep one", () => {
    expect(readTenantSecretStore(null, "/data/repos", {})).toEqual({
      values: {},
      path: null,
      shadowed: [],
    });
  });

  test("an absent store is an empty one, with a path to name", () => {
    const read = readTenantSecretStore("acme/widget", join(tmpdir(), "phoebe-no-such-data"), {});
    expect(read.values).toEqual({});
    expect(read.path).toContain(join("acme", "widget", "state", "secrets.json"));
  });

  test("a store is read against the tier below it, blanks excluded", () => {
    const dataBase = mkdtempSync(join(tmpdir(), "phoebe-doctor-store-"));
    const stateDir = join(dataBase, "acme", "widget", "state");
    mkdirSync(stateDir, { recursive: true });
    writeSecretStore(stateDir, { GH_TOKEN: "ghp_store", CURSOR_API_KEY: "sk" });
    const read = readTenantSecretStore("acme/widget", dataBase, {
      GH_TOKEN: "ghp_file",
      CURSOR_API_KEY: "",
    });
    expect(read.shadowed).toEqual(["GH_TOKEN"]);
  });

  test("a store that will not parse reads as null, never as empty", () => {
    const dataBase = mkdtempSync(join(tmpdir(), "phoebe-doctor-store-"));
    const stateDir = join(dataBase, "acme", "widget", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "secrets.json"), "not json");
    expect(readTenantSecretStore("acme/widget", dataBase, {}).values).toBeNull();
  });
});

describe("telemetryCheck (#993)", () => {
  test("no OTLP variable: forwarding is off, and that is fine", () => {
    const check = telemetryCheck({ OTEL_EXPORTER_OTLP_ENDPOINT: "" });
    expect(check.state).toBe("ok");
    expect(check.detail).toMatch(/^off\. /);
  });

  test("on: says where it sends, names the headers and never prints their values", () => {
    const check = telemetryCheck({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20collector-secret",
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("https://collector.example.com:4318/v1/traces");
    expect(check.detail).toContain("from OTEL_EXPORTER_OTLP_ENDPOINT");
    expect(check.detail).toContain("authorization");
    expect(check.detail).not.toContain("collector-secret");
  });

  test("the traces endpoint is used as given, and its query string is not printed", () => {
    const check = telemetryCheck({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://other.example.com",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example.com/ingest?key=secret",
    });
    expect(check.detail).toContain("https://collector.example.com/ingest ");
    expect(check.detail).not.toContain("secret");
  });

  test.each(["grpc", "http/protobuf"])("flags %s as unsupported", (protocol) => {
    const check = telemetryCheck({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
    });
    expect(check.state).toBe("warn");
    expect(check.detail).toContain(`\`${protocol}\``);
    expect(check.detail).toContain("http/json");
  });

  test("the traces protocol wins over the general one", () => {
    const check = telemetryCheck({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json",
    });
    expect(check.state).toBe("ok");
  });
});

describe("wakeCheck (#1135)", () => {
  const relay = { urlEnv: "PHOEBE_WEBHOOK_RELAY_URL", secretEnv: "PHOEBE_WEBHOOK_SECRET" };
  const env = {
    PHOEBE_WEBHOOK_RELAY_URL: "https://relay.example.com/stream/capability",
    PHOEBE_WEBHOOK_SECRET: "webhook-secret-value",
  };
  const connected: RelayStatus = {
    state: "connected",
    since: "2026-12-17T12:00:00.000Z",
    failures: 0,
    retryAt: null,
    lastError: null,
    accepted: 4,
    rejected: 0,
    lastDeliveryAt: "2026-12-17T12:05:00.000Z",
    lastRejectedAt: null,
  };
  const dataBase = (status: RelayStatus | null): string => {
    const dir = mkdtempSync(join(tmpdir(), "phoebe-doctor-wake-"));
    if (status !== null) writeRelayStatus(relayStatusPath(dir), status);
    return dir;
  };

  test("stays silent without wake.githubRelay", () => {
    const facts = gatherWakeFacts({ rootConfig: { wake: {} }, env, dataBase: dataBase(connected) });
    expect(wakeCheck(facts)).toBeNull();
    expect(wakeCheck(gatherWakeFacts({ rootConfig: null, env, dataBase: "/nowhere" }))).toBeNull();
  });

  test("a connected stream is ok, names the host only, and notes the poll fallback", () => {
    const check = wakeCheck(
      gatherWakeFacts({
        rootConfig: { wake: { githubRelay: {} } },
        env,
        dataBase: dataBase(connected),
      }),
    )!;
    expect(check.id).toBe("wake");
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("relay.example.com");
    expect(check.detail).toContain("stream connected since 2026-12-17T12:00:00.000Z");
    expect(check.detail).toContain("4 verified deliveries");
    expect(check.detail).toContain("pollIntervalMs stays active as the fallback");
    expect(check.detail).not.toContain("capability");
    expect(check.detail).not.toContain("webhook-secret-value");
  });

  test.each([
    [{}, "PHOEBE_WEBHOOK_RELAY_URL is not set"],
    [{ PHOEBE_WEBHOOK_RELAY_URL: "http://relay.example.com/s" }, "must be an https:// URL"],
    [
      { PHOEBE_WEBHOOK_RELAY_URL: "https://relay.example.com/s" },
      "PHOEBE_WEBHOOK_SECRET is not set",
    ],
  ])("fails on settings the relay cannot start with (%j)", (partial, said) => {
    const check = wakeCheck(
      gatherWakeFacts({ rootConfig: { wake: { githubRelay: {} } }, env: partial, dataBase: "/x" }),
    )!;
    expect(check.state).toBe("fail");
    expect(check.detail).toContain(said);
    expect(check.detail).toContain("pollIntervalMs");
  });

  test("a stream that is down warns with its reason and next dial", () => {
    const check = wakeCheck({
      relay,
      problem: null,
      host: "relay.example.com",
      status: {
        ...connected,
        state: "waiting",
        failures: 3,
        lastError: "the relay answered HTTP 502",
        retryAt: "2026-12-17T12:00:04.000Z",
      },
    })!;
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("the relay answered HTTP 502");
    expect(check.detail).toContain("3 failed dial(s), next at 2026-12-17T12:00:04.000Z");
  });

  test("rejected deliveries warn and point at the secret", () => {
    const check = wakeCheck({
      relay,
      problem: null,
      host: "relay.example.com",
      status: { ...connected, rejected: 2, lastRejectedAt: "2026-12-17T12:01:00.000Z" },
    })!;
    expect(check.state).toBe("warn");
    expect(check.detail).toContain("2 rejected for a missing or wrong X-Hub-Signature-256");
    expect(check.detail).toContain("PHOEBE_WEBHOOK_SECRET");
  });

  test("no recorded stream is unknown", () => {
    const check = wakeCheck(
      gatherWakeFacts({ rootConfig: { wake: { githubRelay: {} } }, env, dataBase: dataBase(null) }),
    )!;
    expect(check.state).toBe("unknown");
    expect(check.detail).toContain("no stream state recorded");
  });
});

describe("remoteCheck (map #690)", () => {
  const healthySidecar = {
    remote: { arm: "sidecar" as const },
    vantage: "container" as const,
    listener: { answering: true, where: "/var/run/phoebe/api.sock" },
    localApi: {
      status: {
        backendState: "Running",
        dnsName: "phoebe.tail4f2c.ts.net",
        certDomain: "phoebe.tail4f2c.ts.net",
      },
      servesSocket: true,
    },
    mintDrop: { path: "/run/phoebe-mint", exists: true, isDirectory: true, ownedByRoot: true },
    reported: {
      configured: true,
      arm: "sidecar" as const,
      url: "https://phoebe.tail4f2c.ts.net",
      sessions: { active: 1, expired: 0 },
      tampered: false,
      updatedAt: "2026-10-16T00:00:00.000Z",
    },
  };

  test("no block is unknown, and says the deployment is read locally", () => {
    expect(remoteCheck({ remote: undefined, vantage: "host" })).toEqual({
      id: "remote",
      state: "unknown",
      detail: expect.stringMatching(/no `remote` block/),
    });
  });

  test("a block that will not parse fails, so the typo is not hidden behind 'no block'", () => {
    const check = remoteCheck({
      remote: undefined,
      vantage: "host",
      configError: "remote.tailscale must be…",
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toContain("remote.tailscale must be");
  });

  test("sidecar, healthy, from inside: ok, names the vantage point, the node and the URL", () => {
    const check = remoteCheck(healthySidecar);
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("sidecar arm, in the container");
    expect(check.detail).toContain("listener answers on /var/run/phoebe/api.sock");
    expect(check.detail).toContain("node phoebe.tail4f2c.ts.net");
    expect(check.detail).toContain("https://phoebe.tail4f2c.ts.net");
    expect(check.detail).toContain("MCP at https://phoebe.tail4f2c.ts.net/mcp");
  });

  test("sidecar with LocalAPI down fails and names the sidecar service", () => {
    const check = remoteCheck({
      ...healthySidecar,
      localApi: { status: null, servesSocket: null },
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(/LocalAPI does not answer.*compose\.tailscale-sidecar\.yml/);
  });

  test("sidecar not yet on the tailnet warns; Serve not proxying to the socket fails", () => {
    const waiting = remoteCheck({
      ...healthySidecar,
      localApi: {
        status: { backendState: "NeedsLogin", dnsName: null, certDomain: null },
        servesSocket: true,
      },
    });
    expect(waiting.state).toBe("warn");
    expect(waiting.detail).toContain("NeedsLogin");
    const unserved = remoteCheck({
      ...healthySidecar,
      localApi: { ...healthySidecar.localApi, servesSocket: false },
    });
    expect(unserved.state).toBe("fail");
    expect(unserved.detail).toMatch(/serve\.json is not applied/);
  });

  test("a listener that does not answer fails and says the block is boot-time", () => {
    const check = remoteCheck({
      ...healthySidecar,
      listener: { answering: false, where: "/var/run/phoebe/api.sock", detail: "ENOENT" },
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(
      /nothing answers the descriptor.*ENOENT.*phoebe stop.*phoebe start/,
    );
  });

  test("the mint drop missing, or not root's, fails naming the path", () => {
    const missing = remoteCheck({
      ...healthySidecar,
      mintDrop: { path: "/run/phoebe-mint", exists: false, isDirectory: false, ownedByRoot: false },
    });
    expect(missing.state).toBe("fail");
    expect(missing.detail).toMatch(/\/run\/phoebe-mint is missing.*phoebe pair/);
    const stolen = remoteCheck({
      ...healthySidecar,
      mintDrop: { path: "/run/phoebe-mint", exists: true, isDirectory: true, ownedByRoot: false },
    });
    expect(stolen.state).toBe("fail");
    expect(stolen.detail).toMatch(/not owned by root/);
  });

  test("a tampered sessions file fails; an exhausted rejection budget warns", () => {
    const tampered = remoteCheck({
      ...healthySidecar,
      reported: { ...healthySidecar.reported, tampered: true },
    });
    expect(tampered.state).toBe("fail");
    expect(tampered.detail).toMatch(/sessions\.json differs/);
    const busy = remoteCheck({ ...healthySidecar, rejections: { exhausted: true, count: 12 } });
    expect(busy.state).toBe("warn");
    expect(busy.detail).toMatch(/12 pair attempts rejected/);
  });

  test("host arm, healthy, from the host: ok with the URL Serve answers on", () => {
    const check = remoteCheck({
      remote: { arm: "host", port: 7463, httpsPort: 443 },
      vantage: "host",
      overlays: { present: ["/d/container/compose.tailscale-host.yml"], missing: [] },
      services: { running: ["phoebe"], publishedPorts: ["127.0.0.1:7463:7463"] },
      serve: { state: "ready", url: "https://beast.tail4f2c.ts.net" },
    });
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("host arm, from the host");
    expect(check.detail).toContain("https://beast.tail4f2c.ts.net serves this deployment");
    expect(check.detail).toContain("MCP at https://beast.tail4f2c.ts.net/mcp");
  });

  test("host arm with a foreign mapping fails with the mapping named", () => {
    const check = remoteCheck({
      remote: { arm: "host", port: 7463, httpsPort: 443 },
      vantage: "host",
      overlays: { present: ["x"], missing: [] },
      services: { running: ["phoebe"], publishedPorts: ["127.0.0.1:7463:7463"] },
      serve: {
        state: "refused",
        detail:
          "https://beast.ts.net already proxies to http://127.0.0.1:3000, which is not this deployment.",
      },
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toContain("already proxies to http://127.0.0.1:3000");
  });

  test("the running services not matching the arm warns and says stop then start", () => {
    const noSidecar = remoteCheck({
      remote: { arm: "sidecar" },
      vantage: "host",
      overlays: { present: ["x", "y"], missing: [] },
      services: { running: ["phoebe"], publishedPorts: [] },
    });
    expect(noSidecar.state).toBe("warn");
    expect(noSidecar.detail).toMatch(/no tailscale service running.*phoebe stop.*phoebe start/);
    const leftover = remoteCheck({
      remote: { arm: "host", port: 7463, httpsPort: 443 },
      vantage: "host",
      overlays: { present: ["x"], missing: [] },
      services: { running: ["phoebe", "tailscale"], publishedPorts: ["127.0.0.1:7463:7463"] },
      serve: { state: "ready", url: "https://x" },
    });
    expect(leftover.state).toBe("warn");
    expect(leftover.detail).toMatch(/sidecar is still running/);
  });

  test("a missing overlay fails and points at phoebe init", () => {
    const check = remoteCheck({
      remote: { arm: "sidecar" },
      vantage: "host",
      overlays: { present: [], missing: ["/d/container/compose.tailscale-sidecar.yml"] },
      services: { running: [], publishedPorts: [] },
    });
    expect(check.state).toBe("fail");
    expect(check.detail).toMatch(
      /missing \/d\/container\/compose\.tailscale-sidecar\.yml.*phoebe init/,
    );
  });
});
