import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { DEFAULT_DRAIN_TIMEOUT_MS } from "../bootstrap/supervise-fleet.ts";
import { STOP_GRACE_SEC } from "./deployment-compose.ts";
import { OTLP_ENV_NAMES } from "../bootstrap/otlp.ts";
import {
  DEFAULT_PROMPT_FILE_BY_KIND,
  resolveConfig,
  type PhoebeUserConfig,
  type ProviderName,
  NOTICE_DEFAULTS,
  noticeEnvKeys,
} from "./config-schema.ts";
import {
  DEFAULT_TEMPLATE_PARAMS,
  formatInitReport,
  initTenant,
  mergeGitignore,
  planInitOutputs,
  readOriginRemoteUrl,
  renderTemplate,
  runInit,
} from "./init.ts";
import { providerBlocksIn, providerForImage } from "./provider-install.ts";
import {
  slugFromRemoteUrl,
  TENANT_ENV_EXAMPLE,
  TENANT_PLACEHOLDER_SLUG,
  TENANT_PLACEHOLDER_URL,
} from "./tenant-commands.ts";

const REPO_TEMPLATES = fileURLToPath(new URL("../templates", import.meta.url));

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "phoebe-init-test-"));
}

function msToComposeDuration(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function stopGracePeriodForService(compose: string, service: string): string | undefined {
  const lines = compose.split(/\r?\n/);
  let servicesIndent: number | undefined;
  let currentService: string | undefined;
  let serviceIndent: number | undefined;
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const text = line.trim();
    if (text === "services:") {
      servicesIndent = indent;
      currentService = undefined;
      serviceIndent = undefined;
      continue;
    }
    if (servicesIndent !== undefined && indent === servicesIndent + 2 && text.endsWith(":")) {
      currentService = text.slice(0, -1);
      serviceIndent = indent;
      continue;
    }
    if (
      currentService === service &&
      serviceIndent !== undefined &&
      indent > serviceIndent &&
      text.startsWith("stop_grace_period:")
    ) {
      return text.slice("stop_grace_period:".length).trim();
    }
    if (
      currentService !== undefined &&
      serviceIndent !== undefined &&
      indent <= serviceIndent &&
      text.endsWith(":")
    ) {
      currentService = undefined;
      serviceIndent = undefined;
    }
  }
  return undefined;
}

describe("planInitOutputs", () => {
  test("solo: scaffolds config, env example, three container files, every prompt, gitignore", () => {
    const plan = planInitOutputs("solo");
    const dests = plan.map((p) => p.destRelPath);
    expect(dests).toContain("phoebe.config.ts");
    expect(dests).toContain(".env.example");
    expect(dests).toContain("container/Dockerfile");
    expect(dests).toContain("container/compose.yml");
    expect(dests).toContain("container/compose.local.yml");
    expect(dests).toContain(".gitignore");
    expect(dests).not.toContain("container/README.md");
    for (const promptPath of Object.values(DEFAULT_PROMPT_FILE_BY_KIND)) {
      expect(dests).toContain(promptPath);
    }
  });

  test("workspace: engine-root files + mount docs, no prompts or child dirs", () => {
    const plan = planInitOutputs("workspace");
    const dests = plan.map((p) => p.destRelPath);
    expect(dests).toEqual([
      "phoebe.config.ts",
      ".env.example",
      "container/Dockerfile",
      "container/compose.yml",
      "container/compose.local.yml",
      "container/compose.tailscale-sidecar.yml",
      "container/compose.tailscale-host.yml",
      "container/tailscale/serve.json",
      "container/README.md",
      ".gitignore",
    ]);
    for (const promptPath of Object.values(DEFAULT_PROMPT_FILE_BY_KIND)) {
      expect(dests).not.toContain(promptPath);
    }
  });

  test("tenant profile uses initTenant (dynamic origin prefill), not the static plan", () => {
    expect(() => planInitOutputs("tenant")).toThrow(/initTenant/);
  });

  test("runInit delegates the tenant profile to initTenant", () => {
    const outcome = runInit({
      targetDir: makeTempDir(),
      profile: "tenant",
      tenant: { repoSlug: "acme/widget" },
      deps: { git: () => "" },
    });
    expect(outcome.profile).toBe("tenant");
    expect(outcome.tenant).toEqual({
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
    });
    expect(outcome.created).toContain("phoebe.config.ts");
  });

  test("the retired supervisor + daemon-overlay scaffolding is gone", () => {
    const dests = planInitOutputs().map((p) => p.destRelPath);
    expect(dests).not.toContain("container/supervisor.sh");
    expect(dests).not.toContain("container/compose.daemon.yml");
  });
});

