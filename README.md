<p align="center">
  <img src="apps/desktop/assets/icon/phoebe.svg" width="112" alt="Phoebe's mark: an olive sprig" />
</p>

# Phoebe

**Phoebe is a software factory for GitHub repositories.** You write the
tickets. Phoebe builds them into pull requests while you are doing something
else, and keeps those pull requests healthy until they merge.

Label an issue `ready-for-agent` and Phoebe picks it up. It opens a fresh
branch in a clean checkout, hands the ticket to the coding agent you already
use, runs your project's checks, and pushes a pull request for you to review.
Between tickets it sweeps the pull requests it has open: it resolves merge
conflicts, reads and fixes red CI runs, and answers review comments with a
pushed fix. None of that needs a person at the keyboard.

Phoebe does not ship a model of its own. It drives Claude Code, Cursor, Codex,
Pi, OpenCode, Antigravity, or Grok as a child process and is the part those tools
lack. It decides what is next, hands the work over, checks the result, and moves on to
the next ticket.

<p align="center">
  <img src="docs/assets/companion-remote.png" width="900" alt="The Phoebe companion open on a deployment paired over Tailscale. The rail on the left lists this machine's installs and the remote host; the console on the right streams the deployment's boot, work and intake logs." />
</p>

## Who it is for

- **Developers who use AI coding tools** and have noticed that the chat window
  is the bottleneck. Phoebe gives the same tools a queue instead of a
  conversation.
- **Teams with more well-specified tickets than hands.** Small, clear issues go
  in at the end of the day and come back as reviewable pull requests.
- **People who own a repository's roadmap** but would rather not live in a
  terminal. The desktop companion installs Phoebe, holds the keys, and shows
  what every install is doing. See [`docs/console.md`](docs/console.md).

## What goes in decides what comes out

A factory is only as good as its drawings. Phoebe does not decide what to
build. It builds what the ticket says, and when the ticket leaves a question
open it picks an answer and keeps going. Unattended work rarely fails with a
crash. It fails with a confident, finished branch resting on a wrong guess made
in the first ten minutes.

So Phoebe sits at the end of a planning process rather than in place of one.
[`docs/preparing-work.md`](docs/preparing-work.md) is about writing tickets
that come back right. Start there if you are deciding what to hand over.

## Where it runs

Phoebe runs as one Docker container, on your laptop or on a server. The
container keeps its own private clone of the repository and pushes branches
straight to GitHub, so the checkout on your machine is never touched. Point one
container at one repository, or at a folder of them.

