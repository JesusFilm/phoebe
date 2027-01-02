# Architecture

**Who this is for:** anyone who needs to know how the pieces fit before changing
one. It answers where each moving part lives and what owns what.

How Phoebe is put together: one container that is both orchestrator and
execution environment, an origin-hub git model with per-unit worktrees, a
locked-down agent child, and a bootstrapper that keeps the engine up to date.

For the day-to-day mechanics of each work kind, see
[`work-kinds.md`](work-kinds.md); for every config field, see
[`configuration.md`](configuration.md).

## Topology: one container, two roles

Phoebe ships as a **single Docker container** that is simultaneously:

- the **orchestrator**, the polling loop that picks the next unit of work
  (`src/main.ts`), and
- the **execution environment**, where the chosen agent CLI runs, installs
  dependencies, edits files, runs your gates, and pushes.

What the orchestrator supervises is a **(tenant × pipeline) matrix**: one engine
child per cell, each with its own order, cadence and concurrency. A deployment
that never declares `pipelines` is a matrix one column wide, every tenant's
implicit `work` pipeline, which is the fleet Phoebe has always run. The model, and
why a pipeline is a process rather than a queue, is
[`pipelines.md`](pipelines.md).

There is no host-spawns-sandboxes layer. Your host checkout is never touched:
the container owns a **private clone** of the target repo and pushes branches
directly to `origin`. The same image drives any repository because every
repo-specific value lives behind one config file
([`configuration.md`](configuration.md)).

The container is built from consumer-owned templates that `phoebe init`
scaffolds (`templates/container/`): a `Dockerfile` (Node 24 + git + `gh` + the
`phoebe-agent` bootstrapper), a `compose.yml`, and a dev-only `compose.local.yml`
overlay. The image carries the **bootstrapper**, not the engine: `phoebe boot` is
the container's long-lived main process, and it materializes the engine from the
source named by `engine` in `phoebe.config.ts`. Engine source is never vendored
into the consumer repo, and changing engine version is a config edit rather than
an image rebuild.

### Host vs. container

The engine detects whether it is running inside the container by the presence
of the marker file `/.phoebe-container` (`src/execution-gate.ts`). This gate is
load-bearing:

- **On the host**, only selection and `--dry-run` are allowed. `repoDir` is the
  current working directory; nothing is mutated, no agent launches, nothing
  pushes. Running a real unit on the host is **refused** with a clear message.
- **Inside the container**, execution proceeds and all git state lives in the
  private clone on the named volume.

Keeping selection logic host-runnable makes it fast to preview what Phoebe
_would_ do (`phoebe --dry-run --run-once`) without booting the container.

## Named volumes

Two named volumes hold all persistent state, declared in `compose.yml`. Tenant
paths under `phoebe-data` are derived from `repoSlug` rather than configured:

