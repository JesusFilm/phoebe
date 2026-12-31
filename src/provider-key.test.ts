import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { CONFIG_DEFAULTS } from "./config-schema.ts";
import {
  assertProviderKeysPresent,
  cannotSeeLoginFiles,
  describeMissingKey,
  loginFileProbe,
  providerKeyUses,
  type ProviderKeyConfig,
} from "./provider-key.ts";

const base: ProviderKeyConfig = {
  defaultProvider: "claude",
  defaultModels: CONFIG_DEFAULTS.defaultModels,
  defaultEfforts: {},
  workKinds: {},
  providerEnv: CONFIG_DEFAULTS.providerEnv,
};

const noLogin = () => false;

describe("providerKeyUses", () => {
  test("a set key is set", () => {
    expect(
      providerKeyUses({
        kinds: [{ kind: "issues", config: base }],
        env: { ANTHROPIC_API_KEY: "sk-test" },
        loginFile: noLogin,
      }),
    ).toEqual([{ provider: "claude", key: "ANTHROPIC_API_KEY", kinds: ["issues"], state: "set" }]);
  });

  test("an unset or blank key is missing (#886)", () => {
    for (const env of [{}, { ANTHROPIC_API_KEY: "" }, { ANTHROPIC_API_KEY: "  " }]) {
      const [use] = providerKeyUses({
        kinds: [{ kind: "issues", config: base }],
        env,
        loginFile: noLogin,
      });
      expect(use?.state).toBe("missing");
    }
  });

  test("the key is the one providerEnv names, not the default", () => {
    const config = {
      ...base,
      providerEnv: { ...base.providerEnv, claude: "CLAUDE_CODE_OAUTH_TOKEN" },
    };
    const [use] = providerKeyUses({
      kinds: [{ kind: "issues", config }],
      env: { ANTHROPIC_API_KEY: "sk-test" },
      loginFile: noLogin,
    });
    expect(use).toMatchObject({ key: "CLAUDE_CODE_OAUTH_TOKEN", state: "missing" });
  });

  test("OpenCode with an empty key is missing: it has no login file to stand in", () => {
    const uses = (value: string) =>
      providerKeyUses({
        kinds: [{ kind: "issues", config: { ...base, defaultProvider: "opencode" as const } }],
        env: { ANTHROPIC_API_KEY: value },
        loginFile: loginFileProbe("/nowhere"),
      });
    expect(uses("")).toEqual([
      { provider: "opencode", key: "ANTHROPIC_API_KEY", kinds: ["issues"], state: "missing" },
    ]);
    expect(uses("sk-test")).toMatchObject([{ state: "set" }]);
  });

  test("a kind block's provider adds its key, grouped by provider", () => {
    const config = { ...base, workKinds: { reviews: { provider: "codex" as const } } };
    const uses = providerKeyUses({
      kinds: [
        { kind: "issues", config },
        { kind: "reviews", config },
        { kind: "checks", config },
      ],
      env: { ANTHROPIC_API_KEY: "sk-test" },
      loginFile: noLogin,
    });
    expect(uses).toEqual([
      { provider: "claude", key: "ANTHROPIC_API_KEY", kinds: ["issues", "checks"], state: "set" },
      { provider: "codex", key: "CODEX_API_KEY", kinds: ["reviews"], state: "missing" },
    ]);
  });

  test("a codex key set only under OPENAI_KEY counts, and says so (#1130)", () => {
    const config = { ...base, defaultProvider: "codex" as const };
    expect(
      providerKeyUses({
        kinds: [{ kind: "issues", config }],
        env: { OPENAI_KEY: "sk-legacy" },
        loginFile: noLogin,
      }),
    ).toEqual([
      {
        provider: "codex",
        key: "CODEX_API_KEY",
        kinds: ["issues"],
        state: "set",
        legacyKey: "OPENAI_KEY",
      },
    ]);
    expect(
      providerKeyUses({
        kinds: [{ kind: "issues", config }],
        env: { CODEX_API_KEY: "sk-new", OPENAI_KEY: "sk-legacy" },
        loginFile: noLogin,
      }),
    ).toEqual([{ provider: "codex", key: "CODEX_API_KEY", kinds: ["issues"], state: "set" }]);
  });

  test("a pi key that is empty is missing, whatever other key Anthropic would take", () => {
    const uses = providerKeyUses({
      kinds: [{ kind: "issues", config: { ...base, defaultProvider: "pi" as const } }],
      env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "stray" },
      loginFile: cannotSeeLoginFiles,
    });
    expect(uses).toEqual([
      { provider: "pi", key: "ANTHROPIC_API_KEY", kinds: ["issues"], state: "missing" },
    ]);
  });

  test("an env flip moves the kind to the provider it will really run", () => {
    const uses = providerKeyUses({
      kinds: [{ kind: "issues", config: base }],
      env: { PHOEBE_AGENT: "cursor", ANTHROPIC_API_KEY: "sk-test" },
      loginFile: noLogin,
    });
    expect(uses).toEqual([
      { provider: "cursor", key: "CURSOR_API_KEY", kinds: ["issues"], state: "missing" },
    ]);
  });

  test("every provider a kind's step-ups name is a use of that kind (#1170)", () => {
    const config: ProviderKeyConfig = {
      ...base,
      workKinds: {
        issues: { stepUps: [{ effort: "high" }, { provider: "codex" }, { provider: "codex" }] },
      },
    };
    const uses = (env: Record<string, string>) =>
      providerKeyUses({ kinds: [{ kind: "issues", config }], env, loginFile: noLogin });
    expect(uses({ ANTHROPIC_API_KEY: "sk-test" })).toEqual([
      { provider: "claude", key: "ANTHROPIC_API_KEY", kinds: ["issues"], state: "set" },
      { provider: "codex", key: "CODEX_API_KEY", kinds: ["issues"], state: "missing" },
    ]);
    expect(
      uses({ ANTHROPIC_API_KEY: "sk-test", PHOEBE_ISSUES_PROVIDER: "claude" }).map(
        (use) => use.provider,
      ),
    ).toEqual(["claude"]);
  });

  test("an inline definition's step-ups count too", () => {
    const uses = providerKeyUses({
      kinds: [
        {
          kind: "triage",
          config: base,
          definitionDefaults: { stepUps: [{ provider: "cursor" }] },
        },
      ],
      env: {},
      loginFile: noLogin,
    });
    expect(uses.map((use) => use.provider)).toEqual(["claude", "cursor"]);
  });

  test("the provider a kind's pre-review names is a use of that kind (#1182)", () => {
    const uses = (preReview: boolean | { provider: "codex" }) =>
      providerKeyUses({
        kinds: [{ kind: "issues", config: { ...base, workKinds: { issues: { preReview } } } }],
        env: { ANTHROPIC_API_KEY: "sk-test" },
        loginFile: noLogin,
      }).map(({ provider, kinds, state }) => ({ provider, kinds, state }));
    const claude = { provider: "claude", kinds: ["issues"], state: "set" };
    expect(uses({ provider: "codex" })).toEqual([
      claude,
      { provider: "codex", kinds: ["issues"], state: "missing" },
    ]);
    expect(uses(true)).toEqual([claude]);
  });

  test("a label stands in for the kind name", () => {
    const [use] = providerKeyUses({
      kinds: [{ kind: "issues", label: "default/issues", config: base }],
      env: {},
      loginFile: noLogin,
    });
    expect(use?.kinds).toEqual(["default/issues"]);
  });

  test("a missing key with a login file signs in from the file", () => {
    const [use] = providerKeyUses({
      kinds: [{ kind: "issues", config: base }],
      env: {},
      loginFile: () => true,
    });
    expect(use?.state).toBe("login-file");
  });

  test("a missing key whose login file nobody can look for is unverifiable", () => {
    const [use] = providerKeyUses({
      kinds: [{ kind: "issues", config: base }],
      env: {},
      loginFile: () => null,
    });
    expect(use?.state).toBe("unverifiable");
  });

  test("the login file is never asked about when the key is set", () => {
    const [use] = providerKeyUses({
      kinds: [{ kind: "issues", config: base }],
      env: { ANTHROPIC_API_KEY: "sk-test" },
      loginFile: () => {
        throw new Error("asked");
      },
    });
    expect(use?.state).toBe("set");
  });
});