describe("renderTemplate", () => {
  test("substitutes {{INSTALL_COMMAND}}, {{CLI_BIN}} and {{CLI_VERSION}}", () => {
    const out = renderTemplate("run {{INSTALL_COMMAND}} then {{CLI_BIN}}@{{CLI_VERSION}}", {
      installCommand: "pnpm i",
      cliBin: "phoebe-agent",
      cliVersion: "1.2.3",
    });
    expect(out).toBe("run pnpm i then phoebe-agent@1.2.3");
  });

  test("throws on an unknown {{TOKEN}}", () => {
    expect(() => renderTemplate("hello {{UNKNOWN}}", DEFAULT_TEMPLATE_PARAMS)).toThrow(/UNKNOWN/);
  });

  test("substitutes all occurrences of a token", () => {
    const out = renderTemplate("{{CLI_BIN}} and {{CLI_BIN}}", DEFAULT_TEMPLATE_PARAMS);
    expect(out).toBe("phoebe-agent and phoebe-agent");
  });
});

describe("mergeGitignore", () => {
  test("creates a bare list when no existing content", () => {
    const merged = mergeGitignore("", [".env", "node_modules/"]);
    expect(merged).toBe(".env\nnode_modules/\n");
  });

  test("appends missing entries under a Phoebe header when the file has content", () => {
    const merged = mergeGitignore("dist/\n", [".env", "node_modules/"]);
    expect(merged).toBe("dist/\n\n# Phoebe\n.env\nnode_modules/\n");
  });

  test("does not duplicate entries that already exist elsewhere", () => {
    const merged = mergeGitignore("dist/\nnode_modules/\n", [".env", "node_modules/"]);
    expect(merged).toBe("dist/\nnode_modules/\n\n# Phoebe\n.env\n");
  });

  test("returns input unchanged when every entry already present", () => {
    const existing = ".env\nnode_modules/\n";
    expect(mergeGitignore(existing, [".env", "node_modules/"])).toBe(existing);
  });

  test("handles a missing trailing newline on existing content", () => {
    const merged = mergeGitignore("dist/", [".env"]);
    expect(merged).toBe("dist/\n\n# Phoebe\n.env\n");
  });
});

