# Dogfood: Phoebe working its own repo

This directory runs Phoebe against **`JesusFilm/phoebe`** itself — the engine
polls this repo for `ready-for-agent` issues, works each on a branch in an
isolated worktree, runs the gates, and opens a PR. It's a `phoebe init` runtime
(config + prompts + container) adapted for this repo's toolchain and for
running the engine straight from the working tree.

The config here, [`phoebe.config.ts`](phoebe.config.ts), is the only one this
repository has. The dogfood runs on it. A workspace that lists this checkout as
a tenant runs on it too, sent here by the pointer at the repo root, and the test
suite installs it as its fixture. There used to be a second copy at the root,
and the two drifted: the workspace ran the shipped default model for three weeks
while this one said Opus (#389). A change to how Phoebe works this repo is now
one edit, made here. See
[One config for a repo deployed two ways](../docs/configuration.md#one-config-for-a-repo-deployed-two-ways).

## What's different from a stock `phoebe init`

- **pnpm, not npm.** This repo uses pnpm + `vite-plus` (`vp`). The config's
  install/check/test/ready commands are pnpm, and the Dockerfile runs
  `corepack enable` so `pnpm` (pinned by `package.json`'s `packageManager`) is
  on PATH. The image downloads that pinned pnpm at build time, as root, into
  `COREPACK_HOME=/opt/corepack`, which the unprivileged user can only read. A
  work unit can't rewrite the pnpm the next unit runs (#780). The cost is a
  second copy of the version: `ARG PNPM_VERSION` has to match `packageManager`,
  a test fails when they drift. Renovate's `pnpm` group moves both in one PR,
  but hosted Renovate now waits for a tick on the Dependency Dashboard (#831).
  On an ordinary day Phoebe's `dependency-updates` kind is what notices a new
  pnpm, and its Renovate source reports it twice: under the `npm` manager for
  `packageManager` and under `regex` for the ARG. A bundle never spans two
  managers, so expect two bundles. The PR for the first one fails
  `src/container-image.test.ts` until the ARG moves too, either in that PR or
  in the second bundle's. No pnpm bundle has been filed yet (2026-11-13), so
  that is read from the code, not watched. If it goes badly, tick `pnpm` on
  the dashboard and Renovate moves the pair together. After a pnpm
  bump lands on main, relaunch so `run.sh` rebuilds the image. Until then
  installs fail, because the read-only home refuses the new download. A PR
  that touches the image, `package.json`, the lockfile or the workspace file
  also runs `.github/workflows/dogfood-image.yml`. It builds the image and runs
  `pnpm install --frozen-lockfile` in it as `phoebe` (#781).
- **Bootstrapper _and_ engine from the working tree.** The scaffold installs the
  bootstrapper from npm and lets `boot` check the engine out from GitHub. Here
  both are read from this repo mounted read-only at `/opt/phoebe-engine`:
  compose overrides the entrypoint to run the mounted `bootstrap/cli.ts`, and
  the config says `engine: { source: "local" }`. So the container runs exactly
  what is checked out — no publish, no push, no image rebuild in the loop. (It
  also sidesteps npm still only publishing the `phoebe-agent@0.0.0` stub, which
  has no `boot` at all.)
- **No prompts of its own.** A stock `phoebe init` runtime carries a `prompts/`
  copy beside its config. Here the whole working tree is mounted, so the config
  points each kind's `promptFile` one level up at the repo's own `prompts/`
  instead. The copy this directory used to hold drifted months behind the
  originals and never received the `research` prompt at all, so every research
  unit died at dispatch (#164); `src/deployment-prompts.test.ts` now fails if any
  deployment grows a private copy back.
- **One compose file.** With the bootstrapper on the mount there is nothing for
  a local-engine overlay to switch on, so the scaffold's `compose.local.yml` is
  folded into the base file here.
- **Config mounted as a directory.** `working_dir` is `/opt/phoebe-engine/.phoebe`
  inside the working-tree mount, rather than the scaffold's single-file bind
  mount of `phoebe.config.ts`. A file bind mount pins the host _inode_, so an
  editor that saves by rename would be invisible to `boot`'s config watch.
- **Claude provider through a gateway.** `defaultProvider: "claude"` with
  `claude-opus-5-5` at `low` effort, talking to a CLIProxyAPI gateway that
  fronts a Pro/Max subscription rather than to Anthropic directly. The
  gateway's access key is `ANTHROPIC_AUTH_TOKEN` in `.env`, and its URL is
  `ANTHROPIC_BASE_URL` in `claude-home/settings.json` (copy
  `claude-home.example`). To run on a subscription token without a gateway, see
  [`docs/claude-subscription-auth.md`](../docs/claude-subscription-auth.md).
  The image installs the scaffold's pinned Claude Code block and no other
  provider (#869), so `PHOEBE_AGENT=cursor` here needs Cursor's block added
  and a rebuild first.

**What is _not_ different:** the image hardening. The unprivileged `phoebe`
user, the pre-owned `/data` mount points, the execute-only `node`, and the
pinned Claude Code block are identical to the shipped scaffold, and
`src/container-image.test.ts` fails if the two Dockerfiles drift on any of them
— a security fix that lands in only one of these files is not a fix.

**What that costs in coverage.** Because the image installs no `phoebe-agent`
and compose supplies the entrypoint, the dogfood does **not** exercise two things
the shipped scaffold depends on: `npm install -g phoebe-agent` landing a working
`phoebe` bin, and the `ENTRYPOINT ["/usr/bin/tini", "--", "phoebe", "boot"]` form.
Those are covered instead by the packed-artifact smoke in
`.github/workflows/ready.yml` and by `src/init.test.ts`. Nor does it exercise the
`github` engine source or the crash-loop fallback, which need a moving remote
ref; flip `engine` to `{ source: "github", ref }` to try that path by hand.

## Three rules `phoebe.config.ts` depends on

Break one and the dogfood fails at run time. `src/deployment-prompts.test.ts`
fails on a prompt path that does not resolve. Nothing checks the other two.

- **`providerEnv.claude` names `ANTHROPIC_AUTH_TOKEN`.** That is the variable
  `.phoebe/.env` holds and the gateway expects, sent by the CLI as
  `Authorization: Bearer`. `buildAgentEnv` in `src/agent-env.ts` forwards only
  the one variable `providerEnv` names to the agent. If `.env` holds a different
  key, the CLI gets no credential and every unit dies on `Not logged in · Please
  run /login`. To run on a subscription token without the gateway, name
  `CLAUDE_CODE_OAUTH_TOKEN` here instead and follow
  [`docs/claude-subscription-auth.md`](../docs/claude-subscription-auth.md).
- **Each kind's `promptFile` is relative to `.phoebe/`.** The engine child runs
  with this directory as its working directory in every deployment: compose's
  `working_dir` here, and the pointer's `configDir` in a workspace. So every
  path starts `../prompts/` and reaches the repo's own prompts.
- **No kind block picks a Haiku model.** A block can override `effort` but cannot
  clear it ([#335](https://github.com/JesusFilm/phoebe/issues/335)), so a Haiku
  kind would still get the `--effort` flag from `defaultEfforts`, and Haiku does
  not take that flag. This rule lasts until a block can clear `effort`.

## Prerequisites

- Docker + Docker Compose, Node ≥ 24, pnpm (via corepack) on the host.
- A GitHub token with `repo` + `read:org` on `JesusFilm/phoebe`.
- A Claude Pro/Max subscription token in `CLAUDE_CODE_OAUTH_TOKEN` — mint one
  with `node scripts/hoist-claude-login.mjs`, which writes it into `.phoebe/.env`.
- At least one issue on `JesusFilm/phoebe` labeled `ready-for-agent`.
- Optional: a Sentry auth token in `SENTRY_AUTH_TOKEN` (scope `event:read`) for
  the `intake` pipeline the config declares. Without it that pipeline alone
  refuses to start and `work` runs as usual.

## Run it

First set secrets: edit `.phoebe/.env` and fill in `GH_TOKEN` and
`CLAUDE_CODE_OAUTH_TOKEN` (`.env` is gitignored — never commit it). Compose
refuses to start without either.

The quick path is `run.sh`, wired to `vp run phoebe`. It builds the image (a
Docker-cache no-op once warm) and starts the container:

```bash
vp run phoebe                        # FULL persistent loop — works unit after
                                     # unit across every work kind (may open
                                     # many PRs). Foreground; Ctrl-C to stop.
vp run phoebe --run-once             # work exactly one unit, then exit
vp run phoebe --dry-run --run-once   # selection preview, nothing executes
```

Flags are forwarded through `boot` to the engine. Or drive it by hand:

```bash
cd .phoebe/container
docker compose --env-file ../.env build
docker compose --env-file ../.env run --rm phoebe --dry-run --run-once
docker compose --env-file ../.env up -d            # persistent, detached
docker compose --env-file ../.env logs -f
```

Editing `src/` or `bootstrap/` needs no rebuild — the next launch picks it up
from the mount.

## What `boot` does while it runs

`phoebe boot` is the container's long-lived main process, not a wrapper that
execs and forgets:

- **SIGTERM drains.** `docker stop` (or Ctrl-C — compose `run` forwards it)
  makes the engine finish the current work unit, start no new one, and exit 0.
  The signal is forwarded tini → `boot` → engine (#40).
- **Reconcile relaunches in place.** Edit `.phoebe/phoebe.config.ts` while it
  runs and `boot` drains the engine and relaunches it on the new config at the
  next work-unit boundary — same container, no interrupted unit (#42). Compose
  sets `PHOEBE_RECONCILE_INTERVAL_MS=10000` here so you see it within ten
  seconds instead of the default minute.
- **No crash-loop guard here.** `boot`'s fallback to a last-good engine commit
  (#43) only covers a moving github ref; a `local` mount has no commit to pin,
  so a crashing engine exits exactly as it would have anyway.

Missing the mount fails loudly: `boot` aborts with "no engine is mounted at
/opt/phoebe-engine" rather than silently falling back.

The other engine source is `{ source: "github", ref }` — `boot` clones the
engine repo (into `PHOEBE_ENGINE_DIR`, `GH_TOKEN`-authenticated) and checks out
the ref, which is what a real deployment runs. Flip the config field to try it;
the compose file already wires a `/data/engine` volume for the checkout. See
[`docs/configuration.md`](../docs/configuration.md#engine-source-engine).

## How far this has actually been run

Verified in a real container, with a deliberately invalid `GH_TOKEN`:
`docker compose build`, then `run --rm phoebe --dry-run --run-once` walked the
whole chain — tini → `bootstrap/cli.ts boot` → the mounted config loaded → the
`local` source resolved → `/opt/phoebe-engine/src/cli.ts` exec'd → the engine
parsed its flags and reached its first `gh` call, which failed on the bad
credentials exactly as it should.

So everything up to the GitHub boundary is proven. What still needs your
secrets, on a first real run, is the far side of it:

- `pnpm install --frozen-lockfile` succeeding inside the container's clone,
- the Claude Code CLI authenticating with `CLAUDE_CODE_OAUTH_TOKEN`,
- a work unit going all the way to an opened PR.
