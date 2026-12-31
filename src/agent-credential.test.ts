import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { agentCredential } from "./agent-credential.ts";
import { buildAgentEnv, providerKeyNames } from "./agent-env.ts";
import { CONFIG_DEFAULTS, type ProviderName } from "./config-schema.ts";
import type { ProxyClient, ProxyMintRequest } from "./credential-proxy-client.ts";
import { PROVIDERS } from "./providers/providers.ts";

const REAL = "real-provider-secret";

function fakeClient(answer: "grant" | "refuse" = "grant"): ProxyClient & {
  minted: ProxyMintRequest[];
  revoked: string[];
} {
  const minted: ProxyMintRequest[] = [];
  const revoked: string[] = [];
  return {
    mint: async (request) => {
      minted.push(request);
      return answer === "grant"
        ? { token: "phoebe-proxy-run-token", baseUrl: "http://127.0.0.1:4100" }
        : null;
    },
    revoke: (token) => revoked.push(token),
    minted,
    revoked,
  };
}

async function credentialFor(opts: {
  provider: ProviderName;
  env: Record<string, string>;
  providerEnv?: Partial<Record<ProviderName, string>>;
  client: ProxyClient | null;
  ownContainer?: boolean;
  log?: (line: string) => void;
}) {
  const providerEnv = { ...CONFIG_DEFAULTS.providerEnv, ...opts.providerEnv };
  const agentEnv = buildAgentEnv({ parentEnv: opts.env, provider: opts.provider, providerEnv });
  return agentCredential({
    provider: PROVIDERS[opts.provider],
    key: providerEnv[opts.provider],
    env: opts.env,
    agentEnv,
    providerKeys: providerKeyNames(providerEnv),
    client: opts.client,
    ownContainer: opts.ownContainer ?? false,
    unit: "issue 7",
    log: opts.log ?? (() => {}),
  });
}

function holdsNoSecret(env: Record<string, string>): void {
  expect(Object.values(env)).not.toContain(REAL);
}