describe("runInit", () => {
  test("records the crash-reporting consent in the scaffolded config (#474)", () => {
    const declined = makeTempDir();
    runInit({ targetDir: declined });
    expect(readFileSync(join(declined, "phoebe.config.ts"), "utf8")).toContain(
      "reporting: { maintainers: false },",
    );

    const consented = makeTempDir();
    runInit({ targetDir: consented, reportingMaintainers: true });
    expect(readFileSync(join(consented, "phoebe.config.ts"), "utf8")).toContain(
      "reporting: { maintainers: true },",
    );

    const workspace = makeTempDir();
    runInit({ targetDir: workspace, profile: "workspace", reportingMaintainers: true });
    expect(readFileSync(join(workspace, "phoebe.config.ts"), "utf8")).toContain(
      "reporting: { maintainers: true },",
    );
  });

  test("writes every planned file into an empty directory", () => {
    const target = makeTempDir();
    const report = runInit({ targetDir: target });

    for (const output of planInitOutputs()) {
      const abs = join(target, output.destRelPath);
      expect(statSync(abs).isFile()).toBe(true);
    }
    expect(report.skipped).toEqual([]);
    expect(report.created).toContain(".gitignore");
    expect(report.created).toContain("phoebe.config.ts");
    expect(report.created).toContain("container/Dockerfile");
    expect(report.updated).toEqual([]);
  });

  test("compose.yml passes every OTLP variable through, empty by default (#993)", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });
    const compose = readFileSync(join(target, "container/compose.yml"), "utf8");
    for (const name of OTLP_ENV_NAMES) {
      expect(compose).toContain(`      ${name}: "${"${"}${name}:-}"`);
    }
  });

  test("compose.yml passes the default notice variables through, empty by default (#1200)", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });
    const compose = readFileSync(join(target, "container/compose.yml"), "utf8");
    for (const name of noticeEnvKeys(NOTICE_DEFAULTS)) {
      expect(compose).toContain(`      ${name}: "${"${"}${name}:-}"`);
    }
  });

  test("scaffolds the remote-access overlays, inert, and leaves compose.yml free of them (map #690)", () => {
    const target = makeTempDir();
    const first = runInit({ targetDir: target });
    for (const file of [
      "container/compose.tailscale-sidecar.yml",
      "container/compose.tailscale-host.yml",
      "container/tailscale/serve.json",
    ]) {
      expect(first.created).toContain(file);
      expect(statSync(join(target, file)).isFile()).toBe(true);
    }
    expect(readFileSync(join(target, "container/compose.yml"), "utf8")).not.toMatch(/tailscale/i);
    expect(readFileSync(join(target, ".env.example"), "utf8")).toContain("TS_AUTHKEY=");
    expect(readFileSync(join(target, ".env.example"), "utf8")).not.toContain("PHOEBE_REMOTE_PORT");
    expect(readFileSync(join(target, "container/Dockerfile"), "utf8")).toContain(
      "/run/phoebe-mint",
    );
    const serve = JSON.parse(readFileSync(join(target, "container/tailscale/serve.json"), "utf8"));
    expect(serve.Web["${TS_CERT_DOMAIN}:443"].Handlers["/"].Proxy).toBe(
      "unix:/var/run/phoebe/api.sock",
    );

    const second = runInit({ targetDir: target });
    expect(second.created).toEqual([]);
    expect(second.skipped).toContain("container/compose.tailscale-sidecar.yml");
    expect(second.skipped).toContain("container/tailscale/serve.json");
  });

  test("Dockerfile pins `phoebe boot` into ENTRYPOINT so compose command: overrides append flags", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });
    const dockerfile = readFileSync(join(target, "container/Dockerfile"), "utf8");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/bin/tini", "--", "phoebe", "boot"]');
    expect(dockerfile).toContain("CMD []");
  });

  test("the scaffolded container marker satisfies the engine's execution gate", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });
    expect(readFileSync(join(target, "container/Dockerfile"), "utf8")).toContain(
      "touch /.phoebe-container",
    );
  });

  test("the scaffolded image runs the workload unprivileged, with writable volumes", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });
    const dockerfile = readFileSync(join(target, "container/Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^USER phoebe$/m);
    expect(dockerfile).toContain("chown -R phoebe:phoebe /data");
  });

  test("the scaffolded config declares an engine source the bootstrapper can read", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });
    const config = readFileSync(join(target, "phoebe.config.ts"), "utf8");
    expect(config).toContain("engine:");
    expect(config).toContain('import type { PhoebeUserConfig } from "phoebe-agent"');
    expect(config).not.toMatch(/^import (?!type )/m);
  });

  test("renders {{INSTALL_COMMAND}} and {{CLI_BIN}} into scaffolded files", () => {
    const target = makeTempDir();
    runInit({
      targetDir: target,
      params: { installCommand: "pnpm i", cliBin: "phoebe-agent" },
    });
    const dockerfile = readFileSync(join(target, "container/Dockerfile"), "utf8");
    expect(dockerfile).not.toMatch(/\{\{[A-Z_]+\}\}/);
    const config = readFileSync(join(target, "phoebe.config.ts"), "utf8");
    expect(config).toContain(`installCommand: "pnpm i"`);
    expect(config).toContain(`from "phoebe-agent"`);
  });

  test("does not overwrite existing files on re-run", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });

    const editedConfigContents = "// EDITED BY CONSUMER\nexport default {};\n";
    writeFileSync(join(target, "phoebe.config.ts"), editedConfigContents);
    const editedCompose = "services:\n  phoebe:\n    image: edited\n";
    writeFileSync(join(target, "container/compose.yml"), editedCompose);

    const report = runInit({ targetDir: target });

    expect(readFileSync(join(target, "phoebe.config.ts"), "utf8")).toBe(editedConfigContents);
    expect(readFileSync(join(target, "container/compose.yml"), "utf8")).toBe(editedCompose);
    expect(report.skipped).toContain("phoebe.config.ts");
    expect(report.skipped).toContain("container/compose.yml");
    expect(report.created).toEqual([]);
  });

  test("appends new gitignore entries without touching existing ones", () => {
    const target = makeTempDir();
    writeFileSync(join(target, ".gitignore"), "dist/\n");
    const report = runInit({ targetDir: target });
    const gitignore = readFileSync(join(target, ".gitignore"), "utf8");
    expect(gitignore.startsWith("dist/\n")).toBe(true);
    expect(gitignore).toContain(".env");
    expect(report.updated).toContain(".gitignore");
    expect(report.created).not.toContain(".gitignore");
  });

  test("creates the target directory when it does not exist", () => {
    const parent = makeTempDir();
    const target = join(parent, "nested/deeper");
    runInit({ targetDir: target });
    expect(statSync(join(target, "phoebe.config.ts")).isFile()).toBe(true);
  });

  test("scaffolded prompt files match the package root's prompts verbatim", () => {
    const packageRoot = makeTempDir();
    cpSync(REPO_TEMPLATES, join(packageRoot, "templates"), { recursive: true });
    const shipped = new Map<string, string>();
    for (const output of planInitOutputs("solo")) {
      if (output.source.kind !== "shipped-prompt") continue;
      const content = `# fixture ${output.source.promptRelPath}\n\nIssue #{{ISSUE_NUMBER}}\n`;
      mkdirSync(join(packageRoot, output.source.promptRelPath, ".."), { recursive: true });
      writeFileSync(join(packageRoot, output.source.promptRelPath), content);
      shipped.set(output.destRelPath, content);
    }
    expect(shipped.has("prompts/issues-prompt.md")).toBe(true);

    const target = makeTempDir();
    runInit({ targetDir: target, deps: { packageRoot } });

    for (const [destRelPath, content] of shipped) {
      expect(readFileSync(join(target, destRelPath), "utf8")).toBe(content);
    }
  });

  test("a fresh solo scaffold has no promptFiles block, and its prompts sit at the kinds' defaults", () => {
    const target = makeTempDir();
    runInit({ targetDir: target });

    const scaffolded = readFileSync(join(target, "phoebe.config.ts"), "utf8");
    expect(scaffolded).not.toContain("promptFiles");
    expect(scaffolded).not.toContain("workOrder");
    expect(scaffolded).not.toContain("workKinds");

    for (const promptPath of Object.values(DEFAULT_PROMPT_FILE_BY_KIND)) {
      expect(statSync(join(target, promptPath)).isFile()).toBe(true);
    }
  });
});

