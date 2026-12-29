import { describe, expect, test } from "vite-plus/test";
import { buildAgentEnv, providerKeyNames, providerKeySource } from "./agent-env.ts";
import { CONFIG_DEFAULTS } from "./config-schema.ts";
import { GH_APP_ENV_PREFIX } from "./gh-app.ts";

const providerEnv = {
  cursor: "CURSOR_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  codex: "OPENAI_KEY",
  pi: "PI_VENDOR_KEY",
  opencode: "MISTRAL_API_KEY",
  antigravity: "GEMINI_API_KEY",
  grok: "XAI_API_KEY",
} as const;

const parentEnv = {
  PATH: "/usr/bin",
  HOME: "/home/agent",
  GH_TOKEN: "gh-secret",
  GIT_AUTHOR_NAME: "Phoebe",
  GIT_AUTHOR_EMAIL: "phoebe@example.com",
  GIT_COMMITTER_NAME: "Phoebe",
  GIT_COMMITTER_EMAIL: "phoebe@example.com",
  CURSOR_API_KEY: "cursor-secret",
  ANTHROPIC_API_KEY: "anthropic-secret",
  OPENAI_KEY: "openai-secret",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  SHELL: "/bin/bash",
};

describe("buildAgentEnv", () => {
  test("a pi agent holds the variable providerEnv.pi names and no other provider credential", () => {
    const keys = (piKey: string) =>
      Object.keys(
        buildAgentEnv({
          parentEnv: {
            ...parentEnv,
            [piKey]: "pi-secret",
            ANTHROPIC_AUTH_TOKEN: "stray",
            CLAUDE_CODE_OAUTH_TOKEN: "stray",
            CODEX_API_KEY: "stray",
          },
          provider: "pi",
          providerEnv: { ...CONFIG_DEFAULTS.providerEnv, pi: piKey },
        }),
      ).filter((key) => /KEY|TOKEN/.test(key));
    expect(keys(CONFIG_DEFAULTS.providerEnv.pi)).toEqual(["ANTHROPIC_API_KEY"]);
    expect(keys("OPENAI_API_KEY")).toEqual(["OPENAI_API_KEY"]);
  });

  test("never holds an OTEL_* variable, even one a kind's agentEnv names (#993)", () => {
    const otel = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example.com:4318/v1/traces",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20collector-secret",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_SERVICE_NAME: "phoebe",
      OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=prod",
    };
    for (const provider of ["claude", "cursor", "codex"] as const) {
      const env = buildAgentEnv({
        parentEnv: { ...parentEnv, ...otel },
        provider,
        providerEnv,
        agentEnv: Object.keys(otel),
      });
      expect(Object.keys(env).filter((key) => key.startsWith("OTEL_"))).toEqual([]);
      expect(JSON.stringify(env)).not.toContain("collector-secret");
    }
  });

  test("contains exactly the allowlist plus the active provider's key", () => {
    const env = buildAgentEnv({ parentEnv, provider: "claude", providerEnv });
    expect(env).toEqual({
      CI: "true",
      PATH: "/usr/bin",
      HOME: "/home/agent",
      GIT_AUTHOR_NAME: "Phoebe",
      GIT_AUTHOR_EMAIL: "phoebe@example.com",
      GIT_COMMITTER_NAME: "Phoebe",
      GIT_COMMITTER_EMAIL: "phoebe@example.com",
      ANTHROPIC_API_KEY: "anthropic-secret",
    });
  });

  test("holds no GitHub token by default, even one a kind's agentEnv names (#1140)", () => {
    for (const provider of ["claude", "cursor", "codex"] as const) {
      const env = buildAgentEnv({
        parentEnv: { ...parentEnv, GITHUB_TOKEN: "github-secret" },
        provider,
        providerEnv,
        agentEnv: ["GH_TOKEN", "GITHUB_TOKEN"],
      });
      expect(env).not.toHaveProperty("GH_TOKEN");
      expect(env).not.toHaveProperty("GITHUB_TOKEN");
      expect(JSON.stringify(env)).not.toContain("gh-secret");
      expect(JSON.stringify(env)).not.toContain("github-secret");
    }
  });

  test("gitHubToken hands GH_TOKEN back, and nothing else GitHub (#1140)", () => {
    const env = buildAgentEnv({
      parentEnv: { ...parentEnv, GITHUB_TOKEN: "github-secret" },
      provider: "claude",
      providerEnv,
      gitHubToken: true,
    });
    expect(env["GH_TOKEN"]).toBe("gh-secret");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
  });

  test("a provider key naming a GitHub token var never carries the token, under any name", () => {
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_APP_PRIVATE_KEY"]) {
      for (const gitHubToken of [false, true]) {
        const env = buildAgentEnv({
          parentEnv: {
            ...parentEnv,
            GITHUB_TOKEN: "github-secret",
            GH_APP_PRIVATE_KEY: "app-secret",
          },
          provider: "codex",
          providerEnv: { ...providerEnv, codex: key },
          gitHubToken,
        });
        expect(env).not.toHaveProperty("CODEX_API_KEY");
        expect(env).not.toHaveProperty("GITHUB_TOKEN");
        expect(env).not.toHaveProperty("GH_APP_PRIVATE_KEY");
        expect(JSON.stringify(env)).not.toContain("github-secret");
        expect(JSON.stringify(env)).not.toContain("app-secret");
        if (!gitHubToken) expect(JSON.stringify(env)).not.toContain("gh-secret");
      }
    }
  });

  test("a normal provider key still reaches Codex under both names", () => {
    const env = buildAgentEnv({ parentEnv, provider: "codex", providerEnv });
    expect(env["OPENAI_KEY"]).toBe("openai-secret");
    expect(env["CODEX_API_KEY"]).toBe("openai-secret");
  });

  test("OpenCode holds the one variable providerEnv names and no other provider's key", () => {
    const parent = { ...parentEnv, MISTRAL_API_KEY: "mistral-secret" };
    const env = buildAgentEnv({ parentEnv: parent, provider: "opencode", providerEnv });
    expect(env["MISTRAL_API_KEY"]).toBe("mistral-secret");
    for (const secret of ["anthropic-secret", "cursor-secret", "openai-secret"]) {
      expect(Object.values(env)).not.toContain(secret);
    }
  });

  test("Antigravity holds its key, and no other provider's", () => {
    const parent = { ...parentEnv, GEMINI_API_KEY: "gemini-secret" };
    const env = buildAgentEnv({ parentEnv: parent, provider: "antigravity", providerEnv });
    expect(env["GEMINI_API_KEY"]).toBe("gemini-secret");
    for (const secret of ["anthropic-secret", "cursor-secret", "openai-secret"]) {
      expect(Object.values(env)).not.toContain(secret);
    }
    expect(
      buildAgentEnv({ parentEnv: parent, provider: "claude", providerEnv }),
    ).not.toHaveProperty("GEMINI_API_KEY");
  });

  test("Antigravity's key also travels as GEMINI_API_KEY, the one name its CLI reads", () => {
    const env = buildAgentEnv({
      parentEnv: { ...parentEnv, MY_GEMINI_KEY: "mine", GEMINI_API_KEY: "someone else's" },
      provider: "antigravity",
      providerEnv: { ...providerEnv, antigravity: "MY_GEMINI_KEY" },
    });
    expect(env).toMatchObject({ MY_GEMINI_KEY: "mine", GEMINI_API_KEY: "mine" });
  });

  test("Grok holds its key as XAI_API_KEY whatever variable names it, and no other provider's", () => {
    const parent = { ...parentEnv, GEMINI_API_KEY: "gemini-secret", MY_XAI_KEY: "xai-secret" };
    const named = { ...providerEnv, grok: "MY_XAI_KEY" };
    const env = buildAgentEnv({ parentEnv: parent, provider: "grok", providerEnv: named });
    expect(env).toMatchObject({ MY_XAI_KEY: "xai-secret", XAI_API_KEY: "xai-secret" });
    for (const secret of ["anthropic-secret", "cursor-secret", "openai-secret", "gemini-secret"]) {
      expect(Object.values(env)).not.toContain(secret);
    }
    expect(buildAgentEnv({ parentEnv: parent, provider: "grok", providerEnv })).not.toHaveProperty(
      "XAI_API_KEY",
    );
    expect(providerKeyNames(named)).toEqual(expect.arrayContaining(["MY_XAI_KEY", "XAI_API_KEY"]));
  });

  test("gitHubToken with no GH_TOKEN in the parent adds nothing", () => {
    const env = buildAgentEnv({
      parentEnv: { PATH: "/usr/bin", GH_TOKEN: "" },
      provider: "cursor",
      providerEnv,
      gitHubToken: true,
    });
    expect(env).toEqual({ CI: "true", PATH: "/usr/bin" });
  });

  test("other providers' keys never leak through", () => {
    for (const provider of ["cursor", "claude", "codex"] as const) {
      const env = buildAgentEnv({ parentEnv, provider, providerEnv });
      const otherKeys = Object.values(providerEnv).filter((k) => k !== providerEnv[provider]);
      for (const key of otherKeys) {
        expect(env, `${provider} run must not see ${key}`).not.toHaveProperty(key);
      }
      expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
      expect(env).not.toHaveProperty("SHELL");
    }
  });

  test("skips allowlisted vars absent or empty in the parent env", () => {
    const env = buildAgentEnv({
      parentEnv: { PATH: "/usr/bin", GH_TOKEN: "" },
      provider: "cursor",
      providerEnv,
    });
    expect(env).toEqual({ CI: "true", PATH: "/usr/bin" });
  });

  test("GH_APP_* keys never reach the agent even if present in parentEnv", () => {
    const env = buildAgentEnv({
      parentEnv: {
        ...parentEnv,
        [`${GH_APP_ENV_PREFIX}ID`]: "123456",
        [`${GH_APP_ENV_PREFIX}PRIVATE_KEY`]: "-----BEGIN RSA PRIVATE KEY-----",
        [`${GH_APP_ENV_PREFIX}WEBHOOK_SECRET`]: "s3cr3t",
      },
      provider: "claude",
      providerEnv,
    });
    for (const key of Object.keys(env)) {
      expect(key, `${key} leaked into agent env`).not.toMatch(new RegExp(`^${GH_APP_ENV_PREFIX}`));
    }
  });

  test("PHOEBE_GH_LOGIN passes through when set in parentEnv", () => {
    const env = buildAgentEnv({
      parentEnv: { ...parentEnv, PHOEBE_GH_LOGIN: "myapp[bot]" },
      provider: "claude",
      providerEnv,
    });
    expect(env["PHOEBE_GH_LOGIN"]).toBe("myapp[bot]");
  });

  test("COREPACK_HOME passes through, so the agent's pnpm is the image's (#780)", () => {
    const env = buildAgentEnv({
      parentEnv: { ...parentEnv, COREPACK_HOME: "/opt/corepack" },
      provider: "claude",
      providerEnv,
    });
    expect(env["COREPACK_HOME"]).toBe("/opt/corepack");
  });

  test("PHOEBE_GH_LOGIN is absent when not set in parentEnv", () => {
    const env = buildAgentEnv({ parentEnv, provider: "claude", providerEnv });
    expect(env).not.toHaveProperty("PHOEBE_GH_LOGIN");
  });
});

