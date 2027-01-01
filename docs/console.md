# The console

Phoebe runs unattended, which is the point of it and also the problem. A
container that needs no babysitting gives you nothing to look at, and the two
questions an operator has are "is it alive" and "why did that unit fail". Until
now the honest answer was to open a shell and read `phoebe status`.

The **console** is the same answer in a window. It shows every Phoebe install on
your machine, what each one is doing right now, and the settings each one
resolved. The **companion**, a desktop app, is what opens it.

Two pieces, and you can stop after the first:

| Piece           | What it is                                                                                                            | You need it when                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `phoebe status` | The deployment report, read on the host. No network, no sign-in.                                                      | You have a shell on the machine.                                      |
| The companion   | A desktop app. The console window over the local installs on this machine, and the deployments paired over Tailscale. | You run Phoebe on your laptop, or somewhere else, or you want alerts. |

Config fields are in [`configuration.md`](configuration.md). Labels, drafts and
watermarks are in [`operating.md`](operating.md). The words are in
[`CONTEXT.md`](../CONTEXT.md).

## The companion

A **local install** is a repository folder on this machine that the companion
drives through Docker Compose. You point it at a folder, and an **install** tab
runs the host verbs in place with their output streaming into the window: `init`,
`start`, `stop`, `upgrade --check` and `doctor`.

**Setting up this machine.** A deployment runs under Docker Compose, so a
machine with no Docker, or a Docker that is not running, can start nothing
local. The companion opens on a setup page when that is so, and the home page
and the install tab link there while it stays so. The page shows what is wrong
and, under it, the command the companion would run to fix it: Docker Desktop
through winget on Windows and Homebrew on macOS, the distro's package manager
under `pkexec` on Linux, and the platform's own way to start a Docker that is
installed but stopped. Nothing runs until you press the button, the OS asks for
whatever permission the step needs, and the output streams onto the page. Once
the daemon answers, the page says so. The companion downloads no installer of
its own; where the package manager is missing, the page says so and links to
Docker's download. **Continue without Docker** is always there, because a
machine that only watches deployments elsewhere has no need of a daemon.

**Setting up a fresh install.** A folder that is not initialised, or has no
`.env` yet, opens its install tab on four numbered steps: initialise, give
Phoebe access to the repository, give it an agent to run, start. The second is
the one with help in it. **Create a token on GitHub** opens GitHub's
fine-grained token page with the six grants Phoebe needs already ticked
(Workflows among them, so a push that touches `.github/workflows/` is not
refused), a
year's lifetime, and the config's owner selected; the repository is the one
thing that page cannot be told, so you pick it there. The token you paste back
is checked against the repository with the six probes
`scripts/verify-tenant-token.mjs` runs, none of which writes anything, and
saved as `GH_TOKEN` into the `.env` when every grant answers. A grant that
did not answer is named, with the save still offered. A token with Actions at
Read-only is saved too, with a note that flaky re-runs are off. The third step asks for
the key of whichever provider the config names, and points at Sign in to Claude
for a subscription instead of a key.

A workspace takes the same steps with a different second one. Its tenants
share one owner, so the companion offers to register a **GitHub App** under
that owner through GitHub's manifest flow: it opens a browser tab on a page
that posts the App's name and the six permissions to GitHub, GitHub shows one
page to confirm, and the App's id and private key come back to the companion,
which writes them into the deployment `.env` as `GH_APP_ID` and
`GH_APP_PRIVATE_KEY`. One thing is left on GitHub, and the step links to it:
installing the App on the repositories Phoebe serves. A solo install is offered
the same App below its token field, for a deployment that will grow. Tenants
that span owners are told to give each its own `GH_TOKEN` instead
([`github-app-mode.md`](github-app-mode.md)).