describe("runInit — the providers the image installs (#869)", () => {
  function scaffold(providers?: readonly ProviderName[], profile: "solo" | "workspace" = "solo") {
    const target = makeTempDir();
    runInit({ targetDir: target, profile, ...(providers !== undefined ? { providers } : {}) });
    return {
      dockerfile: readFileSync(join(target, "container/Dockerfile"), "utf8"),
      config: readFileSync(join(target, "phoebe.config.ts"), "utf8"),
    };
  }

  const instructions = (dockerfile: string) =>
    dockerfile
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");

  const PINS: Record<ProviderName, RegExp> = {
    claude: /^ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+$/m,
    cursor: /^ARG CURSOR_AGENT_VERSION=\S+$/m,
    codex: /^ARG CODEX_VERSION=\d+\.\d+\.\d+$/m,
    pi: /^ARG PI_CODING_AGENT_VERSION=\d+\.\d+\.\d+$/m,
    opencode: /^ARG OPENCODE_VERSION=\d+\.\d+\.\d+$/m,
    antigravity: /^ARG ANTIGRAVITY_VERSION=\d+\.\d+\.\d+$/m,
    grok: /^ARG GROK_VERSION=\d+\.\d+\.\d+$/m,
  };

  test("installs claude alone by default, and the config names it", () => {
    const { dockerfile, config } = scaffold();
    expect(providerBlocksIn(dockerfile)).toEqual(["claude"]);
    expect(instructions(dockerfile)).toMatch(PINS.claude);
    expect(instructions(dockerfile)).not.toMatch(/CURSOR_AGENT|CODEX_VERSION|@openai\/codex/);
    expect(config).toContain('defaultProvider: "claude",');
  });

  test("opencode alone: a pinned block, and the config names opencode", () => {
    const { dockerfile, config } = scaffold(["opencode"]);
    expect(providerBlocksIn(dockerfile)).toEqual(["opencode"]);
    const live = instructions(dockerfile);
    expect(live).toMatch(PINS.opencode);
    expect(live).toContain('"opencode-ai@${OPENCODE_VERSION}"');
    expect(live).not.toMatch(/claude-code|CURSOR_AGENT|@openai\/codex/);
    expect(config).toContain('defaultProvider: "opencode",');
  });

  test("antigravity alone: a pinned version, build and digests, and the config names antigravity", () => {
    const { dockerfile, config } = scaffold(["antigravity"]);
    expect(providerBlocksIn(dockerfile)).toEqual(["antigravity"]);
    const live = instructions(dockerfile);
    expect(live).toMatch(PINS.antigravity);
    expect(live).toMatch(/^ARG ANTIGRAVITY_BUILD=\d+$/m);
    expect(live).toMatch(/^ARG ANTIGRAVITY_SHA256_X64=[0-9a-f]{64}$/m);
    expect(live).toMatch(/^ARG ANTIGRAVITY_SHA256_ARM64=[0-9a-f]{64}$/m);
    expect(live).not.toMatch(/claude-code|CURSOR_AGENT|@openai\/codex|opencode/);
    expect(config).toContain('defaultProvider: "antigravity",');
  });

  test("grok alone: a pinned version and digests, and the config names grok", () => {
    const { dockerfile, config } = scaffold(["grok"]);
    expect(providerBlocksIn(dockerfile)).toEqual(["grok"]);
    const live = instructions(dockerfile);
    expect(live).toMatch(PINS.grok);
    expect(live).toMatch(/^ARG GROK_SHA256_X64=[0-9a-f]{64}$/m);
    expect(live).toMatch(/^ARG GROK_SHA256_ARM64=[0-9a-f]{64}$/m);
    expect(live).not.toMatch(/claude-code|CURSOR_AGENT|@openai\/codex|opencode|ANTIGRAVITY/);
    expect(config).toContain('defaultProvider: "grok",');
  });

  test("cursor alone: the image puts `agent` on PATH from the checksummed tarball, and the config names cursor", () => {
    const { dockerfile, config } = scaffold(["cursor"]);
    expect(providerBlocksIn(dockerfile)).toEqual(["cursor"]);
    const live = instructions(dockerfile);
    expect(live).toMatch(PINS.cursor);
    expect(live).toMatch(/^ARG CURSOR_AGENT_SHA256_X64=[0-9a-f]{64}$/m);
    expect(live).toMatch(/^ARG CURSOR_AGENT_SHA256_ARM64=[0-9a-f]{64}$/m);
    expect(live).toContain("sha256sum -c");
    expect(live).toMatch(/ln -s \S+ \/usr\/local\/bin\/agent\b/);
    expect(live).not.toMatch(/claude-code|@openai\/codex/);
    expect(config).toContain('defaultProvider: "cursor",');
    expect(config).not.toContain('defaultProvider: "claude"');
  });

  test("without claude, the config names the first one chosen", () => {
    const { dockerfile, config } = scaffold(["codex", "cursor"]);
    expect(providerBlocksIn(dockerfile)).toEqual(["cursor", "codex"]);
    expect(config).toContain('defaultProvider: "codex",');
  });

  test("with claude among them, the config names claude wherever it was listed", () => {
    const { dockerfile, config } = scaffold(["cursor", "claude"]);
    expect(providerBlocksIn(dockerfile)).toEqual(["claude", "cursor"]);
    expect(config).toContain('defaultProvider: "claude",');
  });

  test("every block it writes pins its version", () => {
    const { dockerfile } = scaffold(["claude", "cursor", "codex", "pi"]);
    const live = instructions(dockerfile);
    for (const provider of ["claude", "cursor", "codex", "pi"] as const) {
      expect(live, provider).toMatch(PINS[provider]);
    }
    expect(live).not.toMatch(
      /npm install -g "?@(anthropic-ai\/claude-code|openai\/codex|earendil-works\/pi-coding-agent)"?(\s|$)/m,
    );
    expect(live).not.toMatch(/curl[^\n]*\|\s*(bash|sh)\b/);
  });

  test("the scaffolded config resolves to the provider the image installs", async () => {
    for (const providers of [["claude"], ["cursor"], ["codex"], ["pi"]] as const) {
      const target = makeTempDir();
      runInit({ targetDir: target, providers });
      const { default: user } = (await import(join(target, "phoebe.config.ts"))) as {
        default: PhoebeUserConfig;
      };
      expect(resolveConfig(user).defaultProvider).toBe(providers[0]);
    }
  });

  test("a re-run fits the file it writes to the one it keeps", () => {
    const dir = makeTempDir();
    runInit({ targetDir: dir, providers: ["cursor"] });
    rmSync(join(dir, "phoebe.config.ts"));
    runInit({ targetDir: dir, providers: ["claude"] });
    expect(readFileSync(join(dir, "phoebe.config.ts"), "utf8")).toContain(
      'defaultProvider: "cursor",',
    );
  });

  test("a workspace tenant names the provider the root's image runs", () => {
    const root = makeTempDir();
    runInit({ targetDir: root, profile: "workspace", providers: ["cursor"] });
    const dockerfile = readFileSync(join(root, "container/Dockerfile"), "utf8");
    const tenant = join(root, "widget");
    runInit({
      targetDir: tenant,
      profile: "tenant",
      tenant: { repoSlug: "acme/widget", defaultProvider: providerForImage(dockerfile)! },
      deps: { git: () => "" },
    });
    expect(readFileSync(join(tenant, "phoebe.config.ts"), "utf8")).toContain(
      'defaultProvider: "cursor",',
    );
  });

  test("a workspace root's image is fitted too, and its config names no provider", () => {
    const { dockerfile, config } = scaffold(["cursor"], "workspace");
    expect(providerBlocksIn(dockerfile)).toEqual(["cursor"]);
    expect(config).not.toContain("defaultProvider");
  });
});

