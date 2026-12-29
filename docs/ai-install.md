# AI install

**Who this is for:** an agent or a person installing Phoebe into a repository
for the first time. It answers what to run, in what order, to get from nothing to
a running container.

Deterministic runbook for installing Phoebe into a target repository. Execute
top to bottom. It assumes no `vp` on the target side.

## Prerequisites

- Node.js ≥ 24, `npm` on `PATH`.
- `git`, `gh` (GitHub CLI), Docker + Docker Compose on the host that will run
  the container.
- A GitHub token in `GH_TOKEN`: a fine-grained PAT (the six grants listed in
  [onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat),
  **Workflows: Read and write** included; **Actions** needs read access, and
  write is optional, for re-running flaky checks),
  or a GitHub App installation token for multi-repo deployments
  ([`github-app-mode.md`](github-app-mode.md)).
- An API key for the agent provider you plan to use. The default is Claude
  Code (`ANTHROPIC_API_KEY`, or a subscription token: see
  [`claude-subscription-auth.md`](claude-subscription-auth.md)); Cursor takes
  `CURSOR_API_KEY` and Codex `CODEX_API_KEY`. Pi takes `ANTHROPIC_API_KEY` for
  its default model, or another vendor's key
  ([configuration.md](configuration.md#running-pi)). Pi has not yet run a full
  unit in a container, so pick another provider for a first install.
  OpenCode takes the key of the vendor whose model it runs, `ANTHROPIC_API_KEY`
  by default. OpenCode has not yet run a full unit in a container with a real key. It also loads the
  repository's own OpenCode config, and its key is in the agent's environment.
  Read [configuration.md](configuration.md#opencode) before choosing it.
  Antigravity takes a Gemini API key in `GEMINI_API_KEY`. Google login and the
  enterprise sign-in methods are not supported. It does not check the key at
  sign-in, so a bad key shows as a failed first run. Its units cannot pause to ask
  a person a question. Its effort values depend on the model, and the default,
  `gemini-3.1-pro`, offers `low` and `high`. It has not yet run a full unit in a
  container with a real key. Read [configuration.md](configuration.md#antigravity)
  before choosing it.
  Grok runs on a Grok subscription instead of a key. A person has to approve the
  sign-in in a browser once, and the sign-in needs a named volume, so an agent
  cannot finish this install alone. The steps are in
  [configuration.md](configuration.md#grok). Phoebe also accepts an `XAI_API_KEY`, but
  nobody has tested a real one. Grok has not yet run a full unit in a container.

## 1. Scaffold the runtime

From the root of the repo that Phoebe will work:

```
npx --yes phoebe-agent init --providers claude
```

`--providers` names the agent CLIs the image installs: any of `claude`,
`cursor`, `codex`, `pi`, `opencode`, `antigravity`, `grok`, comma-separated. The image gets a pinned install for each
and none for the others, and the config's `defaultProvider` names `claude` if
you chose it, otherwise the first one listed. Without the flag, `init` asks on a
terminal and installs `claude` when there is no terminal to ask on.

That drops these files into place. Re-running is safe, because existing files are
skipped:

- `phoebe.config.ts`, the consumer config. Edit `repoSlug`, `repoUrl`, and the
  three toolchain commands. `defaultProvider` is already set to match the image.
- `prompts/`, copies of the shipped agent prompts. Edit any of them to
  override; leave them as-is to use the defaults.
- `.env.example`, which you copy to `.env` and fill in with secrets.
- `.gitignore`, with Phoebe entries appended rather than replacing what is there.
- `container/Dockerfile`, `container/compose.yml`,
  `container/compose.local.yml`, the runtime image and its compose files.
  Consumer-owned; commit them. To add a provider later, see
  [configuration.md](configuration.md#adding-a-provider-after-init).

Point `phoebe init` at a subdirectory when you want the runtime out of the
repo root:

```
npx --yes phoebe-agent init ./phoebe
```

## 2. Edit `phoebe.config.ts`

Fill in the five required fields, and pin the engine:

```ts
import type { PhoebeUserConfig } from "phoebe-agent";

const config: PhoebeUserConfig = {
  repoSlug: "your-org/your-repo",
  repoUrl: "https://github.com/your-org/your-repo.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  defaultProvider: "claude",
  engine: { source: "github", ref: "v0.7.1" },
};

export default config;
```

Everything else is optional and pulled from the shipped defaults.

Keep the import **type-only**. The container mounts this file into `/etc/phoebe`
and `phoebe boot` loads it from there, where a value import of `phoebe-agent`
cannot resolve.

## 3. Pin the engine version

`engine.ref` above is the pin, and it is the only one. The image carries the
bootstrapper, not the engine. Use a released tag (or a full SHA) in a real
deployment; `main` follows the tip and relies on the crash-loop fallback as its
safety net. See [`upgrading.md`](upgrading.md#pinning-the-engine-version).

If you chose OpenCode, the `v0.7.1` pin above will not run it. No release up to
`v0.19.1` has the `opencode` provider. Pin a later release, or until one is out,
the full SHA of a commit on `main` that has it.

The same goes for Grok. No release up to `v0.19.1` has the `grok` provider, so
pin a later release, or until one is out, the full SHA of a commit on `main` that
has it.

## 4. Build the image and one-shot the engine

The scaffolded `.env` lives at the repo root while the compose files live in
`container/`, so pass `--env-file ../.env` on every Compose command run from
there. Otherwise Compose only auto-loads a `.env` sitting beside the compose
file and misses `GH_TOKEN` and the provider keys.

```bash
cd container
docker compose --env-file ../.env build
docker compose --env-file ../.env run --rm phoebe --dry-run --run-once
```

The `--dry-run` prints the unit the engine would pick without executing it.
Remove `--dry-run` to actually work a unit.

The container runs as the unprivileged `phoebe` user, which adds one thing to
check if the build succeeds but the run cannot read its config: the mounted
`phoebe.config.ts` and `prompts/` must be readable by _other_. A git checkout's
default `0644` is; a file you created with a restrictive umask, or copied from
somewhere with `0600`, is not.

```bash
chmod o+r ../phoebe.config.ts && chmod -R o+rX ../prompts
```

## 5. Start persistent mode

```bash
docker compose --env-file ../.env up -d
docker compose --env-file ../.env logs -f
```

The container's main process is `phoebe boot`, which runs the engine and keeps
supervising it: it relaunches on a config or ref change, falls back to the last
engine commit that ran healthily if a new one will not boot, and drains the
engine gracefully on `docker compose stop`. At boot it configures git
credentials from `GH_TOKEN` so private-repo clones and pushes authenticate.

## 6. Upgrade later

Edit `engine.ref` in `phoebe.config.ts`. The running container picks it up within
a reconcile interval (default 60s) and relaunches the engine at the next
work-unit boundary, without rebuilding or restarting the container. Rebuild only
when the _image_ changes.

How you write the file does not matter. `compose.yml` mounts the whole deployment
directory at `/etc/phoebe`, so an in-place edit, an editor's atomic save, and a
`git pull` are all visible inside the container and all fire the reconcile watch.
No `--force-recreate` is needed, and running one would interrupt whatever work
unit is in flight. See [`upgrading.md`](upgrading.md#upgrading).
