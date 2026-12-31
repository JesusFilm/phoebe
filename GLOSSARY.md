# Phoebe

The public engine for Phoebe, a software factory for GitHub repositories: it picks up
labelled work, builds it in a container with nobody watching, and pushes the result as
a pull request.

This file is the glossary. For how the pieces fit together see
[`docs/architecture.md`](docs/architecture.md); for the mechanics of each kind of work see
[`docs/work-kinds.md`](docs/work-kinds.md); for running more than one stream of work in a
tenant see [`docs/pipelines.md`](docs/pipelines.md); for the console and the companion see
[`docs/console.md`](docs/console.md), and for reaching a deployment from another machine
see [`docs/remote.md`](docs/remote.md).

## Language

### Product

**Software factory**:
What Phoebe is: a system that turns well-specified tickets into pull requests with nobody
at the keyboard, and keeps those pull requests healthy until they merge.
_Avoid_: AFK coding agent, AFK agent, bot, autopilot, coding assistant

**Unattended**:
How Phoebe works: nobody is watching when a unit starts and nobody answers it midway, so
the agent alone decides every question a ticket leaves open.
_Avoid_: AFK, away from keyboard, headless

### Deployment

**Deployment**:
One consumer-owned directory holding a config file, optional prompt overrides, and the
container files Phoebe runs from. Mounted read-only into the container.
_Avoid_: installation, instance

**Tenant**:
One repository Phoebe works, with its own config, credentials and state. A deployment has
one tenant or many.
_Avoid_: project, target, client

**Asset directory**:
The directory a tenant's `.env` and prompts are read from, and the working directory of
its engine. The tenant's own directory unless its config names another with `configDir`.
_Avoid_: config dir, runtime dir

**Pointer**:
A `phoebe.config.ts` at a tenant's root that declares `configDir` and no `repoSlug`, so
the config in that asset directory governs the tenant. It is how a repository deployed
both as a workspace tenant and on its own keeps one config.
_Avoid_: stub, redirect, shim

**Governing config**:
The `phoebe.config.ts` a tenant runs on: the one at its root, or the one a pointer names.
_Avoid_: real config, effective config (that is the annotated report `phoebe config` prints)

**Fleet**:
The pipelines a single deployment supervises — the whole (tenant × pipeline) matrix, not the
tenants alone.
_Avoid_: pool, cluster

**Pipeline**:
One named body of work a tenant runs, in its own engine process, with its own order, kind
tuning, cadence and concurrency. Every tenant has at least one; `work` is the reserved
default. A work kind belongs to exactly one pipeline.
_Avoid_: row, lane, cell, stream, queue, channel, worker (and never for the planning
pipeline a person runs before Phoebe — that sense is spelled out in full)

