# Contributor trust (`vouch`)

**Who this is for:** maintainers of this repository, and anyone curious how an
agent-worked public repo handles untrusted contributors.

> **Scope:** this is governance for the `JesusFilm/phoebe` repository itself, not
> a feature of the `phoebe-agent` package. Nothing here ships to consumers, and
> no config field turns it on. If you are installing Phoebe into your own repo,
> you can adopt the same pattern, which is two files of wiring, but you don't have
> to, and Phoebe's behaviour does not depend on it.

## The problem

Phoebe is a software factory pointed at a **public** repo. It polls this tracker
for `ready-for-agent` issues and works them with nobody watching, and it sweeps
open PRs. Anyone can open an issue or a PR here. Nothing in the ticket itself
tells a reviewer, or an agent, whether the author is a maintainer, a known
contributor, or a drive-by.

[`mitchellh/vouch`](https://github.com/mitchellh/vouch) is a flat-file community
trust system: a list of handles in the repo, and composite GitHub Actions that
resolve any user against it. We adopt it as an **advisory signal**, the same way
[`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) does.

## The two files

| File                          | What it is                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| `.github/VOUCHED.td`          | The trust list, in vouch's Trustdown format.                                                |
| `.github/workflows/vouch.yml` | Resolves an issue/PR author against the list and syncs one `vouch:*` label onto the thread. |

`src/vouched-file.test.ts` asserts the list's format, ordering, and uniqueness on
every PR. Vouch reads the file over the API and never reports a parse error back
to us, so a malformed line would otherwise just make its author silently resolve
to `unknown`.

## Adding or denouncing a handle

Edit `.github/VOUCHED.td` and open a PR. The format is one handle per line,
sorted alphabetically:

```
# A line starting with `#` is a comment.
github:someone
-github:badactor Submitted AI slop
```

The first entry vouches; the leading `-` on the second denounces. Note that `#`
only opens a comment at the **start of a line**. On an entry line, everything
after the first space is free-text detail attached to the handle (above, the
reason for the denouncement). There is no trailing-comment syntax.

- **Collaborators with write access are trusted automatically** and need no
  entry. The current maintainers are listed anyway so the file states the trust
  set on its own, and so it survives a permission change.
- **Bots are trusted automatically and must not be listed.** `gh-check-user`
  returns early on any handle ending in `[bot]`, before it reads the file at
  all, so such an entry would be unreachable.
- Trust is case-insensitive. Vouch lowercases handles before matching.
- The `github:` platform prefix is optional but is what the existing entries use.

When the edit lands on `main`, the workflow sweeps open threads and re-labels
them, so a newly-vouched contributor's existing tickets update without anyone
touching them.

The sweep fans out one job per thread, and GitHub caps a matrix at 256 jobs, so
it covers every open issue and PR **up to that ceiling**. Past it, the run labels
the newest 256 and logs the numbers it skipped; because the listing is
newest-first, a re-run selects the same batch, so the skipped ones are cleared
with `/recheck-vouch` rather than by waiting. At this repo's volume the cap is
theoretical, and every other trigger is unbounded.

## What the workflow does

It runs on new/reopened issues, on PR activity (`opened`, `reopened`,
`synchronize`, `ready_for_review`, `converted_to_draft`), on a push to `main` that
touches the list, and on demand (below). It resolves the author, never the
commenter, and syncs exactly one managed label:

| Label             | vouch status                     | Means                                        |
| ----------------- | -------------------------------- | -------------------------------------------- |
| `vouch:trusted`   | `bot`, `collaborator`, `vouched` | Trusted by repo permissions or by the list.  |
| `vouch:unvouched` | `unknown`                        | Not in the list. Unknown rather than judged. |
| `vouch:denounced` | `denounced`                      | Explicitly blocked by the list.              |

The three labels are created and reconciled by the workflow itself, so there is
no manual `gh label create` step to remember. Labels the workflow does not own
(`ready-for-agent`, `bug`, …) are never touched.

To re-run the check on a single thread, either after a vouch lands or if a run
failed, comment:

```
/recheck-vouch
```

### The Actions policy it depends on

GitHub [blocks `pull_request_target` by default in public
repositories](https://blog.github.com/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/)
since 2 December 2026. A repository policy named
`allow-vouch-pull-request-target` allows it for `vouch.yml` and no other
workflow. The policy is a repository setting under **Settings → Actions →
Policies**, so no file in this repo creates it.

- If the policy is missing, every PR-triggered `vouch` run ends in
  `startup_failure` with no jobs. Issue and comment runs still pass.
- The policy lists the events `vouch.yml` may run on: `pull_request_target`,
  `issues`, `issue_comment` and `push`. When you add a trigger to the workflow or
  rename the file, update the policy too.
- The exception is safe only while the workflow never checks out or runs code
  from a PR. Remove the policy before changing that.

To read the current policies, run
`gh api repos/JesusFilm/phoebe/actions/policies`.

### What it deliberately does not do

**Nothing is closed, locked, or blocked.** `check-user` runs with
`allow-fail: true`, so an unvouched author reports through the label and never
turns a PR's checks red. Vouch ships `check-issue` / `check-pr` actions that can
auto-close, and we are not using them. Blocking can come later if spam actually
shows up; until then a hard gate mostly costs us legitimate first-time
contributors.

## How this relates to `ready-for-agent`

**The `ready-for-agent` label is the gate. Vouch labels are advisory.**

Phoebe picks up an issue when it carries `readyLabel` (default
`ready-for-agent`). See [`operating.md`](operating.md). That label is already a
maintainer action and cannot be self-applied: GitHub only lets a user with
**triage or write permission** set labels on a public repo, so an unvouched
author cannot queue their own ticket for the agent no matter what they write in
it. Applying `ready-for-agent` **is** the vouch for that ticket.

That is why the engine has no vouch-awareness and no new config field. Adding an
author check to `src/orchestrator.ts` would gate the same door twice, and would
push a trust policy onto every consumer of the package, most of whom run Phoebe
against a private repo where the question does not arise.

What the vouch label buys us is the signal _before_ that decision: on the triage
list, `vouch:unvouched` marks the tickets to read carefully, and
`vouch:denounced` marks one that should not be labelled `ready-for-agent` at all.
The interaction to remember:

- An unvouched or denounced author's issue is **not workable** by Phoebe until a
  maintainer labels it, which is a deliberate, permissioned act.
- If a denounced author's ticket somehow carries `ready-for-agent`, that is a
  maintainer mistake, not a workflow failure. Remove the label to stop the agent;
  removing `readyLabel` is the documented pause lever.
- The same reasoning sets the default for issue-author credit (#198): Phoebe
  stamps the commits it pushes for an issue with a `Co-authored-by:` trailer for
  the issue's author, and does so for every issue it works rather than only
  vouched ones. The label that queued it, whether `ready-for-agent` or the
  research label, already needed triage permission, so a maintainer vouched for the
  ticket by applying it. On
  a repo where that credit would read as misattribution, the operator turns it
  off with `creditIssueAuthor: false` (see
  [`configuration.md`](configuration.md#issue-author-credit)).
- The vouch label on a **PR** is a review signal only. Phoebe's PR janitors scan
  by branch prefix and skip cross-repository PRs entirely (`isPrInScope` in
  `src/orchestrator.ts`), so a fork PR is already outside its reach.

## One container = one trust domain

A single Phoebe container can serve **many repos** as tenants (a workspace root
and its child checkouts).
Every tenant's engine child runs as the same unprivileged user (uid 10001), and
that is a deliberate isolation boundary with one sharp edge.

**What is isolated (by mechanism).** The bootstrapper hands each engine child a
**deny-by-default, tenant-only environment** (`buildEngineChildEnv`): it holds
that tenant's `GH_TOKEN` and provider key and nothing else. It never holds
another tenant's secrets, and never the deployment's engine-clone credential.
A Claude or Codex agent that the engine spawns gets a per-run token in place
of the key ([Credential proxy](#credential-proxy)).
Every Phoebe process runs on a node binary shipped non-readable at mode `0711`:
the vendored cursor node covers the agent process, and the image's system node
covers the bootstrapper, every engine child and a Pi agent. Executing a binary the running
uid cannot read makes the new process **non-dumpable** (the kernel's
unreadable-binary check in `fs/exec.c`, `would_dump()`) — and a
non-dumpable process's `/proc/<pid>/environ` is root-owned and unreadable even
to processes of the same uid. So a prompt-injected agent in one tenant cannot
read a sibling node process's environ to lift its secrets from memory. This is
verified against the shipped image: a same-uid read of a `0711`-node process's
environ fails with `EACCES`. It is **not** `AT_SECURE`, which the kernel sets
only for setuid/setgid/file-capability execs and which stays `0` here; the
guard is the unreadable-binary path alone. (It also assumes the host's
`fs.suid_dumpable` sysctl is `0` or `2` — both deny the read; `1` would not —
and `0` is the default everywhere we know of.) For these long-lived node
processes, runtime blast radius is the same as a single-repo deployment; the
next paragraph and the residual below are what a second tenant adds.

The environ guard covers only processes exec'd from a `0711` node. Helper
processes they spawn — `git`, `gh`, a shell — are ordinary readable binaries,
so they run dumpable, and they inherit whatever secrets are in their
environment. While such a helper runs, a same-uid sibling **can** read that
helper's `/proc/<pid>/environ`. The guard therefore narrows in-memory secret
exposure to those short helper windows; it does not eliminate it.

**What is _not_ isolated (the accepted residual).** Because all tenants share one
uid, filesystem permissions cannot distinguish them at rest: a prompt-injected
agent in tenant A **can read tenant B's `/etc/phoebe/<child>/.env` off disk**. Delivering
real at-rest separation would need per-tenant OS users (rootless user
namespaces, the documented "model B" upgrade), which an unprivileged container
cannot set up.

The deployment env-file (`/etc/phoebe/.env`) is **not** part of this residual:
`compose.yml` masks it with a `/dev/null` bind mount, so the file is empty
inside the container even though the deployment root is mounted read-only. The
residual is the per-tenant `.env` files at `/etc/phoebe/<child>/.env` and the
per-tenant **secret stores** at `<data>/<owner>/<repo>/state/secrets.json`, each
readable by sibling tenants sharing the same uid.

The secret store **joins** that residual rather than widening it. A value set
through `phoebe secret set` or the console ([`console.md`](console.md)) is held
in plaintext at mode `0600`: the same plaintext, the same uid, the same exposure
as the tenant `.env` it sits above, and no new reader. Holding ciphertext here
would only put the key that opens it on the same volume. What the store adds to this document is one file path, and the line
above is it. The store is **tenant scope only**. It never holds the GitHub App
credentials, so the masked deployment env-file's guarantee is what it was.

**The container now listens, on one condition.** With a `remote` block in the
root config ([`remote.md`](remote.md)) the bootstrapper serves the deployment
API: on the sidecar arm a Unix socket Serve proxies to, on the host arm a port
published on the host's loopback and served by the machine's own Tailscale.
Never `0.0.0.0`, never Funnel. Every route under `/api`, and the MCP endpoint at
`/mcp`, takes the bearer token of a session, and nothing reads a cookie. Without
the block the container listens on nothing, as before.

**The mint gate.** A pairing code, or an agent client's session, is minted only
by `phoebe pair` running as root, through `/run/phoebe-mint`, a root-owned
directory on no volume
([ADR 0002](adr/0002-pairing-codes-are-minted-root-only-through-a-file-drop.md)).
That stops a tenant child from being _handed_ an outside credential: a 30-day
session on another device. It does not stop a child that has already subverted
the bootstrapper through `/data/engine`; that remains model B's job.

**An `operate` session lets an agent answer for you.** An agent client with one
is offered `answer_paused`. The tool's description says the answer must be the
person's, and nothing checks that it was. Give an agent client a `read` session
unless you accept that.

**The sessions file is the same residual by another name.** `state/sessions.json`
holds the hashes of every paired device's token, at `0600`, owned by uid 10001.
Hashing keeps a copy of the file from being a set of bearers, but a child
sharing the uid can _append_ a row whose hash it chose, and no key or HMAC mends
that here: anything the bootstrapper could check with, a child can read. The
deployment makes it visible instead. The bootstrapper keeps the last bytes it
wrote; a file that differs on the next read sets the report's `tampered` flag,
fails the doctor `remote` check, and banners the devices list. Across a relaunch
it cannot tell, and says nothing. Every row is on the list the owner looks at.

**So the constraint is a policy, and it is first-class:**

> **Co-locate in one container only repos whose mutual compromise is already
> acceptable**, meaning the same org, the same token scope, the same trust domain.

`phoebe init --tenant` prints this on every run, precisely when adding a tenant
makes it relevant. The moment you need to co-locate **mutually-untrusted**
tenants, one container is no longer enough. Give them separate containers, or
adopt model B. This is the named trigger for that upgrade.

**The App key is a third secret class.** Under the App arm (`PHOEBE_APP_ID` /
`PHOEBE_APP_KEY_B64`) the deployment holds a private key whose blast radius spans
the App's entire installation set, which is strictly wider than any tenant's
`GH_TOKEN` or the engine-clone credential. Anyone who holds the key can mint fresh installation
tokens for **every** repo the App is installed on.

> **Install a deployment's App only on the repos it serves.**

This is the same kind of statement as the co-location constraint above: both are
first-class policies because the runtime boundary is not a full security boundary.
See [`github-app-mode.md` §2](github-app-mode.md#2-what-the-app-arm-costs-you) for
the full blast-radius accounting.

## Credential proxy

The bootstrapper runs a loopback HTTP proxy on `127.0.0.1` at a port the
kernel picks at boot. It keeps Anthropic and OpenAI keys out of the agent's
environment. The engine child still holds its tenant's provider key, and runs
on the `0711` system node like the bootstrapper. Before each Claude or Codex
run, the engine asks the bootstrapper over IPC for a token scoped to that one
unit. The bootstrapper keeps the real key in memory and answers with a random
token. The agent gets that token where its key would go, plus a base URL on
the proxy:

- Claude Code gets the token in `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or
  `CLAUDE_CODE_OAUTH_TOKEN`, whichever var `providerEnv.claude` names. It also
  gets `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/anthropic` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. The last one stops the calls
  Claude Code makes straight to `api.anthropic.com`, which would carry the
  credential past the proxy.
- Codex gets the token in `CODEX_API_KEY`, from `providerEnv.codex` or the
  legacy `OPENAI_KEY`. It also gets a generated `model_providers.phoebe` entry
  pointed at `http://127.0.0.1:<port>/openai/v1` over HTTP POST, with
  `features.plugins=false` and `analytics.enabled=false`.

The proxy answers a call only when all of these hold:

- The token is live. The engine revokes it when the run exits or is killed,
  and the bootstrapper revokes every token a pipeline holds when its engine
  child exits. A missing, unknown or revoked token gets `401`.
- The path is on the allowlist: `/v1/messages` and `/v1/models` for Anthropic,
  `/v1/responses` and `/v1/models` for OpenAI. Any other path gets `404` and
  never reaches the upstream.
- No spend hold covers the pipeline that minted the token. A held pipeline's
  calls get `403`, so a run already in flight stops spending too.

The proxy then replaces the token with the real key, as `x-api-key` for an
Anthropic API key and as a bearer for everything else. It sends the call to
`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` from the tenant's env when one is
set, so a deployment behind an LLM gateway keeps working. Otherwise it sends
the call to `api.anthropic.com` or `api.openai.com`.

A stolen token gives model calls on that tenant's key until the run ends. It
never gives the key itself.

**Runs the proxy does not cover.** These runs still hold a real credential:

- A Claude login hoisted as `~/.claude/.credentials.json`, a Codex
  ChatGPT login in `~/.codex/auth.json`, and a Grok login in
  `~/.grok/auth.json`. The CLIs refresh these logins
  against hosts that no base URL covers, so the file stays in the agent's
  `HOME`, where the agent can read it, refresh token included. For Claude, prefer
  `claude setup-token`
  ([`claude-subscription-auth.md`](claude-subscription-auth.md)), which the
  proxy does cover.
- Cursor. Its CLI swaps its key for an access token, which would put a live
  credential back in the agent, so Cursor stays out of the proxy until that
  flow is checked against a real login.
- Pi, OpenCode, Antigravity and Grok. None has a proxy route, so their agents hold
  the real key in their environment.
- A Claude key under a var name the proxy does not know how to present.
- An engine with no bootstrapper behind it, such as `phoebe start` on a host,
  and any run whose mint the bootstrapper refused. The engine logs the
  fallback and runs the agent with its key in its env, as before the proxy.

`phoebe doctor` reports each tenant's providers in a `credential-isolation`
check. `proxied` means the agent holds only a per-run token.
`direct-file-login` means it signs in from a login file in its `HOME`.
`direct-env` means it holds the key in its env. Any direct posture is a warn, and the
line names the providers that hold their key in the agent's environment.

**The proxy does not close the same-uid residual.** The proxy stops an agent
from reading its key from its own environment or a sibling's
`/proc/<pid>/environ`. It does not stop the agent from reading
`/etc/phoebe/<child>/.env` or `state/secrets.json` off disk, as the section
above says. Every tenant's agent runs as uid 10001, and the files that hold
the keys are readable by that uid. To keep one tenant's `.env` from another
tenant's agent, run each tenant in its own container. A
[`container` block](configuration.md#a-container-for-one-tenant-container) does
that for one tenant, and is not ready for general use yet. No `.env` and no
secret store is mounted there, so a unit's processes cannot read them.

**Each such container has a key.** An engine and its tenant's container prove who
they are to each other with that key. It comes from `PHOEBE_CONTAINER_SECRET` in
the deployment's `.env`, and whoever has that secret can work out every tenant's
key. `phoebe boot` removes the secret from its environment before it starts an
engine, and an empty file hides `/etc/phoebe/.env` in its container. An engine gets
only its own tenant's key. The tenants' containers share no network, so one cannot
reach another.

## The config is code

Loading `phoebe.config.ts` is executing it: it is a TypeScript module the
engine `import()`s, and so is every custom work-kind module it names (a factory
export is additionally _called_ with the resolved config at registry build).
None of this is sandboxed, and that is by design — the config is trusted as
the operator, a kind is trusted as the tenant
([`work-kinds.md` → The `ctx` surface](work-kinds.md#the-ctx-surface)).

A tenant's own container does not change that. With a
[`container` block](configuration.md#a-container-for-one-tenant-container), a custom
kind's code still runs in the engine's process, beside its secrets, even when the kind
declares `usesExecutionBackend`. The container does not isolate custom kinds.

The boundary is _where these files live_, not what they may do. They sit on the
read-only deployment mount and are imported once per engine process. Nothing
that runs inside the container can change them: a pull request cannot smuggle a
kind in — worktrees are never a resolution base for kind modules or prompt
templates — and neither can a prompt-injected agent, whose writable world is
the data volume, disjoint from the mount. New kind code reaches a running
deployment only through merge **plus** an operator pulling the deployment dir
on the host.

Two policies follow, first-class like the co-location constraint above:

> **Never point the engine at a config you would not run as a script.** In
> particular, never run `phoebe` in a CI workflow that checks out pull-request
> code (`pull_request`, and doubly `pull_request_target`): the engine imports
> the config before the container-only execution gate is consulted, so a
> PR-authored config executes with every secret the runner holds.

> **Review a config or kind-module PR as privileged code.** Once merged and
> pulled, it runs with the tenant's credentials. Mind the asymmetry between
> the two halves: with `engine.source: "github"` tracking a branch, _engine_
> code follows a merge automatically at the next reconcile poll, while the
> config half waits for the host-side pull.

### PR branches do run code — through `installCommand`

Custom kinds are not how an unmerged PR gets code executed; `installCommand`
is. The janitor kinds check out a PR's head branch into a worktree, and the
engine runs `installCommand` there before any agent starts — so the branch's
install hooks (`postinstall` scripts, pnpm patches, `.npmrc`) execute as the
engine's own child, one poll cycle after a push. What bounds this is scope,
not sandboxing: fork PRs are always excluded, and the default
`prScope: "phoebe"` sweeps only `branchPrefix` branches, so the reach is
"anyone with push access to the same repo" — which the co-location policy
already treats as inside the trust domain. Setting `prScope: "all"` widens
that to every same-repo branch; set it knowing that is what it means.

Between the two is the array form, `prScope: ["renovate/"]`, which admits the
prefixes it names and nothing else — and which each of `conflicts`, `checks`
and `reviews` can carry for itself
([`configuration.md`](configuration.md#the-array-form-and-per-kind-scope)). That
is the shape to reach for when the reason to widen is one bot and one janitor:
letting the `checks` kind fix a red gate on a dependency bot's branch is a
smaller grant than letting every kind work every branch in the repo, and the
narrower grant is the one to write down. What you are granting is unchanged in
kind — that branch's install hooks run as the engine's child — so the question
to ask of a prefix is whether you would merge what arrives on it unread.

A prefix names branches, not the bot that pushes them. Anyone with push access
can open `renovate/anything`, and Phoebe will run its install hooks the same as
Renovate's. If that matters for your repo, add a branch ruleset on `renovate/*`
so that only the bot can create those branches. Without one, the prefix is a
naming convention and nothing more.

The engine strips its own credentials — `GH_TOKEN`, the `GH_APP_*` pair, and
every configured provider API key — from the `installCommand` environment
(`src/shell-env.ts`), so an install hook lands in the operator's toolchain
env, not the engine's keyring.

## The agent holds no GitHub token

A coding agent reads whatever lands in front of it: issue bodies, PR comments,
files in the branch. Any of that can carry instructions. So the agent child
gets no GitHub credential (`src/agent-env.ts`). `GH_TOKEN` and `GITHUB_TOKEN`
stay out of its environment, and the hub clone's `.git/config` holds a bare
remote URL. The agent reaches GitHub through the engine's unit tools, which act
only on the unit it was given and refuse Phoebe's control labels. The engine
pushes the branch after the agent exits, passing the token to that one `git`
process as an `http.extraheader`.

What a prompt-injected agent can still do is what the unit tools allow on its
own unit, and what its worktree allows on disk. It cannot comment on another
issue, push to another branch, or read a private repo the token could reach.

The prompt `` !`…` `` expansions keep `GH_TOKEN`. They come from the raw template
the operator controls, and the engine runs them before the agent starts. Shell
blocks that arrive through substituted values are never run. A block that names a
[variable read from GitHub](configuration.md#prompt-variables-that-read-github) is
refused, because an issue's author would choose what the shell runs. The shipped
prompts call no `gh` in a block.

Two settings put the token back in the agent's environment:

- `legacyAgentGitHubToken: true` in a tenant's config hands every agent in that
  tenant `GH_TOKEN`. It exists for prompt overrides that still run `gh` or
  `git push`. `phoebe doctor` warns while it is on
  ([`configuration.md`](configuration.md#agent-github-access-legacyagentgithubtoken)).
- `legacyAgentGitHubToken: true` on a work-kind definition does the same for
  that kind's agents only.

This boundary is a process environment, not an OS boundary. The agent runs as
the same uid as the engine, so the residual described under
[one container = one trust domain](#one-container--one-trust-domain) still
applies. A `git` process the engine spawns is readable while it runs, and the
tenant's `.env` is readable on disk.