describe("the per-kind agentEnv opening (#425)", () => {
  test("a declared key reaches the agent only when the kind names it in agentEnv", () => {
    const withToken = { ...parentEnv, SLACK_BOT_TOKEN: "xoxb-1" };
    expect(
      buildAgentEnv({ parentEnv: withToken, provider: "claude", providerEnv }),
    ).not.toHaveProperty("SLACK_BOT_TOKEN");
    expect(
      buildAgentEnv({
        parentEnv: withToken,
        provider: "claude",
        providerEnv,
        agentEnv: ["SLACK_BOT_TOKEN"],
      })["SLACK_BOT_TOKEN"],
    ).toBe("xoxb-1");
  });

  test("an opened key the pipeline's env does not hold stays absent", () => {
    expect(
      buildAgentEnv({ parentEnv, provider: "claude", providerEnv, agentEnv: ["SLACK_BOT_TOKEN"] }),
    ).not.toHaveProperty("SLACK_BOT_TOKEN");
  });
});

describe("the Codex key (#1130)", () => {
  const defaults = CONFIG_DEFAULTS.providerEnv;
  const base = { PATH: "/usr/bin", HOME: "/home/agent" };

  test("the default names CODEX_API_KEY, the var Codex reads", () => {
    expect(defaults.codex).toBe("CODEX_API_KEY");
    const env = buildAgentEnv({
      parentEnv: { ...base, CODEX_API_KEY: "codex-secret" },
      provider: "codex",
      providerEnv: defaults,
    });
    expect(env["CODEX_API_KEY"]).toBe("codex-secret");
  });

  test("an OPENAI_KEY from before the default moved reaches Codex as CODEX_API_KEY", () => {
    const env = buildAgentEnv({
      parentEnv: { ...base, OPENAI_KEY: "legacy-secret" },
      provider: "codex",
      providerEnv: defaults,
    });
    expect(env["CODEX_API_KEY"]).toBe("legacy-secret");
    expect(env).not.toHaveProperty("OPENAI_KEY");
  });

  test("CODEX_API_KEY wins over OPENAI_KEY when both are set", () => {
    const env = buildAgentEnv({
      parentEnv: { ...base, CODEX_API_KEY: "new-secret", OPENAI_KEY: "legacy-secret" },
      provider: "codex",
      providerEnv: defaults,
    });
    expect(env["CODEX_API_KEY"]).toBe("new-secret");
    expect(JSON.stringify(env)).not.toContain("legacy-secret");
  });

  test("a providerEnv.codex naming another var still hands Codex CODEX_API_KEY", () => {
    const env = buildAgentEnv({
      parentEnv: { ...base, OPENAI_KEY: "pinned-secret" },
      provider: "codex",
      providerEnv,
    });
    expect(env["OPENAI_KEY"]).toBe("pinned-secret");
    expect(env["CODEX_API_KEY"]).toBe("pinned-secret");
  });

  test("the fallback stays with Codex: other providers never see OPENAI_KEY", () => {
    for (const provider of ["claude", "cursor"] as const) {
      const env = buildAgentEnv({
        parentEnv: { ...base, OPENAI_KEY: "legacy-secret" },
        provider,
        providerEnv: defaults,
      });
      expect(JSON.stringify(env)).not.toContain("legacy-secret");
    }
  });

  test("the source is the legacy name only while the new one is blank", () => {
    expect(providerKeySource("CODEX_API_KEY", { OPENAI_KEY: "k" })).toBe("OPENAI_KEY");
    expect(providerKeySource("CODEX_API_KEY", { CODEX_API_KEY: " ", OPENAI_KEY: "k" })).toBe(
      "OPENAI_KEY",
    );
    expect(providerKeySource("CODEX_API_KEY", { CODEX_API_KEY: "k", OPENAI_KEY: "k" })).toBe(
      "CODEX_API_KEY",
    );
    expect(providerKeySource("CODEX_API_KEY", {})).toBe("CODEX_API_KEY");
    expect(providerKeySource("ANTHROPIC_API_KEY", { OPENAI_KEY: "k" })).toBe("ANTHROPIC_API_KEY");
  });

  test("every name a provider key can travel under is a provider key name", () => {
    expect(providerKeyNames(defaults).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "CODEX_API_KEY",
      "CURSOR_API_KEY",
      "GEMINI_API_KEY",
      "OPENAI_KEY",
      "XAI_API_KEY",
    ]);
    expect(providerKeyNames({ codex: "MY_CODEX_KEY" }).sort()).toEqual([
      "CODEX_API_KEY",
      "MY_CODEX_KEY",
    ]);
  });
});
