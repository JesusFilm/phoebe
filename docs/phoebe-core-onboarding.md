# Core-repo onboarding

**Who this is for:** an owner-operator onboarding `JesusFilm/core` specifically.
It is a worked example of the general runbooks, useful to read even if your repo
is a different shape.

How an **owner-operator** in [`JesusFilm/core`](https://github.com/JesusFilm/core)
runs a local Phoebe container against the **published** `phoebe-agent` engine.

`core` is an **Nx monorepo** built with **pnpm**, and it does **not** carry
`vp`. So this is the plain "install the CLI, scaffold a runtime, point it at the
repo" path, with the toolchain commands filled in for Nx-affected. Nothing here
overrides engine behaviour beyond the toolchain: the **full default `workOrder`**
runs, PR maintenance stays at **phoebe-only scope**, the **engine-default labels**
are used verbatim, and the **shipped prompts** are left untouched.

This document is a worked instance of the general runbooks. Read it alongside
[`ai-install.md`](ai-install.md) (the generic install), [`upgrading.md`](upgrading.md)
(the init/pin/upgrade contract), and [`configuration.md`](configuration.md) (every
field). It only pins down the `core`-specific choices.

## The shape of this deployment

Every decision below maps to a config field, or to a deliberate non-choice,
meaning a field left at its shipped default. See [`configuration.md`](configuration.md) for
the field reference.

| Decision                            | Field                                              | Value for `core`                                                                    |
| ----------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Target repo                         | `repoSlug`                                         | `JesusFilm/core` (override, required)                                               |
| Clone URL                           | `repoUrl`                                          | `https://github.com/JesusFilm/core.git` (override, required)                        |
| Install                             | `installCommand`                                   | pnpm frozen install (override, required)                                            |
| Check gate (prettier-fix)           | `checkCommand`                                     | Nx-affected lint + typecheck, prettier in **write** mode (override, required)       |
| Test gate                           | `testCommand`                                      | Nx-affected test (override, required)                                               |
| Ready gate                          | `readyCommand`                                     | check + test (override, default is npm-shaped)                                      |
| Work order                          | `workOrder`                                        | **default** `["conflicts","checks","reviews","issues","research"]`                  |
| PR-scan scope                       | `prScope`                                          | **default** `"phoebe"`, so Phoebe maintains only its own branches                   |
| Ready / processing / opt-out labels | `readyLabel` / `processingLabel` / `prOptOutLabel` | **defaults** `ready-for-agent` / `processing` / `ready-for-human`, created verbatim |
| Research label                      | `researchLabel`                                    | **default** `wayfinder:research`, the `research` kind's ticket label                |
| Provider + model                    | `defaultProvider` / `defaultModels`                | operator-chosen at runtime via `.env` (see below), config left at defaults          |
| Prompts                             | `promptFiles`                                      | **defaults**, the scaffolded `prompts/` are left unedited                           |

Net effect: the committed `phoebe.config.ts` names **only the toolchain fields
plus the engine pin**. Everything that governs _what Phoebe does_ stays on the
engine defaults: the order of work kinds, which PRs it touches, the labels it
reads, the prompts it runs. So a `phoebe-agent` upgrade picks up any new
defaults automatically
([why a minimal config stays current](upgrading.md#upgrading)).

## 1. Prerequisites

Same as [`ai-install.md`](ai-install.md#prerequisites), on the host that will run
the container:

- Node.js ≥ 24 and `git`, `gh`, Docker + Docker Compose.
- A GitHub token in `GH_TOKEN` (the fine-grained PAT below).
- The API key for the provider you choose (§4).

No pnpm or Nx is needed **on the host**. The install, check, and test commands run
_inside_ the container, which installs its own toolchain from the repo.

## 2. Operator GitHub token, a fine-grained PAT

Phoebe acts entirely as the token's identity: it clones, pushes `phoebe/`
branches (workflow files included), opens/updates PRs, and reads/writes issue
labels and comments. Mint a
**fine-grained** personal access token scoped to the single repo. Phoebe is built
to work under a fine-grained PAT. It reads check state from the REST Actions API
rather than the GraphQL rollup precisely because fine-grained PATs cannot read the
rollup ([work-kinds.md](work-kinds.md#checks-fix-failing-ci)). This section
mints one token by hand; if the deployment grows into several repos under one
owner, the App arm ([`github-app-mode.md`](github-app-mode.md)) replaces this
ceremony, but for a single repo a fine-grained PAT is the recommendation.

Create it at **Settings → Developer settings → Fine-grained tokens**:

- **Resource owner:** `JesusFilm` (the token must be **approved by an org owner**,
  because fine-grained PATs against org repos require organization approval before they
  work).
- **Repository access:** _Only select repositories_ → `JesusFilm/core`.
- **Repository permissions:**

  | Permission    | PAT access            | App permission        | Why                                                                                                         |
  | ------------- | --------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
  | Metadata      | Read-only (automatic) | Read-only (automatic) | Mandatory for every other permission.                                                                       |
  | Contents      | Read and write        | Read and write        | Clone the repo, push branches.                                                                              |
  | Pull requests | Read and write        | Read and write        | Open/update PRs, post PR comments & watermarks.                                                             |
  | Issues        | Read and write        | Read and write        | Read `readyLabel`, swap in `processingLabel`, comment.                                                      |
  | Actions       | Read and write        | Read and write        | Read check state with `gh run list`, read the runs and job logs `flaky-tests` needs, and re-run flaky jobs. |
  | Workflows     | Read and write        | Read and write        | Push a branch that changes anything under `.github/workflows/`.                                             |

  Leave everything else _No access_.

  **Workflows is not optional.** GitHub refuses a whole push when it changes a
  file under `.github/workflows/` and the token lacks this grant, and Phoebe
  runs into that without ever being asked to edit CI. Catching a PR branch up
  with `main` after someone else's workflow change landed is enough, and so is
  fixing a failing check whose cause is in the workflow. The refusal arrives at
  the push, after the agent has done the work.

  **Actions can stay at Read-only.** Phoebe needs read access to see which
  checks failed. It uses write access only to re-run the failed jobs of a
  check that looks flaky. GitHub has no narrower permission for that. Write
  access also lets the token cancel runs, delete logs and start manual
  workflows. If you do not want that, choose **Read-only**. You lose only the
  flaky re-runs, and Phoebe asks a person to re-run the jobs in a comment
  instead.

  You can add either grant to a token you already have. Open the token under **Fine-grained tokens**, choose **Edit**, set **Workflows** or
  **Actions** to **Read and write**, and save. An org-owned token may go back to
  an org owner for approval.

Set an expiry you can live with and rotate it into `.env` when it lapses. Store it
only in `GH_TOKEN` (§5), and never commit it.

**Check the token before you trust it.** Every step above is a browser click, and
a missed checkbox, or an org approval that never landed, does not fail at boot.
It fails later, mid-run, as a 403 from whichever API hop needed the grant. Verify
it up front:

```bash
node scripts/verify-tenant-token.mjs --slug JesusFilm/core --token github_pat_…
# or, once §5 has written the .env, from the tenant directory:
node scripts/verify-tenant-token.mjs
```

It reports each of the six permissions above as granted / missing / unknown.
Actions has a fourth reading, `!`, for a token that has Read-only. That token
passes, `--check` included, with a note that flaky re-runs are off. The script also
names the missing ones as the GitHub UI spells them (the Access column above), tells "no access at all"
(the usual sign of a token still awaiting org approval) apart from one missing
checkbox, and reports the expiry date, warning inside 14 days. No probe changes
anything: the five write grants are probed by aiming a `POST`, `PATCH` or `DELETE`
at a resource that cannot exist, so GitHub answers with the permission verdict
and there is nothing to mutate. Trust the Workflows and Actions lines least.
Nobody has yet seen what GitHub answers those two probes for a token without
write access, so a ✓ there could be wrong until someone has.
[Proving the Workflows probe](operating.md#proving-the-workflows-probe) and
[Proving the Actions probe](operating.md#proving-the-actions-probe) say how
to check them. The script is safe against a production repo, though it
does issue write-method requests, which is worth knowing if you are approving it
through a network policy. It never prints the token.

## 3. Create the labels (engine defaults, verbatim)

Phoebe only ever picks up issues carrying `readyLabel` and only hands PRs back on
`prOptOutLabel`; it applies `processingLabel` to claim an issue. Because the config
leaves all three at their defaults, create them under the **exact default names**
in `JesusFilm/core`:

```bash
gh label create ready-for-agent --repo JesusFilm/core \
  --description "Phoebe may pick this issue up" --color 0E8A16
gh label create processing --repo JesusFilm/core \
  --description "Phoebe is working this issue" --color FBCA04
gh label create ready-for-human --repo JesusFilm/core \
  --description "Hand this PR back to a human — Phoebe skips it" --color D93F0B
```

Colors and descriptions are cosmetic; the **names must match** the config values.
`gh label create` is almost idempotent. If a label already exists it errors, so
add `--force` to overwrite, or skip it. See [`operating.md`](operating.md) for how a
human then drives Phoebe with these labels.

## 4. Scaffold the runtime into a committed `phoebe/`

Keep the runtime out of the repo root. Scaffold it into a `phoebe/` subdirectory
and **commit it** (it is consumer-owned by design,
[upgrading.md](upgrading.md#phoebe-init-scaffold-a-consumer-owned-runtime)):

```bash
cd core                      # repo root
npx --yes phoebe-agent init ./phoebe
```

That produces a committed tree:

```
core/
  phoebe/
    phoebe.config.ts         # edit (§5)
    prompts/                 # LEAVE AS-IS — zero overrides
    .env.example             # copy to .env (§6, gitignored)
    .gitignore               # Phoebe entries appended additively
    container/
      Dockerfile
      compose.yml
      compose.local.yml
```

Commit `phoebe.config.ts`, the untouched `prompts/`, `container/`, and the
appended `.gitignore`. **Do not edit `prompts/`.** Leaving the shipped copies in
place is the "zero prompt overrides" posture, and it means prompt improvements
shipped by future engine releases are the ones you'd copy in deliberately, not a
stale fork you have to reconcile.

`init` never touches existing files, so re-running it later only fills gaps.

## 5. `phoebe.config.ts`, Nx-affected toolchain and nothing else

Edit `core/phoebe/phoebe.config.ts` to name **only the toolchain fields**. The
check step runs prettier in **write** mode so formatting drift is auto-fixed and
committed rather than failing the gate:

```ts
import type { PhoebeUserConfig } from "phoebe-agent";

const config: PhoebeUserConfig = {
  repoSlug: "JesusFilm/core",
  repoUrl: "https://github.com/JesusFilm/core.git",

  // pnpm, lockfile-exact — the container installs the repo toolchain.
  installCommand: "pnpm install --frozen-lockfile",

  // Nx-affected lint + typecheck, with prettier in WRITE mode so formatting is
  // fixed in place (not merely checked). `--base` is the branch worktrees base
  // off; see configuration.md for defaultBranch.
  checkCommand:
    "pnpm nx format:write --base=origin/main && pnpm nx affected -t lint typecheck --base=origin/main",

  // Nx-affected tests only — the whole point of affected is to skip the rest.
  testCommand: "pnpm nx affected -t test --base=origin/main",

  // The all-in-one gate the agent runs before pushing. The shipped default is
  // `npm run ready`, which core does not have, so point it at check + test.
  readyCommand:
    "pnpm nx format:write --base=origin/main && pnpm nx affected -t lint typecheck test --base=origin/main",

  // Which engine `phoebe boot` checks out and runs. Pin a released tag.
  engine: { source: "github", ref: "vX.Y.Z" },
};

export default config;
```

Notes:

- **Type-only import.** The container mounts this file into `/etc/phoebe`, where
  a value import of `phoebe-agent` cannot resolve; `import type` is erased before
  the file runs. See [configuration.md](configuration.md#the-config-file).

- **`--base=origin/main`.** Nx-affected diffs against a base ref; issue worktrees
  are branched off `origin/main` (the `defaultBranch`), so that is the correct
  comparison point. If you change `defaultBranch`, change these to match.
- **Adjust target names to `core`'s real Nx targets.** `lint`, `typecheck`, and
  `test` are the conventional names; confirm them against `core`'s project
  configuration and swap in whatever the repo actually defines.
- **Toolchain fields plus `engine`, nothing else.** `engine` is not a toolchain
  setting. It is the deployment's lifecycle knob, naming which engine commit runs
  and how you upgrade, so it is set deliberately. Everything else is omitted and
  resolves to the engine defaults shown in the
  [shape table](#the-shape-of-this-deployment).

## 6. Provider selection and secrets (`.env`)

Provider is an operator-local choice rather than a repo-wide one, so make it in
`.env` rather than the committed config. Copy the scaffolded example and fill it
in:

```bash
cd core/phoebe
cp .env.example .env
```

Set:

- **`GH_TOKEN`**, the fine-grained PAT from §2.
- **The provider key** matching the provider you pick. Only that one is read, and
  the agent child never sees the others ([architecture.md](architecture.md#the-agent-child-and-its-locked-down-environment)).
- **`PHOEBE_AGENT` and `PHOEBE_MODEL`**, the operator's provider choice, without
  touching the committed config:

  | Provider    | `PHOEBE_AGENT` | Key env var (`providerEnv`) | Example `PHOEBE_MODEL` (`defaultModels`) |
  | ----------- | -------------- | --------------------------- | ---------------------------------------- |
  | Claude      | `claude`       | `ANTHROPIC_API_KEY`         | `claude-sonnet-5-6`                      |
  | Cursor      | `cursor`       | `CURSOR_API_KEY`            | `composer-2.5`                           |
  | Codex       | `codex`        | `CODEX_API_KEY`             | `gpt-5.4-mini`                           |
  | Pi          | `pi`           | `ANTHROPIC_API_KEY`         | `anthropic/claude-sonnet-5-6`            |
  | OpenCode    | `opencode`     | `ANTHROPIC_API_KEY`         | `anthropic/claude-sonnet-5-6`            |
  | Antigravity | `antigravity`  | `GEMINI_API_KEY`            | `gemini-3.1-pro`                         |
  | Grok        | `grok`         | `XAI_API_KEY`               | `grok-4.7`                               |

  Grok can sign in from a file instead of a key
  ([configuration.md](configuration.md#grok)).

  Leaving `PHOEBE_AGENT` unset falls back to `defaultProvider`, which `phoebe
  init` writes into the config (`claude` unless you chose otherwise). Setting
  it in `.env` keeps the choice local to this operator's box, so a different
  operator can run the same committed runtime under a different provider. The
  image has to carry that provider's CLI, so install every one your operators
  use: `phoebe init --providers claude,cursor`, or add a block later
  ([configuration.md](configuration.md#adding-a-provider-after-init)).

The engine version is **not** an env var: it is `engine.ref` in
`phoebe.config.ts`. Pin an explicit released tag for a real deployment
([upgrading.md](upgrading.md#pinning-the-engine-version)).

`.env` is gitignored by the scaffolded `.gitignore`. Keep it that way.

## 7. Build, preview, and run

The `.env` sits at `core/phoebe/.env` while the compose files live in
`core/phoebe/container/`, so pass `--env-file ../.env` on every Compose command
(otherwise Compose misses `GH_TOKEN` and the provider key):

```bash
cd core/phoebe/container
docker compose --env-file ../.env build

# Preview the unit Phoebe would pick — host-safe, executes nothing:
docker compose --env-file ../.env run --rm phoebe --dry-run --run-once

# Start the persistent daemon (all work kinds, poll loop):
docker compose --env-file ../.env up -d
```

`--dry-run --run-once` is the safe first step: it prints the selected unit without
booting execution. The janitor kinds (`conflicts`, `checks`, `reviews`) only run
in **persistent mode**; `--run-once` handles at most one `issues` unit
([work-kinds.md](work-kinds.md#the-poll-loop-and-order)).

## 8. Day-to-day and upgrades

- **Drive it from GitHub.** Add `ready-for-agent` to queue an issue; `Blocked by
  #N` in a body to sequence dependents; `ready-for-human` (or mark a non-Phoebe PR
  draft) to take a PR back. Full operator manual: [`operating.md`](operating.md).
- **Upgrade** by editing `engine.ref` in `phoebe.config.ts`. The running container
  drains the engine and relaunches on the new ref within a reconcile interval,
  without rebuilding or restarting the container. The whole deployment directory
  is mounted, so it does not matter how you write the file: an in-place edit, a
  save-by-rename, and a `git pull` are all picked up. The minimal config means
  new engine defaults land automatically
  ([upgrading.md](upgrading.md#upgrading)).
