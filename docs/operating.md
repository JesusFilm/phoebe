# Operating Phoebe as a human

**Who this is for:** anyone with Phoebe already running who needs to steer it. It
answers which labels, drafts, and comments change what Phoebe does next.

The canonical operator manual. It covers how a person steers Phoebe using GitHub
itself: labels, draft state, and the comment watermarks it leaves behind. There is no
separate control plane; **you drive Phoebe by changing the issues and PRs it
looks at.**

This manual is written against **config field names** (`readyLabel`,
`prOptOutLabel`, …) rather than literal strings, because every consumer sets its
own values. Look up your repo's concrete strings in its `phoebe.config.ts`, or
have each consumer keep a short "concrete values" card next to this manual. The
defaults are shown in parentheses throughout.

## The core idea

Phoebe polls the repo and, each cycle, works one unit of the first workable kind
in `workOrder`. It only ever acts on:

- **Issues** labelled `readyLabel`,
- **Wayfinder research tickets** labelled `researchLabel` (default
  `wayfinder:research`), unless the `research` kind is disabled, and
- **Open PRs in scope** (see `prScope` / `draftPrs` / `prOptOutLabel`).

So every lever below is just a way of adding or removing an issue/PR from those
sets, or of telling Phoebe "a human has this now." Research tickets are selected
the same way as ready issues (priority, age, `Blocked by #N`); see
[`work-kinds.md`](work-kinds.md#research-resolve-wayfinder-research-tickets).

Every lever here is a label on GitHub or a command at a shell. If you have
neither, [`console.md`](console.md) is the other way in: a desktop companion
that reads the same deployment report this page renders, and drives local
installs through the same host verbs.

## Starting a unit of work: `readyLabel`

Add `readyLabel` (default `ready-for-agent`) to an issue and Phoebe will pick it
up when it reaches the front of the queue. To influence _which_ ready issue goes
first:

- **Priority** is inferred from the title/body text: wording like _bug, broken,
  crash, regression, fix_ sorts first; _tracer, wire, poc_ next; then ordinary
  _polish_; then _refactor_ last.
- Within a priority, **older issues win** (oldest created, then lowest number).

To pause an issue without deleting it, just remove `readyLabel`. Phoebe never
touches an unlabelled issue.

### `processingLabel` means "in flight"

The engine swaps `readyLabel` for `processingLabel` (default `processing`) before
starting the agent. If you see `processingLabel`, a run is (or was) working that
issue — don't start on it yourself. If a run dies and leaves the label stranded,
the stale-label sweep reconciles it automatically; you do not need to requeue by
hand. Each of those automatic re-arms counts as an unproductive run against the
issue, and `maxUnproductiveRuns` of them in a row (default 3) quarantines it, so
a claim that keeps dying before any PR exists ends up in front of a human instead
of looping — same label, same ways out as [a unit that
hangs](#running-many-repos-in-one-container).

A unit that fails before its agent starts counts nothing. If the fetch, the
worktree, the install command or a blocker merge throws, the engine removes
`processingLabel` and posts no counter comment, because the ticket was never
tried. Its unit history record reads `failed`. The ticket goes back in the
queue, and the engine waits for the next pass before it picks the ticket again,
so a setup step that keeps failing costs one try per pass and never
quarantines the ticket. The stranded-unit sweep still counts a claim whose unit
never settled, since it cannot tell why the unit stopped. It reads the
ticket's labels again before counting, because the issue listing can still show
`processingLabel` for some seconds after a unit removed it.

**When failures span tickets, the pipeline holds.** A fault outside the
tickets, such as DNS failing in the container or the model provider being down,
fails every unit at once. When three units in a row end `failed`, `unproductive`
or `timed-out` and they cover at least two different tickets or PRs, the
pipeline admits no new unit for 5 minutes and logs one line naming the three
units and the time the hold ends. Units already running finish as usual. Each
hold that follows with no completed unit in between doubles, up to 60 minutes,
and a completed unit resets the hold length. Units count toward
`maxUnproductiveRuns` as before. The hold starts after three failures across two
targets, so a shared fault stops the pipeline before any one ticket reaches the
default limit of 3. One ticket that fails three times in a row with no other
target in between starts no hold, and quarantine handles it.

**Label ownership.** `readyLabel` is yours to apply and remove; `processingLabel`
is Phoebe's. To pause a queued issue, remove `readyLabel`. Applying
`processingLabel` by hand is not a pause — the sweep will treat it as a stale
claim and remove it.

When an agent identifies a blocker, it records `Blocked by #N` in the issue body
and exits. The `blockedByPattern` section below describes how the engine reads
that and what happens next.

### `phoebe:blocked` means "waiting on you"

Sometimes a run stops because a person has to do something first. A research
Question may need a decision, or the agent can't reach a source, or the issue
leaves out context only you have. The agent says so in a comment and ends that
comment with a `<!-- phoebe-blocked -->` line. On the next sweep the engine sees
the line and swaps `processingLabel` for `phoebe:blocked`. It then posts a short
comment of its own and leaves the ticket out of selection. That run does not
count toward `maxUnproductiveRuns`.

Do what the agent's comment asks, then **remove `phoebe:blocked`**. The ticket
goes straight back in the queue. Nothing else clears the label, including a
reply on the issue, because only you know when the answer is complete. The
engine only reads the marker in Phoebe's own comments, so pasting the line into
a comment does not block a ticket.

The agent leaves the line out when a retry could get through without anyone
acting, such as a flaky test or a service that is down. Those runs are re-armed
and counted as usual.

The agent also uses the line when the work is already on the default branch,
which happens when someone fixes a ticket by hand and the PR never says
`Fixes #N`. Its comment names the commit or PR that did the work and what it
checked. Close the issue if you agree. If you don't, say what is still missing
and remove `phoebe:blocked`.

## Blocking one issue on another: `blockedByPattern`

Write a blocker reference in the issue body, by default `Blocked by #123`
(matched by `blockedByPattern`). Phoebe then:

- **skips** the issue while the blocker has no PR yet,
- **stacks** the new branch on the blocker's branch while the blocker's PR is
  open (the resulting PR carries a ⛓️ "do not merge before #123" banner), and
- bases on the default branch normally once the blocker's PR has **merged**, and
- likewise once the blocker **issue is closed as completed**, even with no
  Phoebe-branch PR at all, which covers a blocker a human landed on their own
  branch. Closing a blocker as **not planned** does not unblock anything.

When everything is skipped, the cycle log names the blockers
(`waiting on blockers #497, #498`) so a stalled queue is a five-second read.

This lets you queue a dependent chain of issues at once and let Phoebe sequence
them.

## Landing a group of issues together: `featureLabel`

Add `featureLabel` (default `phoebe:feature`) to a **parent** issue and its
children stop going to the default branch one at a time. They branch off
`<branchPrefix>feature-<parent>` instead, their PRs target it, and Phoebe opens
one draft integration PR from that branch to the default branch. You merge the
member PRs into the branch, mark the integration PR ready when the set is
complete, and merge it. That last merge is what puts the feature on the default
branch and closes the member issues. Between the two merges the member issue
wears `mergedLabel` (`merged-to-feature`) in place of `processingLabel` — done,
not in flight, and never picked up again; the whole arc is in
[`feature-branches.md`](feature-branches.md#what-a-member-issue-looks-like-once-it-lands).

The label is yours, like `readyLabel`. Phoebe never applies it and never treats a
parent issue as a feature without it.

**To cancel a feature, close its draft integration PR.** Phoebe stops routing
anything onto the branch. It does not delete the branch, and it does not touch
member PRs that are already open. Any member still carrying a label Phoebe
selects on becomes an ordinary ticket bound for the default branch the next time
it comes up, so close the members you are abandoning or strip their labels —
`readyLabel` on the implementation children, `researchLabel` on the research
ones. Then run `phoebe doctor`: its `stray-members` check names every member the
retired feature left labelled, including the one you missed.

To take one feature away from the janitors without cancelling it, put
`prOptOutLabel` on its integration PR: that drops the whole feature, members
included. The arm end to end, and what it costs you, is
[`feature-branches.md`](feature-branches.md).

## Taking a PR back: `prOptOutLabel`

Add `prOptOutLabel` (default `ready-for-human`) to any PR and Phoebe drops it
from **all** janitor scans, so no conflict fixes, no CI fixes, no review handling.
This is the "I've got this one" switch. Remove the label to hand it back.

## Draft PRs as hands-off: `draftPrs`

Draft state is a second, lighter opt-out governed by `draftPrs`:

| `draftPrs`                  | Effect on drafts                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `skip-non-phoebe` (default) | Drafts on non-Phoebe branches are off-limits; Phoebe's own drafts are still worked. |
| `skip-all`                  | Phoebe never touches any draft.                                                     |
| `include`                   | Drafts are fair game like any other PR.                                             |

With the default, **marking someone else's PR a draft takes it off Phoebe's
plate** without needing the opt-out label. Mark it ready-for-review to hand it
back.

## Which PRs Phoebe considers at all: `prScope`

- `prScope: "phoebe"` (default). Phoebe only maintains its own
  `branchPrefix` (default `phoebe/`) branches.
- `prScope: "all"`. Phoebe maintains _every_ same-repo PR (still honouring
  `prOptOutLabel`, `draftPrs`, and the fork exclusion).
- `prScope: ["phoebe/", "renovate/"]`. Phoebe maintains the branch prefixes
  you name and nothing else, its own included only if you list it. Each janitor
  can carry its own list
  ([`configuration.md`](configuration.md#the-array-form-and-per-kind-scope)) —
  how a dependency bot's red PRs get fixed up without widening anything else.

Cross-repository PRs from forks are **always** excluded.

## Watermark comments

Phoebe keeps no memory between cycles; it records janitor progress as hidden
HTML-comment markers on the PR. You normally never see them, but they explain
"why isn't Phoebe re-fixing this?":

| Marker                   | Meaning                                                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phoebe-conflict-fail`   | A conflict fix already failed against this exact PR-head + base-head pair; Phoebe waits for either side to move before retrying.                                                                                                          |
| `phoebe-checks-fail`     | A CI fix already failed at this PR head; Phoebe waits for a new push before retrying.                                                                                                                                                     |
| `phoebe-reviews-handled` | Review feedback up to a timestamp was handled; Phoebe only re-runs on newer review activity.                                                                                                                                              |
| `phoebe-sentry`          | In an issue body, not a comment: this issue was filed from that Sentry group. Closing it as **not planned** silences the group for good; closing as **completed** lets a later sighting file a regression.                                |
| `phoebe-flaky-test`      | In an issue body, not a comment: this ticket is about that test file. Closing it as **not planned** or as a duplicate silences the file until someone reopens it; closing as **completed** lets failures in later runs file a regression. |

**To force a retry**, move the thing the watermark is keyed on: push a commit
(new PR head), merge/advance the base branch, or post fresh review activity.
Because the marker lives in a PR comment, you can also delete it. But the parser
takes the **newest** matching marker, so deleting a failure comment only
resets state when it removes that newest one; an older matching marker still
underneath it will keep applying. When a janitor gives up it posts a **visible**
failure comment too, so a human knows to step in.

## Running modes

| Invocation             | Behaviour                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------- |
| no flags (the default) | Persistent poll loop; all kinds; idles `PHOEBE_POLL_INTERVAL_MS` (300000).         |
| `--run-once`           | One `issues` or `research` unit then exit. Janitor kinds are persistent-mode only. |
| `--dry-run --run-once` | Print the unit that _would_ be picked (host-safe, nothing executes).               |
| `--pipeline <name>`    | Run one declared [pipeline](pipelines.md) instead of `work`.                       |

Flags go after the compose service name (`docker compose run --rm phoebe
--run-once`); `phoebe boot` forwards them to the engine it launches. No flags is
the deployed shape, and `docker compose up -d` runs the persistent loop.

`--dry-run` is the safe way to preview selection on your host without booting
the container. See [`upgrading.md`](upgrading.md) for start/stop/upgrade
commands and [`work-kinds.md`](work-kinds.md) for the full selection rules.
A tenant running more than one pipeline is [`pipelines.md`](pipelines.md); there is no
per-pipeline stop verb, because hot `disabled: true` is the stop.

## Reading unit history: `phoebe history`

Every pipeline records each unit it settles in `state/<pipeline>/units.jsonl`
([`pipelines.md`](pipelines.md)). `phoebe history` lists those records, newest
first:

```sh
phoebe history
phoebe history --outcome failed --since 2026-11-01
phoebe history --tenant acme/widget --pipeline work --kind issues --json
```

The filters are `--tenant <owner/repo>`, `--pipeline <name>`, `--cell <id>`
(the deployment report's `<tenantId>#<pipeline>`), `--kind`, `--outcome`
(`completed`, `unproductive`, `failed`, `timed-out`, `abandoned` or `lost`),
`--provider`, `--model` and `--since <date>`. An `unproductive` unit is one whose
run ended without throwing but left its issue claimed with no PR; Phoebe
re-arms the issue and counts the run toward quarantine. A `lost` unit is one
that was cut off because [its tenant's own container went
away](#when-a-tenants-own-container-goes-down), or because [memory ran out
there](#when-memory-runs-out-in-a-tenants-own-container) and its agent was killed. A unit whose run
quarantined it reads `(quarantined)` after its outcome. One that was running while memory ran out
reads `(memory ran out)`. They combine with AND. A page holds 50 units by default;
`--limit` raises that to at most 200, and a larger number is cut to 200. When
more units match, the footer prints the `--before <cursor>` that fetches the
next page.

The table shows each unit's age, pipeline, kind and number, outcome, model,
duration, cost and tokens in/out. Cost reads `$0.42` for API spend,
`$0.42 est.` for the list-price figure Claude reports under a subscription, and
`—` when the provider reported none. A `+` after the tokens means the numbers are
a lower bound, because a run ended before it reported its final usage or its
provider's figures do not cover the whole run. The footer
totals everything that matched, with API spend and estimates kept apart, and
says how far back each pipeline's history reaches. Older units have rotated
out.

`--json` prints one `HistoryPage` object (`records`, `summary`, `nextBefore`,
`retained`), the same object `GET /api/history` returns
([`remote.md`](remote.md)). Inside the container the verb reads the files
directly, so it works while the bootstrapper is down. On the host it runs
itself in the container with the same flags.

`--export csv` and `--export jsonl` write every unit the filters match to
stdout, not one page. The verb walks the pages itself, and the count goes to
stderr:

```sh
phoebe history --since 2026-11-01 --export csv > units.csv
```

The CSV has one row per unit. Its columns are `cell`, `kind`, `unit`,
`outcome`, `quarantined`, `started`, `ended`, `provider`, `model`,
`agent_runs`, the four token counts summed across the unit's agent runs,
`partial_usage`, `api_cost_usd`, `estimated_cost_usd` and `pr_link`. API spend
and Claude's subscription estimate sit in separate columns and are never added
together. A count that no run reported is an empty cell, not a 0. JSON Lines
writes one full record per line, the same objects `--json` puts in `records`.
The History tab's **Export** button writes the same files. `--export` takes
`--before` as the place to start, but not `--limit` or `--json`.

## Forwarding unit records to OpenTelemetry

Phoebe can send each unit record to an OpenTelemetry collector you run, as one
OTLP trace. It is off by default. To turn it on, set the standard exporter
variables in the deployment's `.env`. The scaffolded `container/compose.yml`
passes them through to the container.

| Variable                             | What it does                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `OTEL_EXPORTER_OTLP_ENDPOINT`        | The collector's base URL. Phoebe appends `v1/traces`.                                                  |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | The full traces URL, used as given. It wins over the base URL.                                         |
| `OTEL_EXPORTER_OTLP_HEADERS`         | Request headers as `key=value,key=value`, values percent-encoded. Put the collector's credential here. |
| `OTEL_SERVICE_NAME`                  | Replaces the default `service.name`, which is `phoebe`.                                                |
| `OTEL_RESOURCE_ATTRIBUTES`           | Extra resource attributes, as `key=value,key=value`.                                                   |

There is no config field. Only the bootstrapper reads these variables. No agent
gets them, whatever a kind's `agentEnv` says, because the headers hold your
collector's credential.

Phoebe speaks OTLP/HTTP JSON and nothing else, so point the endpoint at the
collector's HTTP receiver, which listens on port 4318 by default. If
`OTEL_EXPORTER_OTLP_PROTOCOL` or `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` says `grpc`
or `http/protobuf`, Phoebe still sends JSON, and `phoebe doctor` flags the
setting.

**What gets sent.** Each record written after forwarding is on is sent once.
Older records are not sent. Observer units are sent. So are the `bench` kind's
units, with a span for each agent run of their trials and judge. The trials
themselves are not sent, since they never reach a pipeline's history. A run's
span takes `gen_ai.provider.name` and `gen_ai.request.model` from its unit, so a
bench contender or judge on another provider or model is labelled with the bench
kind's. A [pre-review](work-kinds.md#pre-review-before-the-pull-request)'s run
carries neither attribute, and `phoebe.agent_run.role` marks it and the run that
answers it. `phoebe.agent_run.reported_models` still carries the models the provider
reported for the run. Each trace has these spans:

- A `unit <kind>` root span runs from the unit's start to its settle time. An
  abandoned unit has no settle time, so its span ends when the record arrived.
  It carries `phoebe.tenant`, `phoebe.pipeline`, `phoebe.kind`, `phoebe.unit`,
  `phoebe.outcome`, `phoebe.quarantined`, `phoebe.run_budget_ms`, `phoebe.effort`,
  `phoebe.pr_number`, `phoebe.head_sha`, `phoebe.engine_commit`,
  `gen_ai.provider.name` and `gen_ai.request.model`.
- An `invoke_agent <kind>` child span covers each agent run. It carries the GenAI
  attributes `gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.provider.name`
  (such as `anthropic`, `openai`, `cursor` or `gcp.gemini`, or the vendor in a
  `vendor/model` name), `gen_ai.request.model` and the
  `gen_ai.usage.*` token counts. Cost, cost basis, turns, stop reason, usage
  completeness, exit code, prompt SHA, reported models and the tool-call total
  go under `phoebe.agent_run.*`.

`gen_ai.usage.input_tokens` counts uncached input, cache reads and cache writes
together, as the convention asks. A count the provider did not report is left
out rather than sent as 0. A failed, timed-out, abandoned or lost unit has ERROR
status, with `error.type` set to the outcome. So does an agent run that exited
non-zero or never exited. A unit's `detail` and `branch` are never sent,
because they can hold free text and issue titles.

The resource has `service.version` set to the engine's version and
`service.instance.id` set to the deployment ID. The `gen_ai.*` names come from
semantic-conventions-genai v0.1.0, and the scope's schema URL pins that release.
Those conventions are still at Development status. When Phoebe moves to a later
release, the changeset lists every renamed attribute.

Trace and span IDs come from a hash of the deployment ID, the tenant and
pipeline, the unit and its start time. If a record is sent twice, the collector
sees the same trace twice rather than two traces.

**Delivery.** A send that gets HTTP 429, 502, 503 or 504, or loses its
connection, is retried once, after the `Retry-After` wait when the collector
gives one. Any other failure drops the trace, and so does a partial success.
Nothing is queued on disk. The deployment report's `bootstrapper.telemetry`
counts what was `sent` and `dropped`, with `lastError` and `lastSentAt`. When the
latest send failed and none has succeeded since, the console shows a warning.

## Starting an observer run: `phoebe observe`

The [`observer`](work-kinds.md) kind runs on its `every` schedule, or never
when `every` is unset. `phoebe observe` starts a run now:

```sh
phoebe observe
phoebe observe --tenant acme/widget --lookback 30d
```

`--tenant <owner/repo>` is needed only when more than one tenant declares the
observer. `--lookback <period>` sets how far back this run reads, and the
configured `lookback` stays as it is for later runs.

The verb drops an ask under `state/observe/`, and the bootstrapper answers it
within a second or two. When it accepts, it passes the ask to the observer's
pipeline, whose next pass starts the run without waiting out the poll interval.
The verb prints the tenant and returns. The run itself takes minutes, and its
record appears in `phoebe history --kind observer` when it settles.

The bootstrapper refuses, and nothing is queued, in these cases:

- the fleet is stopped, by `POST /api/fleet/stop` or from a console;
- no tenant declares the observer, or the tenant named with `--tenant` does not;
- more than one tenant declares it and `--tenant` is missing;
- an observer run is already in flight for that tenant. The refusal gives the
  time it started;
- that tenant's observer pipeline is restarting.

The verb then exits 1 with the reason. On the host it runs itself in the
container with the same flags. `POST /api/observe` reaches the same handler
from a paired device ([`remote.md`](remote.md)).

## Waking a pipeline: `phoebe wake`

A pipeline with nothing to do waits out its poll interval before it looks at
GitHub again. That is `pollIntervalMs`, five minutes by default. `phoebe wake` ends
that wait, so the next pass starts now:

```sh
phoebe wake
phoebe wake --tenant acme/widget
phoebe wake --tenant acme/widget --pipeline reviews
```

With no flags it wakes every pipeline on the deployment. `--tenant <owner/repo>`
and `--pipeline <name>` narrow it. A wake carries no work. The woken pass reads
GitHub the same way a timed pass does, so labelling an issue and then running
`phoebe wake` gets it picked up in seconds. A pipeline that is mid-pass
remembers the wake and starts its next pass straight after, and several wakes
in that time still make one pass. The poll interval keeps running as before.

When GitHub's rate limit is used up, a pipeline starts no new work and logs when it
will try again: just after the limit resets, or after one poll interval if that is
sooner. Units already running carry on. A wake does not shorten this wait.

The verb drops an ask under `state/wake/`, and the bootstrapper answers it
within a second or two with one of three outcomes:

- `woken`: the named pipelines were sent a wake. Any that were skipped are
  listed with the reason.
- `noop`: nothing was sent, because the fleet is stopped, a spend ceiling holds
  the pipelines, or they are `disabled`. The wake leaves the stop, the ceiling
  and the switch as they are.
- `refused`: the tenant or pipeline named is not on this deployment. The verb
  exits 1.

`--json` prints the answer as `{ outcome, targets, detail }`, the same shape
`POST /api/wake` returns to a paired device ([`remote.md`](remote.md)). On the
host the verb runs itself in the container with the same flags.
`phoebe status` shows each pipeline's last wake and where it came from: `cli`,
`api`, `answer` or `webhook`. The deployment report carries the same as
`lastWakeAt` and `lastWakeSource` on the pipeline's cell.

A `webhook` wake comes from a GitHub event. With a `wake.githubRelay` block the
bootstrapper dials an outbound relay and wakes the pipelines an event concerns
([`remote.md`](remote.md#github-webhooks-through-an-outbound-relay)).

## Answering a paused unit: `phoebe paused`, `phoebe answer`, `phoebe cancel-paused`

A unit pauses when its agent asks a person a question through `ask_human`, or
when a tool of a custom kind asks one.
It frees its slot and waits for the answer.
`phoebe paused` lists every waiting unit, oldest question first:

```sh
phoebe paused
phoebe answer 9f2c4a1b0d3e5f67 "REST. The clients already speak it."
phoebe cancel-paused 9f2c4a1b0d3e5f67
```

Each entry starts with the `questionId` that `phoebe answer` and
`phoebe cancel-paused` take, then the tenant, the pipeline and the issue or PR.
It goes on to the question, its choices, and when it lapses. `phoebe answer` records the
answer, comments it on the issue or PR, takes `phoebe:paused` off and wakes
the pipeline, so the unit resumes within seconds. If someone already replied
on GitHub, their reply wins: the verb prints `conflict`, names the reply and
exits 1. `phoebe cancel-paused` drops the paused work without resuming it.
An answer that starts with `-` goes after `--`: `phoebe answer -- <id> "-1 is fine"`.
[`configuration.md`](configuration.md#answering-from-the-shell-or-a-paired-device)
has the full rules.

`--json` prints the same body the deployment API returns
([`remote.md`](remote.md)). On the host each verb runs itself in the container.

## Checking the notice URL: `phoebe notice test`

A tenant with a [`notice` block](configuration.md#notices-notice) sends an HTTP request to
a URL when a unit needs a person. `phoebe notice test` sends one sample:

```sh
phoebe notice test
phoebe notice test --tenant acme/widget
```

The sample is a `paused` notice with `"test": true` in its body, signed the way a real one
is. The command makes one try and prints the status that came back. It exits 1 when the
status is not a `2xx` or the request failed. It never prints the URL. A receiver that
starts an agent for each notice starts one for the sample too.

Run it where the engine runs, so that it reads the same variables:
`docker compose exec phoebe phoebe notice test`.

For a workspace tenant it reads only the tenant's own `.env` and secret store, as the
fleet's engine does. It finds the workspace from the tenant's config path and from the
directory you run it in. For a tenant that lives outside the workspace directory, run it
from the workspace root.

## Picking issues to benchmark: `phoebe bench select`

`phoebe bench select` builds a suite of fixtures for the offline replay
benchmark. Each fixture is an issue Phoebe already solved. The verb prints the
suite as JSON on stdout. Save it in the deployment directory so a later run can
replay the same suite:

```sh
phoebe bench select --issues 812,840 > bench/suite.json
phoebe bench select --since 2026-10-01 --limit 30 > bench/suite.json
```

`--issues` names the issues. Without it, the verb walks merged PRs on
`<branchPrefix>issue-<n>` branches, newest merge first, and stops once
`--limit` fixtures qualify. The default limit is 20. `--since` keeps only PRs
merged on or after that date. In a workspace, `--tenant <owner/repo>` picks the
tenant. `--no-baseline` pins fixtures without running their baselines. See
[Baselines and unstable fixtures](#baselines-and-unstable-fixtures).

An issue qualifies when exactly one PR came from its branch, that PR merged into
the default branch, and every commit on it has the same git author. The verb
skips the rest and gives a reason for each one. It prints the reasons on stderr
and lists them under `skipped` in the suite. These are skipped:

- Issues whose PR merged into a feature branch.
- Stacked PRs. A PR counts as stacked if it merged into another issue's branch,
  says `Stacked on PR #N`, carries the `⛓️ Blocked by` comment, or had its base
  changed after it opened.
- PRs with commits from more than one git author. The reason names both authors.
- Issues blocked mid-way. These issues were labelled `phoebe:blocked` at some
  point, or a run left a `phoebe-blocked` comment on them.
- Research tickets, and PRs that close more than one issue.

Each fixture pins three things:

- The issue's title and body, and the comments posted before the PR opened.
- The PR's number, head commit, and merge commit.
- `baseSha`, the merge-base of the PR head and the merge commit's first parent.
  The verb computes it in the tenant's hub clone, so checking out `baseSha` gives
  the tree the PR started from, or the default branch it last merged in.

Before it pins an issue that qualifies, the verb runs the issue's baseline:
the merged PR's head goes through `installCommand`, `checkCommand` and
`testCommand` with no agent. If a gate fails, the verb skips the issue with a
reason such as `its merged PR no longer passes: test exited 1`. A fixture that
passes records the time in `baselinePassedAt`. With `--no-baseline` no gate
runs, and the fixtures have no `baselinePassedAt`.

On the host the verb starts a one-off container from the deployment's image
with `docker compose run --rm`. The long-lived container does not need to be
running, and the run takes none of its slots. The verb reads GitHub with the
tenant's token and never writes to it. Its only writes are local: it clones the
hub if the tenant has none yet, and fetches a PR head the hub clone lacks.

## Replaying a suite offline: `phoebe bench run`

`phoebe bench run <suite>` replays every fixture in a suite with every
contender. Each replay is a trial. Without a bench config there is one
contender, `tenant`, which uses the tenant's own `issues` settings: provider,
model, effort and prompt file.

```sh
phoebe bench run bench/suite.json
phoebe bench run bench/suite.json --bench-config bench/bench.json --concurrency 2
```

A bench config is a JSON file in the deployment directory that names the
contenders:

```json
{
  "contenders": [
    { "name": "current" },
    { "name": "opus-high", "model": "claude-opus-5-6", "effort": "high" },
    { "name": "new-prompt", "promptFile": "bench/issue-candidate.md" }
  ],
  "repeat": 3,
  "judge": { "provider": "claude", "model": "claude-opus-5-6" }
}
```

- A contender sets any of `provider`, `model`, `effort` and `promptFile`.
  Whatever it leaves out comes from the tenant's `issues` settings, resolved
  the way the tenant's own `issues` units resolve them. If you change
  `provider`, set `model` too unless that provider's default is what you want.
  `"effort": null` passes no effort flag at all.
- `promptFile` is a path relative to the deployment directory, so you can try a
  prompt before installing it.
- `repeat` (default 1) replays each fixture and contender pair that many
  times, to show how much the results vary.
- `--concurrency` (default 1) sets how many trials run at once. Bench takes
  none of the fleet's slots, but it does share the provider's rate limits with
  the live fleet.
- Every trial uses the tenant's `issues` run budget.
- `judge` is optional and needs both `provider` and `model`. See
  [The judge](#the-judge).

Before the first trial, bench checks that every contender's prompt file exists
and that its provider key (the variable `providerEnv` names) is set, and that
the judge's provider key is set too. A trial
has its own HOME, so a provider's on-disk login is not available to it.

"Offline" means cut off from GitHub: no git remote, no GitHub credential, and
the `gh` shim. It does not mean cut off from the network. Trials keep outbound
network, because the provider API and the package registry need it. Bench sets
no egress allowlist, so an unauthenticated request to github.com is not
blocked. Here is what a trial gets:

- The agent works in a fresh repository that holds history up to `baseSha` and
  nothing later, so the merged PR is not in it. The repository has no remote.
- The agent and the prompt's `!` commands get a HOME of their own with no git
  credential helper, and no `GH_TOKEN` or `GH_APP_*`. Provider keys pass
  through as they do in production.
- The [prompt variables that read GitHub](configuration.md#prompt-variables-that-read-github)
  come from the suite: the issue with no labels, and empty lists.
- The `gh` on their PATH is a shim. `gh issue view` returns the issue from the
  suite. Writes such as `gh pr create` and `gh issue comment` get a plausible
  success and are recorded as "would have". Other reads answer as an empty
  repository would, or fail with a message saying the trial is offline.

Bench runs the gates itself, in this order: `installCommand`, the agent,
`checkCommand`, `testCommand`. It records each gate's exit code and duration,
and the first failure stops the rest. If the agent made no commits, the trial
is recorded as "no change" and the check and test gates are skipped.

### Baselines and unstable fixtures

A fixture's baseline checks that its merged PR still passes. Bench checks out
the merged PR's head, `pr.headSha`, from the hub clone into a fresh tree. It runs
`installCommand`, `checkCommand` and `testCommand` there with no agent, and
the first failure stops the rest. The gates get the same environment, the same
10-minute ceiling per gate and the same shared package store as a trial's
gates. The baseline tree is a separate repository. The trial's repository
still holds history only up to `baseSha`, so the agent never sees the answer.

`bench select` runs each fixture's baseline before pinning it.
`bench run` runs every fixture's baseline again before the first trial,
`--concurrency` at a time, because a fixture can break after it is pinned. A
certificate expires, a test depends on the date, or a package is unpublished.
Each baseline runs once. A test that fails now and then hits every contender
alike, and `repeat` covers that.

A fixture whose baseline fails in a run is unstable for that run. None of its
trials run, so no agent time is spent on a result nobody can score. Bench does
nothing to rescue it. It uses no fake clock and no registry snapshot. The
report lists the unstable fixtures, and the table ends with a line like this:

```
2 fixture(s) unstable, not scored: #412 (test exited 1), #430 (install exited 1)
```

If bench cannot check out the merged PR's head at all, the fixture is unstable at
`checkout`.

`phoebe bench run` leaves each tree's own `AGENTS.md` and skills in place, in
trials and baselines alike. Only [the `bench` kind](#benching-a-pull-request-the-bench-kind)
replaces them.

Each run writes to `bench/<runId>/` in the tenant's data directory, beside
`state/`:

- `config.json`: the settings the run used.
- `trials.jsonl`: one line per trial. Each line is a unit record with
  `pipeline: "bench"`, plus the fixture, contender, repeat index, gate results,
  diff stats and "would have" writes.
- `patches/`: one patch for each trial that made commits.
- `report.json`: the run's `BenchReport` (see below), with `interrupted: true`
  if the run was stopped early.

Trials never go into a pipeline's `units.jsonl`, so nothing that reads unit history
mistakes a trial for real work. Bench removes each trial's tree when the trial ends.
Before a new run starts, it deletes all but the 9 most recent run directories,
so 10 remain once the new run is added.

A trial that times out or fails is recorded, and the run moves on to the next
one. Ctrl-C drops the trials in progress, writes `report.json` with
`interrupted: true`, and exits with code 130. On the host, the suite and bench
config files have to be inside the deployment directory, because that is the
directory the one-off container mounts.

### The report

When the run ends, bench prints one row per contender on stdout:

```
contender  trials  no change  check  test  median time  median tokens  API cost  subscription est.
current         6          1    83%   67%       6m 40s           1.9M     $4.12                  —
opus-high       6          0   100%   83%       9m 05s           2.6M     $9.80                  —
```

- **check** and **test** are pass rates over all of the contender's trials. A
  trial with no change, a failure, a timeout, or one stopped by an earlier gate
  counts as not passing.
- An unstable fixture is in no rate, and `planned` counts only the trials of
  stable fixtures.
- **median time** is the whole trial: install, agent and gates.
- **median tokens** adds input, output and cache tokens across the trial's
  agent runs.
- **API cost** totals what the provider reported as billed to an API key.
  **subscription est.** totals the list-price figure Claude reports under a
  subscription, which nobody actually paid. A dash means the provider reported
  no figure of that kind.

`--json` prints the report as JSON instead: a `BenchReport` (`v: 1`, exported
from `phoebe-agent/contracts`). `report.json` holds the same JSON.
`baselines` maps each fixture's issue number to its baseline gates.
`unstable` lists each unstable fixture with its issue, PR, the gate that
failed, that gate's exit code, and the fixture's `baselinePassedAt` from the
suite, so you can see how long ago it last passed.
`phoebe bench report <runId>` prints a saved run's report again, as the table or
with `--json`. The run id is the directory name under `bench/`. For a run the
`bench` kind made, each contender's settings line ends with the commit its
`AGENTS.md` files and skills came from, `guidanceSha` in the JSON.

```sh
phoebe bench report 2026-11-25T12-00-00-000Z --json
```

The exit code is 0 when every trial ran, however the trials scored. Failing
gates never change it. When every fixture is unstable, bench prints the report,
says `no stable fixture: nothing to compare`, and exits 1. Otherwise bench
exits non-zero only when it could not do its job: a bad suite or bench config,
a missing prompt file, or a contender or judge whose provider key is unset.

### The judge

Gates tell you whether a trial's patch passes. The judge tells you how it
compares with the PR that actually merged. It is off unless the bench config
has a `judge`.

After each trial that made commits, bench runs the judge once. The judge works
in a scratch directory that holds three files: the issue as the suite pinned
it, the merged PR's diff from the hub clone, and the trial's patch. The merged
diff runs from `baseSha` to the PR's head, the same starting point as the
trial's patch. There is no repository, no remote and no GitHub credential, and
bench deletes the directory afterwards. The judge answers with one verdict and a short rationale:

- `better`: solves the issue and is clearly better than the merged PR.
- `equivalent`: solves the issue about as well, even if the code differs.
- `worse`: addresses the issue but falls short of the merged PR.
- `wrong`: does not solve the issue, or would break something.

The verdict, the rationale and the judge's usage go on the trial's line in
`trials.jsonl` as `judgement`. If the judge fails, times out, or answers off
the scale, the trial is still recorded, with no verdict and an `error` saying
why. The judge runs after the trial's clock stops and its usage is never in
`agentRuns`, so it cannot show up in a contender's time, tokens or cost.

With a judge, the report adds a column per verdict after **test**, and a line
under the table with the judge's runs, tokens and cost. A trial with no change
is never judged. A trial with commits that got no verdict counts as
`unjudged` in the JSON report, and the line under the table says how many.

## Benching a pull request: the `bench` kind

A deployment that declares the [`bench`](work-kinds.md#bench-measure-a-prs-prompt-and-model-against-the-default-branch-opt-in)
kind benches a PR that gets the `phoebe:bench` label. A person adds it, or the
observer does with [`bench: true`](work-kinds.md#benching-proposals). The kind
replays the deployment's suite with two contenders. `main` has the default
branch's `issues` prompt, provider, model, effort and guidance, and `pr` has the
PR head's. Guidance is every `AGENTS.md`, the skills under `.agents/skills/` and
`.claude/skills/`, and `skills-lock.json`. The kind posts the figures side by
side in a new comment on the PR, then removes the label. Add the label again to run another bench. A bench that runs
longer than the unit's run budget (45 minutes by default) is aborted and the label
stays, so raise it with `PHOEBE_BENCH_RUN_TIMEOUT_MS` or `workKinds.bench.runTimeoutMs`.
The kind needs a
suite, so run `phoebe bench select > bench/suite.json` first. A PR that
matches the default branch on the prompt, those settings and guidance gets a
comment saying there is nothing to measure.

The kind copies each side's guidance into its trials, in one commit on top of
`baseSha` that no figure or patch counts. Two things follow for your suite:

- Each baseline runs with the default branch's guidance over the merged PR's
  head. If your checks read those files, a fixture that passes under
  `phoebe bench run` can be unstable here.
- A fixture whose merged PR changed guidance is not replayed. The comment lists
  each one. If too few are left, pin more fixtures.

The comment is information for the reviewer. Bench sets no check status and
fails nothing, because ten fixtures run once each can differ by a fixture or
two by chance. The comment names the guidance files that differ between the two
sides. If it says the PR is behind the default branch, merge the default branch
into the PR and bench again to measure the PR's own change alone.

### When the engine's default model changes

A release can change the model the engine ships as a provider's default. If you
name no model for `issues`, it moves to the new one with the next engine ref. If
you name one, nothing changes for you. Set `benchNewDefault: true` on the `bench`
kind to have either case measured. The kind notices the change on its first cycle
after the engine moves, benches the model `issues` ran on before against the new
default, and files one issue with the figures. The first cycle with the option on
only records the current models, so turn it on before the release you want
measured.

The issue does not hold the change back or undo it. It shows the config line that
keeps the old model or adopts the new one, and it wears no label.

Two things to check:

- An issue that opens with a warning means every trial of one model failed or
  timed out. If none of them left commits, the figures say nothing about that model.
  The provider CLI comes from your image, not from the engine, so an engine that
  moved ahead of the image can name a model the CLI does not know. Rebuild the
  image with a current CLI. The model may also be one the provider no longer offers.
  Trials that left commits did reach the model and failed your checks.
- An issue that says bench did not run means there was no readable suite. Pin one
  with `phoebe bench select` for the next change. This change is not tried again,
  so compare the two models with `phoebe bench run` if you still want the figures.

A bench that keeps failing files no issue. After `maxUnproductiveRuns` failures
that each had a recorded trial, or timeouts, the engine stops trying until it
restarts. A bench that fails before its first trial, for example on a missing
provider key, is tried again every cycle. Either way, `phoebe history` shows the failed
units as `default-model:<before>:<after>`. The kind's full rules are under
[Default-model bench](work-kinds.md#default-model-bench).

### By hand: a two-contender bench config

Without the kind, you can compare prompts and settings with `phoebe bench run`.
A bench config cannot name guidance, so measuring a change to `AGENTS.md` or a
skill needs the kind.
From the deployment directory, copy PR #123's prompt out of a checkout of the
repository (`~/src/widget` here):

```sh
git -C ~/src/widget fetch origin pull/123/head
git -C ~/src/widget show FETCH_HEAD:prompts/issues-prompt.md > bench/pr-123-issues-prompt.md
```

Then save a bench config as `bench/pr-123.json` that names that prompt beside
the current one:

```json
{
  "contenders": [
    { "name": "main" },
    { "name": "pr", "promptFile": "bench/pr-123-issues-prompt.md" }
  ]
}
```

```sh
phoebe bench run bench/suite.json --bench-config bench/pr-123.json
```

This compares the deployment against the PR, not the default branch against the PR:
`main` takes the tenant's own prompt and settings, env overrides included. If the
deployment differs from the default branch, extract the default branch's committed
prompt and set its committed provider, model and effort on `main` too. If the PR
also changes the `issues` provider, model or effort, set them on the `pr`
contender.

### No CI workflow template

Phoebe ships no GitHub Actions template for benching PRs. A CI bench would need
its own copy of the image, a clone of the repository, provider keys billed to
an API account, and the suite. The deployment already has all four. Use the
`bench` kind or the recipe above instead.

## Checking the deployment's health: `phoebe doctor`

`phoebe doctor` (report-only) runs the checks below and exits 1 when any fails:

- **cli.** Installed `phoebe-agent` against the npm registry's latest.
- **engine.** The configured pin against the latest release tag, plus the commit
  actually materialized in the engine checkout.
- **config.** The root `phoebe.config.ts` loads and its `engine` field parses.
- **repo.** The engine repo answers `ls-remote` with the current `GH_TOKEN`.
- **crash-loop.** Whether a quarantine is in force, meaning the container is
  silently running the last-known-good commit instead of the tracked tip.
- **supervisor.** Whether `phoebe boot` is the container's main process
  (answerable in-container only: `docker compose exec phoebe phoebe doctor`).
- **launcher-floor.** Whether the launcher meets the floor the engine declares
  in `phoebe.minBootstrap`. Below the floor is not staleness: `phoebe boot`
  refuses to start, so the deployment does no work at all. Reads the
  `ARG PHOEBE_AGENT_VERSION` pin in `container/Dockerfile` for a container
  deployment and the npm-global install for a host one. An engine that declares
  no floor, or a local-mount engine, reports "does not apply".
- **config-pen.** Whether the root `phoebe.config.ts` is mounted read-write, which
  is what `phoebe config set` needs to apply an edit. A deployment that came up
  before that mount existed looks identical until the first edit fails, so the
  check names the volume line to add and the restart that picks it up. In-container
  only, like **supervisor**.
- **remote.** The `remote` block against what is running ([`remote.md`](remote.md)):
  `unknown` with no block. In the container, that the listener answers the
  descriptor, that the sidecar's node is on the tailnet and Serve proxies to the
  socket, that the mint drop exists and is root's, that the sessions file has not
  moved under the bootstrapper, and that the pair budget is not exhausted. From
  the host, that the arm's overlay files exist, that the running services and
  published ports match the arm, and on the host arm the same read-only Serve
  inspection `phoebe start` runs. The line says which vantage point answered.
  Where it knows the deployment's URL, it names the MCP URL beside it.
- **telemetry.** Whether unit records go to an OpenTelemetry collector, and the
  URL they go to ([below](#forwarding-unit-records-to-opentelemetry)). It names
  any headers set but never prints their values. A `*_PROTOCOL` of `grpc` or
  `http/protobuf` is a warn, because Phoebe sends OTLP/HTTP JSON only.

In workspace mode it also sweeps every tenant, using the same enumeration boot
supervises with, checking each tenant's `GH_TOKEN` is present the way its
engine child reads it, and that its repo answers to that token. Held tenants
surface as failures with their hold reason. `--json` for scripts.

The rest run per tenant:

- **labels.** The five workflow labels — `readyLabel`, `processingLabel`,
  `mergedLabel`, `prOptOutLabel` and `phoebe:quarantined` — exist in the
  tenant's repo. Any that does not is named with the `gh label create` command
  that makes it.
- **stray-members.** Open members of a [feature](feature-branches.md) that has
  ended, still wearing a label Phoebe reads. A feature ends when its integration
  PR merges or closes, or when its parent issue closes; from that moment routing
  stops seeing the members underneath it, so whichever of `readyLabel`,
  `researchLabel`, `processingLabel` or `mergedLabel` a member was wearing stays
  on it and nothing is coming to take it off. Each one is named with its feature
  and one repair: close it when the integration PR merged, and when the feature
  was cancelled either close it or strip the label, which sends it back to the
  default branch as an ordinary ticket. Phoebe changes nothing itself — which
  repair is right depends on what you meant by cancelling. The cost is one
  tracker query per label plus the issue graph above whatever they return, paid
  when you run doctor and never per cycle. **Warn, never fail.**
- **notice.** Only with a [`notice` block](configuration.md#notices-notice). Fails when
  the variable that holds the URL is empty, or its value is not a URL or not `https`.
  Passes with a note when no signing secret is set. It names the variables, never prints
  their values, and sends no request.
- **stale-state.** The only check that reads the data volume rather than the
  tracker: state under a tenant's data directory that no pipeline
  owns — a deleted or renamed pipeline's `state/<pipeline>/`, a retired kind's
  scratch or read-only tree, a worktree whose lease names a pipeline that no
  longer exists. Most of it the next boot reclaims by itself ([the stale-state
  sweep](architecture.md#reclaiming-what-a-pipeline-leaves-behind)); what this names
  by path is the tier that sweep refuses to touch — a worktree that is dirty or
  holds commits `origin` has not seen — with a one-line hint for reclaiming it
  by hand. **Warn, never fail**: accumulated dirt is a chore, not a fault.
- **secret-store.** Which keys the tenant's [secret
  store](configuration.md#tenant-secrets-the-store-and-phoebe-secret) holds, and
  which of them the tenant's `.env` also sets. The store outranks the file, so a
  key in both means a `.env` edit that does nothing, which is the one silent
  failure this design would otherwise introduce. Each such key is named, with
  `phoebe secret clear <KEY>` as the repair. A store file that will not parse is
  its own warn, because every delivery path reads it fail-closed and nothing else
  would ever mention it. **Warn, never fail**: shadowing is a state you may have
  meant. Never a value, in any state.
- **provider-key.** Works out which provider each scheduled kind runs on, the
  way the engine does: its block's `provider`, then `defaultProvider`, with an
  env override such as `PHOEBE_AGENT` beating both. A kind's
  [step-ups](configuration.md#step-ups-stronger-settings-on-a-retry) count every
  provider they name, and so does its
  [pre-review](configuration.md#pre-review-a-second-reader-before-the-pull-request).
  For each provider it looks
  up the env var `providerEnv` names and checks that the tenant's `.env` sets it.
  An unset or blank key fails. The agent would start with no key and die on
  `Not logged in` on its first unit, so the engine refuses to boot that pipeline
  too. A Claude login at `~/.claude/.credentials.json` counts as a key; that is
  [Approach B](claude-subscription-auth.md#approach-b-hoist-your-existing-on-disk-login)
  of the subscription setup. A Codex login at `~/.codex/auth.json` and a
  [Grok login](configuration.md#grok) at `~/.grok/auth.json` count the same way.
  Doctor run from the host cannot see those files, so
  there a missing key for one of the three is a warn. Doctor never tests whether a key works,
  and never prints one.
- **container-limits.** Shown for a tenant with
  [a container of its own](configuration.md#a-container-for-one-tenant-container). It gives the
  container's [memory and CPU limits](configuration.md#limits-for-tenants-containers-containers),
  the most units the tenant can run at once, and the size of its volume. The number of units comes
  from the `concurrency` of its pipelines and the slot cap. Only Docker on the host knows the size,
  so run doctor there to see it. Warns when there is no memory limit, and when the tenant's own
  config sets limits, which has no effect. The deployment has a check of the same name, which
  warns about limits for a directory that is no tenant's.
- **renovate-memory.** Shown when a tenant schedules a dependency kind with the `renovate` source
  and the deployment's container has a memory limit below 4 GiB. Renovate runs in that container,
  not in the tenant's own. **Warn, never fail.**
- **credential-isolation.** Where each provider's credential is. A provider that holds its
  key in the agent's environment is named, because the agent can read the key there. See
  [`trust.md`](trust.md#credential-proxy).
- **container-state.** Only for a tenant with a
  [`container` block](configuration.md#a-container-for-one-tenant-container). Fails when the
  tenant's container cannot be used, with
  [the reason and the fix](#when-a-tenants-own-container-goes-down). On the host it also asks
  Docker.
- **step-ups.** Shown when a kind sets `stepUps`. It warns about each entry that
  can never run because `maxUnproductiveRuns` quarantines the unit first, and
  about each field that a set per-kind environment name such as
  `PHOEBE_ISSUES_MODEL` silences. **Warn, never fail**: the pipeline boots either
  way.

**You are not the only one who runs it.** The bootstrapper runs doctor itself:
once the fleet comes up, again after a reconcile lands, on request, and every six
hours. What it finds goes into the deployment report, so the last report and its
age are there to read without anyone having remembered to ask. Those runs are
spawned as a child process and carry each tenant's installation token, which is
why `repo`, `labels` and `stray-members` are answered on an App-arm deployment
instead of skipped. One run happens at a time. Asking while one is in flight
joins it; asking mid-reconcile waits for the relaunch, then runs once against the
engine that is actually running.

Every run, yours included, holds itself to five minutes. A check that has not
finished by then reports `?` with "deadline passed", and the rest of the report
still lands. One unreachable tenant costs you that tenant's answers, not the
whole report. The bootstrapper kills its own doctor child thirty seconds past
that as a backstop. When it does, the last report stays where it is with its age,
and the failed attempt is recorded beside it.

`phoebe secret set` runs one too, on the run that succeeds: setting a key is the
moment you want "did it work" answered, and this is the check that answers it.

Typing `phoebe doctor` yourself prints and changes nothing. The report on the
volume is the bootstrapper's, and a manual run carries no leases, so an App-arm
tenant's tracker checks read `unknown` as they always have.

Division of labor: `phoebe upgrade` moves you between versions; `phoebe migrate`
reshapes your files for the version you are moving to; `phoebe doctor` tells you
whether the version you are on works. The first two compose: `upgrade` runs the
target version's `migrate` itself, before it moves the pin, so a normal upgrade
is one command. Invoke `migrate` directly to reshape without moving the pin, or
to re-run a child that was held or failed. For the per-permission token
diagnosis, doctor points at the deeper probe below.

## Checking a tenant's GitHub token

Under the PAT arm, Phoebe acts entirely as `GH_TOKEN`'s identity. When that
token is short a permission, or its org approval never landed, nothing fails at
boot. It fails mid-run as a 403 from whichever API hop needed the grant. Under
the App arm, `GH_TOKEN` is an installation token that Phoebe mints and refreshes;
org approval does not apply, but the same six permissions must be granted to the
App installation.

The grant that goes missing most often is **Workflows: Read and write**, because
it used to be optional. Without it GitHub rejects any push that changes a file
under `.github/workflows/`, with `refusing to allow a Personal Access Token to
create or update workflow` in the push output. That includes a push that only
merges the base branch in after a workflow change landed there. Add the grant to
the token or the App
([onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat))
and the next cycle's push goes through.

**Actions: Read and write** used to be Read-only. Read access is still enough to
run Phoebe. Without write access GitHub refuses to re-run a flaky check with
`Resource not accessible by personal access token`, or `by integration` for an
App. The agent then comments on the PR with a link to the workflow run and asks
a person to re-run its failed jobs.

**Branch-protection note (both arms).** If the repo enables
`dismiss_stale_reviews_on_push` or `require_last_push_approval`, Phoebe's push
after the agent commits interacts with each one differently.
`dismiss_stale_reviews_on_push` dismisses the existing approvals outright, so the
PR needs a fresh one. `require_last_push_approval` keeps them, but requires
someone other than the last pusher to approve the newest push. Under the PAT arm
Phoebe pushes as the `GH_TOKEN` owner, so an operator who approved earlier cannot
satisfy that themselves. Under the App arm Phoebe pushes as the bot, which is a
separate identity from the operator, so a human approval still counts.

Either way this is GitHub applying its own settings, not Phoebe doing something
unusual.

`node scripts/verify-tenant-token.mjs` says which grant is missing, before
Phoebe runs.

| Invocation                                         | Verifies                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| `verify-tenant-token.mjs`                          | The cwd's tenant, its `phoebe.config.ts` and its `.env`.              |
| `verify-tenant-token.mjs ./core`                   | A specific tenant directory (repeatable).                             |
| `verify-tenant-token.mjs --all`                    | Every tenant of the deployment rooted here, one section each.         |
| `verify-tenant-token.mjs --slug o/r --token ghp_…` | A token you have not written to a file yet.                           |
| `--json` / `--check`                               | Machine-readable output / exit 1 on any finding (as `phoebe status`). |

It reports each of the six permissions
[onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat)
asks for as granted / missing / unknown. A token that has Actions at Read-only
gets `!` on that line and a note that flaky re-runs are off, and it still passes
`--check`. In `--json` that grant's `state` is `limited`. The script also
distinguishes "no access at all" (the
usual sign of a fine-grained PAT still awaiting org approval) from one missing
checkbox, and warns when the token expires inside 14 days. No probe changes
anything: the five write grants are probed by aiming a `POST`, `PATCH` or
`DELETE` at a resource that cannot exist, so GitHub answers with the permission verdict and
there is nothing to mutate. Trust the Workflows and Actions lines least. Nobody
has yet seen what GitHub answers those two probes for a token without write
access, so a ✓ there could be wrong until someone has.
[Proving the Workflows probe](#proving-the-workflows-probe) and
[Proving the Actions probe](#proving-the-actions-probe) say how to check them.
The script is safe against production, but note that it does
issue write-method requests, which matters if you are approving it through
a network policy. It never prints the token, and `--all` does not abort when one
tenant fails.

### Proving the Workflows probe

GitHub has no call of its own for the Workflows grant, so the script sends a
`DELETE` for a workflow file that does not exist, on a branch that does not
exist. A token with the grant gets 404 `Branch … not found`, and nothing is
deleted. That much was observed on 2026-11-12. GitHub's documentation says a
fine-grained token without the grant gets 403, but nobody has seen it. If GitHub
looks up the branch before it checks the grant, that token gets 404 too, and the
script reports the grant as held when it is not.

Run this check once before you trust a ✓ on the Workflows line:

1. Mint a fine-grained PAT for the same repository with every grant from
   [onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat)
   except **Workflows**, which stays at No access.
2. Run `node scripts/verify-tenant-token.mjs --slug <owner>/<repo> --token <that token>`.
3. Read the Workflows line. If it says missing, the probe tells the two tokens
   apart, and a ✓ for a real token holds. If it says ✓, the probe cannot tell
   them apart: check the grant on the token's settings page instead, and open an
   issue on this repository with the status the script reported.
4. Delete the test token.

Whoever runs the check first should record the result and the date here and in
[onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat),
replacing the warning in both.

### Proving the Actions probe

The script reads the workflow runs first, which proves read access. It then asks
GitHub to re-run the failed jobs of a workflow run that does not exist, so nothing
is re-run. It takes a 404 to mean the token has write access, and a 403 to mean it
does not. Nobody has yet seen what GitHub answers this probe for a read-only
token. The 403s that agents reported came from workflow runs that do exist. If
GitHub looks up the run before it checks the permission, a read-only token gets
404 too, and the script reports write access that the token does not have.

Anyone can read the workflow runs of a public repository. There, a token with no
Actions grant at all gets `!` as well, because Phoebe can read what it needs.

This applies to personal access tokens only. For an App, the script reads the
level from the installation's permissions.

Run this check once before you trust a ✓ on the Actions line:

1. Mint a fine-grained PAT for the same repository with every grant from
   [onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat),
   but with **Actions** at Read-only.
2. Run `node scripts/verify-tenant-token.mjs --slug <owner>/<repo> --token <that token>`.
3. Read the Actions line. If it says `!` with HTTP 403, the probe tells the two
   tokens apart, and a ✓ for a real token holds. If it says ✓, the probe cannot
   tell them apart. Check the grant on the token's settings page instead, and
   open an issue on this repository with the status the script reported.
4. Delete the test token.

Whoever runs the check first should record the result and the date here and in
[onboarding §2](phoebe-core-onboarding.md#2-operator-github-token-a-fine-grained-pat),
replacing the warning in both.

## Crash reporting

Phoebe can report its **own** faults to a Sentry project — the maintainers',
yours, or both — and does nothing of the kind until you turn it on with the
`reporting` block beside `engine` in your config
([`configuration.md`](configuration.md#crash-reporting-reporting)). `phoebe init`
asks once on a terminal and writes the answer; `phoebe upgrade` asks once more
only if your config has no block at all.

What is reported is Phoebe's install and upgrade faults, and only those:

| Phase            | Events                                                                                                                                                         | Level                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| boot             | the engine clone, fetch or materialize failing; an engine child exiting non-zero inside the healthy window; the crash-loop guard quarantining an engine commit | quarantine `fatal`, the rest `error` |
| `phoebe upgrade` | any failure in fetch, migrate, validate or flip                                                                                                                | `error`                              |
| `phoebe migrate` | a migration's apply or verify throwing                                                                                                                         | `error`                              |
| `phoebe init`    | the scaffold throwing (a refusal such as "config already exists" is not a throw)                                                                               | `error`                              |
| `phoebe doctor`  | the command itself throwing, never its findings                                                                                                                | `error`                              |

**Not reported:** a tenant's `installCommand` failing, the catch-and-continue
sites in the engine cycle, unit timeouts and the quarantine of a unit. Those are
the tenant's repository or GitHub misbehaving, not Phoebe, and they stay in the
container's own log.

What leaves the box, per event: `phase`, `bootstrapVersion`, `engineRef` and
`engineSha` (unknown for the operator commands, which run outside a checkout),
the `node` version, `deploymentArm` (`solo` or `workspace`), `credentialArm`
(`pat` or `app`), the error's class, message and stack, plus the stage the fault
happened at (`launch`, `fast-exit`, `crash-loop`, `migrate`, `flip`) and, for an
exit, the code and the pipeline name; a failed migration names its id. Stacks are Phoebe's own frames; any path under
`/data/repos/<owner>/<repo>` is rewritten to `<tenant>` before sending. The
tenant `repoSlug`, and a unit ref where a fault names one, are sent only under
`includeRef: true`; otherwise the tenant tag reads `redacted`.

A `fast-exit` event also carries the last 40 lines of the engine child's
`stderr`, up to 8 KiB, under `extra.stderr`. Its exception message ends with the
line that names the cause, such as the last `[phoebe]` line or the error above a
stack trace. Sentry groups `fast-exit` events by that line with commit SHAs,
timestamps, durations and other numbers removed, so each cause opens its own
issue. Before the tail leaves the box, the bootstrapper replaces every secret
value it holds with `[redacted]`. That covers its own environment, each tenant's
`.env` and secret store, and known token shapes. Tenant paths and the
tenant's own `repoSlug` become `<tenant>`, and the mounted config directory
becomes `<config>`. A line longer than 8 KiB is replaced by a placeholder rather
than clipped, since a clip could leave part of a secret the redactor no longer
matches. The tail is sent whenever
reporting is on, whatever `includeRef` says. Nothing from `stdout` is sent, and a
child that ran past the healthy window sends no tail.

Transport is one HTTPS POST to the project's envelope endpoint, with no SDK and
no dependency: one attempt, a three-second timeout, and a failed send logged at
debug level. A report never changes a command's exit code or delays a boot; the
one place Phoebe waits is the bootstrapper's own exit, so a crash-loop report is
not lost to the process ending.

To turn it off, set `maintainers: false` and remove `dsn`, or delete the block.
This repository's own tenant consumes the maintainers' project through the
[`sentry` kind](work-kinds.md#sentry-triage-production-errors-opt-in), which is
how a crash report becomes a front-loaded issue here.

## One-off overrides without editing config

Most scalar fields have a `PHOEBE_*` name that sets them for a single run, such
as `PHOEBE_DEFAULT_PROVIDER=claude`, `PHOEBE_PR_SCOPE=all`, or
`PHOEBE_POLL_INTERVAL_MS=60000`. One rule decides who wins: env beats the config
file at a path, and a more specific path beats what it would inherit. See the
[settings catalogue](configuration.md#settings-phoebe_).

To see which of them is actually in force, run `phoebe config`: every setting
with its value, the thing that supplied it, and whatever it beat. See
[Seeing what applies](configuration.md#seeing-what-applies-phoebe-config).

## Quick reference

| I want to…                                    | Do this                                                                                                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue an issue for Phoebe                     | Add `readyLabel` (`ready-for-agent`).                                                                                                                                           |
| Pause a queued issue                          | Remove `readyLabel`.                                                                                                                                                            |
| Bump an issue up the queue                    | Word it as a bug/fix, or it waits its turn by age.                                                                                                                              |
| Sequence-dependent issues                     | `Blocked by #N` in the body.                                                                                                                                                    |
| Hand back a ticket Phoebe said needs you      | Do what its comment asks, then remove `phoebe:blocked`.                                                                                                                         |
| Land a group of issues in one merge           | Add `featureLabel` (`phoebe:feature`) to their parent issue.                                                                                                                    |
| Cancel a feature                              | Close its draft integration PR, then close or unlabel the members you are abandoning (`readyLabel` and `researchLabel` alike), then run `phoebe doctor` to catch stray members. |
| Take a PR away from Phoebe                    | Add `prOptOutLabel` (`ready-for-human`), which works for any PR. Under the default `draftPrs`, marking a **non-Phoebe** PR draft also opts it out.                              |
| Hand a PR back                                | Remove the label / mark ready-for-review.                                                                                                                                       |
| Force a janitor to retry                      | Push, advance the base, post new review feedback, or delete the newest failure comment.                                                                                         |
| Let Phoebe maintain all PRs, not just its own | `prScope: "all"`.                                                                                                                                                               |
| Let one janitor fix a bot's PRs               | `prScope: ["phoebe/", "renovate/"]` on that kind's block, leaving the tenant's alone.                                                                                           |
| See what a setting resolves to, and why       | `phoebe config` (add `--json` for a machine).                                                                                                                                   |
| Change one setting without an editor          | `phoebe config set <path> <value>` — one literal, in place, validated first.                                                                                                    |
| See the deployment from another machine       | Add a `remote` block, `phoebe stop`, `phoebe start`, then `phoebe pair` and paste the link into the companion ([`remote.md`](remote.md)).                                       |
| Reach the deployment from an agent client     | Add a `remote` block, then `phoebe pair --mcp --label <name>` and paste the entry it prints into the client ([`remote.md`](remote.md#agent-clients-over-mcp)).                  |
| See who is paired, or end a session           | `phoebe sessions`; `phoebe sessions revoke <id>` or `--all`.                                                                                                                    |
| See which units ran, failed, or cost the most | `phoebe history`, with `--outcome failed`, `--since <date>` or `--json`.                                                                                                        |
| Run the observer now, outside its schedule    | `phoebe observe`, with `--tenant <owner/repo>` when several tenants declare it and `--lookback <period>` for this run only.                                                     |
| Make a pipeline look at GitHub now            | `phoebe wake`, with `--tenant <owner/repo>` and `--pipeline <name>` to narrow it.                                                                                               |
| Answer a question a unit is waiting on        | `phoebe paused` to list them, then `phoebe answer <questionId> <text>` or `phoebe cancel-paused <questionId>`.                                                                  |
| Hear about it when a unit needs you           | Add a [`notice` block](configuration.md#notices-notice), set `PHOEBE_NOTICE_URL`, then `phoebe notice test`.                                                                    |
| Pick solved issues to benchmark against       | `phoebe bench select --issues 12,34`, or `--since <date> --limit <n>`, to stdout as JSON.                                                                                       |

## Running many repos in one container

One container can serve several repos as **tenants**. The bootstrapper runs one
engine child per tenant and reconciles the set on every poll, with **no restart**
needed to add or remove one. The layout is **workspace**: child checkouts under a root
that declares `workspace: { depth }` (walk) or `workspace: { tenants: [...] }`
(declare). Full topology + runbook: [`workspace.md`](workspace.md).

Read [`trust.md`](trust.md) first: co-locating repos means co-locating them in
one trust domain.

| Action                            | How                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a repo                        | Place the checkout under the root (`git clone` / `git submodule add`), then `phoebe init --tenant <dir>` (host-side) and, on the declared arm, add the dir to `workspace.tenants` yourself. Phoebe never edits your fleet declaration; `workspace.tenants` is yours. The bootstrapper discovers it next poll. Fill in its `.env`.         |
| Remove a repo                     | Drop the child from `workspace.tenants` and/or delete its config dir (host-side; Phoebe never edits your fleet declaration). Reversible, because the tenant's `/data` is retained and re-adding re-uses it.                                                                                                                               |
| Reclaim a deleted pipeline's disk | Nothing to do: the next boot, and any later pipeline-set change, sweeps the state of pipelines the config no longer declares. A worktree that is dirty or holds unpushed commits is left for you, named by `phoebe doctor`'s `stale-state` check. Run `phoebe sweep-state` (in-container) to do it now.                                   |
| Reclaim a removed repo's disk     | `phoebe purge <owner/repo> --yes` (in-container). Destructive; refuses while a live config still claims the slug.                                                                                                                                                                                                                         |
| Apply deployment migrations       | `phoebe migrate` (host-side, in the deployment dir). Rewrites config content and scaffolds missing artifacts across root and fleet; lists uncommitted paths for you to review and commit per repo. See [`upgrading.md` → phoebe migrate](upgrading.md#phoebe-migrate-reshaping-your-files-for-the-current-ref).                           |
| Check every tenant's GitHub token | `node scripts/verify-tenant-token.mjs --all` (host-side, in the deployment dir). One section per tenant; `--check` exits non-zero when any is short a grant. See [Checking a tenant's GitHub token](#checking-a-tenants-github-token).                                                                                                    |
| See what the deployment is doing  | `phoebe status`, either side of the container wall (see below). It reads the deployment report: the bootstrapper line, the fleet with two lines per pipeline, and doctor in one line. `--json` prints the report file verbatim, `--check` exits 1 when something needs a look. `phoebe list` is a deprecated alias for its fleet section. |

**Reading `phoebe status`.** One verb answers "is it alive, and what is it
doing", either side of the container wall. Inside the container it reads the
deployment report off the data volume; on the host it drives the deployment's
`container/compose.yml` and execs itself in the container, exactly as `phoebe
start` and `phoebe stop` drive Compose — so run it from the deployment directory
and you get the same answer either way:

```
[phoebe] bootstrapper  engine main → a1b2c3d  slots 1/4  report 2m ago
[phoebe] fleet         2 tenant(s), 3 pipeline(s)  updated 2m ago
  children/widget  (acme/widget)
      ✓ config  ✓ env  ✓ data  arm: pat
        work    running 3h
                working 1/2 issues 12
        intake  exited (code 1) 2m ago, 3 restarts, crash-looping
                idle  wedged? no pass for 17m
  children/sprocket
      held — missing repoSlug in phoebe.config.ts
        work  not supervised  (from disk)
              idle
[phoebe] history       24h  31 units, 3 failed, 1 timed out  $8.20 api + $4.10 est.
[phoebe] doctor        0 fail, 1 warn — 4h ago (schedule)
```

Top to bottom is priority order: read down until something looks wrong and stop.
The bootstrapper line names the engine ref and the commit actually running, says
`quarantined (avoiding <sha>)` when the crash-loop guard has put the deployment
on last-known-good, says `reconciling (config|ref)` while a relaunch is under
way, and ends with the age of the report itself. The history line counts the
units every pipeline started in the last 24 hours, names the ones that failed,
timed out or were abandoned, and gives their cost by basis. `api` is what a key
was billed. `est.` is the list price Claude reports under a subscription,
which nobody paid. The line prints the two side by side and never adds them. A
day whose units reported no cost at all reads `tokens only`. The bootstrapper
sums each pipeline's unit history into the report at boot, when a unit
settles, and once an hour. `--json` carries the same summary for each pipeline
and for the fleet, with a 7-day window beside the 24-hour one. History never
trips `--check`. The doctor line is the last run's counts and its age, or
`never run`. `--verbose` adds a history line under each pipeline and inlines
the whole doctor table under the doctor line.

**Two lines per pipeline.** The first is the _process_: what the bootstrapper's
child is doing — running, draining, exited with its code or signal — plus its
restart count and whether those restarts are fast enough to count as a
crash-loop. A cell with no child reads `not supervised`. The second is the
_state_, from that pipeline's own `state/<name>/status.json`:

- `no status` — the pipeline exists; nothing has written a snapshot for it yet.
- `working k/N <units>` — `N` is the pipeline's declared `concurrency`.
- `waiting for slot` — a pass picked a unit and is queued on the fleet cap.
- `idle`.
- `wedged? unit past its budget` — some in-flight unit has outlived its own run
  budget plus one poll interval. Each unit is weighed against its own budget.
- `wedged? no pass for <age>` — the engine has completed no loop pass in three
  poll intervals while not waiting for a slot. This is how a pipeline whose
  process is alive but whose loop has stopped becomes visible at all: an idle
  engine writes no snapshot, so without it the pipeline would read `idle`
  forever.

`wedged?` is a question, not a verdict. An idle pipeline that is still passing is
never wedged however long it has been idle, and pipelines are never weighed
against each other — one that polls every 15 minutes is not sick for being
quieter than the one beside it.

A snapshot outlives the process that wrote it, and a child killed mid-unit never
gets to say the unit ended. So each child in persistent mode, as it starts, drops
whatever its pipeline's snapshot still lists as in flight or waiting for a slot,
and logs every unit it drops with the time that unit had started. Until that next
start the file still names the dead unit, which is why a stopped deployment can
read `wedged? unit past its budget` with nothing running. A `--dry-run` or a
`--run-once` never does this: either may be a second process beside a child whose
unit is alive.

`(stale)` marks a `state/<name>/` directory this tenant's config no longer
declares: a renamed or deleted pipeline whose snapshot outlived it. It is
reported, never acted on, and it does not affect `--check`. A held tenant is one
whose config could not be read, so there is no pipeline set to ask for. `status`
shows the snapshots that are on disk instead, and marks each one `(from disk)`.

**Nothing in the view is computed twice.** Every state and every `wedged?`
verdict comes straight out of the report, where the bootstrapper derived it once.
That is what stops this command and the web console disagreeing about a pipeline.
`--json` prints `state/deployment.json` byte for byte, for the same reason. The
console is the same file rendered in a browser, and what it does with it is
[`console.md`](console.md).

**A missing or old report is stated as a fact, never as a state.** Inside the
container the one live question `status` asks is whether `phoebe boot` is still
the process holding the container open. When it is not, the view opens with
`bootstrapper not running; last report 3h ago` and prints the report beneath it —
the facts are still the last true ones, and how old they are is the news. With no
file at all: `no deployment report: the bootstrapper has not booted on this
volume`. From the host, a container that is not running is reported before any
exec. There is no staleness threshold, because "3h old" is a fact an operator can
act on and "stale" is a guess.

**Spend limits.** A pipeline past a [spend limit](configuration.md#spend-limits-spend)
gets a line of its own under its state line. A warning limit reached reads
`spend warning: API spend $6.00 of $5.00 over 24h (pipelines.work.spend.warn.usd24h)`,
and work goes on. A ceiling holding reads `spend ceiling: …; held until about
2026-05-05 21:00 UTC (in 9h), or until a config edit raises or removes it`.

**`--check` for a cron.** Exit 1 when something needs a look: a wedged pipeline,
a crash-looping one, a failing check in the report's doctor section, a held
tenant, a tenant whose own container cannot be used, a spend ceiling holding a pipeline, a bootstrapper that is not running,
or no report at all. Doctor _warnings_, spend warning limits and stale pipeline
directories deliberately do not trip it. It names
the findings on stderr, so the cron mail says which one fired.

**`phoebe list` is deprecated.** It still works. It prints the fleet section
above, the bootstrapper-not-running header included, plus a one-line notice, and
it goes away at the next major. Two things it used to print are gone with it: the
`N of M declared tenant(s)` header and the `undeclared:` footer. Neither has a
home in the deployment report yet, and the report is now the one source every
reader shares. `phoebe pipelines` (the supervisor's machine interface) and
`phoebe doctor` (print-only, credential-free by hand) are unaffected.

**The deployment report.** The bootstrapper keeps one file on the data volume,
`<data>/state/deployment.json`, that says what the whole deployment is doing right
now: who it is, which engine commit it is running, what its crash-loop record and
its reconcile state are, how each supervised child is faring, where the slot cap
stands, one entry per (tenant × pipeline) cell with that pipeline's raw
`status.json` and its derived state, and what the last
[doctor run](#checking-the-deployments-health-phoebe-doctor) found, with the
trigger that started it, when it was taken, whether one is running now, and the
last attempt that produced nothing. It carries a `schema` integer, it is
replaced atomically, and it is rewritten only when something in it moves — a fixed
set of current facts, never a log. Nothing on disk grows with uptime.

`phoebe status` is that file rendered, and `phoebe status --json` is that file.
Reading it by hand, one field needs a warning: each child's `lastPassAt` is **not**
an age to display. It advances every pass and the file is not rewritten for it, so
between writes it is deliberately stale on a perfectly healthy idle pipeline. The
published form of that clock is the `noPassForMs` inside a wedged verdict, stamped
at the moment the verdict was taken.

**Settings ride in the report too.** Its `config` section is every tenant's
effective config, each setting with its value and where that value came from, in
the shape [`phoebe config`](configuration.md#seeing-what-applies-phoebe-config)
prints. The running engine computes it, per tenant, so the report says what the
engine actually believes rather than what the bootstrapper would guess. A tenant
that is held, or whose file will not load, carries its error instead of the
resolution it had before. The section also carries a content hash of the root
`phoebe.config.ts` it was derived from, which is what a remote config edit checks
itself against. Only `--json` shows it. The text view is the fleet.

The section is written to a byte budget, so a workspace with an unusual number of
tenants writes a report that stops growing rather than one that does not. The
tenants left out are counted in `config.omitted` and read with `phoebe config`.

**Stopping one pipeline.** There is no per-pipeline stop verb yet. Setting
`disabled: true` on that pipeline in the tenant's `phoebe.config.ts` is hot at the
pipeline scope — the supervisor picks up the edit without relaunching anything, and
the pipeline lists as `(disabled)` — but nothing acts on it: the supervisor does not
stop the pipeline, and the flag is display-only for now, recording operator intent.
To actually stop work today, use the off-switch that bites: per kind
(`pipelines.<pipeline>.kinds.<kind>.disabled: true`), which takes each of the pipeline's
kinds out of rotation. Stopping the whole tenant is `disabled: true` at the top
level of its config.

**Concurrency across tenants.** One bootstrapper-brokered cap decides how many
work units execute at once across the whole container, so N repos don't thrash
the host. It defaults to the largest `concurrency` any live pipeline declares — 1
unless a pipeline asks for more — and `PHOEBE_MAX_CONCURRENT_AGENTS` replaces that,
even when lower. Pipelines queue for it oldest waiter first, and a pipeline starved of a
slot may hold one over the cap (`PHOEBE_SLOT_FLOOR_BUDGET`, default 1), so the
worst case is the cap plus that budget. Boot prints both numbers and their
derivation on one line. Idle polling stays per-pipeline and parallel. The knobs are
in [`configuration.md`](configuration.md#concurrency-the-pipelines-knob-and-the-fleets-cap).

**Reading the logs.** Every line a pipeline writes opens with
`[<deployment>:<owner>/<repo>:<pipeline>]`. That goes for the engine's lines and
the agent's alike, and the implicit `work` pipeline is tagged like any other. The
deployment segment is the name the bootstrapper's `deploymentName` computes. Until
`relay.name` exists that is the solo tenant's `repoSlug`, or the workspace root's
directory name. So a solo deployment repeats its slug,
`[JesusFilm/phoebe:JesusFilm/phoebe:work]`, and a workspace under `/srv/phoebe`
writes `[phoebe:JesusFilm/phoebe:work]`. An engine run by hand, with no
bootstrapper, names itself by its own slug. The bootstrapper's own lines are still
tagged `[phoebe]`.

An agent's line is the same bracket plus one naming the provider, last:
`[<deployment>:<owner>/<repo>:<pipeline>][<kind> <ref>][claude]`, or
`[claude:stderr]` for what it wrote to stderr. That last bracket is the only thing
that tells an agent line from an engine line.

Match the bracket as a **prefix**, never a fixed string. Collectors written
against the older shapes need a look. One keyed on `[phoebe:` stops matching once
the deployment is called anything else. One keyed on the engine bracket now
catches the agent's lines too. One pinned to the agent's old
`[<owner>/<repo>:<pipeline>:<command>]` bracket stops matching altogether. A
deployment name can hold a colon, so a parser should read the bracket from the
right: the last segment is the pipeline, the `owner/repo` before it is the slug,
and the rest is the deployment. The container writes no log files. Stdout is the
whole story.

**Which unit said it.** Anything produced on behalf of one work unit adds a
bracket naming it after the pipeline's, `[<deployment>:<owner>/<repo>:<pipeline>][<kind> <ref>]`.
That covers a kind's own logging, the git and install output its children
produce, and the agent, whose provider bracket follows the unit's. It is there
whatever the pipeline's `concurrency`, so `[issues issue:88]` greps one unit's
whole story out of a pipeline running several: its clone traffic, its install,
its agent.

**When a unit hangs.** A work unit that exceeds its wall-clock budget
(`PHOEBE_RUN_TIMEOUT_MS`, default 45 min) is aborted so it can't starve the
fleet, and the engine moves on. A deadline that expires before any agent ran
releases the claim without counting a timeout, like any other failure in setup. A unit that hangs **every** time is quarantined
after `PHOEBE_MAX_UNPRODUCTIVE_RUNS` (default 3) consecutive timeouts: Phoebe
applies a `phoebe:quarantined` label and posts one escalation comment asking for
a human. An issue unit can arrive at the same quarantine without ever hanging,
by [accruing unproductive runs](#processinglabel-means-in-flight), and the two
ways out below cover that case too.

A PR unit gets the same count when its run fails after the agent ran. If a
`checks`, `conflicts` or `reviews` push is rejected, or a step after the agent
throws, the engine posts a counter comment on the PR and logs the count toward
quarantine. The run writes no watermark, so without the count the PR would be
picked again on every pass. After `PHOEBE_MAX_UNPRODUCTIVE_RUNS` failures in a
row the PR is labelled `phoebe:quarantined`, and the log line says it will not
be retried until a new commit moves its head or someone removes the label. A
claimed issue that fails this way is counted once, as an unproductive run. A
unit with no GitHub target is counted in memory, as its timeouts are. A failure
before any agent ran is not counted.

The count is kept in the comments, so a thread that refuses comments can't be
counted. GitHub refuses them on a locked conversation, or on an issue that has
reached 2500 comments. When it refuses the counter comment, Phoebe applies
`phoebe:quarantined` after that one run and logs GitHub's reason. Only removing
the label by hand brings the unit back, and if the thread still refuses comments
the next bad run quarantines it again.

A kind with [`stepUps`](configuration.md#step-ups-stronger-settings-on-a-retry)
uses other settings for the runs in between. Each run that counts toward
quarantine moves the unit's next run to the next entry, and the counter comment
names what changes, for example "The next run uses claude-opus-5-6." The number
of runs before quarantine stays the same. A unit that leaves quarantine starts
again on the kind's first-run settings.

There are two ways out, and both give the unit a **fresh** allowance of
`PHOEBE_MAX_UNPRODUCTIVE_RUNS` runs, not a single retry:

- **Change the content.** Push to the PR, or edit the issue body. Each cycle
  Phoebe sweeps the quarantined units and compares them against the baseline
  recorded in the escalation comment, either the PR's head SHA or a fingerprint of
  the issue body. When that has moved, Phoebe removes the label itself and says so in
  a comment. A bare comment or reaction does **not** count: it can't re-arm a unit
  nobody has actually fixed.
- **Remove the label by hand.** Phoebe treats that as a deliberate "try again"
  and starts the timeout count over.

Phoebe only ever auto-removes a label it applied itself. It looks for its own
escalation comment, posted after the label went on, so a `phoebe:quarantined` you
add by hand stays until you take it off. If GitHub fails the label's removal
after Phoebe has posted its comment, the next cycle tries the removal again.

### When a tenant's own container goes down

This applies to a tenant with a
[`container` block](configuration.md#a-container-for-one-tenant-container), which is not
ready for general use yet.

While the container is down, the tenant starts no units and holds no slots, so other tenants
can use them. Its units never move to the shared container. Work that needs no container,
such as clearing stale labels, goes on. The engine tries to connect again at least every 30
seconds, and units start again once it succeeds. A paused unit whose question was answered
waits for the container too.

`phoebe status` and `phoebe doctor` say why the container cannot be used. They take the reason
from the deployment report, where it is `fleet.tenants[].container` with a `reason`, a
`problem`, a `fix` and the time it went down. There are five reasons:

| Reason                     | `reason`        | What to do                                                                                                                                          |
| -------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| not answering              | `not-answering` | Run `phoebe status` on the host to see what Docker says. `phoebe start` starts a container that is down.                                            |
| keeps restarting           | `restarting`    | Read `docker logs` for the container and correct what stops it. Then run `phoebe stop` and `phoebe start`.                                          |
| key does not match         | `key`           | Run `phoebe stop` and then `phoebe start`, which gives both sides the same key.                                                                     |
| runner is too old          | `too-old`       | Upgrade the installed Phoebe on the host with `npm install -g phoebe-agent@latest`. Then run `phoebe stop` and `phoebe start`.                      |
| image is missing something | `image`         | Add what the message names in the Dockerfile or `devcontainer.json`. Once that is on the default branch, run `phoebe stop` and then `phoebe start`. |

The engine cannot ask Docker. It says that a container keeps restarting only when it
connected to one that had started again three times in ten minutes. One that stops before
the engine can connect, as an Alpine image does, is "not answering" there. On the host, both
commands ask Docker too and tell the difference. A container that finishes its units before
`phoebe start` replaces it is also "not answering" to an engine that has already left it.

On the host, `phoebe status` prints a `docker` line for each such tenant, and `phoebe doctor`
uses the same facts:

- **missing.** Docker has no container for the tenant.
- **stopped.** The line has the exit code.
- **frozen.** Somebody ran `docker pause`. `docker unpause` ends it.
- **out of memory.** Docker's flag for it is set and the exit code is 137. The flag alone is not
  enough, because Docker also sets it when only a process inside the container was killed.
- **restarting.** Docker is between two starts of the container.
- **not on its network.** The container runs, but it or the deployment's container is not on the
  network that links them. The message says which one, and how to connect it.

[The companion](console.md#the-companion) shows the same reason and fix on the tenant's page and on
the deployment's Overview. It raises one alert for the tenant after five minutes, and clears it
when the container is back.

A unit that was running is recorded as `lost`. Phoebe removes `processingLabel` right away, so
the ticket is back in the queue, and the unit starts from scratch. A unit that had resumed after
an answer starts again from its pause and keeps the answer. Phoebe deletes what the cut-off run
left in the container once it is back.

The first two losses in a row count toward nothing and post no comment. The third in a row
quarantines the unit, because the unit itself may be what takes the container down, for example
by using all its memory. The comment says that the container went down each time. The limit is
always three, whatever `maxUnproductiveRuns` is. The count survives a restart of the engine,
and any other outcome in between resets it. The two ways out of quarantine above work here
too.

### When memory runs out in a tenant's own container

The kernel kills a process when the container reaches its
[memory limit](configuration.md#limits-for-tenants-containers-containers), or when the machine has
no memory left. What Phoebe does depends on which process that was:

- **The agent.** The unit is recorded as `lost` and starts again from scratch. It counts together
  with the losses above, so the third loss in a row quarantines the unit. The record and the
  comment name the container's memory limit.
- **A command the agent ran.** The run goes on, because the agent sees the command fail. The
  unit's record in `units.jsonl` has the number of killed processes in `memoryKills`, and
  `phoebe history` shows `(memory ran out)` after the outcome.
- **The agent of a pre-review, or of the run that answers one.** The unit goes on without it and
  gets the same note.
- **The container's main process.** The container goes down, as described above.

All units in a container share its memory. `memoryKills` counts every process killed while the unit
was running, so another unit's command can be among them. A process that Phoebe stops is never
counted.

To correct it, raise the tenant's limit in the root config and run `phoebe start`, or lower
`concurrency` for the tenant's pipelines. The limit is the tenant's own `memory` under
`deployment.containers.tenants` if it has one, and `deployment.containers.memory` otherwise.

</content>