| Volume          | Mount          | Holds                                                                                                                                                                                                                                                                 |
| --------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phoebe-data`   | `/data/repos`  | Every tenant's state, nested as `/data/repos/<owner>/<repo>/{repo,worktrees,state,scratch}`. Each pipeline owns `state/<pipeline>/` under that; scratch and read-only trees are keyed by kind and unit ([`pipelines.md`](pipelines.md#what-a-pipeline-owns-on-disk)). |
| `phoebe-engine` | `/data/engine` | The shared engine checkout, the crash-loop record and Node's compile cache, so a restart re-fetches instead of re-cloning and loads the engine already compiled.                                                                                                      |

`PHOEBE_DATA_DIR` overrides the `/data/repos` base for host and dev runs. See
[`configuration.md`](configuration.md#container-paths-derived-not-configured)
for the full derived layout.

The consumer's deployment directory (config, optional `prompts/`, and in
multi-tenant layouts the whole tenant tree) is mounted **read-only** into
`/etc/phoebe`, so `phoebe boot` re-reads config edits without a rebuild. Solo
and workspace (child checkouts) both use that directory mount; see
[`workspace.md`](workspace.md) for workspace topology and the operator
runbook.

Both mount points are created and chowned to the unprivileged `phoebe` user
**in the image**, because Docker seeds a fresh named volume from the image's
contents at that path, ownership included. A mount point the image does not
declare is created `root:root` and is unwritable to the workload. See the
scaffolded-file invariants in [`upgrading.md`](upgrading.md#scaffolded-file-invariants).

## The origin-hub git model

All local git state lives in the private clone; work units never operate on it
directly. Instead, each unit runs in its own **git worktree** created off the
clone (`src/git-model.ts`):

1. `ensureClone` clones `repoUrl` into `/data/repos/<owner>/<repo>/repo` once; later cycles reuse it.
2. Each cycle `git fetch origin` refreshes the clone.
3. For a unit, `prepareWorktree` removes any stale worktree for the branch,
   adds a fresh one, and takes a lease on it (`git worktree lock`, reason
   `pipeline=<name>#<kind>:<ref> pid=<n>`) so anything else sharing the clone
   leaves it alone — a sibling pipeline, or a sibling unit of the same pipeline when
   `concurrency` is above 1. A tree someone else leases is not removed; the unit
   is skipped for the cycle. The branch cases:
   - **Issues.** A new branch `<branchPrefix>issue-<n>` reset to the resolved
     base ref (`origin/main`, a blocker's branch when stacked, etc.).
   - **Conflicts, checks, and reviews.** A worktree on the PR's existing head
     branch (local first, falling back to `origin/<branch>`).
4. The agent works inside the worktree; the engine counts new commits with
   `git rev-list --count <base>..HEAD`.
5. If there are new commits, `pushBranch` pushes straight to `origin`; the
   worktree is then removed in a `finally`.

Worktree directory names are derived from the branch, lowercased with
non-alphanumerics collapsed to `-`, so they are filesystem-safe and collision-
resistant. A failed unit never kills the engine: `prepareWorktree` clears any
stale worktree on the next attempt, breaking its own leftover lease as it goes.

The two directories keyed by the unit rather than the branch are the plain
`scratch/` workspace and the detached `worktrees/readonly/` tree. Each is `<kind>/<ref>`, with
the kind-owned ref percent-encoded (`src/unit-scope.ts`). A checkout that a kind asks for with
`ctx.agent.withCheckout` is a detached tree beside the second, `<ref>~checkout-<n>`, and its
own scratch folder has the same name beside the first.
Children a unit spawns write through a prefix rather than inheriting the
engine's stdout, so a pipeline running several units at once produces a stream an
operator can attribute line by line.

Step 1 is conditional and serialized. A pipeline clones only when one of its
kinds declares a `worktree` or `readonly` workspace, and the first clone on a
fresh tenant is taken under a `mkdir` lock in `state/` so two pipelines booting
together produce one clone. Nothing else is locked: fetch and worktree
administration share the clone on git's own ref locking.

## The agent child and its locked-down environment

The chosen provider runs as a **direct child process** of the engine, not a
nested container. Providers live in `src/providers/`, and seven are supported:
`claude`, `cursor`, `codex`, `pi`, `opencode`, `antigravity`, and `grok`. One table, `src/contracts/agent-providers.ts`,
lists them with their commands, labels and default key variables. The first four
each wrap their CLI's argv and stream-JSON output schema
(`src/providers/providers.ts`). `opencode`, `antigravity` and `grok` speak the Agent Client
Protocol, JSON-RPC over stdin and stdout, through a driver any ACP agent can use
(`src/providers/acp-driver.ts`). An agent that will not open a session until its
client signs in names the auth method to use, and the driver calls `authenticate`
with it first.
Provider and model are chosen per run from `config.defaultProvider` /
`config.defaultModels`, overridable with `PHOEBE_AGENT` / `PHOEBE_MODEL`.

Every process a unit starts leads its own process group (`src/local-backend.ts`).
When a run times out or pauses, the agent gets SIGTERM and five seconds to save its
session. The whole group gets SIGKILL once the agent exits or the five seconds are
up. When the unit ends, Phoebe kills whatever its install, prompt blocks and agents
left running. A process that starts its own session, for example with `setsid`, has
left the group and keeps running.

There is a second way to run a unit's processes, for tenants with a container of their
own ([ADR 0009](adr/0009-unit-work-runs-behind-an-execution-backend.md)). A runner
(`src/runner/main.ts`) listens in that container. The engine opens one HTTP/2 connection
to it (`src/runner/connect.ts`), over TLS 1.3 with a key both sides share, and starts and
stops processes over it. When either side hears nothing for 30 seconds it drops the
connection, and the runner stops everything that connection started. The runner logs
connections and runs that have too many calls open, never what a unit runs or prints.

The engine runs git in the hub synchronously, so its main thread says nothing while a fetch
runs. A thread of its own therefore holds a second connection to the runner
(`src/runner/keep-alive.ts`), and what the runner hears there counts for the first. When the
engine's process ends, both connections end with it.

The engine picks the place once, when it starts (`createEngine` in `src/main.ts`). A tenant
with a `container` block and a connection to a runner works all its units there, and every
other tenant works them in the engine's container. The steps of a unit are the same code for
both. What differs is the checkout (`src/unit-checkouts.ts`), which is a worktree of the hub or a
clone on the runner, and what a command's environment holds (`src/container-execution.ts`). In
a tenant's container no command gets a GitHub credential, the engine's own git included.
`PATH`, `HOME` and the temporary folder are the container's. A merge or a checkout there cannot
download a private submodule or a private LFS object.

An agent behind a runner cannot reach the credential proxy or the MCP server, because both
listen on loopback in the engine's container. Each agent run gets an **agent relay**
(`src/agent-relay.ts`). The runner opens one loopback port in the tenant's container for
each of those listeners that the run uses, and the engine joins calls to that port to the
listener over the runner's connection. A Cursor run, for one, does not use the credential
proxy, so it gets no port for it. The runner says only at which of its ports a call
arrived, and the engine knows which listener that port stands for. The ports close when
the agent exits. The install and the prompt's shell blocks get none, and a run may have
64 calls open at once.

For a provider that can use the credential proxy, a run behind a relay fails before the
agent starts when the proxy issues no token. That includes a run where the engine holds no
key for the proxy to carry, even if there is a login file. A run in the engine's container
goes ahead instead, with the real key in its env if there is one, and on the login file if
not.

The runner starts as root and gives each open unit a Linux user that no other open unit
has (`src/runner/unit-users.ts`). It starts one process per unit, which becomes that user
before it reads anything from the engine and then starts the unit's commands
(`src/runner/unit-host.ts`). The runner itself only passes the stream on. When a run is
stopped, everything the unit's user runs is killed, apart from the unit's other commands
that are still running and what they started. A process whose parent has exited still
names its command in `PHOEBE_RUN`. When the unit ends, all of it is killed, whatever session it is
in. A user keeps its home for the next unit, package caches included. Providers' folders
and temporary folders are emptied first (`src/runner/unit-home.ts`). When memory runs out,
the kernel kills units' commands first, then the process that carries a unit out, and the
runner last.

That order comes from a mark on each process, its `oom_score_adj`. A command's mark is 1000, its
unit's process has 500, and the runner keeps the container's own (`src/runner/memory-mark.ts`). The
mark is locked: the runner sets it with `CAP_SYS_RESOURCE`, and the kernel then refuses a lower one
from any process without that privilege. No process of a unit has the privilege. A command gets its
mark from the process that starts it, so the unit's process asks the runner to raise its mark to
1000 before each start and to put it back to 500 after. In a container without the privilege the
marks are the same, but a command can lower its own.

The runner also keeps one copy of the repository, in the folder that `PHOEBE_RUNNER_DIR`
names (`src/runner/clone-store.ts`). The engine pushes commits into it from the hub. Units
can read the copy and cannot write to it. Each unit works in a clone of its own, which
borrows its objects from the copy and belongs to the unit's user (`src/unit-clones.ts`). It has
the remote refs of the default branch, of its own branch and of the branch its pull request goes
into. The engine sends it others when a step needs them, such as the blockers a merge starts
with. Nothing is pruned from the copy while there is a clone.

The engine runs git only in the hub, with hooks off (`src/clone-hub.ts`). To bring a unit's
commits back, it fetches one named branch into `refs/phoebe/clones/<clone>`, with no tags and
no submodules, with object checks, and for at most two minutes. The runner's end of that
fetch runs as the clone's user. The engine then pushes to GitHub from the hub. Both transfers
use git's `fd::` remote helper, which lets the hub's git talk over the engine's connection to
the runner.

The engine writes one lease record per clone in `state/clone.leases/`
(`src/clone-lease.ts`). It deletes a clone when its unit ends. It reports a clone with
uncommitted files, or with commits that are not on GitHub, and keeps it. No other unit gets
that clone's user while the clone is there, so no other unit can read it. When a pipeline
starts, it gives up the leases it still held. Each time it connects to the runner, it goes
through the clones that no pipeline holds, by the same rule. A readonly workspace, a merge that
failed, a checkout that a kind asked for and the clone of a lost unit are deleted whatever they
hold.

A kind that commits its own change gets a detached clone from `ctx.agent.withCheckout`. The
clone has a user and a scratch folder of its own. To push, the engine fetches the clone's
`HEAD` into the hub the same way it fetches a unit's branch.

The engine opens the connection itself and keeps it open (`src/runner/keep-connected.ts`).
When the connection is lost or refused, the engine tries again five seconds later, and it
gives each try ten seconds. While there is no connection, the pipeline takes no slot and
starts no unit. Its sweeps, such as the one that clears stale labels, still run on every pass.

The engine also keeps a stream open on which the runner says that it is stopping, as it does
on `SIGTERM`. The engine then starts nothing new there, finishes the units it has, and closes
the connection. The runner exits once every engine has done that. It cannot tell by itself when a
unit is done, because one unit can be opened there several times. An engine that is not connected
yet is refused, and tries again until the new container answers.

The engine also works out why the container cannot be used (`src/container-outage.ts`) and tells
the bootstrapper over IPC, which puts the reason in the deployment report. Each start of the
runner has an id that it sends when the engine connects, so the engine can count restarts. On the
host, `phoebe status` and `phoebe doctor` ask Docker as well (`src/tenant-container-state.ts`).

When a unit's run throws, the engine sends the runner a ping. If no answer comes, the
run was cut off, and its record says `lost`. The engine removes the processing label at once,
and marks the clone's lease so that the clone is deleted when the runner is back. It counts
the losses of each unit in `state/<pipeline>/lost-units.json` (`src/lost-units.ts`). The count
is not in the comments, because the first two losses post none. If GitHub refuses to release the label,
the entry stays open and the next pass tries again.

The runner also answers with the kernel's count of processes killed for lack of memory, and
with the container's memory limit (`src/runner/memory-kills.ts`). The count covers the whole
container, so it does not say which process was killed. The engine reads it before and after each
agent run (`src/container-memory.ts`). An agent was killed for memory when a SIGKILL ended it,
Phoebe had not asked it to stop, and the count went up during the run. The unit is then lost,
as it is when the connection goes. The engine also reads the count before and after the unit. If it
went up, the unit's record has the difference in `memoryKills`. A runner from before version 7 does
not answer, and the engine then reports no memory kills.

When a unit pauses there, the engine fetches its checkpoint into the hub, under the ref the
checkpoint has in the clone, and then deletes the clone. If the fetch fails, the unit fails and
the clone is kept. The session folder leaves the container as one tar archive
(`src/container-session.ts`). An agent wrote what is in it, so the engine saves the archive
next to the paused unit's file and never opens it. On resume the engine makes a clone with the
earlier one's name, because a saved session holds paths into it, and unpacks the archive there.

`phoebe start` builds the image of such a container (`src/tenant-image.ts`). The first
build is the tenant's own Dockerfile or `devcontainer.json`, from a download of its default branch. The second is
`src/runner/image/Dockerfile`, which copies the runner, Node 24 and the provider CLIs to
`/opt/phoebe`. It has no `RUN` step, so it needs nothing from the tenant's image. The CLIs
come from the finished orchestrator image, which it names with `docker-image://`. A Compose
`service:` context would build that image again. Both builds name the builder of the current
Docker context, because a Buildx builder in a container of its own cannot read local
images. A label on the image holds a hash of what it was made from, and `phoebe start`
compares that to decide whether to build. The image also holds a record of the files it was made
from and their git blobs (`src/image-record.ts`), which the runner passes to each engine that
connects. On every pass the engine compares it with the default branch in the hub, and notes in
its `status.json` why the image is out of date. `phoebe status` and `phoebe doctor` read it there. The scripts in `/opt/phoebe/bin` start each CLI by
its full path, and Codex and Pi with Phoebe's Node, which is not on `PATH`. The container
starts `src/runner/image/start.sh`, which reports a system that cannot run that Node. The
runner itself finds a missing git, `bash`, CA certificates or group. It does not exit then,
because Docker would restart it over and over. It listens and tells the engine what is missing,
and runs no units. It gives units the variables the
image sets, but does not use the image's `NODE_OPTIONS` itself.

For a `devcontainer.json`, the first build runs the Dev Containers CLI
(`src/devcontainer-build.ts`). Phoebe reads the file itself (`src/devcontainer-file.ts`) and
writes a copy with only the fields it uses over the downloaded one, so the CLI never sees a
command or a `${localEnv:NAME}`. The CLI puts `containerEnv` in an image only when the file has
Features, so Phoebe leaves it out of that copy and sets it in the second build. The CLI's version
is a constant in the source. `package.json` pins the same one for the tests, which run the real
CLI, and one of them fails when the two differ.

`phoebe start` then starts the containers (`src/tenant-containers.ts`). It writes
`container/compose.tenants.yml` first (`src/tenant-compose.ts`) and passes it to Compose
after `compose.yml`. The tenants' services are behind a Compose profile, so the `up` that
starts the orchestrator does not start them. Phoebe starts each with an `up --no-deps` of its
own. A tenant's memory and CPU limits come from the root config (`src/container-limits.ts`), which
finds a tenant by its directory, because a tenant can change the `repoSlug` in its own config.
A tenant has two networks. The first is internal, in Docker's `isolated` gateway mode,
and holds only the tenant's container and the orchestrator. The second gives the container
the internet. The orchestrator's service does not list the first one, because Compose
would then replace the orchestrator for every new tenant. `phoebe start` attaches it with
`docker network connect` instead. With the Tailscale sidecar, the orchestrator uses the
sidecar's network, so the sidecar is attached.

A container that runs with an old image or old settings is replaced last. `phoebe start` stops it
with a limit of an hour, and all such containers at the same time, so that one with long units
does not hold up the others. The hour is not the container's own stop limit, because Docker would
wait that long for it when the machine shuts down.

Each tenant has a key of its own, which is an HMAC of its slug under the deployment's
`PHOEBE_CONTAINER_SECRET` (`src/tenant-keys.ts`). `phoebe start` works it out for the
container. `phoebe boot` takes the secret out of its own environment, works out the same key
and gives each engine only the one of its tenant. A label on the orchestrator holds a hash of
the secret, and `phoebe start` compares it to see whether the orchestrator has to restart.

An engine takes the runner's address and key out of its environment when it starts
(`src/runner-session.ts`). When it loses the connection it does not exit, because a tenant that
runs alone would take the whole deployment down with it.

Only root can show most of this, so `src/runner/container.test.ts` runs in a container of
its own, in the `runner-container` workflow. With Docker, run it after `vp install` with
`scripts/runner-container/test.sh`. The same workflow builds a tenant's image from a small
repository and runs a command in it. The command for that is
`PHOEBE_DOCKER_TEST=1 vp test src/tenant-image.docker.test.ts`. A third job starts two tenants
with `phoebe start`, works a unit with a scripted agent in one, and checks that they cannot reach
each other. Run it with `PHOEBE_DOCKER_TEST=1 vp test src/tenant-containers.docker.test.ts`.

The child sees a **deliberately narrow env allowlist** (`src/agent-env.ts`):
`PATH`, `HOME`, the git identity vars, `CI=true`, and **only the active
provider's API key**. The other providers' keys are never passed, so a
prompt-injected agent cannot exfiltrate the whole keyring. No GitHub credential
is passed either. The agent reaches GitHub through the unit tools on the
engine's MCP server, and the engine pushes for it. The hub clone's remote URL
holds no token, and the engine authenticates its own `fetch` and `push` per
command with an `http.extraheader` (`src/git-auth.ts`). A tenant whose prompt
overrides still run `gh` can hand `GH_TOKEN` back with `legacyAgentGitHubToken`
([`configuration.md`](configuration.md#agent-github-access-legacyagentgithubtoken)).

Prompts are rendered from templates (`src/prompt.ts`): `{{KEY}}` placeholders
are substituted from config-derived args, per-callsite args, and the
[GitHub variables](configuration.md#prompt-variables-that-read-github) the engine reads
(`src/prompt-github.ts`), and `` !`cmd` `` shell blocks that appear in the _raw_ template are executed in the worktree and
spliced in. Shell blocks arriving via substituted values are treated as data,
never executed. A marker pass runs before substitution to guarantee it, and the
marker is stripped from every value so that none can forge it.

The toolchain spawns get the inverse treatment (`src/shell-env.ts`): they
inherit the parent env whole — registry tokens, proxies, `NODE_OPTIONS` —
minus the engine's own credentials. `installCommand` runs in a worktree that
may sit at a PR branch head, so it never sees `GH_TOKEN`, `GH_APP_*`, or a
provider key; the `` !`cmd` `` expansions keep `GH_TOKEN`, for prompts of a
tenant's own that call `gh`, but drop the rest.

## Engine updates and crash-loop fallback

`phoebe boot` (`bootstrap/boot.ts`) is the container's long-lived main process,
and it stays in charge for the life of the container. There is no shell
bootstrapper and no engine self-update: the process that _chooses_ which engine
commit runs is the one that watches for a better one, so both live in the
bootstrapper.

**Reconcile.** Every `PHOEBE_RECONCILE_INTERVAL_MS` (default 60s) boot samples
two things. The first is the mounted config's fingerprint. The second, for a
`github` source tracking a branch, is where that branch points now
(`git ls-remote`). When either
has moved away from what the running engine was launched from, boot `SIGTERM`s
the engine, which drains (finishes the current work unit, starts no new one,
exits 0), then re-resolves the source and relaunches. Same container, no
interrupted unit. Comparing against the _launch_ rather than the previous sample
means a missed poll still converges and one change never relaunches twice.

**Crash-loop fallback.** Following a branch means eventually following it onto a
commit that will not boot, so every launch passes the crash-loop guard
(`bootstrap/crash-loop.ts`). After `CRASH_LOOP_THRESHOLD` (3) consecutive _fast_
crashes of one engine SHA, meaning a run that exits non-zero inside
`HEALTHY_RUN_MS` (60s), boot quarantines that commit and materializes the last
SHA that ran healthily instead. The ref-watch then stops reading the branch tip as a change
for as long as it still points at the bad commit. Once the branch advances past
it (a fix landed), the quarantine lapses and reconcile resumes normally.

A finished run is judged three ways, not two: **healthy** (it outlived the
window, or exited 0 unprompted), **crash** (a fast non-zero exit of its own
accord), or **inconclusive**, meaning boot cut it short for a reconcile or a
container stop, or a signal killed it. An inconclusive run moves nothing. Treating one as
healthy would let a container stop landing mid-crash-loop promote the bad commit
and disarm the fallback for good. A commit that outlives the window is banked as
last-good **while it is still running**, so an engine up for weeks that is then
killed outright still leaves a fallback target behind.

The record holds the last-good SHA, the quarantined SHA, and the crash count. It
is JSON at `/data/engine/engine-crash-loop.json` on the `phoebe-engine` volume,
deployment-global rather than per-tenant, so it survives the container restart
a crash-looping engine causes. The guard is inert unless the engine ref is a
**moving branch** (a local mount has no commit to pin; a pinned SHA or tag means
the operator chose that exact commit, and quietly serving a different one would
be worse than crash-looping visibly) and inert with nothing known-good yet. A
first boot straight onto a broken ref exits and lets the container's restart
policy make the failure visible. See
[`configuration.md`](configuration.md#crash-loop-fallback).

### Asking the engine which pipelines a tenant has

A tenant declares its [pipelines](configuration.md#pipelines) in its own config,
and the supervisor will run one engine child per pipeline. It learns those pipelines by
asking the materialized checkout — `<engine entry> pipelines --config <tenant
config>` prints one JSON object per tenant, a pipeline at a time: name, the hot
`disabled` and `priority` knobs, `concurrency`, whether the pipeline's kinds want the
tenant's git clone, and an opaque per-pipeline fingerprint. Reading the `pipelines`
block in the bootstrapper instead would pin what a supervisor understands to the
installed launcher version, so every new pipeline knob would need an npm release
before any deployment could use it — the thing the engine-source design exists to
avoid.

The fingerprint is the pipeline's own cold config, hashed, with `disabled` and
`priority` stripped at every nesting level. Those two are hot: the supervisor
acts on a change to either without relaunching the pipeline, so a digest that moved
with them would relaunch it anyway. This is the one place in the system where a
fingerprint knows what a field means.

Two separate questions, because confusing them would spawn a `work` pipeline against a
config already known to be bad. **Capability** belongs to the engine: boot probes
the checkout once per materialization (`pipelines --probe`), and a checkout
without the subcommand means every tenant runs one implicit `work` pipeline and no
enumeration ever runs — byte for byte what a deployment did before pipelines
existed. **Validity** belongs to the tenant: an enumeration that fails is that
tenant's fault, never the fleet's. A custom kind module loads during enumeration,
so a factory kind that checks its own prompt files and throws fails here, which
is the right severity and the right moment.

Enumeration spawns a Node process, so it runs only when the tenant config's stat
fingerprint moves — the same cheap trigger the engine-source confirm uses. Steady
state stays stat-only. An engine upgrade re-enumerates every tenant rather than
reusing the pre-upgrade pipeline set: the enumerator itself just changed version, so
the same config may legitimately report different pipelines.

### Supervising pipelines

The unit the supervisor runs is a **pipeline**: one `(tenant × pipeline)` cell, keyed
`<tenant config dir>#<pipeline>`. That id is the child-map key and the concurrency
broker's owner id, so a pipeline reclaims its own slots when it dies. The GitHub
token is the tenant's, and all of its pipelines lease the same one. A tenant declaring `work` and `intake` gets two
children, each spawned with its own `--pipeline`. A solo deployment is a
one-tenant fleet on the same loop, and a checkout that cannot enumerate gives
every tenant one implicit `work` pipeline — the one-child-per-tenant fleet, unchanged,
and spawned without a `--pipeline` flag that engine would die on.

A tenant's stat fingerprint moving is the trigger to re-enumerate; the pipeline diff
decides what happens next. A pipeline that appeared spawns, one that vanished drains,
and one whose own fingerprint moved relaunches by itself — so editing
`intake.pollIntervalMs` touches nothing but the intake child. A tenant
fingerprint that moves with no pipeline of its own to show for it is by elimination
tenant-wide, a `gitIdentity` or a `repoSlug` or an edited `.env`, and every pipeline
of that tenant relaunches, because every one of them runs with it.

An enumeration that fails holds the tenant: nothing drains, the reason is warned
once per poll, and the next poll tries again. The held tenant's watermark stays
put, so the edit that could not be read is still pending when enumeration
recovers. At first boot a held tenant contributes no pipelines at all rather than a
`work` pipeline against a config already known to be bad.

An engine upgrade drains the fleet, materializes once, and re-enumerates every
tenant before anything respawns. The pre-upgrade pipeline list is never reused:
capability belongs to the engine commit, so the same config may legitimately
report different pipelines either side of the flip.

**The universality rule.** A pipeline's death alone is never fatal. The container
comes down only when every supervised pipeline is crash-looping at once, and a fast
crash counts toward the crash-loop guard only when every pipeline that ran that commit
has fast-crashed on it. So one broken tenant cannot quarantine a commit the rest
of the fleet is running happily, and one broken pipeline cannot take its siblings with
it. A pipeline is marked crash-looping when it dies of its own accord inside
`HEALTHY_RUN_MS`, and the mark survives a respawn — it clears once the pipeline has
been up past that window — so two pipelines crash-looping out of phase still add up to
a verdict. Solo has one pipeline, so the rule reduces to what it always did: that pipeline
is the engine, its death is the container's, and the threshold is unchanged.
Every other unexpected exit respawns after the backoff, whatever the code; only
an exit the supervisor asked for does not.

**Slots across the matrix.** One broker serves every pipeline in either arm, and it
sizes itself off the matrix it is supervising: the effective cap is the largest
`concurrency` any live pipeline declares, or `PHOEBE_MAX_CONCURRENT_AGENTS` when the
operator sets it. The number is recomputed on a reconcile that reshapes pipelines and
never on a hot edit, because a slot already granted cannot be recalled. A pipeline
declaring more than the cap queues for it rather than being rewritten. Pipelines take
turns per tenant, `priority` orders one tenant's pipelines among themselves, and a pipeline
holding no slot with work waiting may hold one over the cap — bounded by
`PHOEBE_SLOT_FLOOR_BUDGET` — so a 45-minute unit elsewhere cannot stall an intake
pipeline for 45 minutes. A release gives back an over-cap slot before a regular one,
and nothing is handed on while the cap is breached, so the breach never rolls
forward. The knobs and the boot line are in
[`configuration.md`](configuration.md#concurrency-the-pipelines-knob-and-the-fleets-cap).

### Reclaiming what a pipeline leaves behind

Deleting a pipeline, renaming one, or retiring a work kind leaves disk with no
owner: `state/<pipeline>/` and its snapshot, `scratch/<kind>` and
`readonly/<kind>` trees, and worktrees locked by a lease whose pipeline no
longer exists. The **stale-state sweep** reclaims them — `phoebe sweep-state`,
a one-shot engine command the supervisor invokes per tenant at two moments and
never on a timer: at facility boot before any pipeline spawns, and after a pipeline-set
change once the pipelines it took down have drained. Both are moments when the disk
in question is provably nobody's.

It is a stateless diff of disk against the pipeline enumeration, with no cursor and
no memory of the last sweep. State is orphaned only when its pipeline name — or,
for kind-keyed state, its kind — is absent from the enumeration. So a
`disabled` pipeline is still enumerated and its state is _stopped_, not orphaned; a
rename is a delete plus a create; a kind that moved to another pipeline keeps its
scratch; and an enumeration that fails means _unknown_, which skips the sweep
entirely rather than reading it as "everything is orphaned".

Deletion is tiered. Leases, orphaned state directories, and unowned scratch and
read-only trees go without asking, as do _clean_ worktrees. A worktree that is
dirty, or that holds commits `origin` has not seen, is never auto-deleted: it is
reported with its exact path and a one-line reclaim hint, and `phoebe doctor`'s
warn-only `stale-state` check keeps reporting it between sweeps. Worktrees are
classified by the lease rather than by name, because they are branch-keyed:
locked by a live pipeline is untouchable, and orphan-locked or unlocked is a
candidate — which makes the sweep the second thing allowed to break a lease,
after a pipeline breaking its own at boot.

The sweep is never load-bearing. A per-item failure continues to the next item,
and a whole sweep that fails is one log line: the supervisor spawns exactly as
if it had never run.

## One cycle, end to end

This is **one pipeline's** cycle: one pipeline of the matrix, over the kinds that pipeline
owns. Every step below is one walk over the **work-kind registry** — the built-in
definitions plus any custom kinds the tenant declared, indistinguishable to the
engine after boot. Each kind's own `fetch`, `select`, and `run` do the work; the
engine supplies the walk, the workspace, and the agent machinery.

```
each kind in workOrder: registry kind.fetch(ctx) ──► gathered slot
      │
      ▼
selectFirstWorkUnit ──► first kind whose select(gathered, ctx) yields a unit
      │
      ├─ nothing  ──► --run-once: exit · daemon: sleep pollInterval, repeat
      │
      ▼
execution gate (host = refuse · --dry-run = print · container = execute)
      │
      ▼
kind.run(unit, ctx) — e.g. prepare worktree ─► install ─► agent ─► push ─► PR
      │
      ▼
--run-once: exit · daemon: repeat
```

A pipeline whose `concurrency` is above 1 runs the same walk as a **rolling top-up**:
each pass fills the free slots depth-first and then waits on whichever comes
first, a unit settling or the poll interval or a drain, so the loop never awaits
one particular unit ([`pipelines.md` → Units in
flight](pipelines.md#units-in-flight)).

The engine repeats this forever, idling the pipeline's `pollIntervalMs`
(`PHOEBE_POLL_INTERVAL_MS`, default 300000, for a pipeline that declares none)
between empty cycles. `--run-once` works at most one unit of
the first one-shot-eligible kind and exits. The built-in janitor kinds
(`conflicts`, `checks`, `reviews`) are persistent-mode only; eligibility is a
field on each kind's definition.

## Provenance: the port and its hardening commits

The engine in `src/` was ported into this repo from
`JesusFilm/youtube-studio` (`apps/phoebe`) under issue #1 / PR #9. Issue #1's
acceptance criterion, echoed in the PR #9 description, was that "`src/` [be]
ported verbatim (behaviour-preserving)".

That "verbatim" framing is not literally true, and this note records why so the
history reads honestly. Two commits landed on the port branch during review as
responses to CodeRabbit findings. Both are legitimate fixes, and both are genuine
behaviour changes on top of the verbatim copy:

- **`3b7951b`**, _fix: harden daemon against hangs, leaks, and bad input (PR #9
  review)_. Child-process timeouts, prompt-template resolution, and other
  hang/leak fixes rewriting ~470 lines of `src/main.ts`.
- **`86f2fce`**, _fix: bound resource resolution and watermark only observed
  review activity (PR #9 review)_. Bounds `resolvePackageFile`'s ancestor walk
  at the `node_modules` package boundary, and watermarks the pre-run thread
  snapshot so review feedback posted concurrently with a run is not silently
  marked handled.

PR #9 was squash-merged as `7a97fb2`, so these two commits are not individually
reachable from `main`; they survive only on the merged `phoebe/issue-1` branch.
The takeaway for anyone reading the port's history: the engine was ported
faithfully, but `src/main.ts` in particular was hardened at review and is not a
byte-for-byte copy of the youtube-studio original.