describe("agentCredential", () => {
  test("a Claude API key stays out of the run, which gets the token and the base URL wiring", async () => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "claude",
      env: { PATH: "/bin", ANTHROPIC_API_KEY: REAL },
      client,
    });

    expect(credential.posture).toBe("proxied");
    holdsNoSecret(credential.env);
    expect(credential.env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(credential.credentialProxy).toEqual({
      baseUrl: "http://127.0.0.1:4100",
      token: "phoebe-proxy-run-token",
      keyVar: "ANTHROPIC_API_KEY",
    });
    expect(client.minted).toEqual([
      {
        provider: "claude",
        unit: "issue 7",
        route: "anthropic",
        header: "x-api-key",
        credential: REAL,
        upstream: "https://api.anthropic.com",
      },
    ]);
  });

  test.each([
    ["CLAUDE_CODE_OAUTH_TOKEN", "a setup-token"],
    ["ANTHROPIC_AUTH_TOKEN", "an auth token"],
  ])("a Claude %s (%s) goes upstream as a bearer", async (key) => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "claude",
      env: { [key]: REAL },
      providerEnv: { claude: key },
      client,
    });

    expect(credential.posture).toBe("proxied");
    holdsNoSecret(credential.env);
    expect(credential.credentialProxy?.keyVar).toBe(key);
    expect(client.minted[0]).toMatchObject({ header: "authorization", route: "anthropic" });
  });

  test("forwards through a configured ANTHROPIC_BASE_URL and keeps it from the run", async () => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "claude",
      env: { ANTHROPIC_API_KEY: REAL, ANTHROPIC_BASE_URL: "https://gateway.example/anthropic" },
      client,
    });

    expect(client.minted[0]!.upstream).toBe("https://gateway.example/anthropic");
    expect(credential.env["ANTHROPIC_BASE_URL"]).toBeUndefined();
  });

  test("a Claude gateway pinned in ~/.claude/settings.json keeps the run direct", async () => {
    const home = mkdtempSync(join(tmpdir(), "phoebe-home-"));
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example" } }),
    );
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "claude",
      env: { ANTHROPIC_API_KEY: REAL, HOME: home },
      client,
    });
    rmSync(home, { recursive: true });

    expect(credential.posture).toBe("direct-env");
    expect(client.minted).toEqual([]);
  });

  test("a legacy OPENAI_KEY is stripped even when providerEnv names another var", async () => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "codex",
      env: { MY_CODEX_KEY: REAL, OPENAI_KEY: REAL },
      providerEnv: { codex: "MY_CODEX_KEY" },
      client,
    });

    expect(credential.posture).toBe("proxied");
    expect(credential.env["OPENAI_KEY"]).toBeUndefined();
  });

  test("a Codex key, legacy OPENAI_KEY included, is proxied under CODEX_API_KEY via OPENAI_BASE_URL", async () => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "codex",
      env: { OPENAI_KEY: REAL, OPENAI_BASE_URL: "https://gateway.example/v1" },
      client,
    });

    expect(credential.posture).toBe("proxied");
    holdsNoSecret(credential.env);
    expect(credential.env["OPENAI_KEY"]).toBeUndefined();
    expect(credential.env["CODEX_API_KEY"]).toBeUndefined();
    expect(credential.credentialProxy?.keyVar).toBe("CODEX_API_KEY");
    expect(client.minted[0]).toMatchObject({
      provider: "codex",
      route: "openai",
      header: "authorization",
      credential: REAL,
      upstream: "https://gateway.example/v1",
    });
  });

  test("Cursor runs direct with its key in its env", async () => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "cursor",
      env: { CURSOR_API_KEY: REAL },
      client,
    });

    expect(credential.posture).toBe("direct-env");
    expect(credential.env["CURSOR_API_KEY"]).toBe(REAL);
    expect(credential.credentialProxy).toBeUndefined();
    expect(client.minted).toEqual([]);
  });

  test("a file-backed login runs direct and mints nothing", async () => {
    const client = fakeClient();
    for (const provider of ["claude", "codex"] as const) {
      const credential = await credentialFor({ provider, env: { PATH: "/bin" }, client });
      expect(credential.posture).toBe("direct-file-login");
      expect(credential.credentialProxy).toBeUndefined();
    }
    expect(client.minted).toEqual([]);
  });

  test("a Claude key under a var the proxy cannot present runs direct", async () => {
    const credential = await credentialFor({
      provider: "claude",
      env: { MY_CLAUDE_KEY: REAL },
      providerEnv: { claude: "MY_CLAUDE_KEY" },
      client: fakeClient(),
    });

    expect(credential.posture).toBe("direct-env");
    expect(credential.env["MY_CLAUDE_KEY"]).toBe(REAL);
  });

  test("with nothing supervising, the run keeps its key", async () => {
    const credential = await credentialFor({
      provider: "claude",
      env: { ANTHROPIC_API_KEY: REAL },
      client: null,
    });

    expect(credential.posture).toBe("direct-env");
    expect(credential.env["ANTHROPIC_API_KEY"]).toBe(REAL);
  });

  test("a refused mint falls back to the key in the env, and says so without the key", async () => {
    const lines: string[] = [];
    const credential = await credentialFor({
      provider: "codex",
      env: { CODEX_API_KEY: REAL },
      client: fakeClient("refuse"),
      log: (line) => lines.push(line),
    });

    expect(credential.posture).toBe("direct-env");
    expect(credential.env["CODEX_API_KEY"]).toBe(REAL);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(REAL);
  });

  describe("in a tenant's own container", () => {
    test.each([
      ["the proxy refuses", { keyVar: "ANTHROPIC_API_KEY", client: fakeClient("refuse") }],
      ["nothing runs the proxy", { keyVar: "ANTHROPIC_API_KEY", client: null }],
      ["the proxy cannot carry the key", { keyVar: "MY_CLAUDE_KEY", client: fakeClient() }],
    ])("the run fails when %s, and the message leaves the key out", async (_why, how) => {
      const failure = credentialFor({
        provider: "claude",
        env: { [how.keyVar]: REAL },
        providerEnv: { claude: how.keyVar },
        client: how.client,
        ownContainer: true,
      });

      await expect(failure).rejects.toThrow("did not issue a token for claude");
      await expect(failure).rejects.not.toThrow(REAL);
    });

    test("a token is used as it is elsewhere", async () => {
      const credential = await credentialFor({
        provider: "claude",
        env: { ANTHROPIC_API_KEY: REAL },
        client: fakeClient(),
        ownContainer: true,
      });

      expect(credential.posture).toBe("proxied");
      holdsNoSecret(credential.env);
    });

    test("a provider that cannot use the proxy still gets its key", async () => {
      const credential = await credentialFor({
        provider: "cursor",
        env: { CURSOR_API_KEY: REAL },
        client: null,
        ownContainer: true,
      });

      expect(credential.env["CURSOR_API_KEY"]).toBe(REAL);
    });
  });

  test("release revokes the token once", async () => {
    const client = fakeClient();
    const credential = await credentialFor({
      provider: "claude",
      env: { ANTHROPIC_API_KEY: REAL },
      client,
    });

    credential.release();
    credential.release();

    expect(client.revoked).toEqual(["phoebe-proxy-run-token"]);
  });
});