describe("runInit — workspace profile (#93)", () => {
  test("writes the workspace-root manifest into an empty directory", () => {
    const target = makeTempDir();
    const report = runInit({ targetDir: target, profile: "workspace" });

    for (const output of planInitOutputs("workspace")) {
      expect(statSync(join(target, output.destRelPath)).isFile()).toBe(true);
    }
    expect(existsSync(join(target, "prompts"))).toBe(false);
    expect(report.skipped).toEqual([]);
    expect(report.created).toContain("phoebe.config.ts");
    expect(report.created).toContain("container/README.md");
  });

  test("root config carries engine + workspace: { depth: 1 }", () => {
    const target = makeTempDir();
    runInit({ targetDir: target, profile: "workspace" });
    const config = readFileSync(join(target, "phoebe.config.ts"), "utf8");
    expect(config).toContain("engine:");
    expect(config).toMatch(/workspace:\s*\{\s*depth:\s*1\s*\}/);
    expect(config).not.toContain("repoSlug:");
    expect(config).not.toContain("repoUrl:");
    expect(config).toContain('import type { PhoebeUserConfig } from "phoebe-agent"');
    expect(config).not.toMatch(/^import (?!type )/m);
  });

  test("container templates match #57 solo scaffolding byte-for-byte (compose files)", () => {
    const solo = makeTempDir();
    const workspace = makeTempDir();
    runInit({ targetDir: solo, profile: "solo" });
    runInit({ targetDir: workspace, profile: "workspace" });
    for (const rel of [
      "container/Dockerfile",
      "container/compose.yml",
      "container/compose.local.yml",
    ] as const) {
      expect(readFileSync(join(workspace, rel), "utf8")).toBe(
        readFileSync(join(solo, rel), "utf8"),
      );
    }
  });

  test(".env.example is deployment-level (GH_TOKEN + providers + toggles)", () => {
    const target = makeTempDir();
    runInit({ targetDir: target, profile: "workspace" });
    const envExample = readFileSync(join(target, ".env.example"), "utf8");
    expect(envExample).toContain("GH_TOKEN=");
    expect(envExample).toContain("ANTHROPIC_API_KEY=");
    expect(envExample).toContain("CURSOR_API_KEY=");
    expect(envExample).toContain("CODEX_API_KEY=");
    expect(envExample).toContain("PHOEBE_DEFAULT_PROVIDER");
    expect(envExample).not.toMatch(/^TENANT_/m);
    expect(envExample).not.toMatch(/^REPO_/m);
  });

  test(".gitignore covers .env and node_modules only (no repos/**/.env)", () => {
    const target = makeTempDir();
    runInit({ targetDir: target, profile: "workspace" });
    const gitignore = readFileSync(join(target, ".gitignore"), "utf8");
    expect(gitignore).toContain(".env");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).not.toContain("repos/**/.env");
  });

  test("mount docs require :ro mount, .git, and materialize-before-boot", () => {
    const target = makeTempDir();
    runInit({ targetDir: target, profile: "workspace" });
    const readme = readFileSync(join(target, "container/README.md"), "utf8");
    expect(readme).toContain(":/etc/phoebe:ro");
    expect(readme).toMatch(/\.git/);
    expect(readme).toContain("git submodule update --init");
    expect(readme).toMatch(/skip-and-warn/i);
  });

  test("compose still bind-mounts the whole root :ro at /etc/phoebe", () => {
    const target = makeTempDir();
    runInit({ targetDir: target, profile: "workspace" });
    const compose = readFileSync(join(target, "container/compose.yml"), "utf8");
    expect(compose).toContain("- ..:/etc/phoebe:ro");
    expect(compose).toContain("working_dir: /etc/phoebe");
  });

  test("compose stop_grace_period is the stop grace, above the fleet drain timeout (#185)", () => {
    const target = makeTempDir();
    runInit({ targetDir: target, profile: "solo" });
    const compose = readFileSync(join(target, "container/compose.yml"), "utf8");
    expect(stopGracePeriodForService(compose, "phoebe")).toBe(
      msToComposeDuration(STOP_GRACE_SEC * 1000),
    );
    expect(STOP_GRACE_SEC * 1000).toBeGreaterThan(DEFAULT_DRAIN_TIMEOUT_MS);
  });
});