describe("loginFileProbe", () => {
  test("finds Claude's credentials file under HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-provider-key-"));
    const probe = loginFileProbe(home);
    expect(probe("claude")).toBe(false);
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
    expect(probe("claude")).toBe(true);
  });

  test("a provider with no documented login file has none", () => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-provider-key-"));
    expect(loginFileProbe(home)("cursor")).toBe(false);
  });

  test("a host that cannot look knows only which providers have no login file", () => {
    expect(cannotSeeLoginFiles("claude")).toBeNull();
    expect(cannotSeeLoginFiles("codex")).toBeNull();
    expect(cannotSeeLoginFiles("cursor")).toBe(false);
  });

  test("finds Codex's auth.json under HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-provider-key-"));
    const probe = loginFileProbe(home);
    expect(probe("codex")).toBe(false);
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    expect(probe("codex")).toBe(true);
  });
});

describe("grok's two ways to sign in", () => {
  const grok = { ...base, defaultProvider: "grok" as const };
  const boot = (home: string, env: Record<string, string> = {}) =>
    assertProviderKeysPresent({
      repoSlug: "acme/widget",
      pipeline: "default",
      kinds: [{ kind: "issues", config: grok }],
      env,
      loginFile: loginFileProbe(home),
    });
  const signedOut = () => mkdtempSync(join(tmpdir(), "phoebe-provider-key-"));

  test("the login file alone or the key alone boots", () => {
    const home = signedOut();
    mkdirSync(join(home, ".grok"));
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    expect(() => boot(home)).not.toThrow();
    expect(() => boot(signedOut(), { XAI_API_KEY: "a-key" })).not.toThrow();
  });

  test("neither refuses the boot and names both", () => {
    expect(() => boot(signedOut())).toThrow(
      /providerEnv\.grok names XAI_API_KEY.*~\/\.grok\/auth\.json.*grok login --device-code/s,
    );
  });

  test("a host that cannot see the file does not claim it is missing", () => {
    const [use] = providerKeyUses({
      kinds: [{ kind: "issues", config: grok }],
      env: {},
      loginFile: cannotSeeLoginFiles,
    });
    expect(use?.state).toBe("unverifiable");
    expect(describeMissingKey(use!, "the .env")).not.toContain("there is no");
  });
});