A folder that is already a workspace's tenant is not offered `init` over the
top of its config. It is offered a deployment of its own beside the tenant: the
scaffold goes into `.phoebe/` under the folder, the tenant's config moves in
with it, and the root is left a
[pointer](configuration.md#one-config-for-a-repo-deployed-two-ways) to it, so
the workspace and the new deployment run on one config and one `.env`. The
folder stays a tenant.

The move is refused where it would break the tenant, and the tenant's top-level
settings are copied into `.phoebe/` in its place: a config that names a file
relative to itself, a config already sitting in `.phoebe/`, a `configDir` that
names some other folder, or a workspace above on an older `phoebe-agent` than
the companion, which may hold a tenant whose root is a pointer. The run says
which, and what is left to do by hand to get back to one config.

The companion adds no listener to the deployment container. Main spawns
`docker compose` exactly as you would at a shell, and reads through
`compose exec`. An install has three states: running, stopped and not
initialised. Compose answers directly, so there is nothing to infer from silence.

A **rail** runs down the left with every deployment on it, always, whatever page
you are on, because "is everything alive" is the question this thing exists to
answer. It lists machines: **This machine** first, with the local installs,
then one section per remote host with the hostname as its header, holding every
deployment paired there, then **+ add remote**. A workspace opens out to its
children, and each child's gear opens that tenant's own config. A child's row says whether it is working, whether it is
switched on, and how many errors and warnings it has, each named on hover; the
workspace's own line sums them, so a closed workspace still shows that
something under it needs a look. One of those errors the companion finds
itself, on the host: a tenant `.env` the container's unprivileged user cannot
read. The tenant's page opens on it with a button that grants that user read
access to the one file.

A right-click on the console's lines offers Copy, Copy line, Copy all lines and
Select all; on a field, the usual edit menu; on any selected text, Copy. On an
install or a tenant in the rail it offers Open folder and Open in terminal: the
file manager on the folder, or a shell started in it. A WSL install's shell
runs inside its distro.

The console's **cli** tab holds what `phoebe` printed when the companion last
ran a verb on the install (a start, a stop, an upgrade, a doctor, a config
edit), with the runs it has watched kept above the current one. The install
tab says which verb ran and how it ended, and links there.

The eraser in the console's header clears the tab you are on. The console stops
drawing that tab's lines and pins itself to the newest line again. The tabs
stay, and so does the reason the stream ended. Pressed on **all** it covers the
whole stream, pressed on a pipeline's tab that pipeline alone, and a line
cleared there is gone from **all** too. Nothing is thrown away. Docker holds the
output, so a console closed and reopened tails the last two hundred lines
afresh. On the **cli** tab the button drops the runs kept above the current one
and the lines that run has printed so far.

The console's header names each pipeline with a unit in flight and the work it
is on, and counts the install's errors and warnings; pressing the counts lists
them. A pipeline's tab pulses while it is working and carries its own counts.

With **Check for updates automatically** on (Settings → Updates), the companion
reads every install shortly after launch and every six hours, and floats one
line over the foot of the page when any is behind: "Update available for …", with
**Update**, a list behind the title, and a dismiss that is remembered for that
set of versions. It never updates by itself. **Update** moves each harness pin
and, on a running install, puts the new version into the container beside the
old one, so a unit in flight finishes on what it started with.

A container that runs as root is flagged on the rail, in the console's header
and at the top of the install tab, with **Rebuild and restart**: Claude Code
refuses to run as root, and a container is root when its image is older than
the Dockerfile that drops privileges. After that rebuild its volumes are still
root's, so the same places flag what the container cannot write under `/data`,
with **Give them to the container's user**. A tool a config's commands start
with (`vp`, `pnpm`, `yarn`, `bun`) that the container lacks is flagged the same
way, with a button that writes its install into the Dockerfile. Claude Code saying
it is not logged in is flagged too, with **Sign in to Claude**, which opens
`claude setup-token` in a terminal and takes the token it prints as a secret.
A tenant with [a container of its own](configuration.md#a-container-for-one-tenant-container)
gets no sign-in, because its units do not read a login file. The companion says which key to set
as a secret instead.

When such a tenant's container is unavailable, a card says why, how to fix it and how
long it has been down. The card is on the tenant's page and on the deployment's **Overview**, for a
remote too. On a local install it has a button. **Start the container** runs `phoebe start`, which
does not stop other tenants. For the reasons that a start does not fix, the button is **Stop and
start Phoebe**. It lets units finish and stops every tenant. An install in WSL
gets no button, because the companion does not start tenants' containers there.

The install tab's **Phoebe** section lists the launcher (`phoebe-agent`, pinned
in `container/Dockerfile`) and the engine (`engine.ref` in the config), each
with a field and a button that runs `upgrade` for that half.

The install tab's **AI harness** section lists every agent CLI the container
could carry (Cursor's `agent`, Claude Code, Codex, Pi, OpenCode, Antigravity, Grok): the version
`container/Dockerfile` pins, the one the running container has, and, after
**Check for updates**, the newest published. Each row can pin a version in the
Dockerfile, add the harness when the Dockerfile lacks it, or remove it, and
**Rebuild and restart** puts the result in the container. Under the list, the
provider, model and effort a config runs are set as the config form sets them. A tenant's
page shows the same for the one harness its provider runs. The container is the
workspace's, so the pin it moves is shared by every tenant.

## Remotes

A deployment somewhere else reaches the companion over Tailscale
([`remote.md`](remote.md)). A **route** is one way of reaching a deployment:
the local route is a folder on this machine read over `compose exec`, the
remote route is a paired record read over the deployment API. One deployment
can have both, and the companion draws both. The folder sits under This machine
with its install tab; the paired record sits under its host's section, read as
any other device would read it, with no install tab. Each row and each page
carries a chip that opens the other, `↗ this machine` or `↗ <hostname>`.

A remote's row says what the companion itself can tell: connected looks like a
local row with its counts; reconnecting keeps the counts and adds a spinner;
dark replaces them with `dark · 3 min`; blocked is a warning-tone row naming
why (session expired, session revoked, a different deployment answers here,
newer than this companion) with **pair again**, or **update** for the last.
Its mark is one circle carrying both: the ring is the connection, green while
connected, grey while reconnecting, dark when dark and warning-toned when
blocked, and the core is what the fleet was last seen doing, green running,
yellow with something wrong, pale while held, empty until a report has been
read. A green ring round a green core is a local running row's dot.
From three days before a session's expiry the row says so. Tailscale off on
this machine is a line above the host sections and a banner on the home page.

**+ add remote** opens one modal with one field, which takes the pairing link
`phoebe pair` printed or a bare address; a bare address shows a code field.
Plus a label for this device. It says where the row landed: a new host, an
existing one, or a second route for a folder already here. A blocked row stays
until you pair again or **forget** it.

The page's **Session** card is where a paired remote is changed or let go.
**Pair again** opens the same modal with the address and the label filled in.
The new code's scopes become this device's, so a code from
`phoebe pair --operate` is how a read-only device gains operate, and one from
`phoebe pair` is how it gives operate up. The row keeps its name, its last
report and what it had already notified, and the old session ends on the
deployment as the new one lands. **Remove** asks first, as a local install's
Forget does. It drops the row, and its section when it was the last, and ends
this device's session on the deployment when it can be reached. The deployment
itself keeps running. A joined deployment's folder stays under This machine.

A remote's row is drawn as a local row is: the host's mark beside the name,
the state under it, the shortcuts and the gear at the edge, and on a
workspace the chevron that opens it out to its tenants. The shortcuts are the
fleet's **pause** while it runs and **start** while it is held, the two verbs
the API has; the container's stop and restart stay on the host, and the row
does not pretend otherwise. A session paired with `read` only sees no
shortcut at all. What the pairing did not grant is left off the row rather
than drawn disabled. While the deployment is answering, a spinner stands
where the shortcuts were, and the row reads the next report for what
happened. A tenant's row under a workspace opens the console on that tenant's
lines, as it does under a local workspace.

A remote's row opens its console, as a local row does. It shows the
deployment's own output over the API, with the same tabs per pipeline, the
same header saying what is working and what is wrong, and the same eraser.
The lines come off the deployment rather than off Docker, and the deployment
redacts its secrets before they leave it ([`remote.md`](remote.md)). There is
no `cli` tab, since nothing runs on this machine for a remote. The gear at the
row's edge opens the tabbed page. A deployment running a bootstrapper from
before the console existed answers the stream with a refusal, and the pane
says so in place of its lines: `this deployment keeps no output to show;
update it`.

The remote route's page has the same six tabs as a local install's. Its
connection card shows reachability, the host, the arm, the protocol, when it
was last heard from, and the session's scopes and expiry. Above the
session, **This deployment** says whether the fleet is running and carries
**Stop** and **Start**. Stop drains every pipeline and holds the fleet with the
container and the API up, which is what lets Start bring it back from the
same page. Both need `operate`. The row says `fleet stopped` while it is, and
the overview's Fleet line says who stopped it and when. Taking the container
itself down stays `phoebe stop` on the host. Under the
cards, on remote routes and on local installs that carry a `remote` block, the
**Devices** panel lists every session the deployment holds: label, device and
OS, who paired, scopes, last seen, expiry, a revoke per row that needs
`operate`, sign out on your own row, and a red banner when the deployment says
its sessions file moved under it. On a read-only session the controls that
change the deployment are disabled and say so.

The install tab gains a **Remote** step after Run: what to add to
`phoebe.config.ts` when there is no `remote` block, and with one, **Pair this
companion** (mints with `--operate` and spends the code itself) and **Link for
another device** (the link, the code in large type, copy buttons, a QR, and
when it stops being spendable). The run's lines say "code minted" and never
the code.

## What the console shows

The console is one React bundle in `apps/console`, which the companion loads from
disk.

Selecting an install opens its container's output. The gear beside it opens the
install's own page: the install tab, and six more.

| Tab           | What it answers                                                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**  | The last 7 days, its spend limits and any hold, and the units that need a look, then the engine ref and running SHA, reconcile state, slots, every pipeline's two lines, held tenants.                   |
| **Pipelines** | One row per pipeline: the process line, the state line, units in flight against their budgets, the wedged clause, its last 7 days. A row opens into its unit history.                                    |
| **History**   | The units this deployment ran, newest first, filtered by pipeline, kind, outcome and model. A row opens a drawer for that unit. **Run observer** starts an observer run when a tenant declares the kind. |
| **Doctor**    | The last run's checks with the trigger that produced them and how long ago.                                                                                                                              |
| **Secrets**   | Which keys each tenant reads, whether each is set, and where the value came from. Never a value.                                                                                                         |
| **Config**    | Each config as a form, the file one press behind it: the deployment's few settings on a workspace root, a tenant's own on each child.                                                                    |

Two things write, and both write to this machine. Each row of the config form
saves itself, as one `{ path, value }` patch against the fingerprint its page was drawn from, and the
answer is `written` or `refused`, a refusal always carrying the exact manual
edit. A setting that takes a list as well as its named values gets one more
item in its select. Picking it opens a comma-separated box, and the row saves
what's in the box as a list. The settings catalogue decides which settings
those are, and `prScope` is the only one so far. The secret form hands the value to the running container's tenant store,
or to the deployment `.env` when nothing is running.

A stopped install shows its config, read from the file, and nothing else. The
window may still be holding the last report it read, and it does not draw it: a
report with an age on it beside a container that is down is two facts that
contradict each other.

Everything on the other five tabs is a rendering of `state/deployment.json`, which the
deployment wrote. Derivation happens in the deployment, once. `phoebe status`
reads the same file on the host and reaches the same verdicts, which is what
stops the two from disagreeing about a wedged pipeline. A report whose schema
the console does not know is not read at all. Guessing would be worse than a
blank tab.

The History tab reads unit records, which the report does not carry. It asks
for them one page at a time when the tab opens. On a local install the
companion runs `phoebe history --json` in the container, and on a remote it
calls `GET /api/history`. Both return the same page. Each filter sends a new
query, so a filter finds older units as well as the ones already on screen.
**Show more** fetches the next page. The foot of the table says how far back
the deployment's history goes, because older units rotate out.

**Export** saves every unit the active filters match as CSV or JSON Lines,
including units on pages not loaded yet. It fetches the pages itself and shows
the count as it goes, then says how many units it saved. The files have the same columns as
`phoebe history --export` ([`operating.md`](operating.md)). If a page fails to
load, nothing is saved. The fleet stats page has no export.

A row opens a drawer on the right. It shows the unit's outcome, age and cost,
the provider and model, effort, duration and tokens, a link to its issue or PR
on GitHub, and one row per agent run. A run is marked `partial` when it ended
before it reported its usage, or when its provider's figures do not cover the whole
run. Its numbers are then a lower bound.

Cost reads three ways. API spend shows in dollars. Claude's estimate under a
subscription shows in dollars followed by a muted "est.", because nobody was
billed that amount. A unit with no reported cost shows a muted dash. Hovering
any of them says which it is, and the dash names the provider that reports
tokens but no cost. The totals above the table keep API spend and the estimate
apart.

A deployment whose phoebe-agent predates unit history says it is too old,
instead of showing an empty table.

When a tenant on the deployment declares the [observer](work-kinds.md) kind,
the History tab's header has a **Run observer** button, one per tenant when
several declare it. It opens a small confirm with the lookback filled in as
`14d`. Confirming starts a run outside the observer's schedule: on a local
install the companion runs `phoebe observe` in the container, and on a remote
it calls `POST /api/observe`, which needs a session with `operate`. The
deployment either starts the run or says why not (the fleet is stopped, or a
run is already in flight), and the console shows that reason under the button.
While a run is in flight the button is disabled, and hovering it shows when the
run started. When the run settles the tab reads its page again, and the run
appears like any other unit. The drawer shows its summary, with each `#N`
linked to that issue or PR. A deployment from before manual observer runs says
it is too old to run the observer.

The overview opens with a card for the last 7 days. It shows how many units
ran and how many a day, what they cost, and how many did not complete. The
card reads the history summary the report carries, so drawing it fetches no
records. When the config sets [spend limits](configuration.md#spend-limits-spend),
the card lists each one beside the figure it is weighed against, with its
warning limit and ceiling, and names every pipeline a ceiling holds and the
time the hold should lift. There is no resume button. A ceiling lifts on its
own as spend ages out, or sooner when a config edit raises it above current spend or removes it. A
ceiling holding is an error badge on the rail, and a warning limit reached is a
warning badge. Under the card, "Needs a look" lists up to six units from the last 7 days
that failed, timed out or were abandoned, newest first. Each one opens the
same drawer as the History tab, and the link under the list opens the History
tab. The list is the one part of the overview that reads records. It asks
again when the report's summary moves, which happens when a unit is recorded.

On the pipelines tab each row shows its units, how many did not complete and
its cost over the last 7 days. The pipeline's name opens a breakdown of the
last 24 hours beside the last 7 days: each outcome, cost, tokens, and the
units with no cost reported or partial usage. The first pipeline arrives
open. A pipeline whose units reported no cost reads "tokens only".

A chart icon sits beside the settings gear at the foot of the rail. Rest the
pointer on it for half a second and a card opens with totals across every
deployment the console knows: API spend, the subscription estimate, units, and
units that did not complete, for the last 24 hours or the last 7 days, with one
line per deployment. The card stays open while the pointer moves onto it, and
closes 300 ms after the pointer leaves both.

Clicking the icon opens the fleet stats page, at `#/stats`. It has the same four
figures as tiles, a chart of units per day over the week, a table by deployment,
every deployment's spend limits over the chosen window beside their figures
along with each hold, a table by model, and the five most expensive units. Each of those units opens
the drawer the History tab uses. Choosing an install on the rail leaves the page.

The totals and the table by deployment add up each deployment's report summary.
The console never recomputes them. A deployment whose report has no summary runs
an engine from before unit history. It is listed as too old and left out of the
totals, because counting it as zero would say it ran nothing. A folder on this
machine that is also paired is counted once. The chart, the table by model and
the most expensive units need the records themselves, so the page reads each
deployment's history for the window when it opens, up to 1,000 units each. API
spend and the subscription estimate sit side by side on the card, the tiles and
every table, and are never added together.

## Needs input

A unit pauses when its agent asks a person a question. An inbox icon at the
foot of the rail, beside the gear and the chart icon, collects those questions
from every deployment the console knows. An amber number on the icon counts the
units waiting. The number is the sum of each pipeline's `paused.count` in each
deployment's last report, so it moves when a report arrives. A paired
deployment that is also a folder on this machine is counted once.

Clicking the icon opens the inbox, at `#/paused`. The console asks each
deployment with a unit waiting for its list. On this machine it runs
`phoebe paused --json` in the install's container. On a remote it calls
`GET /api/paused`. The chips along the top filter by deployment. The queue on
the left puts the question that lapses first at the top. A card's left edge
turns red when its question has less than 6 hours left.

The pane on the right shows the selected question. It has the agent's context,
folded until you open it, and a link to the issue or PR on GitHub. The keys `1`
to `5` pick a choice, except while you type in a field. Text in the box wins
over a choice, and Ctrl+Enter or Cmd+Enter sends it. A question that takes only
its choices has no box. **Answer and resume** sends the answer and opens the
next waiting question. **Cancel pause** asks for a second click, **Confirm
cancel**, before the paused work is dropped.

When someone answered first on GitHub, the deployment answers 409. The inbox
drops the card and shows a banner with a link to the reply that won. When the
pipeline that owns the unit is not running, the card stays and the pane says
why. A remote paired with `read` scope can be read but not answered: the pane
says so and the buttons are off. Use the GitHub link to reply there instead.
With nothing waiting anywhere, the inbox says you are caught up.

## Alerting

Nobody watches a window. The companion raises one notification when an install
crosses into one of six conditions, and one when it crosses back:

`wedged`, `crash-looping`, `doctor-fail`, `spend-warning`, `spend-ceiling`,
`container-down`.

`spend-warning` fires once when a pipeline reaches a
[warning limit](configuration.md#spend-limits-spend), and `spend-ceiling` when
a ceiling starts holding it. Each clears when the window falls back under the
limit or a config edit raises it above current spend or removes it.

`container-down` fires when a tenant's own container has been unavailable for five
minutes, once for each such tenant. It clears when the container is back, or when the tenant
no longer sets `container`. A change of reason does not fire it again, and neither
does a failed `container-state` check of `phoebe doctor`.

A remote adds `dark`, raised five minutes after the companion last heard from
it ("unreachable for 5 min"), and `replaced`, when a different deployment
answers at a paired address. Blocked is never an alert; nobody is paged for a
session ending. A deployment reachable two ways is evaluated once per route,
so a wedge counts twice on the badge while both routes can see it. The
companion remembers when it last heard from each remote and what it already
notified, so a relaunch dates darkness from real last contact and fires nothing
twice.

A remote and an install both raise `needs-input` when a unit pauses. It is
informational and stays off the badge. Clicking it opens the Needs input inbox
on the question it is about.

One message per edge. No digest, no daily summary, no list of past alerts and
nothing to acknowledge. The first read of an install after a launch records what
it found and says nothing, so reopening the companion onto a fleet that was
already wedged does not fire everything again.

Notifications are tagged by route and condition, so a clear replaces the raise
it is about instead of piling up beside it. The dock badge counts rows in a
raised condition. There is no tray icon and no login item, on purpose. The badge
is a number on an icon you went looking for, which is a different thing from
being interrupted.

The edge rule is one pure function in `phoebe-agent/contracts`.

## Getting the companion

Distribution is CI artifacts on the `phoebe-agent@x.y.z` GitHub Release, mac
arm64, Windows x64 and Linux x64. **Unsigned, this round.** Self-building from
source stays documented and supported.

The companion looks for a newer build of itself shortly after launch, every four
hours while it is open, and whenever **Check for updates** is pressed on the
settings page. What it finds is a line at the foot of the rail and a row under
**This companion** in Settings. Nothing downloads until you press **Download**;
once it has, a dialog asks whether to restart now, and **Later** means the new
build installs when you next quit. The macOS updater is switched off until there
is a Developer ID to notarise with, and that row says so, with the release page
to download from by hand.

## What stays in an agent client

Chat, planning and review are not part of the companion. They happen in the
agent client you already use, and that client reaches a deployment through MCP
([`remote.md`](remote.md#agent-clients-over-mcp)).

## What stays at a shell

The console is deliberately narrower than the CLI, and the line is not where you
might guess.

**Not editable from the console, by design.** The fleet declaration in
`workspace`, because adding or removing a tenant is a git edit. `engine.ref`,
because moving it runs the migrations for the new ref and that belongs with
`phoebe upgrade`. The `deployment` block, whose lifecycle commands run outside
the container. `paths`, which is derived. Any leaf a `PHOEBE_*` variable already
sets, since writing the file would change nothing you would see. Every one of
these refuses with the exact edit to make by hand.

**Deployment-scope secrets.** The GitHub App key and the engine-clone token stay
in the env-file. Rotating one is an edit to `.env` and a `compose up -d`, because
`.env` is Compose's create-time input.

**Operator verbs.** Pause a pipeline, release a quarantined unit, abort a running
unit. None of these exist yet, locally or over the API.

**Minting a pairing code.** `phoebe pair` runs as root inside the container
and the companion runs it for you from the install tab on a local install. A
remote route cannot mint for its own deployment; that is the shell's or the
machine that holds the folder.

## Not here yet

A mobile companion, which will scan the same QR and speak the same API as the
desktop one. Recorded against
[the console map](https://github.com/JesusFilm/phoebe/issues/497) and
[the remote-access map](https://github.com/JesusFilm/phoebe/issues/690).