It is published on npm as
[`phoebe-agent`](https://www.npmjs.com/package/phoebe-agent) and runs against
repositories inside and outside JesusFilm. It also works this one: most of the
pull requests merged here were opened by Phoebe, from this repository's own
issue tracker.

## How it ships

The engine is one npm package, **`phoebe-agent`**, used as a pinned CLI. You
never copy the engine into your repo. What lives there is a small config file,
your prompt overrides, and the container files `phoebe init` writes for you.

The package carries a second entry point, **`phoebe-agent/contracts`**: the types
shared by anything that reads a deployment from outside the engine. Nothing
behind that subpath imports a Node built-in, so a browser bundle can load it.
Configuring Phoebe never goes near it.

## Quickstart

From the root of the repo you want Phoebe to work:

```bash
npx --yes phoebe-agent init      # scaffold config, prompts, .env.example, container/
```

Then edit the five required fields in `phoebe.config.ts`, pin the engine with
`engine: { source: "github", ref: "v0.7.1" }`, and copy `.env.example` to `.env`
and fill in your `GH_TOKEN` and provider key. The scaffolded `.env` lives at the
repo root while the compose files live in `container/`, so pass
`--env-file ../.env` when you run Compose from there:

```bash
cd container
docker compose --env-file ../.env build
docker compose --env-file ../.env run --rm phoebe --dry-run --run-once   # preview one unit
docker compose --env-file ../.env up -d                                  # start Phoebe
```

The container's main process is `phoebe boot`: it checks the engine out at the
ref your config names, runs it, and keeps supervising it. Upgrading is an edit to
`engine.ref`, without rebuilding or restarting the container. Boot drains the
running engine and relaunches it on the new ref. The deployment dir is
bind-mounted as a directory, so an in-place edit or a `git pull` is picked up on
the next poll.

**Multiple repos in one container.** You don't need one Phoebe per repo: run at
a workspace root whose child repos are checked out as child directories, either
plain clones or submodules (`phoebe init --workspace` / `init --tenant`; see
[`docs/workspace.md`](docs/workspace.md)). Read [`docs/trust.md`](docs/trust.md)
first, because co-locating repos means co-locating them in one trust domain. See
[`docs/configuration.md`](docs/configuration.md) and
[`docs/operating.md`](docs/operating.md). For deployments spanning several repos
under one org owner, the GitHub App arm replaces the per-repo token ceremony. See
[`docs/github-app-mode.md`](docs/github-app-mode.md).

The full version, covering prerequisites, secrets, and verification, is
[`docs/ai-install.md`](docs/ai-install.md). It runs top to bottom.

**Watching it without a shell.** The desktop companion opens the console: every
install on your own machine, what each one is doing, and the settings each one
resolved. Start at
[`docs/console.md`](docs/console.md).

## Configuration at a glance

Only five fields are required; everything else falls back to a shipped default.

```ts
import type { PhoebeUserConfig } from "phoebe-agent";

const config: PhoebeUserConfig = {
  repoSlug: "your-org/your-repo",
  repoUrl: "https://github.com/your-org/your-repo.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  engine: { source: "github", ref: "v0.7.1" },
};

export default config;
```

| Field             | Default                                  | What it controls                                                                     |
| ----------------- | ---------------------------------------- | ------------------------------------------------------------------------------------ |
| `repoSlug`        | _required_                               | GitHub `owner/repo` for every `gh` call.                                             |
| `repoUrl`         | _required_                               | Clone URL for the container's private clone.                                         |
| `installCommand`  | _required_                               | Dependency install run in each worktree.                                             |
| `checkCommand`    | _required_                               | Lint/type gate.                                                                      |
| `testCommand`     | _required_                               | Test gate.                                                                           |
| `defaultBranch`   | `main`                                   | Branch PRs target and worktrees base off.                                            |
| `branchPrefix`    | `phoebe/`                                | Prefix for agent branches.                                                           |
| `readyLabel`      | `ready-for-agent`                        | Label marking issues Phoebe may pick up.                                             |
| `researchLabel`   | `wayfinder:research`                     | Label marking wayfinder research tickets.                                            |
| `prOptOutLabel`   | `ready-for-human`                        | Label that hands a PR back to a human.                                               |
| `workOrder`       | conflicts→checks→reviews→issues→research | Order the work kinds are tried.                                                      |
| `defaultProvider` | `claude`                                 | Agent CLI to drive (`claude`/`cursor`/`codex`/`pi`/`opencode`/`antigravity`/`grok`). |

See [`docs/configuration.md`](docs/configuration.md) for the complete field
reference and the `PHOEBE_*` environment overlay.

## Documentation

[`GLOSSARY.md`](GLOSSARY.md) is the glossary. It holds the words this project uses
for its own concepts, and the ones it avoids on purpose.

Docs live under [`docs/`](docs/), in two groups.

**Using Phoebe**, running it against your own repositories:

- [`docs/preparing-work.md`](docs/preparing-work.md), what an issue needs before Phoebe can work it, and the planning pipeline that produces one.
- [`docs/ai-install.md`](docs/ai-install.md), a deterministic, agent-followable install runbook.
- [`docs/configuration.md`](docs/configuration.md), full config-field reference and env overlay.
- [`docs/work-kinds.md`](docs/work-kinds.md), issues / conflicts / checks / reviews / research mechanics, the catalog kinds (Sentry triage, the dependency bot, skill updates, doc updates and flaky tests), PR-scan scope, poll loop, and writing your own kind.
- [`docs/operating.md`](docs/operating.md), controlling Phoebe as a human (labels, drafts, watermarks).
- [`docs/feature-branches.md`](docs/feature-branches.md), the `phoebe:feature` arm for a group of tickets that only makes sense landed together.
- [`docs/pipelines.md`](docs/pipelines.md), running more than one stream of work in a tenant: declaring pipelines, supervision, units in flight, and the intake example.
- [`docs/upgrading.md`](docs/upgrading.md), the init / pin / upgrade contract, `phoebe migrate` verb, and what Phoebe may write in your repos.
- [`docs/workspace.md`](docs/workspace.md), workspace mode topology, two-tier `.env`, operator runbook (plain-clone or submodule children).
- [`docs/github-app-mode.md`](docs/github-app-mode.md), the GitHub App credential arm, for deployments spanning several repos under one org owner.
- [`docs/claude-subscription-auth.md`](docs/claude-subscription-auth.md), driving the `claude` provider from a subscription rather than an API key.
- [`docs/console.md`](docs/console.md), the console end to end: the desktop companion, what the console's pages show, alerting, and what stays at a shell.
- [`docs/remote.md`](docs/remote.md), reaching a deployment from another machine over Tailscale: the two arms, pairing, sessions, the deployment API, agent clients over MCP, and the doctor check.
- [`docs/phoebe-core-onboarding.md`](docs/phoebe-core-onboarding.md), worked onboarding for `JesusFilm/core` (Nx + pnpm, no vp).

**Working on Phoebe**, changing the engine itself:

- [`docs/architecture.md`](docs/architecture.md), topology, worktree isolation, engine updates and crash-loop fallback, named volumes.
- [`docs/migrations.md`](docs/migrations.md), the `Migration` interface, roles, detect/describe/apply, refusal semantics, and idempotence tests.
- [`docs/releasing.md`](docs/releasing.md), the Changesets + npm trusted-publishing release flow.
- [`docs/development.md`](docs/development.md), this repository's own toolchain: which files the formatter leaves alone, and why.
- [`docs/trust.md`](docs/trust.md), contributor trust list (`vouch`) for this repo, and how it relates to `ready-for-agent`. Governance for this repository, not a package feature.
- [`docs/research/`](docs/research/), design records: the decision behind a seam, what was considered, and why.

Agents landing in this repo should start at [`AGENTS.md`](AGENTS.md).

## History & attribution

Phoebe was designed, built, and dogfooded inside
[`JesusFilm/youtube-studio`](https://github.com/JesusFilm/youtube-studio), which
incubated it. Phoebe has since outgrown that one repository and now runs against
several, so youtube-studio is where it started rather than what it serves.

Two pieces of Matt Pocock's work are woven through it. Its execution loop was
first prototyped on [Sandcastle](https://github.com/mattpocock/sandcastle)
(`@ai-hero/sandcastle`): the sandbox-per-run design proved the loop end-to-end,
and its provider wrappers are the design ancestor of `src/providers/`. That
dependency was removed when the host-spawns-sandboxes topology was replaced by
the single persistable container.

The [AI Hero skills](https://github.com/mattpocock/skills) are the planning
pipeline Phoebe was built to sit behind. They are vendored under
[`.agents/skills/`](.agents/skills) and pinned by content hash in
[`skills-lock.json`](skills-lock.json), and the `research` work kind implements
wayfinder's resolution protocol directly. See
[`docs/preparing-work.md`](docs/preparing-work.md).

This repository starts with fresh history. Design decisions made here are
recorded here, as issues on this tracker and as design records under
[`docs/research/`](docs/research/).

## License

[MIT](LICENSE) © JesusFilm
