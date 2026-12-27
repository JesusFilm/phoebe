import { defineConfig } from "../bootstrap/define-config.ts";

const nameNotEndingInTest = "*{[!t],[!s]t,[!e]st,[!t]est,[!.]test}";

export const config = defineConfig({
  repoSlug: "JesusFilm/phoebe",
  repoUrl: "https://github.com/JesusFilm/phoebe.git",

  installCommand: "pnpm install --frozen-lockfile",
  checkCommand: "pnpm run check",
  testCommand: "pnpm run test",
  readyCommand: "pnpm run ready",

  defaultProvider: "claude",
  defaultModels: { claude: "claude-opus-5-6" },
  defaultEfforts: { claude: "low" },

  engine: { source: "local" },

  remote: { tailscale: "host", httpsPort: 7463 },

  providerEnv: { claude: "ANTHROPIC_AUTH_TOKEN" },

  risk: {
    high: [
      ".github/**",
      ".phoebe/phoebe.config.ts",
      "phoebe.config.ts",
      "bootstrap/{boot,cli,crash-loop,engine-child-env,engine-source,github-engine,reconcile,supervise-fleet}.ts",
      "bootstrap/{bin,compile-cache,compile-cache-preload,engine-base-dir,materialize,spawn-engine}.mjs",
      `bootstrap/{credential,remote,secret}-${nameNotEndingInTest}.ts`,
      "bootstrap/{agent-session-mint,deployment-tools,file-drop,github-app,mint-drop,pairing-codes,redact-output}.ts",
      "src/cli.ts",
      "src/{agent-credential,agent-env,gh-app,git-auth,pair,shell-env}.ts",
      `src/{credential,secret}-${nameNotEndingInTest}.ts`,
      "src/path-glob.ts",
      `src/risk-${nameNotEndingInTest}.ts`,
      "src/mcp/{kind-tools,protocol,server,shared-tools,unit-github}.ts",
      `src/migrations/**/${nameNotEndingInTest}.{ts,mjs}`,
      "src/providers/credential-proxy.ts",
      "apps/desktop/src/{env-access,github-app,github-token,vault}.ts",
      `apps/desktop/src/secret-${nameNotEndingInTest}.ts`,
      "docs/ai-install.md",
    ],
    low: ["docs/*.md", "docs/assets/**", "docs/research/**", "README.md", ".changeset/*.md"],
    lowMaxLines: 200,
  },

  pipelines: {
    dependencies: {
      pollIntervalMs: 600_000,
      kinds: {
        "dependency-updates": {
          path: "phoebe-agent/kinds/dependency-updates",
          model: "claude-sonnet-5-6",
          effort: "medium",
        },
        "dependency-security": {
          path: "phoebe-agent/kinds/dependency-security",
          model: "claude-sonnet-5-6",
          effort: "medium",
        },
        dependencies: { path: "phoebe-agent/kinds/dependencies-work", effort: "high" },
      },
    },
    skills: {
      kinds: {
        "skill-updates": {
          path: "phoebe-agent/kinds/skill-updates",
          labels: ["skip-changeset"],
        },
      },
    },
    observe: {
      kinds: {
        observer: { path: "phoebe-agent/kinds/observer" },
      },
    },
    intake: {
      pollIntervalMs: 900_000,
      kinds: {
        sentry: {
          path: "phoebe-agent/kinds/sentry",
          org: "jesusfilm-rb",
          project: 4512031884050432,
          environments: [],
        },
      },
    },
    work: {
      kinds: {
        conflicts: { effort: "high", promptFile: "../prompts/conflict-prompt.md" },
        checks: {
          model: "claude-sonnet-5-6",
          effort: "medium",
          promptFile: "../prompts/checks-prompt.md",
          prScope: ["phoebe/", "renovate/"],
        },
        reviews: {
          model: "claude-sonnet-5-6",
          effort: "medium",
          promptFile: "../prompts/reviews-prompt.md",
        },
        issues: { effort: "high", promptFile: "../prompts/issues-prompt.md" },
        research: { effort: "high", promptFile: "../prompts/research-prompt.md" },
      },
    },
  },
});

export default config;