**Engine**:
The long-running process behind one pipeline: it selects work units up to that pipeline's
concurrency and works them. Shipped as `src/`, checked out fresh at the git ref the
deployment names, and shared by every pipeline of the deployment.
_Avoid_: daemon, worker, runner (that is the process in a tenant's own container)

**Bootstrapper**:
The container's main process. It materializes the engine at the named ref, parents it,
hands it credentials and slots, and relaunches it when the config or the ref moves.
_Avoid_: supervisor, launcher, wrapper

**Deployment report**:
The whole object one deployment hands a console: identity, what the bootstrapper is doing,
the fleet matrix with each pipeline's state derived, and the last doctor run with its age.
One fixed-size file, `state/deployment.json`, rewritten when something moves: read locally,
and served as-is over the deployment API. A consumer renders it and derives nothing of its own.
_Avoid_: snapshot (that is `status.json`), state (that is the directory), status (that is
the CLI verb), manifest

**Pass**:
One turn of an engine's loop: poll, select, admit what it can, then wait. A supervised
engine reports each completed pass to its bootstrapper, which is the only evidence that a
loop with nothing to do is still turning.
_Avoid_: tick, cycle (that is the whole life of a work unit), iteration

**Wake**:
A message from the bootstrapper that ends a pipeline's wait between passes, so its next
pass starts now instead of when the poll interval runs out. It carries no work; the woken
pass reads GitHub for what to do, and the poll stays as the fallback.
_Avoid_: trigger, kick, nudge (that is the reconcile's own early poll), ping

**Webhook relay**:
A service outside the deployment that takes GitHub's webhook deliveries and streams them to
the bootstrapper, which dials out to it, so the container listens on nothing. The
bootstrapper verifies each delivery's signature itself and turns it into wakes.
_Avoid_: webhook server, tunnel, Funnel

**Doctor run**:
One pass of the health checks over a deployment, spawned by the bootstrapper at boot,
after a reconcile, on request or on the six-hour schedule. Its report is a section of the
deployment report; a manual `phoebe doctor` prints one and stores nothing.
_Avoid_: health check (that is one check inside a run), scan, audit

**Settings catalogue**:
The single registry of every setting Phoebe reads from the environment: config path, env
name, reader, permanent aliases. Both the readers and the configuration reference are
generated from it, so neither can drift from the other.
_Avoid_: overlay table, toggle list

**Precedence rule**:
Env beats file at a path; a more specific path beats what it would inherit. The only rule
settings resolve by — the per-kind ladders are that sentence read at one kind depth.
_Avoid_: overlay, toggle, override order

**Effective config**:
Every setting that changes a deployment's behaviour, each with its value and the source
that supplied it — the annotated object `phoebe config` prints and the deployment report
embeds. `resolveConfig` is the narrower engine-facing step beneath it: defaults filled,
bootstrapper fields dropped, nothing annotated.
_Avoid_: resolved config, explained config

**Source** (of a setting):
Where a setting's winning value came from: `default`, `file`, `alias` (a permanent older
name), `overlay` (a `PHOEBE_*` variable), `derived`, or `inherited` from a shallower
path. One of exactly six; values that lost ride along as **shadowed**.
_Avoid_: origin, provenance, toggle

**Config edit**:
One field patch to a config file — `{ path, value }` against a fingerprint — applied in
place by the splice substrate, at a shell or over the deployment API. Never a whole file, and
never more than one leaf.
_Avoid_: change, update, patch (that is the wire shape, not the act)

**Edit receipt**:
The deployment's answer to a config edit: `written`, or `refused` with the reason and the
exact manual edit. It ends there — what the reconcile it set going did is the deployment
report's news.
_Avoid_: ack, response

**Edit ledger**:
The on-volume record of the edits this deployment applied and who asked for them,
`state/config-edits.json`. It answers a redelivered edit with its original receipt, and
rolls off whole once the file moves by a hand other than the writer's.
_Avoid_: audit log, history
**Secret store**:
The bootstrapper-owned, per-tenant file of console-set secret values on the data volume,
`state/secrets.json` at mode `0600`. The tier above the tenant's `.env`, and the only
channel a deployment has for a secret nobody can reach a file to edit.
_Avoid_: vault, keyring, secrets file (ambiguous with `.env`)

**Tenant-scope / deployment-scope secret**:
Whether a secret belongs to one tenant's engine child or to the deployment as a whole.
The line the secret store never crosses: the App key and the engine-clone token stay
deployment scope, in the env-file, reached by editing it.
_Avoid_: local/global, child/root

**Clear** (a secret):
Removing a key from the secret store so the `.env` or ambient value governs again. Not a
tombstone and not a revocation — revoking a secret is rotating it.
_Avoid_: unset, delete, revoke

**Arm**:
One of a mutually exclusive pair of shapes a deployment takes, resolved or declared. The
deployment arms are **solo** (one tenant) and **workspace** (a fleet); the credential arms
are **PAT** (an operator-supplied token) and **App** (a minted GitHub App installation
token); the transport arms are **sidecar** (Tailscale in a container beside the deployment)
and **host** (the machine's own Tailscale serving a loopback port).
_Avoid_: mode, variant, flavour

**Remote deployment**:
A deployment reached over the deployment API through Tailscale, with a `remote` block on its
root config, rather than over `compose exec` on this machine. The same deployment can be
both, and the companion draws each route.
_Avoid_: relayed deployment, remote install

### Preparing work

**Front-loading**:
Creating the issues, maps, and grilling sessions that become `ready-for-agent` or
research issues. The work a person does before Phoebe can start, because a factory
running unattended has nobody to ask.
_Avoid_: grooming, refinement, backlog prep

**Plan**:
The tickets and their blocking order that the `plan` kind proposes for one spec issue, and
creates once a person approves.
_Avoid_: DAG, breakdown, roadmap

### Work

**Work unit**:
One thing a work kind works start to finish — an issue, a pull request, or whatever a
custom kind's `ref` names. A pipeline holds up to its `concurrency` of them at once.
_Avoid_: task, job, item, unit of work

**Work kind**:
A category of work unit defined by one registered definition — fetch, select, run, and
prompt. Five ship built-in (`issues`, `research`, `conflicts`, `checks`, `reviews`); a
tenant may register custom kinds in its config, and may opt into catalog kinds.
_Avoid_: work type, category

**Work kind definition**:
The contract object a kind is: name, prompt, eligibility, reporting, and the
fetch/select/run triple (`WorkKindDefinition` in `src/work-kinds/`).
_Avoid_: kind spec, kind config

**Custom kind**:
A tenant-registered work kind, indistinguishable from a built-in after boot.
_Avoid_: plugin kind, user-defined kind

**Catalog kind**:
An engine-shipped work kind that registers only when a tenant declares it, loaded
like a custom kind from the engine's own catalog (`phoebe-agent/kinds/<name>`).
Neither always-on like a built-in nor tenant-authored like a custom kind.
_Avoid_: optional built-in, shipped kind, plugin

**Work order**:
The configured priority of one pipeline's work kinds (`pipelines.<name>.order`). Priority
only: a kind it omits still runs, after the named ones.
_Avoid_: queue, priority list

**Cycle**:
One pass of a pipeline's loop: gather its kinds' work data, admit units up to the free
slots, work them or idle.
_Avoid_: iteration, tick, poll (the interval between empty cycles is the poll interval —
the cycle is the pass itself)

**Admission**:
The engine's check on a pick before it becomes a running unit: not already in flight, not
quarantined, and not sharing a GitHub object with a unit already running.
_Avoid_: acceptance, intake (that word is an example pipeline's name), dispatch

**In-flight set**:
One kind's refs running right now, offered to `select` as `ctx.inFlight` so one gather can
fill several slots.
_Avoid_: active set, running set

**Work source**:
What gathers one cycle's work data. It owns the cycle-scoped issue-body cache and the
batched PR reads, and returns a cycle record. Selection is not its concern.
_Avoid_: fetcher, gatherer, data source

**Cycle record**:
What the work source returns: the units each kind offered, the order they were gathered in,
and one unified issue-body map. Nothing in it needs merging after the fact.
_Avoid_: cycle data, fetch result

**Quarantined unit**:
A work unit the engine skips because working it kept timing out, ending with no PR, or
failing after its agent ran — labelled, or, for a unit with no GitHub target, remembered
by the pipeline process. The label lapses once the unit's
content advances; the memory lapses when the unit's revision changes or the process ends.
_Avoid_: blocked, stuck, skipped

**Step-up**:
The provider, model and effort a work kind uses for a run that follows an unproductive,
failed or timed-out run of the same unit.
_Avoid_: escalation (that is the quarantine comment), ladder and rung (those describe
setting precedence), fallback

**Blocked ticket**:
An issue or research ticket whose run said a person has to act first, by writing the
blocked marker in its comment. It wears `phoebe:blocked` in place of its claim, and
selection skips it until a person removes the label.
_Avoid_: quarantined (that is a unit that kept timing out), waiting on a blocker (that is
`Blocked by #N`), parked

**Paused unit**:
A work unit suspended mid-run on a question for a person, asked by its agent through
`ask_human` or by a tool of its kind, holding a checkpoint of its work and a saved provider
session but no slot and no claim. Its issue or PR wears `phoebe:paused` and carries the question as a comment. It resumes that
session once an owner, member or collaborator replies, or someone answers it with
`phoebe answer` or the deployment API, whichever comes first. When a tool of its kind asked,
the kind may act on the answer and settle the unit with no resume. It is dropped when its issue
or PR is closed, the label is removed or it is cancelled, and becomes a blocked ticket when it
asks too often or waits too long, or when its kind keeps failing to act on the answer.
_Avoid_: blocked (that is a ticket a person must unblock by hand), waiting, suspended, parked

**Notice**:
The HTTP `POST` a tenant's engine sends to the tenant's notice URL when a unit pauses on a
question, is blocked or is quarantined. One-way: it carries the question or the reason, and
the answer comes back through a channel that already exists.
_Avoid_: notification (that is the companion's device notification), alert (the companion
raises those), webhook (the webhook relay brings GitHub's deliveries in), wake

**Quarantined commit**:
An engine commit the bootstrapper refuses to launch after it crash-looped, in favour of the
last commit that ran healthily. Unrelated to a quarantined unit — do not shorten either to
"quarantine" alone.
_Avoid_: bad commit, blacklisted commit

**Handover**:
A unit a person now owns, recorded by its kind in the external system so selection skips
it. The engine stores none of them; a handover reaches it as a skip reason from `select`.
_Avoid_: escalation (that is the quarantine comment), parked

**Risk grade**:
How much review attention a tenant's rules say a pull request needs: low, medium or high.
The engine computes it from what the pull request touches, and the agent that wrote the
change has no say.
_Avoid_: risk score, tier, severity (that is an advisory's), priority (that is an issue's)

**Review tour**:
The ordered list of places in a pull request that its author says to read first, each with
a note on what was decided there.
_Avoid_: walkthrough, summary (that is the body's), guide

**Landed member**:
A feature member whose own pull request has merged into the feature branch and now waits
on the integration PR. Labelled so selection skips it. The label is never removed: on a
closed member it is history, on an open one after the feature ends it marks a stray member.
_Avoid_: done, merged member, integrated (that is what has not happened yet)

**Stray member**:
A feature member still open and still wearing a label Phoebe reads after its feature has
ended. Phoebe neither works nor repairs it; a person closes it or strips the label to
re-route it. Reported by `phoebe doctor`.
_Avoid_: stranded (that is a claim with no pull request), orphaned, abandoned, leftover

**Flake**:
A test file whose tests fail in CI for a reason other than the change under test, shown by
a pass on a re-run of the same commit, or by failures across branches that share no broken
commit.
_Avoid_: flaky failure, intermittent, baseline failure (that one fails every time)

### Dependencies

**Candidate**:
One proposed bump of one dependency occurrence: manager, package, current and target
version, update type, publish date, dependency type, owning workspace package and
advisories. Every source emits the same record, so policy, grouping and filing never know
which source produced it.
_Avoid_: update, upgrade, finding, PR (that is what working a bundle produces)

**Source** (of candidates):
One way a dependency detector finds candidates: `native`, `agent` or `renovate`. The
detector unions their output. One failing source costs a log line; the scan fails, and files nothing, only when every configured source fails.
_Avoid_: detector (that is the kind), datasource (that is Renovate's word), provider

**Bundle**:
The candidates one dependency issue proposes together, named by a bundle key that stays put
while their versions move. Spans two managers only when one package goes to one target
under both, such as a pin repeated in a Dockerfile.
_Avoid_: group (that is a grouping override's name), batch, PR

**Fingerprint**:
A hash of a bundle's package-version pairs and advisory ids, carried beside the bundle key
in the issue's marker. A moved fingerprint refreshes the issue and lifts a person's veto.
_Avoid_: hash, version key, checksum

**Lockfile fix**:
A security fix that moves only the lockfile, because the range of the dependency that
pulls the package in already allows the fixed version.
_Avoid_: cheap fix, in-range fix, lockfile maintenance (that is Renovate's word)

**Manifest fix**:
A security fix that has to change a manifest: a bump of the dependency that pulls the
package in, or a package manager override.
_Avoid_: expensive fix, forced fix, override (that is one of its two forms)

**Verdict**:
The implementer's finding on a security ticket that needs a manifest fix: affected, not
affected, or can't tell.
_Avoid_: triage (that is the `sentry` kind's), assessment, reachability analysis

**Dismissal**:
The detector closing a security ticket on a not-affected verdict. It stands until a new
advisory lands on the package or a person reopens the issue.
_Avoid_: veto (that is a person closing the issue), suppression, ignore

**Retirement**:
The detector closing an open routed security ticket whose bundle it no longer plans,
with the body rewritten to list no rows so the close vetoes none of them.
_Avoid_: dismissal (that follows a verdict), veto, cleanup

### Skills

**Vendored skill**:
An agent skill copied from an upstream repository into `.agents/skills/` and pinned in
`skills-lock.json` to a ref, a commit and a content hash. Nobody edits it in place; it
changes only by moving its pin, which the `skill-updates` kind proposes in a PR.
_Avoid_: installed skill, local skill (that is one authored here), plugin

**Skill source**:
The upstream repository a vendored skill comes from, as a lock entry's `source` names it
(`mattpocock/skills`). Its skills move together, one PR per source, because they link to
one another.
_Avoid_: pack, registry, Source (that is a dependency detector's input or a setting's origin)

**Guidance**:
The `AGENTS.md` files and skills an agent reads from the repository it works in, vendored
skills included.
_Avoid_: conventions (that is an observer category, and narrower), instructions, rules

### Docs

**Doc drift**:
A statement in a covered doc that merged code has made false.
_Avoid_: stale docs (**Stale** is on-disk state no pipeline owns), outdated docs

### Running

**Origin hub**:
The engine's private clone of the target repository, kept apart from the host checkout, which
is never touched. Each work unit runs in its own worktree off it on the local execution
backend, and in a unit clone in a tenant's own container.
_Avoid_: mirror, cache, local repo

**Execution gate**:
The rule that only selection and dry runs happen on the host — a real work unit runs solely
inside the container.
_Avoid_: guard, host check

**Unit work**:
Every process that runs the tenant's tools, or that runs in a directory a work unit can
write.
_Avoid_: job, task, sandboxed work

**Execution backend**:
The place a tenant's unit work runs. The local one is the engine's own container.
_Avoid_: sandbox, executor, environment

**Runner**:
The Phoebe process in a tenant's own container that carries out unit work for the engine.
_Avoid_: agent, worker, daemon

**Container outage**:
Why a tenant's own container cannot be used, as one of five reasons with its fix: not
answering, keeps restarting, key does not match, runner is too old, or image is missing
something.
_Avoid_: container error, downtime, crash

**Tenant image**:
The image a tenant's own container runs: the tenant's Dockerfile or `devcontainer.json`, built
from its default branch, with the runner and the provider CLIs added.
_Avoid_: runtime image (that is the orchestrator's), base image, dev image

**Agent relay**:
The loopback ports one agent run gets in a tenant's own container to call the credential
proxy and the MCP server, which the engine joins to them over its connection to the runner.
_Avoid_: tunnel, forwarder, webhook relay (that brings GitHub's deliveries in)

**Unit user**:
The Linux user that a work unit's processes run as in a tenant's own container. No two open
units have the same one.
_Avoid_: agent user, slot user, sandbox user

**Repository copy**:
The one copy of the target repository that a runner keeps, updated from the origin hub. Unit
clones borrow from it and no unit can write to it.
_Avoid_: hub (that is the engine's), mirror, cache

**Unit clone**:
A work unit's own clone of the target repository in a tenant's own container. It borrows from
the repository copy and belongs to the unit user.
_Avoid_: worktree (that is the local execution backend's), checkout, workspace

**Provider**:
A coding agent Phoebe can run a unit on, named in config and driven through its CLI or over
the Agent Client Protocol.
_Avoid_: harness (that is a provider's CLI as installed in an image), vendor (that is whose
model a run uses), agent (an agent run is one invocation of a provider)

**Agent run**:
One spawn of a provider CLI inside a work unit. A unit has zero or more: a clean merge
spawns none, and a kind may spawn several.
_Avoid_: invocation, session, turn (a provider's model round trip), agent call

**Pre-review**:
A reading of a work unit's commits by a second agent run that shares nothing with the run
that wrote them, done before the pull request opens.
_Avoid_: self-review, review (that is a person's, or the `reviews` kind's), judge (that is
the bench's)

**Objection**:
One defect a pre-review reports against a unit's commits, which the implementer fixes or
rejects with a reason.
_Avoid_: finding (that is the observer's), comment, thread

**Unit tool**:
One MCP tool the engine serves to a single agent run, bound to that run's work unit: its
repository, its issue or PR, and the engine's credentials, none of which the agent
chooses.
_Avoid_: MCP tool (the agent's other tools are MCP tools too), engine tool, GitHub tool

**Drain**:
Finishing every work unit in flight, admitting no new one, and exiting cleanly. How a
pipeline answers a shutdown or a relaunch.
_Avoid_: graceful shutdown, quiesce

**Reconcile**:
The bootstrapper's periodic check for a moved config or a moved engine ref, and the
drain-and-relaunch that follows one.
_Avoid_: refresh, sync, poll

**Credential lease**:
A GitHub token the bootstrapper hands a process it spawned for a bounded period, re-read or
re-minted rather than baked into the process. An engine child holds one per tenant; a
doctor run is handed the ones the fleet is already using.
_Avoid_: credential handoff, token grant

**Engine log tag**:
The bracket every engine line opens with, payload `<slug>:<pipeline>` — the implicit `work`
pipeline included. Match it as a prefix; a unit's own lines add a second bracket.
_Avoid_: log prefix, label

**Slot**:
Permission to execute one work unit, granted by the bootstrapper. A pipeline holds one per
unit it has in flight.
_Avoid_: lock, permit, ticket

**Effective cap**:
How many slots the container hands out at once: the largest `concurrency` any live
pipeline declares, or the operator's env override.
_Avoid_: limit, max agents

**Starved pipeline**:
A pipeline holding no slot while it has work waiting for one.
_Avoid_: blocked, queued, starved row

**Slot floor**:
The bounded allowance that lets a starved pipeline hold a slot over the effective cap.
_Avoid_: reserve, guarantee, boost

**Worktree lease**:
A `git worktree lock` whose reason names the unit holding the tree (`pipeline=<name>#<kind>:<ref>`).
Broken only by its own pipeline at that pipeline's next boot, or by the stale-state sweep.
_Avoid_: worktree lock (that is the git verb), reservation

**Clone lease**:
The engine's record of one unit clone, which names the unit that holds it. A clone that holds
work GitHub does not have keeps its record after its unit has let go.
_Avoid_: worktree lease (that is the local execution backend's), clone lock

**Declared key**:
An environment-variable name a work kind names in `requiredEnv`, and optionally in
`agentEnv`. It is boot-checked for that kind's pipeline and scrubbed from every sibling pipeline.
_Avoid_: kind secret, scoped credential

**Wedged**:
A pipeline whose oldest in-flight unit has outlived its own run budget plus one poll
interval, or which has completed no loop pass in three poll intervals while not waiting for
a slot. A question the reader derives — `phoebe list` from the snapshot alone, the
deployment report from that plus the pass clock the bootstrapper holds — never a state the
engine records.
_Avoid_: hung, stuck, frozen

**Stale**:
On-disk state whose pipeline or work kind the current pipeline enumeration does not produce.
Reported by `phoebe list` and `phoebe doctor`, reclaimed by the stale-state sweep.
_Avoid_: orphaned (fine in prose, but the reported state is `stale`), leftover, abandoned

**Engine source**:
Where an engine checkout comes from — a GitHub ref, or a local directory in development.
_Avoid_: engine version, engine origin

**Crash report**:
One of Phoebe's own install or upgrade faults, sent to a Sentry project under the
`reporting` block: a boot that cannot materialize the engine, a fast-exiting engine child, a
crash-loop quarantine, an operator command throwing. Never a tenant's failure and never
anything from the work loop.
_Avoid_: telemetry, error tracking (that is what the `sentry` kind reads), analytics

**Abandoned unit**:
A work unit a pipeline process started and never settled, because the process ended
mid-unit. The next process for that pipeline finds it at boot.
_Avoid_: stranded (that is a claim with no pull request), orphaned, crashed

**Lost unit**:
A work unit cut off because the connection to its runner was lost, or because its agent was
killed there when memory ran out. It starts again from scratch.
_Avoid_: abandoned (that is the engine's own process ending), failed, crashed

**Unproductive unit**:
An issue-keyed work unit whose run returned normally and whose claim Phoebe re-armed
because it produced no pull request.
_Avoid_: completed, no-op, empty run

### History

**Unit record**:
The history row for one work unit that settled or was abandoned: what ran, on which
provider and model, how it ended, and the usage and cost its agent runs reported.
_Avoid_: run record ("run" already names the run budget, a kind's `run`, a doctor run and a
verb run), log entry, trace, event (that is the rail)

**Unit history**:
One pipeline's bounded collection of unit records, oldest dropped first. Structured records,
never logs: the container keeps no logs.
_Avoid_: run log, log, audit trail

**Spend limit**:
A limit on what a tenant or one pipeline spends over the last 24 hours or 7 days, counted
as API dollars or as input plus output tokens. A **warning limit** is reported when
reached. A **ceiling** holds admission on the pipelines it covers until the window falls
back under it or a config edit raises it; units already running finish.
_Avoid_: budget (that is the run budget), quota, cap (that is the slot cap)

### Observing

**Observer**:
The catalog kind that looks back over a tenant's unit history and what became of Phoebe's
pull requests, and proposes fixes for what keeps going wrong. Every change it wants lands
as a pull request or an issue a person reviews.
_Avoid_: judge, grader, retro, self-improver

**Finding**:
One recurring problem the observer names from several units, with its evidence and a
category that decides where the fix belongs: the ticket, the repo's conventions, the
factory's config and prompts, or the engine.
_Avoid_: insight, recommendation, issue (that is GitHub's)

**Proposal**:
The pull request or issue the observer files for one finding. A finding has at most one
open proposal; new evidence for it is added to that proposal, not filed again.
_Avoid_: suggestion, recommendation, observer PR

### Benchmarking

**Fixture**:
One issue Phoebe already solved, pinned for replay: the issue as it read when the work
started, the commit the work branched from, and the pull request that was merged.
_Avoid_: task (that is a work unit's avoided name), case, sample

**Suite**:
A named set of fixtures, replayed together.
_Avoid_: dataset, corpus, benchmark set

**Contender**:
One named combination of provider, model, effort, prompt file and guidance that a benchmark
compares against the others on the same suite.
_Avoid_: variant, arm (that is a deployment's shape), config, candidate (that is a
dependency detector's)

**Trial**:
One contender replaying one fixture once, offline, with no way to write to GitHub.
_Avoid_: run (overloaded), attempt, replay

**Baseline**:
A fixture's merged pull request run through the install, check and test gates with no
agent, to show the known-good answer still passes.
_Avoid_: control, reference run, golden run

**Unstable fixture**:
A fixture whose baseline fails in a given benchmark run. Its trials are skipped for that
run and never scored against any contender.
_Avoid_: flaky fixture (flaky is a test that sometimes fails), broken fixture, stale fixture

**Default-model bench**:
A bench the `bench` kind starts on its own when the engine's shipped default model for the
`issues` provider changes, comparing it with the model `issues` ran on before.
_Avoid_: model sweep, sweep (that names the engine's cleanup passes), upgrade test

### Console

**Console**:
The operator's view of every deployment's report: one React bundle the companion loads
from disk over a scheme of its own. `phoebe status` is that report read on the host, not
a second console. See [`docs/console.md`](docs/console.md).
_Avoid_: dashboard, UI, web app, local console

**Companion**:
The desktop app: installer and configurator for local installs.
_Avoid_: desktop console, dashboard, Phoebe app

**Local install**:
A repository folder on this machine the companion drives through Docker Compose. Its
states are running, stopped and not initialised, answered by Compose directly. A folder
inside a WSL distro
is one too; the companion reaches its Docker through `wsl.exe`, so the distro's own
containers are the ones it drives.
_Avoid_: local deployment, local console, WSL workspace

**Desktop bridge**:
The preload-exposed surface through which the console bundle reaches main's host verbs and
local reads. Its presence is how the bundle knows it is in the companion, and its absence
is how it knows it is in a browser.
_Avoid_: IPC API, RPC, electron API

**Verb run**:
One invocation of a host verb by the companion, with its lines streamed and an exit
carrying the verb's typed outcome. One per install at a time, parallel across installs.
_Avoid_: job, task, command

**Device notification**:
The OS notification the companion raises from an alert. A rendering of the alert, never
its own record: it carries no state the fleet row does not already have, there is no list
of them and no acknowledging one. Tagged by (route, condition), so a clear replaces the
raise it is about rather than piling up beside it.
_Avoid_: push (rejected on desktop, undecided on mobile), toast, banner

**Badge**:
The count on the companion's dock or taskbar icon: how many rows on the rail are in a raised
condition right now. Subjects, not edges. Three wedged pipelines on one row are one, and a
deployment reachable two ways is two rows. Zero clears it, and there is no tray item beside it.
_Avoid_: counter, indicator, unread count

**Local read loop**:
Main's per-install pair of clocks that produces deployment reports for a local install:
Compose's event stream for the moment a container moves, and a `status --json` exec every
15 s while it is up. What comes out is a `report` event, which is all a page renders.
_Avoid_: watcher, sync, poller

**Secret writer**:
Which of the two places a local `secret set` puts a value: through the running container
into the tenant secret store, or into the deployment `.env` on this machine when there is
no container to reach. Read off the install's state rather than chosen, and named in the
outcome, because the two are not interchangeable.
_Avoid_: backend, target, sink

**Run argument**:
A value the companion hands a verb run over the bridge and holds for that run only — the
secret value, and nothing else today. Never persisted, never logged, and never echoed in a
`run:line`.
_Avoid_: parameter, payload, input

**Alert**:
What the companion raises when a deployment or one of its pipelines crosses into or out of a
named condition: `wedged`, `crash-looping`, `doctor-fail`, `spend-warning`,
`spend-ceiling`, and for a remote `dark` and `replaced`. Every raise has a matching clear, and the edge rule that decides is one pure
function. It is a transition, never a record.
_Avoid_: incident, page

**Route**:
One way of reaching a deployment: **local**, a folder on this machine read over
`compose exec`, or **remote**, a paired record read over the deployment API. A deployment
can have both, and each is a row and a page of its own.
_Avoid_: connection, link, source

**Descriptor**:
The open self-description a deployment serves at `/.well-known/phoebe/deployment`, carrying
its id, name, protocol, version and arm, so a client can judge a link before spending a code.
_Avoid_: manifest, version endpoint

**Session**:
One paired device's standing with one deployment: a bearer token, a scope, a 30-day
expiry. Its device type is `desktop`, `mobile`, or `agent` for an agent client. The
deployment keeps only the token's hash.
_Avoid_: device token, login, connection

**Agent client**:
A program a person drives an AI agent through, outside Phoebe, that reaches a deployment
over MCP.
_Avoid_: IDE, T3 Code (that is one of them), MCP client (an agent run is one too)

**Deployment tool**:
One MCP tool a deployment serves to an agent client, limited by the session's scope.
_Avoid_: unit tool (that is served to an agent run and bound to its work unit), API tool

**Scope**:
What a session may do: `read` sees, `operate` changes the deployment's files or store.
Fixed when the code is minted.
_Avoid_: role, permission, level

**Pairing code**:
The one-time code `phoebe pair` mints, twelve characters shown as `XXXX-XXXX-XXXX`,
spendable once within five minutes for a session.
_Avoid_: pairing token, invite, OTP

**Pairing link**:
The `https://<node>.ts.net[:port]/pair#code=…` URL a mint prints and a QR encodes. The
companion parses host and code from it; the deployment never reads the fragment.
_Avoid_: invite link, magic link

**Mint drop**:
The root-only directory, `/run/phoebe-mint`, through which a pairing code's hash reaches
the bootstrapper. On no volume, empty at rest.
_Avoid_: mint secret, mailbox

**Devices list**:
Every session a deployment holds, as the console's Devices panel and `phoebe sessions`
show it. A forged row is on this list, which is the point of listing every row.
_Avoid_: connections, clients, people

**Sign out**:
A device ending its own session. Revoking is another device, or a shell, ending it.
_Avoid_: unpair, disconnect, leave

**Reachability**:
The companion's own reading of whether a remote can be reached: connected, disconnected,
dark, blocked. Derived from the stream and the last successful read, never reported by the
deployment.
_Avoid_: status, health, presence

**Dark**:
A remote the companion has not heard from for 60 s. The row says how long; the alert waits
five minutes.
_Avoid_: offline, down, unreachable (that is the alert's wording, not the state)

**Blocked**:
A remote whose pairing no longer works, waiting for the person to pair again: expired,
revoked, replaced, or a newer protocol. Never an alert, never retried on its own.
_Avoid_: unauthenticated, locked out, signed out
