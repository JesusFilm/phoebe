// The Phoebe config for JesusFilm/phoebe: Phoebe working its own repo.
//
// One file, read three ways (#663):
//
//   - as a workspace tenant. A workspace one directory up finds this repo by the
//     pointer at its root (../phoebe.config.ts), which names this directory, and
//     runs the tenant on this file;
//   - as the dogfood. `vp run phoebe` starts the deployment in this directory
//     with the engine read from the working tree (README.md);
//   - as the test fixture. src/test-setup.ts installs it into
//     src/resolved-config.ts before any test module loads.
//
// It used to be two files, one here and one at the root, and they drifted every
// time one was edited: the workspace ran on the shipped default model for three
// weeks while this copy said Opus (#389), and this copy never learned about the
// `intake` pipeline at all.
//
// A real consumer's config has the same shape. Only five fields are required
// (repo slug, clone URL, install/check/test commands); everything else is filled
// from `CONFIG_DEFAULTS` (src/config-schema.ts) by `resolveConfig()`, and
// `PHOEBE_*` env vars override a subset of scalar fields for one run
// (src/load-config.ts).
//
// The import is a value import of this repo's own source, where a consumer
// writes `import type { PhoebeUserConfig } from "phoebe-agent"`. A config is
// loaded from a container mount with no reachable `node_modules`, so a package
// specifier could not resolve there under ESM. A relative path into the same
// checkout can, in all three readings above.

import { defineConfig } from "../bootstrap/define-config.ts";