describe("slugFromRemoteUrl / initTenant (#94)", () => {
  test("slugFromRemoteUrl parses HTTPS, scp-like SSH, and ssh:// forms", () => {
    expect(slugFromRemoteUrl("https://github.com/acme/widget.git")).toBe("acme/widget");
    expect(slugFromRemoteUrl("https://github.com/acme/widget")).toBe("acme/widget");
    expect(slugFromRemoteUrl("git@github.com:acme/widget.git")).toBe("acme/widget");
    expect(slugFromRemoteUrl("ssh://git@github.com/acme/widget.git")).toBe("acme/widget");
    expect(slugFromRemoteUrl("https://x-access-token:tok@github.com/acme/widget.git")).toBe(
      "acme/widget",
    );
    expect(slugFromRemoteUrl("not-a-url")).toBeNull();
    expect(slugFromRemoteUrl("")).toBeNull();
  });

  test("readOriginRemoteUrl uses git remote get-url origin", () => {
    const calls: string[][] = [];
    const url = readOriginRemoteUrl("/tmp/child", (args, opts) => {
      calls.push(args);
      expect(opts?.cwd).toBe("/tmp/child");
      return "https://github.com/acme/widget.git\n";
    });
    expect(url).toBe("https://github.com/acme/widget.git");
    expect(calls).toEqual([["remote", "get-url", "origin"]]);
  });

  test("writes in-tree layout with no container/; config + env.example + .gitignore", () => {
    const target = makeTempDir();
    const result = initTenant({
      targetDir: target,
      git: () => {
        throw new Error("no remote");
      },
    });

    expect(existsSync(join(target, "phoebe.config.ts"))).toBe(true);
    expect(existsSync(join(target, ".env.example"))).toBe(true);
    expect(existsSync(join(target, ".gitignore"))).toBe(true);
    expect(existsSync(join(target, "container"))).toBe(false);
    expect(existsSync(join(target, "prompts"))).toBe(false);
    expect(result.created).toContain("phoebe.config.ts");
    expect(result.created).toContain(".env.example");
    expect(result.created).toContain(".gitignore");
    expect(readFileSync(join(target, ".env.example"), "utf8")).toBe(TENANT_ENV_EXAMPLE);
    expect(readFileSync(join(target, ".gitignore"), "utf8")).toContain(".env");
  });

  test("prefills repoSlug/repoUrl from child origin", () => {
    const target = makeTempDir();
    const origin = "git@github.com:acme/widget.git";
    const result = initTenant({
      targetDir: target,
      git: () => `${origin}\n`,
    });
    expect(result.repoSlug).toBe("acme/widget");
    expect(result.repoUrl).toBe(origin);
    const config = readFileSync(join(target, "phoebe.config.ts"), "utf8");
    expect(config).toContain('repoSlug: "acme/widget"');
    expect(config).toContain(`repoUrl: ${JSON.stringify(origin)}`);
    expect(config).not.toMatch(/\bengine\s*:/);
  });

  test("explicit --slug/--url overrides win over origin", () => {
    const target = makeTempDir();
    const result = initTenant({
      targetDir: target,
      repoSlug: "other/repo",
      repoUrl: "https://example.com/other/repo.git",
      git: () => "https://github.com/acme/widget.git\n",
    });
    expect(result.repoSlug).toBe("other/repo");
    expect(result.repoUrl).toBe("https://example.com/other/repo.git");
  });

  test("strips credentials from a tokenised origin before writing/printing repoUrl", () => {
    const target = makeTempDir();
    const result = initTenant({
      targetDir: target,
      git: () => "https://x-access-token:ghs_secret@github.com/acme/widget.git\n",
    });
    expect(result.repoSlug).toBe("acme/widget");
    expect(result.repoUrl).toBe("https://github.com/acme/widget.git");
    const config = readFileSync(join(target, "phoebe.config.ts"), "utf8");
    expect(config).not.toContain("ghs_secret");
    expect(config).not.toContain("x-access-token");
    expect(config).toContain('repoUrl: "https://github.com/acme/widget.git"');
  });

  test("absent origin falls back to the operator-fill placeholder", () => {
    const target = makeTempDir();
    const result = initTenant({
      targetDir: target,
      git: () => {
        throw new Error("fatal: No such remote 'origin'");
      },
    });
    expect(result.repoSlug).toBe(TENANT_PLACEHOLDER_SLUG);
    expect(result.repoUrl).toBe(TENANT_PLACEHOLDER_URL);
  });

  test("refuses to overwrite an existing phoebe.config.ts", () => {
    const target = makeTempDir();
    writeFileSync(join(target, "phoebe.config.ts"), "// existing\n");
    expect(() =>
      initTenant({
        targetDir: target,
        git: () => "https://github.com/acme/widget.git\n",
      }),
    ).toThrow(/already exists/);
  });

  test("opt-in --with-prompts seeds prompts/", () => {
    const target = makeTempDir();
    const result = initTenant({
      targetDir: target,
      withPrompts: true,
      seedPrompt: (dir) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "issues-prompt.md"), "prompt");
        return [join(dir, "issues-prompt.md")];
      },
      git: () => {
        throw new Error("no remote");
      },
    });
    expect(result.created.some((p) => p.includes("prompts"))).toBe(true);
    expect(readFileSync(join(target, "prompts/issues-prompt.md"), "utf8")).toBe("prompt");
  });

  test("a scaffolded child is discovered as a workspace tenant (ticket 1)", async () => {
    const { discoverWorkspaceTenants } = await import("../bootstrap/tenants.ts");
    const workspace = makeTempDir();
    const child = join(workspace, "widget");
    initTenant({
      targetDir: child,
      git: () => "https://github.com/acme/widget.git\n",
    });

    const discovery = await discoverWorkspaceTenants(
      workspace,
      { depth: 1 },
      {
        loadRepoSlug: async (configPath) => {
          const src = readFileSync(configPath, "utf8");
          const m = /repoSlug:\s*"([^"]+)"/.exec(src);
          if (!m) throw new Error(`no repoSlug in ${configPath}`);
          return m[1]!;
        },
      },
    );
    expect(discovery.mode).toBe("workspace");
    expect(discovery.tenants).toHaveLength(1);
    expect(discovery.tenants[0]!.slug).toBe("acme/widget");
    expect(discovery.tenants[0]!.dir).toBe(child);
  });
});

describe("formatInitReport", () => {
  test("lists created / updated / skipped sections and a re-run hint", () => {
    const rendered = formatInitReport({ created: ["a"], updated: ["b"], skipped: ["c"] }, "/tmp/x");
    expect(rendered).toContain("/tmp/x");
    expect(rendered).toContain("created");
    expect(rendered).toContain("updated");
    expect(rendered).toContain("skipped");
    expect(rendered).toContain("Delete them");
  });

  test("omits sections with no entries", () => {
    const rendered = formatInitReport({ created: ["a"], updated: [], skipped: [] }, "/tmp/x");
    expect(rendered).toContain("created");
    expect(rendered).not.toContain("updated:");
    expect(rendered).not.toContain("skipped");
  });
});