describe("assertProviderKeysPresent", () => {
  test("passes when every provider can sign in", () => {
    expect(() =>
      assertProviderKeysPresent({
        repoSlug: "acme/widget",
        pipeline: "default",
        kinds: [{ kind: "issues", config: base }],
        env: { ANTHROPIC_API_KEY: "sk-test" },
        loginFile: noLogin,
      }),
    ).not.toThrow();
  });

  test("refuses the boot naming the key, the kinds and the agent's error", () => {
    expect(() =>
      assertProviderKeysPresent({
        repoSlug: "acme/widget",
        pipeline: "default",
        kinds: [
          { kind: "issues", config: base },
          { kind: "reviews", config: base },
        ],
        env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" },
        loginFile: noLogin,
      }),
    ).toThrow(
      /acme\/widget pipeline default.*providerEnv\.claude names ANTHROPIC_API_KEY.*issues, reviews.*Not logged in/s,
    );
  });

  test("a login file stands in for the key", () => {
    expect(() =>
      assertProviderKeysPresent({
        repoSlug: "acme/widget",
        pipeline: "default",
        kinds: [{ kind: "issues", config: base }],
        env: {},
        loginFile: () => true,
      }),
    ).not.toThrow();
  });
});

describe("a tenant with a container of its own (#1307)", () => {
  const container = { dockerfile: "Dockerfile" };
  const boot = (config: ProviderKeyConfig, env: Record<string, string>) =>
    assertProviderKeysPresent({
      repoSlug: "acme/widget",
      pipeline: "default",
      kinds: [{ kind: "issues", config }],
      env,
      loginFile: () => true,
    });

  test("a login file does not stand in for the key, and the refusal names the variable", () => {
    expect(() => boot(base, {})).not.toThrow();
    expect(() => boot({ ...base, container }, {})).toThrow(
      /providerEnv\.claude names ANTHROPIC_API_KEY.*login file does not work.*set the key/s,
    );
  });

  test("the refusal does not suggest a login command", () => {
    const grok = { ...base, defaultProvider: "grok" as const, container };
    expect(() => boot(grok, {})).toThrow(/XAI_API_KEY/);
    expect(() => boot(grok, {})).not.toThrow(/grok login/);
  });

  test("a key or a token boots", () => {
    expect(() => boot({ ...base, container }, { ANTHROPIC_API_KEY: "a-key" })).not.toThrow();
    const token = { ...base.providerEnv, claude: "CLAUDE_CODE_OAUTH_TOKEN" };
    expect(() =>
      boot({ ...base, providerEnv: token, container }, { CLAUDE_CODE_OAUTH_TOKEN: "a-token" }),
    ).not.toThrow();
  });

  test("a key under a variable the proxy does not carry is refused with the ones it does", () => {
    const other = { ...base, providerEnv: { ...base.providerEnv, claude: "MY_CLAUDE_KEY" } };
    const env = { MY_CLAUDE_KEY: "a-key" };
    expect(() => boot(other, env)).not.toThrow();
    expect(() => boot({ ...other, container }, env)).toThrow(
      /names MY_CLAUDE_KEY.*ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or CLAUDE_CODE_OAUTH_TOKEN.*set providerEnv\.claude/s,
    );
    expect(() => boot({ ...other, container }, {})).toThrow(/MY_CLAUDE_KEY, which is unset/);
  });

  test("a gateway only the engine's Claude settings name is refused until the env names it", () => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-provider-key-"));
    mkdirSync(join(home, ".claude"));
    const settings = { env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } };
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(settings));
    const env = { ANTHROPIC_API_KEY: "a-key", HOME: home };
    expect(() => boot(base, env)).not.toThrow();
    expect(() => boot({ ...base, container }, env)).toThrow(
      /settings\.json.*Set ANTHROPIC_BASE_URL to that gateway/s,
    );
    const named = { ...env, ANTHROPIC_BASE_URL: "https://gateway.example.com" };
    expect(() => boot({ ...base, container }, named)).not.toThrow();
  });
});