export const config = defineConfig({
  repoSlug: "JesusFilm/phoebe",
  repoUrl: "https://github.com/JesusFilm/phoebe.git",

  // This repo is pnpm + vite-plus (`vp`); the container enables corepack so the
  // pinned pnpm is on PATH. installCommand runs in each worktree; check/test/
  // ready go to the agent.
  installCommand: "pnpm install --frozen-lockfile",
  checkCommand: "pnpm run check",
  testCommand: "pnpm run test",
  readyCommand: "pnpm run ready",

  // Model policy, for every deployment that runs this repo.
  //
  // `defaultProvider` is claude rather than cursor for a second reason beyond
  // the obvious one: the mismatch guard in selectProviderForKind silences a
  // kind block whose `(provider ?? defaultProvider)` differs from the
  // run's effective provider. Leaving this "cursor" and flipping the run with
  // PHOEBE_AGENT=claude would make every block below inert.
  //
  // Baseline: opus-5.5 at low effort, because this is a long-running loop
  // paying against subscription usage limits rather than metered API billing.
  // Low is the floor a kind with no `effort` of its own runs at. Most kinds
  // below name their own level; `skill-updates` runs at the floor, as do
  // tenant-authored kinds and a PHOEBE_MODEL override that names a model with
  // no kind block.
  defaultProvider: "claude",
  defaultModels: { claude: "claude-opus-5-5" },
  defaultEfforts: { claude: "low" },

  // Run the engine from the host working tree mounted at /opt/phoebe-engine
  // (container/compose.yml) rather than a github checkout, so `boot` execs
  // exactly what is checked out. Read by the deployment in this directory and
  // by nothing else: a workspace takes its engine from its own root config and
  // ignores this field in a tenant's, and the engine drops it in resolveConfig.
  engine: { source: "local" },

  // Reachable over the tailnet on the host arm (docs/remote.md): the machine's
  // own Tailscale serves the container's loopback-published listener, and
  // `phoebe pair` mints the codes the companion spends. The HTTPS port is not
  // 443 because this machine already serves something else there, and `phoebe
  // start` refuses to take a mapping over (#706). Root-only and boot-time, like
  // `engine`: a workspace ignores it in a tenant's config, the engine drops it.
  remote: { tailscale: "host", httpsPort: 7463 },

  // The `claude` provider above talks to a self-hosted gateway (CLIProxyAPI
  // fronting a Pro/Max subscription), not to Anthropic directly. The gateway's
  // key is `ANTHROPIC_AUTH_TOKEN`, which the CLI sends as `Authorization:
  // Bearer`, the header the gateway documents. Every other Claude Code that
  // uses this gateway names the same var, including the other tenants of the
  // workspace that runs this repo. The URL comes from somewhere else in each
  // deployment, because the agent never sees it: here
  // container/claude-home/settings.json sets ANTHROPIC_BASE_URL, and in a
  // workspace it is that workspace's image.
  //
  // This line is load-bearing: `buildAgentEnv` (src/agent-env.ts) forwards
  // exactly the one var named here, so a `.env` holding a different key hands
  // the CLI nothing and every unit dies on "Not logged in · Please run
  // /login". To run on the subscription token directly instead, name
  // CLAUDE_CODE_OAUTH_TOKEN here and mint one with
  // `node scripts/hoist-claude-login.mjs`; see docs/claude-subscription-auth.md.
  providerEnv: { claude: "ANTHROPIC_AUTH_TOKEN" },

  // This tenant's pipelines of work (#415/#419). Only the reserved `work` pipeline, which
  // is what an engine child with no `--pipeline` flag runs; `pipelines.work.kinds`
  // is where `workKinds` and `promptFiles` moved.
  //
  // Per-work-kind tuning (#300). One rule on both axes: spend where the agent
  // reconstructs intent, save where it executes a spec someone else wrote.
  //
  // The opus kinds keep `high` on opus-5.5. Its API default is `medium`, and
  // at any given level it thinks more per turn than opus-5 did, so `high` here
  // buys more deliberation than it did before — a deliberate spend on the kinds
  // where a wrong answer is expensive. Drop one to `medium` if the usage limit
  // bites; Anthropic's own numbers put opus-5.5 `medium` at or above opus-5
  // `high` on agentic coding.
  //
  //   conflicts — no spec at all. The agent infers intent from two diverging
  //               branches, and a bad resolution loses code silently. Also the
  //               largest context draw, so it keeps opus-5.5's 1M window.
  //   checks    — a failing CI log localises the fix. sonnet-5.5 is the same 1M
  //               window at half the price; medium rather than low because the
  //               cheap failure mode here is papering over a red test.
  //   reviews   — each thread is already specified by a human reviewer, but the
  //               kind still edits code and runs the ready gate, and sonnet-5.5
  //               at `low` is prone to reporting a change done without running
  //               a check that exercises it. Medium, not the `low` floor.
  //   issues    — open-ended implementation against a ticket.
  //   research  — answers land in wayfinder maps that later work builds on, so
  //               a wrong one propagates instead of failing loudly.
  //
  // No haiku block anywhere, on purpose: a block can override `effort` but
  // cannot clear it (#335), so a haiku kind would still be handed `--effort
  // low`, which that model does not take.
  //
  // Each kind's `promptFile`: the engine child's cwd is this directory in
  // every deployment (compose's `working_dir` for the one here, the pointer's
  // `configDir` for a workspace), so every prompt points back at the repo's own
  // `prompts/` one level up rather than a second copy under `.phoebe/prompts/`. The whole working tree is mounted, so `..` is in
  // reach, and one tree means prompt edits reach the agent that works this repo
  // instead of drifting out of sight (#164). Relative prompt paths resolve by
  // existence, not containment.
  //
  // They are written for the cwd this config is RUN with — `.phoebe/` — so a
  // by-hand engine run against this repo belongs there too (`cd .phoebe && node
  // ../src/cli.ts --dry-run --run-once`), not at the repo root, where `..` would
  // leave the checkout and the startup check would say so.
  //
  // Dogfood for the crash reporter (#474): this tenant triages the maintainers'
  // Sentry project — the one every consumer's `reporting: { maintainers: true }`
  // sends to — through the `sentry` catalog kind, so a crash report anywhere
  // becomes a front-loaded issue here. Declared on its own pipeline so the token
  // never reaches the `work` pipeline's child. The pipeline boots only with
  // SENTRY_AUTH_TOKEN (scope event:read) in .phoebe/.env; without it, this
  // pipeline alone refuses to start and `work` is untouched. See
  // docs/work-kinds.md → sentry.
  //
  // Dogfood for the dependency kinds (ADR 0003, #764): the two detectors file
  // bundles and the `dependencies` kind works those labelled
  // `phoebe:dependencies` (an advisory with no released fix is filed as an
  // unlabelled tracking issue),
  // all on a `dependencies` pipeline of their own. The poll only paces the
  // implementer and the detectors' window checks; each detector's `every`
  // (one day, one hour) is what spaces the scans. Sources stay at the kinds'
  // defaults, as the Renovate spike concluded: native, agent and Renovate for
  // updates, native and agent for security. A separate pipeline is safe because
  // these tickets never wear `ready-for-agent`, so `work`'s `issues` kind never
  // reads one as its own (docs/work-kinds.md → The unit and its `ref`).
  //
  // Hosted Renovate and renovate.json stay, and so does `renovate/` in the
  // checks kind's `prScope` below: Phoebe does not run here all the time, and a
  // bot that only runs sometimes does not replace one (ADR 0003, last
  // consequence). It only acts on a tick, though (#831): it opens a PR when
  // someone ticks that update on the Dependency Dashboard (#642), never for an
  // override entry, and never for a security alert. On an ordinary day the
  // bumps are these kinds' alone. The Renovate source reads renovate.json too,
  // so its report lists the override rows as `skipReason: disabled`;
  // `dependency-updates` leaves override entries alone regardless (#830).
  //
  // The Renovate source needs a container limit of at least 4 GiB on a repo
  // core's size; this one sets none.
  //
  // Dogfood for the skill-updates kind (ADR 0004, #878): it keeps the skills
  // vendored under skills-lock.json current, one PR per source, so a bump like
  // #875 no longer waits for someone to run the skills CLI. A skill bump
  // changes nothing a consumer of phoebe-agent sees, and AGENTS.md says such a
  // PR takes `skip-changeset`. The `labels` option puts that label on every PR
  // the kind opens, so it doesn't depend on the agent pass reading AGENTS.md.
  // Every other option, and the pipeline's poll, stays at its default. It has a
  // pipeline of its own, like the dependency kinds, so a scan never waits
  // behind `work`'s slot.
  //
  // Dogfood for the observer kind (#924): it reads the other pipelines' unit
  // history, groups the units that went wrong into findings, and files each as
  // a PR or issue labelled `phoebe:observer`, never the ready label, so nothing
  // changes until a maintainer merges one. It runs only when asked, from the
  // console's Run observer button, `phoebe observe` or `POST /api/observe`; no
  // `every`, so it never runs on its own. The observer refuses a pipeline that
  // runs any other kind, hence `observe` of its own. Model, effort, `lookback`,
  // `mode` and `maxProposals` stay at their defaults. See docs/work-kinds.md →
  // observer.
  //
  pipelines: {
    dependencies: {
      pollIntervalMs: 600_000,
      kinds: {
        // The agent fallback only covers manifests no native row claimed, which
        // here is close to nothing, so a cheaper model is enough.
        "dependency-updates": {
          path: "phoebe-agent/kinds/dependency-updates",
          model: "claude-sonnet-5-5",
          effort: "medium",
        },
        "dependency-security": {
          path: "phoebe-agent/kinds/dependency-security",
          model: "claude-sonnet-5-5",
          effort: "medium",
        },
        // The bump is specified, but a red test means reading a changelog and
        // fixing code someone else's release broke: the `issues` kind's level.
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
          // Crash reports carry no environment, so the default's
          // `["production"]` names one Sentry has never seen and the scan
          // 404s. Empty is no filter.
          environments: [],
        },
      },
    },
    work: {
      kinds: {
        conflicts: { effort: "high", promptFile: "../prompts/conflict-prompt.md" },
        checks: {
          model: "claude-sonnet-5-5",
          effort: "medium",
          promptFile: "../prompts/checks-prompt.md",
          // Renovate's branches, admitted to this kind and to no other (#655).
          // Renovate cannot write a changeset on the hosted app, so a runtime
          // dependency bump arrives red on the `changeset` gate and sits there;
          // the checks kind reads the gate, writes a `patch` changeset with the
          // PR title as its summary, and pushes. The tenant stays on "phoebe",
          // so widening for this does not hand the conflicts kind somebody
          // else's merge or point the reviews kind at a bot's PR. Every bump no
          // consumer would notice opens labelled `skip-changeset` instead
          // (renovate.json), so this only ever fires on the ones that matter.
          //
          // A Renovate rebase recreates the branch's one commit and drops the
          // changeset; Phoebe re-adds it next cycle. `gitIgnoredAuthors` in
          // renovate.json is what keeps Renovate refreshing the branch at all
          // after a push by another author.
          //
          // A list is the whole admitted set, so "phoebe/" has to be in it:
          // `["renovate/"]` alone would take Phoebe's own red PRs away from
          // this kind.
          prScope: ["phoebe/", "renovate/"],
        },
        reviews: {
          model: "claude-sonnet-5-5",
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
