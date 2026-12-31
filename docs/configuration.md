# Configuration

**Who this is for:** anyone writing or auditing a `phoebe.config.ts`. It answers
what every field does, what it defaults to, and which env var overrides it.

The complete reference for `phoebe.config.ts`: every field, its default, and
the `PHOEBE_*` environment overlay. The shape is defined in
`src/config-schema.ts`; the engine reads a fully-resolved copy where every
optional field has been filled from the shipped defaults.

## The config file

Consumers write a `phoebe.config.ts` at the runtime root:

```ts
import type { PhoebeUserConfig } from "phoebe-agent";

const config: PhoebeUserConfig = {
  repoSlug: "your-org/your-repo",
  repoUrl: "https://github.com/your-org/your-repo.git",
  installCommand: "npm ci",
  checkCommand: "npm run check",
  testCommand: "npm test",
  engine: { source: "github", ref: "vX.Y.Z" },
};

export default config;
```

`vX.Y.Z` stands for a released tag. Pick one from
[the releases page](https://github.com/JesusFilm/phoebe/releases); the
[Quickstart](../README.md#quickstart) and [`ai-install.md`](ai-install.md) carry a
concrete one you can copy.

**Keep every import in this file type-only.** In the container the file is
mounted into `/etc/phoebe` and read by `phoebe boot`, from a directory with no
reachable `node_modules`, so a _value_ import of `phoebe-agent` cannot resolve
there and boot dies on module resolution. `import type` is erased before the
file ever runs, so it costs nothing and still type-checks in your editor. (The
package does export a `defineConfig` identity helper for the same
autocomplete-plus-unknown-field check; it is only usable in a config that is
loaded where `phoebe-agent` resolves, meaning the host rather than the container mount.)

The file is loaded via native Node type-stripping (unflagged on Node ≥ 24, the
version Phoebe requires), so **no bundler is needed on the consumer side**.
Either a default export or a named `export const config` is accepted.

See [`examples/solo/`](../examples/solo/) for a complete single-repo layout
(config + `.env.example` + README) built from exactly this shape.

Load order (`src/cli.ts`): load the file → apply the `PHOEBE_*` settings →
merge shipped defaults (`resolveConfig`) → install the resolved config → run.
Every `PHOEBE_*` name is one entry in the settings catalogue
(`src/settings-catalogue.ts`), under [one rule](#settings-phoebe_): env beats
file at a path, and a more specific path beats what it would inherit.

## Required fields

Exactly **five** fields have no sensible cross-repo default and must be present
and non-empty; the engine throws at startup otherwise.

| Field            | Type   | Purpose                                                       |
| ---------------- | ------ | ------------------------------------------------------------- |
| `repoSlug`       | string | GitHub `owner/repo`, passed to every `gh -R` call.            |
| `repoUrl`        | string | HTTPS clone URL for the container's private clone.            |
| `installCommand` | string | Dependency install run inside each worktree before the agent. |
| `checkCommand`   | string | Lint/type gate; surfaced to prompts as `{{CHECK_COMMAND}}`.   |
| `testCommand`    | string | Test gate; surfaced to prompts as `{{TEST_COMMAND}}`.         |

Everything below is optional. Override a field only when the default does not
fit. Nested objects (`promptFiles`, `defaultModels`, `defaultEfforts`, `providerEnv`)
are **merged key-by-key**, so overriding one provider's model or one prompt file
does not force you to supply the rest.

## Repository & branching

| Field           | Default     | Meaning                                                            |
| --------------- | ----------- | ------------------------------------------------------------------ |
| `defaultBranch` | `"main"`    | Branch PRs target and worktrees base off.                          |
| `branchPrefix`  | `"phoebe/"` | Prefix for agent branches. Issue branches are `<prefix>issue-<n>`. |

## Labels

| Field             | Default                | Meaning                                                             |
| ----------------- | ---------------------- | ------------------------------------------------------------------- |
| `readyLabel`      | `"ready-for-agent"`    | Only issues carrying this label are picked up by the `issues` kind. |
| `researchLabel`   | `"wayfinder:research"` | Open issues with this label are picked up by the `research` kind.   |
| `processingLabel` | `"processing"`         | The engine applies this to an issue it has claimed.                 |
| `mergedLabel`     | `"merged-to-feature"`  | A feature member whose own PR has merged, awaiting integration.     |
| `featureLabel`    | `"phoebe:feature"`     | A **parent** issue wearing this puts its children on one branch.    |
| `prOptOutLabel`   | `"ready-for-human"`    | PRs with this label are excluded from every PR scan.                |

See [`operating.md`](operating.md) for how a human drives Phoebe with these,
and [`preparing-work.md`](preparing-work.md) for why `researchLabel` defaults to a
wayfinder-shaped value and what to set it to if you use something else.

`mergedLabel` is created on demand, the way `processingLabel` is, and no human
ever applies it. Phoebe puts it on a feature member as that member's PR merges
into the feature branch, takes `processingLabel` off in the same pass, and then
leaves it alone. A member wearing it is done and waiting on the integration PR,
which is why Phoebe never picks it up or re-arms it again. See
[`feature-branches.md`](feature-branches.md) for the whole arc.

`featureLabel` is opt-in and Phoebe never creates it: like `readyLabel` it is a
human's deliberate gesture. A repo that never adds the label simply has no
feature branches, which is the correct behaviour rather than an error — so the
`labels` doctor check does not look for it. What the label sets in motion is
[`feature-branches.md`](feature-branches.md).

## PR-scan scope

The `conflicts` / `checks` / `reviews` work kinds scan open PRs. Two fields
bound what they touch:

| Field      | Default             | Values / meaning                                                                                                                                              |
| ---------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prScope`  | `"phoebe"`          | `"phoebe"` = only `branchPrefix` branches; `"all"` = any same-repo PR; a **string array** = exactly the branch prefixes it names.                             |
| `draftPrs` | `"skip-non-phoebe"` | `"skip-non-phoebe"` = drafts on non-Phoebe branches are off-limits; `"skip-all"` = never touch drafts; `"include"` = drafts are fair game. Tenant-level only. |

Cross-repository PRs (from forks) are always excluded, regardless of scope.

### The array form, and per-kind scope

`prScope: ["renovate/", "dependabot/"]` is the literal set of admitted prefixes,
matched by `startsWith` exactly the way `branchPrefix` is matched. So
`"phoebe"` is sugar for `[branchPrefix]`, `[]` admits nothing — the spelling for
a tenant that only works issues — and a tenant may leave its own prefix out of
the list on purpose.

Read the list literally, because that is how the engine reads it. A list that
names `renovate/` and not your `branchPrefix` takes Phoebe's own PRs away from
whichever kind carries it, feature integration PRs included. If you want the
bot's branches as well as Phoebe's, name both: `["phoebe/", "renovate/"]`. An
entry can't be empty, since that would admit every branch, and can't hold
whitespace, since no branch name does.

Each of the three kinds takes its own `prScope` of the same type, which
overrides the tenant's for that kind and inherits it when unset. Admitting
another bot's branches to one janitor is a smaller decision than admitting them
to all three, and this is how it stays small:

```ts
export default defineConfig({
  // …
  prScope: "phoebe",
  pipelines: {
    work: {
      kinds: {
        // The checks kind fixes a red gate on Renovate's branches as well
        // as Phoebe's own. The conflicts and reviews kinds never see them.
        checks: { prScope: ["phoebe/", "renovate/"] },
      },
    },
  },
});
```

Two things the array does not change. The draft rule still calls a branch
Phoebe's own by `branchPrefix` alone, so a draft on an admitted `renovate/`
branch is still skipped under `draftPrs: "skip-non-phoebe"`. And the env
overrides stay enum-only: `PHOEBE_PR_SCOPE` and the per-kind
`PHOEBE_<KIND>_PR_SCOPE` take `phoebe` or `all`, and a list is written in the
config file. Any other value stops the engine at startup with an error that
names the variable.

The console's config form offers the list as a third choice beside the two
enum values, **prefixes**. Picking it opens a comma-separated box that starts
on your `branchPrefix`, or on the default `phoebe/` if the file doesn't set one.
If your config computes `branchPrefix`, the box starts empty, because the form
can't read the value. The form trims each entry, drops blanks, and saves an
empty box as `[]`. From a shell, `phoebe config set` takes the same list as a
JSON array (see [below](#changing-one-field-phoebe-config-set)).

Widening `prScope` is a trust decision, not a tuning knob: a scanned PR's
branch gets its install hooks executed by the engine
([`trust.md` → PR branches do run code](trust.md#pr-branches-do-run-code--through-installcommand)).

## Toolchain commands

Toolchains differ per repo, so these are plain shell strings the engine runs
inside a worktree (`checkCommand`/`testCommand` are required, above).

`installCommand` runs in a worktree that may sit at a PR branch head, where the
branch's install hooks execute as the engine's child — so its environment is
the engine's minus the engine's own credentials: no `GH_TOKEN`, no `GH_APP_*`,
no provider API keys (`src/shell-env.ts`). An install that needs GitHub auth of
its own — private git dependencies, GitHub Packages — must bring a dedicated
token. The prompt `` !`…` `` expansions keep `GH_TOKEN`, so a prompt of your own can
call `gh`, but likewise never see provider keys. The shipped prompts do not call `gh`. The agent itself
gets no `GH_TOKEN` ([agent GitHub access](#agent-github-access-legacyagentgithubtoken)).

| Field          | Default           | Meaning                                                                            |
| -------------- | ----------------- | ---------------------------------------------------------------------------------- |
| `readyCommand` | `"npm run ready"` | The all-in-one gate the agent runs before pushing. Prompt arg `{{READY_COMMAND}}`. |

## Issue-graph patterns & review summary

| Field                   | Default                               | Meaning                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blockedByPattern`      | `` String.raw`Blocked by\s+#(\d+)` `` | JS-compatible regex matching a blocker reference in issue body text. **Capture group 1 must yield the blocker issue number** (validated at load; `parseBlockedBy` reads `match[1]`). Compiled with `gi`.                                                                                                                     |
| `partOfPattern`         | `` String.raw`Part of\s+#(\d+)` ``    | JS-compatible regex matching a hand-authored feature-membership declaration in issue body text — the fallback used when GitHub's native sub-issue link is absent. **Capture group 1 must yield the parent issue number** (validated at load). Compiled case-insensitively; a native parent link wins where both are present. |
| `reviewsSuccessHeading` | `"## Review feedback addressed"`      | Markdown heading the reviews agent includes in its summary comment. The engine detects the summary by substring match, so it must be unique. Prompt arg `{{REVIEWS_SUCCESS_HEADING}}`.                                                                                                                                       |

## Issue-author credit

| Field               | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `creditIssueAuthor` | `true`  | On the issue-to-PR path (`issues` and `research` units) the engine appends `Co-authored-by: <login> <id>+<login>@users.noreply.github.com`, the issue author, to every commit it pushes for that unit, so the human who filed the ticket gets contribution-graph credit for the work it produced. Bots and deleted accounts are never credited, and the janitor kinds (`conflicts`, `checks`, `reviews`) never add one. Set `false` on a repo where a reporter's name on agent-written code would read as misattribution. |

The credit is best-effort and applied by the engine after the agent runs, before
the push (`git rebase --exec 'git commit --amend --trailer …'` over the unit's
own commits, leaving trees and authorship untouched and skipping hooks). If the author
lookup fails, the range holds a merge commit, or the rewrite fails, the commits
are pushed exactly as the agent made them and the log says why. Because it does
not go through the prompt, operator prompt overrides need no change.

The opt-out is the operator's, deliberately: there is no per-issue or per-author
switch. Whether a repo credits its reporters is a repo-wide stance, and the
person who can turn it off is the one who labelled the ticket for Phoebe in the
first place. An author who does not want the credit asks the operator.

## Feature-branch catch-up

| Field                  | Default | Meaning                                                                                                                                                                                                   |
| ---------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `featureBranchCatchUp` | `true`  | Whether the `conflicts` kind keeps a live feature branch current with `defaultBranch`. Off means the branch drifts until a human catches it up, and is likely unmergeable by the time anyone looks at it. |

The knob is global. There is no per-feature override: a specific feature comes
out of janitor scope by putting `prOptOutLabel` on its integration PR, so a
second label or an issue-keyed config map would buy nothing but proliferation.

The integration PR is a draft, so `draftPrs: "skip-all"` hides it from the
janitors and the catch-up never runs whatever this knob says. How the catch-up
selects and what it does with what it selects:
[`work-kinds.md`](work-kinds.md#the-feature-branch-catch-up).

## Clearing old errors on start

| Field                | Default | Meaning                                                                                                                                                                                                                |
| -------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clearErrorsOnStart` | `false` | Whether each engine start in the container wipes the last error and timeout that every pipeline's `status.json` carried over from earlier runs. A start on the host, `--dry-run` and `--run-once` leave both in place. |

A pipeline's snapshot keeps the reason its last unit failed or was quarantined
until the pipeline completes a unit. Restarts don't clear it, so a pipeline with
nothing to do keeps showing that warning on the deployment report and the
console after the cause is fixed. With this on, each engine start in the
container clears `lastError`, `lastErrorAt` and `lastTimeoutAt`, so any
pipeline error or timeout warning came from the current run. Other warnings
are unchanged. A spend warning limit still counts spend over its 24-hour and
7-day windows, and doctor warnings such as an active quarantine or stale state
still read the state the engine keeps on disk. The engine logs one line for
each pipeline it clears.

The History tab keeps every unit record. This setting resets only the snapshot.

The setting is per tenant. Set it in the tenant's `phoebe.config.ts` or in the
tenant's `.env`. That file sits beside `phoebe.config.ts`, or in the folder
[`configDir`](#asset-directory-configdir) names when the tenant sets one. In a
workspace, a value in the root `.env` does not reach the tenants: the engine
child gets only the deployment-wide settings from the supervisor's environment,
and `clearErrorsOnStart` is not one of them. Set it in each tenant that wants
it.

## Questions for a person (paused units)

| Field                 | Default | Meaning                                                                                                                                                                    |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxQuestionsPerUnit` | `3`     | How many questions one unit may ask, through `ask_human` or a kind's own tool. The next call posts the question on the issue or PR and parks the unit as `phoebe:blocked`. |
| `maxPauseAge`         | `"7d"`  | How long a question waits for its answer, as `"7d"`, `"36h"`, `"90m"` or `"30s"`. Past it the unit is parked as `phoebe:blocked`.                                          |
| `pauseAnswerAuthors`  | `[]`    | GitHub handles whose reply answers a question, on top of the repository's owners, members and collaborators.                                                               |

An agent run of a pausable kind gets the `ask_human` tool on its MCP server
when its provider can resume a session (`claude`, `codex`, `pi`, `opencode` and `grok`; not
`cursor` or `antigravity`).
The `issues`, `research`, `reviews`, `dependencies` and `plan` kinds are pausable.
Any other kind pauses only when its definition or its config block sets
`pausable: true`, and `pausable: false` in a kind block turns it off.
`--run-once` never pauses. A custom kind's own tool can pause its unit the
same way, and the kind can act on the answer itself
([Pausing on the kind's own question](work-kinds.md#pausing-on-the-kinds-own-question)).
Everything below holds for both.

While a unit waits, no kind in the pipeline starts a new unit on its issue or
PR, or on an open PR from the paused issue's branch. A unit parked as `phoebe:blocked`, issue or PR, stays parked until a person
takes the label off. `ask_human` refuses the call while a submodule in the
worktree holds changed files, or a commit no remote branch of the submodule
has, since the checkpoint saves only the parent repository.

When the agent calls `ask_human`, the engine refuses its further tool calls
and stops the CLI if it has not exited 5 seconds later. It commits the
worktree, untracked files included, to the private ref
`refs/phoebe/paused/<pipeline>/<kind>/<ref>` in the tenant's clone. Then it
removes the worktree, saves the question and the provider session id to
`state/<pipeline>/paused/<kind>/<ref>.json`, takes `processingLabel` off the
issue and frees the slot. The record in `units.jsonl` has the outcome
`paused`. It does not count toward quarantine, a failure hold or the observer.

Claude Code and Codex keep their sessions under
`state/<pipeline>/sessions/claude` and `state/<pipeline>/sessions/codex`,
so a paused session survives a container restart. Claude Code keeps its
usual config folder, so its login and `~/.claude/settings.json` are the same
ones every other run uses; only the pipeline's transcript folder under
`~/.claude/projects` is a link to the data volume. Codex runs with
`CODEX_HOME` on the data volume, with `~/.codex/auth.json` linked in. OpenCode
keeps its sessions in one file, `state/<pipeline>/sessions/opencode/opencode.db`.
Phoebe names that file in `OPENCODE_DB` and leaves `XDG_DATA_HOME` alone, so
the package manager's store stays where it is. Grok runs with `GROK_HOME` set to
`state/<pipeline>/sessions/grok`, and with `GROK_AUTH_PATH` naming the one
`~/.grok/auth.json` that every run shares.

Once an answer is recorded on the paused state, the next pass resumes the
unit before it takes new work. The worktree comes back from the ref, the
saved session continues with the answer, on the provider, model and effort the
unit paused on, and the segment gets a fresh `runTimeoutMs`. If the base branch moved while the unit waited, the resume
prompt says so; the engine does not merge it. If the CLI cannot resume the
session, a fresh run gets the original prompt, the question, the answer and a
summary of the work in the worktree. The ref and the state file go once the
unit ends any way but another pause.

For a tenant with a [`container` block](#a-container-for-one-tenant-container), the ref is
still in the engine's clone. The session is in
`state/<pipeline>/paused/<kind>/<ref>.session.tar`, next to the state file. The unit resumes
in a new clone with its session copied back in. A fresh run takes over when the session
cannot be copied out or back, or is larger than 128 MB. The same happens to a unit that
paused before the tenant added or removed the `container` block. If the ref cannot be saved,
the unit fails instead of pausing, and its clone stays in the tenant's container. If no new
clone can be made when the answer arrives, the unit keeps its answer and a later pass tries
again.

### Answering on GitHub

When a unit on an issue or PR pauses, the engine labels it `phoebe:paused`
(creating the label if the repository lacks it) and posts the question as a
comment. The comment quotes the question, adds the context and numbered
choices when the agent gave them, says whether an answer of your own is
taken, counts the question (`1 of 3`) and says when it expires. It ends with
a hidden `<!-- phoebe-paused id=<questionId> -->` line, and the state file
notes that the question is posted. If the label or the comment fails, the
next pass tries again.

Each pass reads the issue or PR of every unanswered paused unit. The first
comment created after the question comment answers it, as long as its author
is an `OWNER`, `MEMBER` or `COLLABORATOR` of the repository, or a handle in
`pauseAnswerAuthors`. Phoebe's own login, bot accounts and any comment that
carries a Phoebe marker never answer. Other comments are logged once and
passed over, and the question stays open. Editing the issue or PR body, or a
comment written before the question, does not answer it. A reply that starts
with a choice number has that choice spelled out ahead of the full reply.

The answer goes on the state file, `phoebe:paused` comes off, and the unit
resumes on that same pass, ahead of new work. Close the issue or PR, or
remove `phoebe:paused` by hand, before anyone answers and the engine drops
the state file and the checkpoint ref without resuming. A ticket whose label
you removed goes back to normal selection and starts fresh.

### Answering from the shell or a paired device

`phoebe paused` lists every unit waiting for an answer, across tenants and
pipelines, with the `questionId` each one is answered by. `phoebe answer
<questionId> <text>` answers one, and `phoebe cancel-paused <questionId>`
drops one. A paired device does the same through `GET /api/paused`,
`POST /api/paused/:id/answer` and `POST /api/paused/:id/cancel`
([`remote.md`](remote.md)), and an agent client through the `answer_paused` and
`cancel_paused` tools ([`remote.md`](remote.md#agent-clients-over-mcp)). Each
verb is sent to the pipeline that owns the unit, so it fails with `unavailable` while that pipeline is not running.

The first answer wins. Before it records yours, the pipeline reads the issue or
PR the same way a pass does. If an authorized reply is already there, that
reply becomes the answer, and yours is refused with a `conflict` that names
the reply. Otherwise your answer goes on the state file, and a comment
records it on the issue or PR: who answered, the question and the answer,
ending in a hidden `<!-- phoebe-paused-answered id=<questionId> -->` line. When
the answer came through an agent client's session, the comment says so and names
the session's label. Then `phoebe:paused` comes off. Either way the
bootstrapper wakes the pipeline, and the unit resumes within seconds. An answer that starts with a
choice number picks that choice, as a reply on GitHub does.

A cancel takes `phoebe:paused` off, comments on the issue or PR that the
question was withdrawn, and deletes the state file and the checkpoint ref
without resuming. A unit whose answer is already recorded and resuming cannot
be cancelled.

Each cell of `state/deployment.json` carries
`paused: { count, oldestAskedAt, newestAskedAt }` for its waiting units. A
paired companion raises an informational `needs-input` alert when a unit on a
pipeline pauses, raises it again when another one does, and clears it once
none waits. It does not count toward the companion's badge.

## Notices (`notice`)

A `notice` block has the engine send an HTTP `POST` to a URL of yours when a unit needs
a person:

```ts
notice: {
  events: ["paused", "blocked"],
},
```

| Field       | Default                                | Meaning                                                                                             |
| ----------- | -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `urlEnv`    | `"PHOEBE_NOTICE_URL"`                  | The name of the variable that holds the URL. The URL has to be `https`.                             |
| `secretEnv` | `"PHOEBE_NOTICE_SECRET"`               | The name of the variable that holds the signing secret. While it is unset, notices go out unsigned. |
| `events`    | `["paused", "blocked", "quarantined"]` | Which events send a notice.                                                                         |

With no block the engine sends nothing. An empty block, `notice: {}`, turns on all three
events with the default names. An unknown field or event is a config error that names it.

The config file holds the names of the two variables, never their values. The URL often
has a token in its path, so treat it as a secret too. A name of your own cannot start with
`PHOEBE_`, because `phoebe config` prints the values of Phoebe's settings.

The [secret store](#tenant-secrets-the-store-and-phoebe-secret) works for every deployment
and needs no change to the container files:

```sh
printf %s "$URL" | phoebe secret set PHOEBE_NOTICE_URL
printf %s "$SECRET" | phoebe secret set PHOEBE_NOTICE_SECRET
phoebe notice test
```

You can also use the `.env`. A workspace tenant's engine reads the tenant's own `.env`
directly. A solo engine sees only what `container/compose.yml` forwards from the
deployment's `.env`. The scaffolded file forwards the two default names. A custom name
needs its own line under `environment:` there, and so do the default names in a
`compose.yml` scaffolded before Phoebe had notices:

```yaml
PHOEBE_NOTICE_URL: "${PHOEBE_NOTICE_URL:-}"
PHOEBE_NOTICE_SECRET: "${PHOEBE_NOTICE_SECRET:-}"
```

Then recreate the container with `phoebe stop` and `phoebe start`.

`phoebe config`, the deployment report and the logs never show either value. In a
workspace each tenant has its own block, its own URL and its own secret, and a `notice`
block on the workspace root is a config error.

### What sends a notice

- **`paused`.** A unit asked a question. Each question sends one notice.
- **`blocked`.** Phoebe put `phoebe:blocked` on an issue or pull request. That happens
  when a run says it needs a person, asks more than `maxQuestionsPerUnit` questions, waits
  past `maxPauseAge`, or when a kind keeps failing to act on an answer.
- **`quarantined`.** Phoebe stopped retrying a unit whose runs kept going wrong. A unit
  with no issue or pull request sends one too.

An answer, a cancel, a removed label and a resumed unit send nothing. A bench run sends
nothing.

The engine puts the label and the comment on GitHub first, so the notice can link the
comment. If GitHub refused the comment, the notice still goes out, with `commentUrl` set
to `null`. A question that waited past `maxPauseAge` is the exception. Its comment goes
first, and until GitHub takes it there is no label and no `blocked` notice. Phoebe tries
again on the next pass.

### The request

The body is JSON. This is a `paused` notice:

```json
{
  "v": 1,
  "event": "paused",
  "deliveryId": "5b0c6c0e-6f5e-4c55-9d0b-0f2f7a1f6f0d",
  "at": "2026-12-01T09:30:00.000Z",
  "repo": "acme/widget",
  "kind": "issues",
  "ref": "issue:12",
  "unit": {
    "type": "issue",
    "number": 12,
    "title": "Add the widget",
    "url": "https://github.com/acme/widget/issues/12",
    "author": "ada",
    "assignees": ["grace"]
  },
  "commentUrl": "https://github.com/acme/widget/issues/12#issuecomment-1",
  "question": {
    "id": "9f2c4a1b0d3e5f67",
    "text": "REST or gRPC?",
    "context": null,
    "choices": ["REST", "gRPC"],
    "allowFreeform": true
  }
}
```

A `blocked` or `quarantined` notice has `reason` in place of `question`: a string that
says why, in the words of Phoebe's comment. `unit` is `null` for a unit with no issue or
pull request, and `ref` still names it. `title` and `author` are `null` when the engine
could not read them from GitHub.

`question.id` is the id that `phoebe answer`, the deployment API and the `answer_paused`
tool take. A notice only goes one way. Phoebe does not read the response body, so the
answer has to come back through one of those or a reply on GitHub.

| Header                   | Value                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `Content-Type`           | `application/json`                                                                           |
| `X-Phoebe-Event`         | The event.                                                                                   |
| `X-Phoebe-Delivery`      | The same id as `deliveryId`. Every try of one notice carries the same id.                    |
| `X-Phoebe-Signature-256` | `sha256=` and the hex HMAC-SHA256 of the body's exact bytes. Sent only when a secret is set. |

The signature uses the scheme GitHub signs its webhooks with.

### When the receiver is down

Each try waits 10 seconds for an answer. A network error, a timeout, a `429` or a `5xx`
gets up to two more tries. Any other status outside `2xx` gets none, and a redirect is
not followed. When the last try fails, the engine logs one line with the event, the unit
and the last status or error.

A notice never holds up the engine and never changes how a unit ends. Phoebe stores
nothing about it, so a notice still in flight when the engine stops is lost. The issue or
pull request keeps its label and comment either way.

`phoebe notice test` sends one sample notice
([operating.md](operating.md#checking-the-notice-url-phoebe-notice-test)). `phoebe doctor`
fails when the block is there and the URL is empty, is not a URL or is not `https`.

### Example: start a T3 Code thread for each question

This was read from T3 Code's source at commit `033208f` (server 0.1.18). Nobody has run
Phoebe against a T3 Code server yet.

In T3 Code, create a scheduled task with the schedule **On webhook**. T3 Code gives the
task a URL whose path holds a token. Anyone with the URL can start the task. Then:

1. Turn on **Require signature**. Put a secret of your own in it, and
   `x-phoebe-signature-256` in the header field. Leave the hex encoding and the `sha256=`
   prefix as they are.
2. Set the **Duplicate request key** to `{{headers.x-phoebe-delivery}}`, so a notice that
   Phoebe retried runs once.
3. Write the prompt. It is a template that reads the request:

   ```text
   Phoebe is waiting on an answer about {{body.unit.title}} ({{body.unit.url}}).

   Question {{body.question.id}}: {{body.question.text}}

   Put this question to me and wait for what I say. Then call answer_paused with that
   question id and my answer. Do not answer it yourself.
   ```

4. To answer from the thread, add the deployment's MCP server to T3 Code with a session
   made by `phoebe pair --mcp --label t3 --operate`
   ([remote.md](remote.md#agent-clients-over-mcp)).

On Phoebe's side, set the task's URL as `PHOEBE_NOTICE_URL` and the same secret as
`PHOEBE_NOTICE_SECRET`. Use `events: ["paused"]`, since this prompt reads
`body.question` and the other two events have none.

Each notice that arrives starts an agent and costs a model turn on your provider account.
That includes the one `phoebe notice test` sends. T3 Code answers `202` when it accepts
the request, which says nothing about how the run went.

## Agent GitHub access (`legacyAgentGitHubToken`)

| Field                    | Default | Meaning                                                                                                                                                       |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `legacyAgentGitHubToken` | `false` | Give every agent child `GH_TOKEN`. Turn it on only while a prompt override still runs `gh` or `git push`. `phoebe doctor` warns on every tenant that sets it. |

Agent children get no GitHub credential. `GH_TOKEN` and `GITHUB_TOKEN` stay out
of the agent's environment, even when a kind's `agentEnv` names them. The agent
reads and writes GitHub through the unit tools on the engine's `phoebe` MCP
server, and those tools act only on the unit the agent is working. The agent
commits in its worktree, and the engine pushes the branch and opens the PR after
the agent exits.

The hub clone holds no credential either. Its remote URL is the bare
`https://github.com/<owner>/<repo>.git`, so an agent that reads `.git/config`
finds no token. The engine authenticates its own `git fetch`, `git push` and
`git ls-remote` one command at a time. It hands each of those git processes the
token as an `http.extraheader` through `GIT_CONFIG_*` variables, which keeps the
token off the command line and out of git's error messages. Nothing is written
to disk. If a clone from an earlier version has a token in a remote URL, the
engine rewrites that URL without the token on its next start and logs which
config keys it changed. The rewrite runs with the origin clone, so a pipeline
whose scheduled kinds all declare `workspace: "scratch"` skips it and leaves an
existing tokenised remote in place.

The `` !`…` `` expansions in a prompt template still get `GH_TOKEN`. The engine
runs them before it starts the agent. The shipped prompts do not need it: they use the
[variables that read GitHub](#prompt-variables-that-read-github).

A prompt override written for an earlier version may tell the agent to run
`gh pr create`, `gh issue comment` or `git push`. Under the default those
commands fail for lack of a token. Move the override to the unit tools the
shipped prompt names. Until then, set `legacyAgentGitHubToken: true` in that
tenant's `phoebe.config.ts`. The setting has no environment variable. A
prompt-injected agent that holds `GH_TOKEN` can do anything the token can do
in the repo, so remove the setting once the override is fixed.

A custom kind whose own prompt still runs `gh` can set `legacyAgentGitHubToken:
true` on its definition instead, which hands `GH_TOKEN` to that kind's agents
only ([`work-kinds.md`](work-kinds.md#declared-keys-requiredenv-and-agentenv)).

## A container for one tenant (`container`)

> **Not ready for general use.** Phoebe builds the image, starts the container and runs the
> tenant's units in it. Parts are still missing. The `bench`
> [catalog kind](work-kinds.md#commands-and-files-ctxexecution) cannot run there.
> `phoebe doctor` warns about a tenant that sets the block. Leave it out until a release
> says it is ready.

```ts
container: { dockerfile: "docker/dev.Dockerfile", target: "dev", group: "node" },
```

or

```ts
container: { devcontainer: ".devcontainer/devcontainer.json" },
```

| Field          | Default        | Meaning                                                                                                                      |
| -------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `dockerfile`   | none           | The Dockerfile to build, relative to the repository root. It cannot contain `..`. Set this or `devcontainer`.                |
| `devcontainer` | none           | The [`devcontainer.json`](#build-from-devcontainerjson) to build, relative to the repository root. Set this or `dockerfile`. |
| `target`       | the last stage | The build stage of `dockerfile` to use. For a `devcontainer.json`, set `build.target` in that file.                          |
| `group`        | none           | A group in the image that each unit's user joins, for files that only the group can use.                                     |

The block goes in the tenant's own config, for a workspace tenant and for a tenant that
runs alone. A workspace root cannot declare it, and it has no environment variable.
Without the block, units run in the shared container as they always have.

**`phoebe start` builds the tenant's image.** Once the deployment is up, it downloads
`defaultBranch` from `repoUrl` into a temporary folder and builds the Dockerfile there,
with the repository root as the build context. It never uses your checkout or another
branch, so whoever can merge to the default branch decides what the build runs on the
host. The download uses the `GH_TOKEN` in the tenant's `.env`, or your own git sign-in when
there is none. The host needs git, network access to the repository, and Docker with
Buildx. Submodules are not downloaded.

Phoebe then adds the runner, a Node of its own and the provider CLIs under `/opt/phoebe`.
It copies the CLIs from the deployment's image, out of the folders where the scaffolded
Dockerfile installs them, so `container/Dockerfile` stays the one place that pins their
versions. Phoebe replaces the image's `ENTRYPOINT` and clears its health check.
Move any setup the entrypoint did to the Dockerfile or to `installCommand`. The variables that
the image sets with `ENV` reach every command a unit runs, unless Phoebe sets the same one.

The tenant's image needs glibc 2.28 or newer on x64 or arm64, and git, `bash` and CA
certificates. Alpine and distroless images do not work. The runner checks this when it
starts. If git, `bash`, the certificates or the `group` is missing, it stays up but runs no
units, and `phoebe start`, `phoebe status` and `phoebe doctor` name what to add. An image with no shell at all cannot run that check, so
Docker reports that `/bin/sh` is missing.

A later `phoebe start` builds the image again in these cases:

- There is no image yet.
- The Dockerfile changed on the default branch, or `dockerfile`, `devcontainer` or `target` in
  this block did. For a `devcontainer.json`, a change to the file, the Dockerfile it names or
  its lock file counts.
- The deployment's image changed, or the installed Phoebe did.
- You pass `--build`. Do that when only a file that the Dockerfile copies, or a Feature kept in
  the repository, has changed.

Each tenant's image is built by itself. When one fails, the deployment and the other
tenants' images are not affected. `phoebe start` names the tenant and the reason, and exits
with 1. If that tenant has an image from before, its container starts from that one.

Until you run `phoebe start`, units keep using the image they have. When the Dockerfile, the
`devcontainer.json` or its lock file changes on the default branch, `phoebe status` and
`phoebe doctor` say that the image is out of date. They say the same while a container finishes its
units before it is replaced. Run doctor in the deployment's container, because on the host it cannot
see this. Neither command notices a change to the deployment's image or to the installed Phoebe.

**`phoebe start` then starts the tenant's container.** This needs Docker Engine 28.0 or newer
and Docker Compose 5.6.0 or newer. `phoebe start` refuses an older one before it starts
anything.

- The first tenant that gets a container makes a running deployment restart once. `phoebe
  start` says so and exits with 1. Run `phoebe stop` and then `phoebe start`. If the
  deployment is stopped when you add the block, one `phoebe start` is enough.
- To add a later tenant, run `phoebe start` while the deployment runs. It starts that
  tenant's container and restarts nothing else.
- When a tenant's image or settings changed and its container runs, `phoebe start` replaces the
  container without cutting off its units. It builds first. The tenant then starts no new units,
  and those that run get up to an hour to finish. Units that take longer are cut off and start
  again from scratch in the new container. Other tenants keep working. `phoebe start` waits for
  all of this. If you interrupt it, run it again, because the tenant may have no container until
  you do.
- If you add the block while Phoebe runs, the units that are running finish in the shared
  container. The tenant starts no new ones until `phoebe start` has started its container.
- `phoebe stop` stops the deployment first, so that units can finish, and then the tenants'
  containers.
- When you remove the block, the next `phoebe start` removes the container, with any unit
  still in it. It keeps the volume. To delete that too, use `docker volume rm`.

Use `phoebe start` and `phoebe stop` for such a deployment. A plain `docker compose up -d` leaves
out what the tenants' containers need, so their tenants start no units. An engine that
`docker compose run` starts cannot reach them either.

**Start** and **Stop** in the companion do the same as the two commands, with one exception. For an
install in WSL, the companion does not build these images or start these containers. It starts the
deployment and names each such tenant. Run `phoebe start` in a terminal of that distro.

`phoebe start` writes two things to the deployment directory, and `.gitignore` covers both:

- `container/compose.tenants.yml`, the Compose file for the tenants' containers. It is
  written again at each start and holds no secret values. Phoebe never changes your
  `compose.yml`.
- `PHOEBE_CONTAINER_SECRET` in the deployment's `.env`, once. Phoebe works out each tenant's
  key to its container from it. If you delete the line, the next start makes a new secret,
  and the deployment has to stop and start once more.

Each tenant's container has a volume of its own, which holds its copy of the repository and
its units' home folders. It is on two networks that no other tenant is on. One reaches the
internet. The other links it to the deployment's container, or to the Tailscale
[sidecar](remote.md) if there is one, and cannot reach the host. `/dev/shm` there may
hold 1 GB, where Docker's default is 64 MB.

The container has no memory or CPU limit unless the root config
[sets one](#limits-for-tenants-containers-containers). `phoebe doctor` warns when there is no
memory limit.

**Upgrade the installed Phoebe before you set it.** The installed `phoebe boot` asks the
engine whether it supports `container`, and it does not start the tenant on an engine that
does not. A Phoebe from before this setting does not ask. With an engine that is also too
old, it ignores the block and runs the tenant's units in the shared container.

A tenant that sets `container` never runs in the shared container. When you add the block
to a running tenant, its pipelines finish the unit in flight and start no more.
`phoebe bench select` and `phoebe bench run` refuse the tenant, because trials run in the
shared container. Remove the block and the tenant runs there again.

Phoebe refuses the block in these cases, and each message says what to change:

- The `deployment` block sets `startCommand`, `stopCommand` or `stopNowCommand`. Those
  commands replace Docker Compose, which has to start the tenant's container. For a
  workspace tenant this is the root config's `deployment` block. The
  [host knobs](#host-knobs) are fine beside `container`.
- The tenant sets [`legacyAgentGitHubToken`](#agent-github-access-legacyagentgithubtoken).
- A provider that the tenant's kinds run on has no key or token. A login file does not
  count, because it does not work in the tenant's container. The message names the
  variable to set.
- The Claude key is one that the [credential proxy](trust.md#credential-proxy) cannot carry,
  because an agent in the tenant's container never gets the real key. `providerEnv.claude` has
  to name `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`. If
  `~/.claude/settings.json` in the engine's container sets a gateway as `ANTHROPIC_BASE_URL`,
  set the same `ANTHROPIC_BASE_URL` in the tenant's `.env`.
- A scheduled custom or catalog kind does not set
  [`usesExecutionBackend`](work-kinds.md#commands-and-files-ctxexecution) on its
  definition, or sets `legacyAgentGitHubToken` there. The five built-in kinds are fine.
  The linked section names the catalog kinds that can run there.
- The engine does not support the setting. Move `engine` to a version that does.

`phoebe boot` leaves such a tenant stopped and logs the reason. The other tenants keep
running. A missing or unusable key and a refused kind are the exceptions, because the engine
finds them when it starts. It exits with the message, as it does for any tenant without a
provider key. `phoebe doctor` reports all of them.

Shell blocks in a tenant's prompts get no `GH_TOKEN` there. A block that calls `gh` fails the
unit, and the message names the
[prompt variable](#prompt-variables-that-read-github) to use instead.

A unit there can [pause on a question](#questions-for-a-person-paused-units) and resume, also
after its container was rebuilt. Resuming the agent's session needs `tar` in the image.
Without it, a fresh run takes over the paused work.

When the container goes down, the tenant waits for it and Phoebe reconnects by itself.
[When a tenant's own container goes down](operating.md#when-a-tenants-own-container-goes-down)
says what happens to the units that were running, and how to find out what is wrong.

The setting does not isolate a custom kind. A custom kind's own code runs in the engine
process, beside the engine's secrets, whether or not the tenant sets `container` and
whatever the kind declares.

### Build from `devcontainer.json`

Phoebe builds the file with the official
[Dev Containers CLI](https://github.com/devcontainers/cli), at a version that each Phoebe release
pins. It runs the CLI with `npx`, so the host also needs npm and access to the npm registry. The
build uses these fields:

- `image`
- `build`, with `dockerfile`, `context`, `args`, `target` and `cacheFrom`. The older top-level
  `dockerFile` and `context` work too.
- `features` and `overrideFeatureInstallOrder`. The versions in `devcontainer-lock.json` are used
  when the repository has that file.
- `containerEnv`. Units get these variables.

Nothing else in the file has an effect. Phoebe runs none of its commands, such as
`postCreateCommand`, so put what they do in the Dockerfile or in `installCommand`. Each build
prints the ignored fields it found, apart from those that only an editor reads, such as
`customizations`.

`${localEnv:NAME}` reads as empty, or as the default the file gives. The CLI gets only the
variables that Docker needs, so a repository cannot copy your tokens into an image. A
`containerEnv` value that refers to the workspace folder, to `${containerEnv:NAME}` or to
`${devcontainerId}` is left out and listed with the ignored fields, because it has no fixed value
in the image.

Phoebe refuses a file with any of these, and the message names the field and the fix:

- `dockerComposeFile`. A tenant has one container.
- `build.options`. They can give the build access to the host.
- A path that leads outside the repository, in `build.dockerfile`, `build.context` or a local
  Feature. A link that leads there counts as well.

## Pipelines

This section is the field reference. For the model, meaning why a pipeline is a
separate process, how pipelines are supervised, and the intake example the design was
validated against, read [`pipelines.md`](pipelines.md).

Declaring `pipelines` is how you tune the pipeline a tenant already has, or add a
second one beside it. An `intake` pipeline can file issues from somewhere else every 15
seconds while `work` keeps its five-minute cadence.

```ts
pipelines: {
  work: { order: ["conflicts", "checks"], concurrency: 2 },
  intake: { pollIntervalMs: 15_000, kinds: { slack: "./kinds/slack.ts" } },
},
```

Names are lowercase `[a-z][a-z0-9-]*`, at most 32 characters. That is the
custom-kind charset, so `#` can never appear in one. The block is tenant-only. A
workspace root declaring it is a config error, since a root says which tenants
exist, not what work happens inside one.

| Knob             | Default  | Hot? | Meaning                                                                                                                                                                                                                                                                                                             |
| ---------------- | -------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `order`          | `[]`     | cold | Priority, not membership. Named kinds are polled first, in this sequence; every other kind this pipeline owns follows in declaration order. An unknown name is a boot error.                                                                                                                                        |
| `kinds`          | `{}`     | cold | This pipeline's [per-kind tuning blocks](#per-work-kind-overrides) and [custom-kind declarations](#custom-work-kinds) in one flat namespace, the same shape the deprecated top-level `workKinds` has.                                                                                                               |
| `concurrency`    | `1`      | cold | How many units this pipeline may hold in flight at once. A pass tops the pipeline up to this many and waits on whichever comes first: a unit finishing, or the poll interval. `--run-once` pins it to 1. Also the input the fleet's [slot cap](#concurrency-the-pipelines-knob-and-the-fleets-cap) is derived from. |
| `pollIntervalMs` | `300000` | cold | Idle poll cadence. **Outranks `PHOEBE_POLL_INTERVAL_MS`**; the env var is the fallback for a pipeline that declares nothing, and the default applies when neither does.                                                                                                                                             |
| `disabled`       | `false`  | hot  | Operator off-switch for this pipeline.                                                                                                                                                                                                                                                                              |
| `priority`       | `0`      | hot  | Tenant-local scheduling priority for a contended [slot](#concurrency-the-pipelines-knob-and-the-fleets-cap); higher wins, ties keep their place in the queue.                                                                                                                                                       |
| `spend`          | none     | hot  | This pipeline's [spend limits](#spend-limits-spend), weighed against its own history apart from the tenant's.                                                                                                                                                                                                       |

Hot means the supervisor acts on a change without relaunching the pipeline. Cold
knobs relaunch it. `disabled` is hot at all three scopes: tenant, pipeline, and
[kind](#per-work-kind-overrides). The supervisor reads that shape by asking the
engine — `phoebe pipelines` prints this tenant's pipelines as JSON, and the hot knobs
are exactly what its per-pipeline fingerprint leaves out
([architecture.md](architecture.md#asking-the-engine-which-pipelines-a-tenant-has)).
It spawns one child per pipeline and relaunches a pipeline when its own cold config moves
([Supervising pipelines](architecture.md#supervising-pipelines)). `priority` and
`concurrency` are live in the broker (below). A pipeline's `disabled` is validated and
listed — `phoebe status` shows the pipeline as `(disabled)` — but not yet acted on; the
ticket that switches a pipeline off comes later. A kind's
`disabled` is live now, since it is what took over from omission.

Everything a unit is given is its own: its worktree lease, its scratch
directory, its read-only tree, and the prefix on its children's output. Two
units of one pipeline that want the same worktree do not fight over it — the second
finds the first's lease, logs who holds it, and comes back next cycle. What
raising `concurrency` still costs you is throughput on kinds that genuinely
want one tree: they will take turns rather than run together.

**A kind belongs to at most one pipeline.** Two pipelines naming or declaring the
same kind is fatal for the tenant at load. The pipelines are separate processes and
would race each other over the same PR. Kinds nobody claims fall to `work`,
which is what makes `order` mean priority and nothing else in a tenant with one
pipeline.

### Concurrency: the pipeline's knob and the fleet's cap

Two ceilings, and neither negotiates with the other. `concurrency` bounds what a
pipeline will admit; the bootstrapper's slot broker bounds what the container will run
at once. What runs is whatever both allow.

The cap is derived rather than fixed: `max(concurrency)` across the live pipelines. A
pipeline's declared concurrency is reachable when nothing else is working, and the cap
still binds across pipelines. Every pipeline at the default 1 derives 1, which is the fleet
Phoebe has always run. `deployment.slotCap` replaces the derived number, and
`PHOEBE_DEPLOYMENT_SLOT_CAP` replaces that — either wins even when it is lower,
because the operator knows the machine and the tenant does not. A pipeline
declaring more than the cap is not rewritten to fit; it queues, and boot says so
on one line:

```
[phoebe] boot: slot cap 2 — PHOEBE_DEPLOYMENT_SLOT_CAP=2 replaces max(concurrency)=4; floorBudget=1; declaring more than the cap and queuing for it (not clamped): acme/gadget:work(4)
```

The cap is recomputed on a reconcile that reshapes pipelines, never on a hot edit: a
granted slot cannot be recalled, so the number moves only when the supervisor is
already draining and respawning.

**The slot floor.** A pipeline holding no slot with work waiting is _starved_, and one
long unit elsewhere can keep it that way for as long as that unit runs. Such a
pipeline is granted one slot over the cap. `deployment.slotFloorBudget` /
`PHOEBE_DEPLOYMENT_SLOT_FLOOR_BUDGET` (default 1) is
how many of those over-cap grants may exist at once across the container, so the
worst case is `cap + floorBudget` — two numbers, both in the boot line. Set it to
0 for a hard ceiling, and accept what that costs a starved pipeline.

**Who is served next.** The queue is served oldest waiter first — the tenant whose
waiter has been queued longest goes next — and `priority` orders that tenant's
pipelines against each other: higher first, ties in the order they asked. Tenant-local
by design — `priority: 100` means "ahead of my other pipelines", never "ahead of
everyone else's repo" — and re-read every poll, so an edit lands on pipelines already
queued without relaunching anything. Starving a low-priority pipeline for as long as
something higher is contending is what the knob is for. Turns are taken per
**pipeline**, not per tenant: declaring three pipelines is declaring three independent
streams, and they queue as three. Nothing rotates on top of that either. One pipeline
that queues several waiters at once is served for all of them before a tenant that
asked later, and what moves a pipeline waiting behind them is the slot floor, not its
place in the queue.

### Choosing a pipeline: `--pipeline`

The engine child takes `--pipeline <name>`. Absent the flag, the pipeline is `work`.
An unknown name exits with an error before any GitHub call. The flag resolves
the pipeline into the flat fields the rest of the engine reads (`workOrder`,
`workKinds`, `promptFiles`, the cadence and the run budget), so nothing
downstream has to know pipelines exist. `--run-once` and `--dry-run` take it
too. `phoebe --run-once --dry-run --pipeline intake` previews that pipeline's
would-pick and nothing else.

### What a pipeline owns on disk

Two pipelines are two processes sharing one tenant's clone and one `state/` dir, so
each owns a slice of both rather than the whole thing.

| Thing                          | Owned by                                                                                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state/<pipeline>/status.json` | The pipeline alone. The deployment report carries every pipeline's, one cell each.                                                                                                                                       |
| Stdout lines                   | Tagged `[<deployment>:<owner>/<repo>:<pipeline>]`, including `work`'s and the agent's. Match it as a prefix, not a fixed string.                                                                                         |
| The four tracker sweeps        | Scoped to the kinds the pipeline schedules, so two pipelines cover every object exactly once. A pipeline scheduling none of a sweep's kinds skips it.                                                                    |
| The origin clone               | Shared. Cloned once, the first clone serialized by a lock under `state/`; a pipeline whose kinds all declare `scratch` never clones at all.                                                                              |
| A worktree                     | Leased with `git worktree lock`, reason `pipeline=<name>#<kind>:<ref> pid=<n>`. A tree anyone else leases — another pipeline, or a sibling unit — is left alone and its unit waits a cycle.                              |
| A unit's directories           | `scratch/<kind>/<ref>` and `worktrees/readonly/<kind>/<ref>`, the ref percent-encoded, and `~checkout-<n>` beside them for a checkout its kind asks for. One unit alone; created when first read, removed with the unit. |

A lease outlives the process that took it, so a pipeline breaks its own leases at
boot and never anyone else's — it reads the pipeline segment of the reason and
ignores the rest. If you find a locked worktree and no engine, the reason string
names the pipeline _and the unit_ that left it; `git worktree unlock` it by hand or
let that pipeline's next boot do it.

Every line a unit's children print carries that unit:
`[<deployment>:<owner>/<repo>:<pipeline>][<kind> <ref>]` on git and install output,
and the same with `[<provider>]` after it on the agent's. Match it as a prefix.

### Deprecated top-level aliases

`workOrder`, `workKinds` and `promptFiles` still work, so an existing config
needs no edit. They resolve as `pipelines.work.*`, with one deprecation warning
at load. Declaring both sides of a pair is an error, not a merge.

| Deprecated          | Now                                      |
| ------------------- | ---------------------------------------- |
| `workOrder`         | `pipelines.work.order`                   |
| `workKinds`         | `pipelines.work.kinds`                   |
| `promptFiles.<key>` | `pipelines.work.kinds.<kind>.promptFile` |

`phoebe migrate` moves them for you, once the ref flip that brought you an
engine which knows `pipelines` has settled — see
[upgrading.md → moving the work fields](upgrading.md#moving-the-work-fields-into-pipelineswork).

One behaviour did change with them. `order` is priority-only, so **omitting a
kind no longer disables it**. A kind absent from `order` runs after the named
ones. Set `kinds.<name>.disabled: true` instead. A config whose `workOrder`
already listed every kind, which covers the shipped default and every config
`phoebe init` writes, behaves exactly as before.

## Risk rules (`risk`)

A `risk` block has the engine grade every pull request Phoebe opens as low, medium or
high risk:

```ts
risk: {
  high: ["src/scheduler/**", ".github/workflows/**"],
  low: ["docs/**", "**/*.md"],
  lowMaxLines: 200,
},
```

The grade is a label, `phoebe:risk-low`, `phoebe:risk-medium` or `phoebe:risk-high`, and
one line at the end of the pull request body. With no block the engine grades nothing.
There are no built-in patterns.

| Field         | Default | Meaning                                                                                    |
| ------------- | ------- | ------------------------------------------------------------------------------------------ |
| `high`        | `[]`    | Glob patterns. A pull request that touches one matching path is high.                      |
| `low`         | `[]`    | Glob patterns. A pull request is low only when every path it touches matches one of these. |
| `lowMaxLines` | `200`   | The most added plus deleted lines, over the whole diff, that a low pull request may have.  |

Every other pull request is medium. A path that matches both lists counts as high. A
renamed file counts under its old path and its new one. A binary file counts no lines.

A pattern has to match the whole path from the repository root, so `package.json` names
the root one only and `**/package.json` names all of them. `*` and `?` stop at a `/`, and
`**` as a whole path segment crosses them. A wildcard also matches a name that starts with
a dot. `{a,b}` matches either word and `[abc]` matches one of those characters. A bracket
group matches its own text too, so `app/[id]/**` covers a route folder named `[id]`. A
backslash makes the next character literal. Other forms, such as `!(a)` and `@(a|b)`, are
read as plain text.

The block belongs to the tenant. No work kind can set its own, and a `risk` block on a
workspace root is a config error. An unknown field, an empty pattern, or a `lowMaxLines`
that is not a positive whole number is a config error that names the field.
`PHOEBE_RISK_LOW_MAX_LINES` sets `lowMaxLines` from the environment. It does nothing on a
tenant with no `risk` block. The lists are file-only.

[Risk grades](work-kinds.md#risk-grades) says when a pull request is graded and how a
dependency pull request and a pre-review count.

## Spend limits (`spend`)

A `spend` block puts limits on what a tenant, or one of its pipelines, spends.
It goes on the tenant config, on `pipelines.<name>`, or both:

```ts
spend: {
  warn: { usd24h: 20, tokens7d: 50_000_000 },
  ceiling: { usd24h: 40, usd7d: 150 },
},
pipelines: {
  observe: { spend: { ceiling: { usd7d: 10 } } },
},
```

With no block there are no limits. Each of `warn` and `ceiling` holds any of
four limits, all positive numbers:

| Limit       | Counts                                  |
| ----------- | --------------------------------------- |
| `usd24h`    | API spend in dollars, last 24 hours     |
| `usd7d`     | API spend in dollars, last 7 days       |
| `tokens24h` | Input plus output tokens, last 24 hours |
| `tokens7d`  | Input plus output tokens, last 7 days   |

`usd` counts only what an API key was billed. A Claude subscription reports a
list-price estimate that nobody paid, and that estimate never counts toward a
limit. `tokens` counts every provider, cached tokens left out. The windows roll:
they are the same last 24 hours and last 7 days the deployment report's history
summary sums. There is no calendar month.

A ceiling below its matching warning limit is a config error naming both. A
`spend` block on a workspace root is a config error too, since a root runs no
work.

**How a ceiling holds.** The bootstrapper weighs the limits whenever it sums the
unit history: at boot, when a pipeline records a unit, and hourly. Tenant and
pipeline limits apply apart. A tenant's figures are the sum of all its
pipelines', and its ceiling covers every one of them. A pipeline's ceiling
covers that pipeline alone. Once a ceiling is reached, each pipeline it covers
admits no new unit. Units already running finish. A held observer also refuses
a manual run (`phoebe observe`, `POST /api/observe`) and names the ceiling.

**How a hold lets go.** On its own, as spend ages out of the window. The
deployment report carries each cell's hold, with the limit, what the window
holds, since when, and an estimated `releaseAt`. The bootstrapper weighs the
limits again at that moment rather than waiting for the hourly tick. An edit
that raises or removes the ceiling lets it go at once. `spend` is hot, so the
edit relaunches nothing. There is no resume command.

The report also lists, on each cell, the warning limits it has reached and
every limit that covers it beside what its window holds now.

**What a bench counts.** A bench the
[`bench`](work-kinds.md#bench-measure-a-prs-prompt-and-model-against-the-default-branch-opt-in)
kind runs counts in full. Its unit record holds every agent run of its trials
and its judge. `phoebe bench run` from the shell writes no unit record, so it is
neither counted nor limited. The limits are weighed when a unit record is
written. A bench in flight therefore finishes, and one bench can take the spend
past a ceiling. A held pipeline admits no bench, so a PR labelled `phoebe:bench`
keeps its label and is benched once the hold lifts. A pending
[default-model bench](work-kinds.md#default-model-bench) waits the same way.

Some of a cut-off bench's spend is not counted. When the run budget cuts a bench
off, its record holds the runs of the trials that had finished. It leaves out the
trial still in flight, along with that trial's judge run. When the engine process ends mid-bench, the
unit is abandoned. An abandoned unit's record has no agent runs, so none of that
bench's spend counts.

**Where a limit shows.** A warning limit reached puts a warning badge on the
console rail and a `spend warning:` line under the pipeline in `phoebe status`,
and the companion sends one `spend-warning` alert. Work goes on. A ceiling
holding puts an error badge on the rail and a `spend ceiling:` line that reads
"held until about <time>", the companion sends a `spend-ceiling` alert, and
`phoebe status --check` exits 1 until the hold lifts. The overview's 7-day card
and the fleet stats page show each limit next to the figure it is weighed
against. Nothing is filed on GitHub.

The tenant's eight limits answer to `PHOEBE_SPEND_<LEVEL>_<LIMIT>`, such as
`PHOEBE_SPEND_CEILING_USD24H` ([the catalogue](#the-catalogue)). A pipeline's
block is file-only, like the rest of `pipelines`.

## Work order

Priority within one pipeline. Put janitor kinds first so open PRs are unblocked
before new issues are started, and `research` last so net-new code advances
before research tickets.

| Field       | Default | Meaning                                                                        |
| ----------- | ------- | ------------------------------------------------------------------------------ |
| `workOrder` | `[]`    | **Deprecated alias** for [`pipelines.work.order`](#pipelines). Still honoured. |

See [`work-kinds.md`](work-kinds.md).

## Providers & models

| Field             | Default                                                                                                                                                                                                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultProvider` | `"claude"`                                                                                                                                                                                                    | Which agent CLI to drive: `claude`, `cursor`, `codex`, `pi`, `opencode`, `antigravity`, or `grok`. The image has to install it; see [Adding a provider after init](#adding-a-provider-after-init).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `defaultModels`   | `{ claude: "claude-sonnet-5-6", cursor: "composer-2.5", codex: "gpt-5.4-mini", pi: "anthropic/claude-sonnet-5-6", opencode: "anthropic/claude-sonnet-5-6", antigravity: "gemini-3.1-pro", grok: "grok-4.7" }` | Per-provider model. Merged key-by-key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `defaultEfforts`  | `{}`                                                                                                                                                                                                          | Per-provider reasoning effort, merged key-by-key. `claude` takes it as `--effort`, one of `low`, `medium`, `high`, `xhigh`, `max`. `pi` takes it as `--thinking`, with the same levels plus `off` and `minimal`. `opencode`, `antigravity` and `grok` take the levels their model offers, and a level the model does not list fails the run. A model with no effort setting runs without one, and the log says so. `cursor` and `codex` ignore it. A provider left unset gets **no** effort level, so its CLI default stands.                                                                                                                                                                                                                                                                                                                         |
| `providerEnv`     | `{ claude: "ANTHROPIC_API_KEY", cursor: "CURSOR_API_KEY", codex: "CODEX_API_KEY", pi: "ANTHROPIC_API_KEY", opencode: "ANTHROPIC_API_KEY", antigravity: "GEMINI_API_KEY", grok: "XAI_API_KEY" }`               | Env var holding each provider's API key. This is the only key the agent child inherits for the active provider. If a pipeline's provider has no value in its var, the pipeline does not boot and `phoebe doctor` fails its `provider-key` check. Codex reads its key only from `CODEX_API_KEY`, so a Codex agent gets the key under that name too, whichever var `providerEnv.codex` names. Antigravity reads only `GEMINI_API_KEY`, and Grok only `XAI_API_KEY`, and their agents get the key under those names in the same way. Grok can also sign in [from a file](#grok), with no key. Earlier versions defaulted `providerEnv.codex` to `OPENAI_KEY`. While `CODEX_API_KEY` is unset, a set `OPENAI_KEY` still counts, and doctor's `provider-key` check asks you to rename it. For Pi on another vendor's model, see [Running Pi](#running-pi). |
| `workKinds`       | `{}`                                                                                                                                                                                                          | **Deprecated alias** for [`pipelines.work.kinds`](#pipelines); still honoured. Per-work-kind overrides, e.g. `{ reviews: { provider: "claude", model: "claude-haiku-4-5", effort: "low" } }`. Keys are the work kinds — a built-in name is a tuning block, any other name declares a tenant-authored kind, described below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

`PHOEBE_DEFAULT_PROVIDER` (permanent alias `PHOEBE_AGENT`), `PHOEBE_MODEL`, and
`PHOEBE_EFFORT` set the same three leaves for one run, without editing the
config. `model` and `effort` are the config fields those two names address:
`defaultModels` and `defaultEfforts` are the per-provider floor under them.

The default became `claude` in 0.17.0. Before that it was
`cursor`, and a config that never named a provider ran Cursor. `phoebe upgrade`
writes `defaultProvider: "cursor"` into such a config, so the deployment keeps
the agent its image installs. If you move `engine.ref` by hand instead, run
`phoebe migrate` to make the same edit, or set `defaultProvider` yourself.

### OpenCode

`opencode` runs `opencode acp` and talks to it over the
[Agent Client Protocol](https://agentclientprotocol.com). OpenCode can run models
from many vendors, so a model is named `vendor/model`. The default is
`anthropic/claude-sonnet-5-6`, on `ANTHROPIC_API_KEY`. To run another vendor's
model, name the model and that vendor's key variable:

```ts
defaultProvider: "opencode",
defaultModels: { opencode: "mistral/mistral-large-latest" },
providerEnv: { opencode: "MISTRAL_API_KEY" },
```

Put the key in `.env`. The scaffolded `container/compose.yml` passes a fixed list
of variables into the container, so add a new name to its `environment:` as well.
The agent gets that one key and no other provider's.

Before you run OpenCode, know that:

- It has not yet run a full unit in a container with a real key. A maintainer will
  tick the box on [#1248](https://github.com/JesusFilm/phoebe/issues/1248) after
  that run.
- It also loads MCP servers and settings from the repository's own OpenCode
  config, `opencode.json` and `.opencode/`. Phoebe's unit tools are added beside
  them.
- Its own default model is a free one that OpenCode hosts. Phoebe never uses it,
  because it sets the model on every run. A run whose model OpenCode does not
  offer fails before the prompt is sent, and the error lists the models it does
  offer. A missing model usually means the key variable is empty or belongs to
  another vendor.
- Its real key is in the agent's environment, as Cursor's is. The
  [credential proxy](trust.md#credential-proxy) does not cover it.

`providerEnv.opencode` and `providerEnv.pi` default to the variable Claude Code
uses. Phoebe keeps every variable that `providerEnv` names from custom kinds and
from the repository's install and prompt commands. `ANTHROPIC_API_KEY` is
therefore held back even when `providerEnv.claude` names another variable. If a
kind or a command needs it, point `providerEnv.opencode` and `providerEnv.pi` at
another name too.

After each run, Phoebe runs `opencode export` on the session and records the
tokens, cost, model calls and models it reports. The command gets no provider key and
makes no model call. When it fails or takes more than 10 seconds, or the run's budget
killed the run, the record keeps what OpenCode sent during the run and is marked
incomplete. Those token counts cover the last model call only. A run that starts a subagent with OpenCode's `task` tool is
marked incomplete too, because OpenCode keeps the subagent's usage in a separate
session.

### Antigravity

`antigravity` runs `agy acp`, Google's Antigravity CLI, and talks to it over the
[Agent Client Protocol](https://agentclientprotocol.com). The default model is
`gemini-3.1-pro`, on `GEMINI_API_KEY`:

```ts
defaultProvider: "antigravity",
defaultEfforts: { antigravity: "high" },
```

Put the key in `.env`. A `container/compose.yml` scaffolded before Phoebe had this
provider does not pass `GEMINI_API_KEY` into the container, so add it to
`environment:` there. The agent gets that one key and no other provider's.

Before you run Antigravity, know that:

- It has not yet run a full unit in a container with a real key. A maintainer will
  tick the first box on [#1249](https://github.com/JesusFilm/phoebe/issues/1249)
  after that run.
- It signs in with a Gemini API key only. Google login, Gemini Enterprise and
  Application Default Credentials are not supported.
- It does not check the key when it signs in. A wrong key shows as a failed first
  run, with Google's "API key not valid" in the log. An empty one fails `phoebe doctor`'s `provider-key` check.
- The effort values depend on the model. `gemini-3.1-pro` offers `low` and `high`,
  and any other value fails the run with a message that lists the two.
- Its units cannot pause. They are not offered `ask_human`, and a `plan` kind that
  resolves to `antigravity` fails at boot.
- Its token counts are a lower bound on any run that calls a tool, and the unit's
  record marks them incomplete. Nobody has recorded whether they cover the whole
  run or its last model call.
- Its real key is in the agent's environment, as Cursor's is. The
  [credential proxy](trust.md#credential-proxy) does not cover it.

`GEMINI_API_KEY` is now a provider key, so Phoebe keeps it from custom kinds and
from the repository's install and prompt commands. That holds even when
`providerEnv.antigravity` names another variable, because `agy` reads no other
name. If a kind or a command needs a Gemini key of its own, give that key another
name.

The Dockerfile block pins a version, a build number and a SHA-256 for each
architecture, and nothing updates the CLI at run time. The companion moves all four
together. It can only move to the newest version, because that is the only one
Google publishes a checksum for. To move the pin by hand:

1. Read `version`, `url` and `sha512` from the two manifests that Antigravity's own
   installer uses,
   [linux_amd64.json](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json)
   and
   [linux_arm64.json](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json).
   The build is the number after the version in `url`.
2. Download both tarballs. Compare `sha512sum` of each with its manifest, then take
   its `sha256sum`.
3. Set `ANTIGRAVITY_VERSION`, `ANTIGRAVITY_BUILD`, `ANTIGRAVITY_SHA256_X64` and
   `ANTIGRAVITY_SHA256_ARM64`, and rebuild with `phoebe start --build`.

### Grok

`grok` runs `grok agent stdio`, xAI's Grok CLI, and talks to it over the
[Agent Client Protocol](https://agentclientprotocol.com). The default model is
`grok-4.7`. It runs on a Grok subscription. A person signs in once, and later
runs use that sign-in with no browser.

```ts
defaultProvider: "grok",
defaultEfforts: { grok: "high" },
```

Grok keeps the sign-in in one login file, `/home/phoebe/.grok/auth.json`. Keep it on a named
volume. Without that volume, recreating the container loses the sign-in.

1. Install Grok in the image, with `phoebe init --providers grok` or
   [its block](#adding-a-provider-after-init). The block creates
   `/home/phoebe/.grok` with the right owner, so do this before you create the
   volume.
2. Add the volume to `container/compose.yml`:

   ```yaml
   services:
     phoebe:
       volumes:
         - phoebe-grok:/home/phoebe/.grok

   volumes:
     phoebe-grok:
   ```

3. From `container/`, build the image, then sign in. Grok prints a link and a
   code to approve in a browser on any machine:

   ```bash
   docker compose --env-file ../.env build
   docker compose --env-file ../.env run --rm --entrypoint grok phoebe login --device-code
   ```

4. Go back to the deployment root with `cd ..`, then start the container with
   `phoebe start`.

If the container is already up and running units on another provider, sign in
from `container/` instead of step 3's second command, then restart it:

```bash
docker compose --env-file ../.env exec phoebe grok login --device-code
docker compose --env-file ../.env restart phoebe
```

Do not use `exec` for the first sign-in when every pipeline runs on Grok. No
pipeline boots without a sign-in, so the container keeps restarting, and each
restart ends the login command.

Before you run Grok, know that:

- It has not yet run a full unit in a container. A maintainer will tick the first
  box on [#1250](https://github.com/JesusFilm/phoebe/issues/1250) after that run.
- The agent can read the login file, refresh token included. The
  [credential proxy](trust.md#credential-proxy) does not cover it.
- Nobody has tested `XAI_API_KEY` with a real key. Phoebe passes it to the
  agent when it is set, and Grok's docs say the login file wins over it. A
  `container/compose.yml` scaffolded before Phoebe had this provider does not
  pass the variable into the container, so add it to `environment:` there.
- Grok loads a repository's own config, hooks, plugins and MCP servers only when
  the folder is trusted, and Phoebe does not trust it. That also stops Grok from
  loading `AGENTS.md` by itself, so Phoebe tells it at the start of each session
  to read the `AGENTS.md` at the repository root and follow it.
- Every run shares the one login file. Grok replaces the refresh token each time
  it refreshes, so do not give a second machine a copy of the file. If runs start
  to fail with "Authentication required", sign in again.
- All the tenants in one container share that sign-in too.

`XAI_API_KEY` is a provider key, so Phoebe keeps it from custom kinds and from
the repository's install and prompt commands. That holds even when
`providerEnv.grok` names another variable, because Grok reads no other name. If a
kind or a command needs an xAI key of its own, give that key another name.

In a unit's record, the cost is what Grok reports for the run. It is marked
`subscription-estimate`, or `api` when the run has a key and no login file. When
Grok does not know the whole cost it reports none, and the record holds `null`.

The Dockerfile block pins a version and a SHA-256 for each architecture, and
nothing updates the CLI at run time. The companion moves all three together. To
move the pin by hand:

1. Read the newest version with `npm view @xai-official/grok version`. The
   platform packages have a `latest` tag of their own, which points at an old
   version.
2. Download both tarballs, `@xai-official/grok-linux-x64` and
   `@xai-official/grok-linux-arm64`. Compare each with the SHA-512 that
   `npm view <package>@<version> dist.integrity` prints, then take its
   `sha256sum`.
3. Set `GROK_VERSION`, `GROK_SHA256_X64` and `GROK_SHA256_ARM64`, and rebuild with
   `phoebe start --build`.

### Adding a provider after init

The engine spawns the provider's CLI by name (`claude`, `agent` for Cursor,
`codex`, `pi`, `opencode`, `agy` for Antigravity, `grok`), so a provider runs only if `container/Dockerfile` installs it.
`phoebe init` writes an install block for each provider you chose
(`--providers`, or its question on a terminal) and none for the others.

To add one later:

1. Copy its block into `container/Dockerfile`. The shipped template
   (`templates/container/Dockerfile` in the `phoebe-agent` package) carries
   all seven, each between a `# phoebe:provider <name>` line and a
   `# phoebe:end-provider <name>` line. Put it beside the blocks you have,
   before `USER phoebe`: the install runs as root. Each block pins its
   version, and Cursor's, Antigravity's and Grok's also pin a sha256 per architecture. Another way to get
   the block is to scaffold into a scratch directory with
   `npx phoebe-agent init --providers <name> /tmp/scratch` and copy it from there.
   The companion's AI harness section does the copy for you when you press
   **Add**.
2. Name it in the config: `defaultProvider`, or `provider` on one kind's
   block. Put its key in `.env` (the `providerEnv` row above).
3. Rebuild the image: `phoebe start --build`.

To drop a provider, delete its whole block, including the
`# phoebe:provider <name>` and `# phoebe:end-provider <name>` lines, then rebuild.
A block that keeps its markers but loses its install lines still counts as an
installed provider.

### Running Pi

`defaultProvider: "pi"` runs [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
as `pi -p --mode json`. Pi has not yet run a full unit in a container. The
driver was written from two recorded runs of the CLI, and
[#1251](https://github.com/JesusFilm/phoebe/issues/1251) tracks the first real
unit.

Pi runs models from many vendors, and a model's name starts with its vendor. The
default is `anthropic/claude-sonnet-5-6`, on the key in `ANTHROPIC_API_KEY`. For
another vendor, set the model and the variable that vendor's key is in:

```ts
defaultProvider: "pi",
defaultModels: { pi: "openai/gpt-5.4" },
providerEnv: { pi: "OPENAI_API_KEY" },
```

The variable has to be one Pi reads for that vendor. The scaffolded
`container/compose.yml` passes the container a fixed list of variables, so add a
line for this one under `environment:` there. A workspace child's own `.env`
needs no such line.

- **One key.** A Pi agent's environment holds the variable `providerEnv.pi`
  names and no other provider's key. The real key sits there, as Cursor's does:
  Pi does not go through the
  [credential proxy](trust.md#credential-proxy).
- **Project files.** Every run passes `--no-approve`, so Pi does not load the
  settings, extensions or MCP servers in a repository's `.pi/` folder. It still
  reads the repository's `AGENTS.md`.
- **Prompt size.** Pi gets its prompt as a command-line argument, as Cursor
  does. A prompt over 120 KiB fails the run before Pi starts.

### Per-work-kind overrides

`workKinds` gives a single work kind its own provider, model, or reasoning
effort — say, a cheap fast model for review feedback while issues keep the
repo default. Each knob resolves independently, most specific wins:

1. per-kind env (`PHOEBE_REVIEWS_MODEL`)
2. per-kind config (`workKinds.reviews.model`)
3. global env (`PHOEBE_MODEL`)
4. the global leaf (`model` / `effort` / `defaultProvider`)
5. repo defaults (`defaultModels` / `defaultEfforts`)

Per-kind _config_ deliberately outranks global _env_: a kind's block is
durable policy that survives a blanket `PHOEBE_MODEL` / `PHOEBE_AGENT`
override; only the kind-specific env var pushes it aside. The env vars are for
testing and agent diagnosis; config is the durable policy.

A kind block speaks for one provider — its explicit `provider`, else
`defaultProvider`. When the run's effective provider differs, the block's
`model` / `effort` stay silent and the per-provider defaults apply, so
provider-specific model names never reach the wrong CLI. That flip can come
from `PHOEBE_AGENT=cursor` when the block omits `provider` (the block then
speaks for `defaultProvider`, which the global env var outranks), or from the
per-kind `PHOEBE_<KIND>_AGENT`, which outranks even an explicit `provider`. An
explicitly-bound block is _not_ flipped by the global `PHOEBE_AGENT` — per-kind
config outranks global env, per the ladder above.

A kind block holds more knobs. They resolve on their own ladders rather
than the provider one.

| Knob           | Default               | Hot? | Meaning                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | --------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `promptFile`   | the kind's own        | cold | Where this kind's prompt template lives, relative to the runtime root. Replaces the [`promptFiles`](#prompt-files) block.                                                                                                                                                                                                                                                                                     |
| `runTimeoutMs` | tenant `runTimeoutMs` | cold | This kind's whole-unit wall-clock budget. Ladder: `PHOEBE_<KIND>_RUN_TIMEOUT_MS`, then this field, then `PHOEBE_RUN_TIMEOUT_MS`, then the tenant field.                                                                                                                                                                                                                                                       |
| `prScope`      | tenant `prScope`      | cold | Which open PRs _this_ janitor scans ([PR-scan scope](#the-array-form-and-per-kind-scope)). Read only by `conflicts`, `checks` and `reviews`. Ladder: `PHOEBE_<KIND>_PR_SCOPE` (enum only), then this field, then the tenant's.                                                                                                                                                                                |
| `pausable`     | the kind's own        | cold | Whether this kind's runs may stop to ask a person a question and resume once answered ([paused units](#questions-for-a-person-paused-units)). On for `issues`, `research`, `reviews`, `dependencies` and `plan`.                                                                                                                                                                                              |
| `stepUps`      | none                  | cold | The settings for the runs that follow a bad run of the same unit. See [Step-ups](#step-ups-stronger-settings-on-a-retry).                                                                                                                                                                                                                                                                                     |
| `preReview`    | `false`               | cold | Have a second agent run read the unit's commits before its pull request opens. See [Pre-review](#pre-review-a-second-reader-before-the-pull-request).                                                                                                                                                                                                                                                         |
| `disabled`     | `false`               | hot  | The only off-switch for a kind. Since `order` is priority rather than membership, leaving a kind out of it no longer stops it running.                                                                                                                                                                                                                                                                        |
| `path`         | the shipped built-in  | cold | **Replace this built-in's definition** with a tenant module (#465), loaded exactly like a [custom kind](#custom-work-kinds)'s. The tuning knobs keep applying to whatever definition lands under the name. `issues: "./kinds/my-issues.ts"` is string sugar for `{ path: … }`. The module's definition must name itself after the key. Same trust posture as any kind module: registering it is executing it. |
| _(any other)_  | —                     | cold | With `path`, the block's remaining root fields are the replacement's `ctx.options` payload. Without `path` they are boot errors — the shipped built-ins never read `ctx.options`.                                                                                                                                                                                                                             |

Unknown kind keys and unknown provider values are boot-time config errors;
`model` and `effort` are unvalidated pass-through strings — the CLIs are the
authority. Blocks for kinds a pipeline does not own are allowed and inert.

A kind's definition may also carry its own `model` / `effort` defaults; they
sit at the repo-defaults rung (between global env and `defaultModels` /
`defaultEfforts`) and, like a providerless block, stay silent when an env flip
moves the run off the default provider.

To run the `claude` provider under a Claude
Pro/Max subscription instead of API-key billing, point `providerEnv.claude` at
`CLAUDE_CODE_OAUTH_TOKEN`. See
[`claude-subscription-auth.md`](claude-subscription-auth.md).

### Step-ups: stronger settings on a retry

`stepUps` names the provider, model and effort for the runs that follow a bad
run of the same unit, so a hard unit gets a stronger model before it is
quarantined. A bad run is one that was unproductive, failed after its agent ran,
or timed out.

```ts
kinds: {
  issues: {
    model: "claude-sonnet-5-6",
    stepUps: [{ model: "claude-opus-5-6" }, { model: "claude-opus-5-6", effort: "high" }],
  },
},
```

A unit's first run uses the block. The run after one bad run uses the first
entry, and the run after two in a row uses the second. A run past the end of the
list uses the last entry.

- An entry holds any of `provider`, `model` and `effort`. A field it leaves out
  takes the block's value, never an earlier entry's. `effort: null` clears the
  effort.
- An entry stands in for the block in the order above, so it outranks
  `PHOEBE_MODEL` and the config's `model`. When its provider is not the one the
  block speaks for, the block's `model` and `effort` do not carry over. Set the
  entry's `model` too in that case, since a config-wide `model` still applies.
- The count is the one that leads to [quarantine](operating.md#running-many-repos-in-one-container).
  A comment from someone else, a new commit or a cleared quarantine resets it, and
  the next run is back on the block's settings. A kind with `stepUps` reads the
  unit's comments once before each run to get the count.
- With `maxUnproductiveRuns` at 3, a unit gets three runs, so at most two entries
  apply. `phoebe doctor` warns about each entry past that in its `step-ups` check.
  The pipeline still boots.
- A step-up's provider needs its key like any other. A missing key stops the
  pipeline from booting and fails doctor's `provider-key` check.
- Step-ups have no environment names. `PHOEBE_<KIND>_MODEL`,
  `PHOEBE_<KIND>_EFFORT` and `PHOEBE_<KIND>_PROVIDER` pin their field on every run
  of the kind, step-up runs included. With the provider pinned, an entry for
  another provider does nothing and the run uses the block's settings. Doctor
  names the fields these names silence.
- On `conflicts`, `checks` and `reviews`, only runs that timed out or failed count.
  A run that finished without fixing the PR writes its watermark as before and
  does not step up the next one.
- A [paused unit](#questions-for-a-person-paused-units) resumes on the provider,
  model and effort it paused on.
- [`phoebe bench`](operating.md#replaying-a-suite-offline-phoebe-bench-run) and the
  `bench` kind measure the first-run settings and ignore `stepUps`.

An inline kind definition has no block, so it sets `stepUps` on the definition,
beside its `model` and `effort`.

### Pre-review: a second reader before the pull request

`preReview` has a second agent run read a unit's commits before its pull request
opens. What it objects to goes back to the implementer once.
[What the pass does](work-kinds.md#pre-review-before-the-pull-request) is in the
work kinds doc. It is off by default.

```ts
kinds: {
  issues: {
    provider: "claude",
    preReview: { provider: "codex" },
  },
},
```

`true` runs the reviewer on the kind's own provider and model. An object names
any of these fields:

| Field        | Default                       | Meaning                                                                        |
| ------------ | ----------------------------- | ------------------------------------------------------------------------------ |
| `provider`   | the kind's                    | The reviewer's provider.                                                       |
| `model`      | the kind's, or the provider's | The reviewer's model.                                                          |
| `effort`     | the kind's, or the provider's | The reviewer's effort. `null` passes none.                                     |
| `promptFile` | the shipped prompt            | A prompt of your own, relative to the runtime root like a kind's `promptFile`. |

- The defaults come from the kind's first-run settings, environment overrides
  included. When `provider` is not the kind's, `model` and `effort` default to
  that provider's `defaultModels` and `defaultEfforts` entries.
- A `model` or `effort` without a `provider` speaks for the provider the kind's
  block does. It is ignored when the environment runs the kind on another one.
- [Step-ups](#step-ups-stronger-settings-on-a-retry) never apply to the reviewer.
- The reviewer's provider needs its key. A missing key stops the pipeline from
  booting and fails doctor's `provider-key` check, as it does for the kind's own
  provider. Its CLI must be [in the container image](#adding-a-provider-after-init) too.
- Only a kind that opens a pull request from an issue takes it: `issues`,
  `research`, `dependencies`, and a custom kind with `unitKey: "issue"` that calls
  `ctx.agent.issueWorkflow`. On `conflicts`, `checks` and `reviews` it is a config
  error.
- It has no environment names.
- [`phoebe bench`](operating.md#replaying-a-suite-offline-phoebe-bench-run) and the
  `bench` kind run no pre-review.

An inline kind definition sets `preReview` on the definition.

### Custom work kinds

Any `kinds` key that is not a built-in name registers a tenant-authored work
kind beside the built-ins (#465 — the reserved `custom` sub-block this used to
require is retired; `phoebe migrate` flattens an old config). This section owns
the field's syntax; what a kind _is_ — the definition object, the `ctx`
surface, the `ref` contract — lives in
[`work-kinds.md` → Writing your own kind](work-kinds.md#writing-your-own-kind),
and a runnable reference in [`examples/custom-kind/`](../examples/custom-kind/).

Each entry takes one of three forms:

```ts
kinds: {
  // 1. Inline definition object — close over any values you need.
  "docs-request": { name: "docs-request", /* … */ },
  // 2. Path sugar for the zero-knob module case.
  "label-echo": "./kinds/label-echo.ts",
  // 3. One flat block: `path`, the same tuning knobs a built-in's block
  //    holds, and — every other root field — the kind's options (`ctx.options`).
  "stale-pr-nudger": { path: "./kinds/stale-pr-nudger.ts", staleDays: 7, effort: "low" },
},
```

- **Names** are lowercase `[a-z][a-z0-9-]*`, at most 32 characters. A key
  naming a built-in is that built-in's tuning block — where `path` means
  [replace its definition](#per-work-kind-overrides) rather than declare a new
  kind — and `custom` is reserved (a tombstone from the retired sub-block). An
  object under an unknown name that is none of the three forms — a typo'd
  tuning block, say — is rejected at validation, naming the legal kinds.
- **Module paths** resolve against the config file's directory and must start
  with `./`, `../`, or `/`. Bare specifiers are rejected at validation: kind
  modules load from the tenant checkout, where no `node_modules` is reachable —
  which is also why kind code uses only _type_ imports from `phoebe-agent`.
  The module's `default` export is the definition or a
  `(config, options) => definition` factory (the second argument is the block's
  options, so a factory can validate them at registration).
- **The one exception is the `phoebe-agent/` prefix**, which names a **catalog
  kind**: a kind shipped in the engine checkout that registers only when
  declared. `path: "phoebe-agent/kinds/sentry"` resolves against the engine
  root, not the config's directory, and the block is otherwise an ordinary
  path block — knobs, options, env vars and all. The catalog today is
  [`sentry`](work-kinds.md#sentry-triage-production-errors-opt-in) and the
  three [dependency kinds](#the-dependency-kinds),
  [`skill-updates`](work-kinds.md#skill-updates-propose-newer-upstream-skills-opt-in),
  [`observer`](work-kinds.md#observer-propose-fixes-for-what-keeps-going-wrong-opt-in),
  [`doc-updates`](work-kinds.md#doc-updates-correct-docs-that-merged-code-made-false-opt-in),
  [`bench`](work-kinds.md#bench-measure-a-prs-prompt-and-model-against-the-default-branch-opt-in),
  [`plan`](work-kinds.md#plan-turn-a-spec-into-tickets-once-a-person-approves-opt-in),
  and [`flaky-tests`](work-kinds.md#flaky-tests-find-tests-that-fail-on-and-off-opt-in).
- **Options are the block's own root fields.** Everything beside `path` and
  the tuning knobs reaches the kind unvalidated as `ctx.options` (the kind
  validates); `path` and the knob names are reserved words a kind's options
  cannot use, and there is no unknown-field check inside a path block — the
  kind is the authority on its own options. Inline entries carry none — close
  over values instead.
- **Tuning knobs are the same as a built-in's** (`provider`, `model`,
  `effort`, `stepUps`, `preReview`, `promptFile`, `runTimeoutMs`, `prScope`, `disabled`), declared in the same
  block. The string and inline arms carry none — an inline definition's
  `promptFile`/`model`/`effort` live on the definition itself, and a string
  entry that needs tuning or options graduates to the block form.
- **Prefer the module arms for real logic.** The bootstrapper imports every
  tenant's config on boot and each reconcile, so an inline definition's code
  runs in the supervisor process too — the one holding the deployment's
  credentials. A `path:` module is imported only by the engine child, after
  the per-child env scrub. Keep inline for closing over a few values, and
  remember either way that registering a kind is executing it: see
  [`trust.md` → The config is code](trust.md#the-config-is-code).
- **Env knobs** (`PHOEBE_<KIND>_AGENT/_MODEL/_EFFORT`, hyphens →
  underscores) work through the tenant `.env`, which is forwarded to the
  engine wholesale. The _deployment-global_ allowlist the bootstrapper applies
  stays built-ins-only — a deployment-wide knob naming one tenant's kind is a
  category smell.
- A declared kind its pipeline owns **runs whether or not `order` names it**.
  `order` is priority, so an unnamed kind is polled after the named ones. Set
  `disabled: true` on its block to declare a kind without running it.
- **Editing a kind module requires a restart.** The reconcile watch
  fingerprints the config file only, so a module edit is invisible until the
  deployment restarts (a documented v1 limitation).

### The dependency kinds

Three catalog kinds make up the dependency bot
([ADR 0003](adr/0003-dependency-updates-are-three-kinds-over-one-candidate-contract.md)).
`dependency-updates` and `dependency-security` find what is outdated or
vulnerable and file issues. `dependencies` works those issues and opens the PRs.
Declare all three, usually on a pipeline of their own:

```ts
pipelines: {
  dependencies: {
    pollIntervalMs: 600_000,
    kinds: {
      "dependency-updates": { path: "phoebe-agent/kinds/dependency-updates" },
      "dependency-security": { path: "phoebe-agent/kinds/dependency-security" },
      dependencies: { path: "phoebe-agent/kinds/dependencies-work" },
    },
  },
},
```

Every option has a default, so the blocks above are a working setup. Each kind
validates its own block at registration and refuses an unknown option, so a
typo fails the pipeline listing instead of sitting there doing nothing. The
tuning knobs (`model`, `effort`, `runTimeoutMs`, `disabled` and the rest) go in
the same blocks. What each kind does with these options is in
[`work-kinds.md`](work-kinds.md#dependency-updates-file-dependency-tickets-opt-in).

A separate pipeline is safe because a dependency ticket never wears
`readyLabel`, so a pipeline running `issues` never reads one as its own. Keep
`readyLabel` off the fixed `dependencies` label: the security kind rejects it,
but `dependency-updates` alone does not. The stranded sweep tells the two apart by each kind's `unitLabel`
([`work-kinds.md` → The unit and its `ref`](work-kinds.md#the-unit-and-its-ref)).

**The bootstrapper pin moves with `phoebe upgrade`.** A deployment's
`container/Dockerfile` pins `phoebe-agent` in `ARG PHOEBE_AGENT_VERSION`, and
that pin has to stay in step with the engine ref in `phoebe.config.ts`. A
dependency issue would move the pin alone, and merging that PR can leave the
deployment that merged it running a launcher its engine was never tested with.
So both detectors skip the pin, whichever source finds it, and log how many they
skipped. Move the two together with `phoebe upgrade --both`
([`upgrading.md`](upgrading.md)). To have the bot file the pin like any other
dependency, set `bootstrapperPin: "propose"` on `dependency-updates`, and on
`dependency-security` too if you want its advisories filed. A `phoebe-agent` in
a `package.json` is an ordinary dependency and is never skipped.

**Memory.** The `renovate` source needs a container memory limit of at least
4 GiB on a repo the size of `JesusFilm/core`. Renovate peaked near 3 GiB there.
Under a 2 GiB limit it died without writing a report, and under 4 GiB it
passed. No limit between the two was tested
([the spike](research/renovate-extraction-spike.md#4-time-and-memory-on-jesusfilmcore)).
The scaffolded `container/compose.yml` sets no limit. If you add one, keep it at
4 GiB or more, or drop `renovate` from `sources`.

#### `dependency-updates`

`path: "phoebe-agent/kinds/dependency-updates"`

| Option              | Default                               | Meaning                                                                                                                                                                                            |
| ------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `every`             | `"1d"`                                | How long one scan's results stand: a count and one of `s`, `m`, `h`, `d`, `w`. Zero is refused.                                                                                                    |
| `sources`           | `["native", "agent", "renovate"]`     | The sources to run, in order of trust; an earlier one wins a conflict. Non-empty, each named once.                                                                                                 |
| `ignore`            | `[]`                                  | Package names never proposed. `*` matches any run of characters.                                                                                                                                   |
| `maturity.patch`    | `3`                                   | Days a patch release ages before it is proposed.                                                                                                                                                   |
| `maturity.minor`    | `7`                                   | Days for a minor release.                                                                                                                                                                          |
| `maturity.major`    | `14`                                  | Days for a major release.                                                                                                                                                                          |
| `maturity.undated`  | `"propose"`                           | A release with no publish date: `"propose"` it at once, or `"hold"` it.                                                                                                                            |
| `minSeverity`       | `{ prod: "high", dev: "critical" }`   | `low`, `moderate`, `high` or `critical`: one severity for both sides, or `{ prod, dev }`. The fix for an advisory under its side's threshold skips the maturity wait. Match `dependency-security`. |
| `grouping.strategy` | `{ prod: "by-relation", dev: "all" }` | `individual`, `all`, `by-dependency-type`, `by-workspace` or `by-relation`: one string for both sides, or `{ prod, dev }`.                                                                         |
| `grouping.groups`   | `[]`                                  | `{ pattern, group }` overrides, checked before the strategy. The first match wins.                                                                                                                 |
| `majors`            | `"individual"`                        | `"individual"` files every major on its own; `"follow-strategy"` groups it like the rest.                                                                                                          |
| `label`             | `"phoebe:dependencies"`               | The routing label. Must match the `dependencies` kind's `label` and must not be `readyLabel`.                                                                                                      |
| `prConcurrentLimit` | `5`                                   | Open routed bundles allowed at once, issues and PRs together. `0` is no cap.                                                                                                                       |
| `bootstrapperPin`   | `"skip"`                              | `"skip"` leaves the Dockerfile's `phoebe-agent` pin to `phoebe upgrade`; `"propose"` files it like any other dependency.                                                                           |

A partial `maturity`, `minSeverity` or `grouping.strategy` block keeps the
defaults for the fields it leaves out.

#### `dependency-security`

`path: "phoebe-agent/kinds/dependency-security"`

| Option              | Default                             | Meaning                                                                                                                                                                                                            |
| ------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `every`             | `"1h"`                              | How long one scan's results stand, in the same form as above.                                                                                                                                                      |
| `sources`           | `["native", "agent"]`               | The sources to run, in order of trust. `renovate` is allowed too.                                                                                                                                                  |
| `minSeverity`       | `{ prod: "high", dev: "critical" }` | `low`, `moderate`, `high` or `critical`: one severity for both sides, or `{ prod, dev }`. Advisories under their side's threshold are not filed here. `dependency-updates` reads them on a direct dependency only. |
| `label`             | `"phoebe:dependencies"`             | The routing label. Must match the `dependencies` kind's `label`, must not be `readyLabel`, and cannot be `dependencies` or `security`.                                                                             |
| `prConcurrentLimit` | `5`                                 | Open routed security bundles allowed at once, issues and PRs together. `0` is no cap. A bundle with a critical advisory is never capped.                                                                           |
| `transitive`        | `"bundle"`                          | `"bundle"` files a manager's transitive fixes as one issue; `"individual"` files one issue per package.                                                                                                            |
| `bootstrapperPin`   | `"skip"`                            | `"skip"` files no advisory on the Dockerfile's `phoebe-agent` pin; `"propose"` files it like any other.                                                                                                            |

Its `prConcurrentLimit` counts this kind's own bundles, not the ones
`dependency-updates` has open. A `readyLabel` of `dependencies` or `security`
fails registration, because every security issue wears both.

#### `dependencies`

`path: "phoebe-agent/kinds/dependencies-work"`

| Option  | Default                 | Meaning                                                                 |
| ------- | ----------------------- | ----------------------------------------------------------------------- |
| `label` | `"phoebe:dependencies"` | The label the detectors file under, and the only label this kind lists. |

## Prompt files

| Field         | Default keys                                                                                                                                                                                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `promptFiles` | `{ issue: "prompts/issues-prompt.md", conflict: "prompts/conflict-prompt.md", checks: "prompts/checks-prompt.md", reviews: "prompts/reviews-prompt.md", research: "prompts/research-prompt.md" }` | **Overrides for the built-in kinds' prompt paths** — each kind's definition owns its prompt, and these keys re-point the built-ins'. Paths are relative to the **runtime root** (the process working directory, which is the consumer checkout on the host, or `/etc/phoebe` in the container where compose mounts `phoebe.config.ts` and `prompts/`). Resolved only from that base, never from the installed package. `phoebe init` copies the shipped defaults into `prompts/`. Edit them to override, or point a key at another runtime-root-relative path. A [custom kind](#custom-work-kinds)'s prompt lives in its own definition's `promptFile` (same runtime-root resolution, no override key here). |

`promptFiles` is a deprecated alias. A kind's prompt path now lives on its own
tuning block, at [`pipelines.<pipeline>.kinds.<name>.promptFile`](#pipelines). A
built-in reads the kind block first and falls back to the `promptFiles` key
here. Declaring both for one kind is a config error, and `phoebe migrate` folds
the block onto the kinds for you.

The default paths in the table are the built-in kinds' own — the kind is where
they are written down, and `promptFiles` inherits them. A config `phoebe init`
scaffolds today names none of them: the prompts land at those paths, the kinds
read them, and there is nothing to migrate later.

Every kind a tenant can dispatch — built-in or custom — is checked **at engine
startup**: if its prompt names a file that does not exist, the engine refuses to
start and names the tenant and every missing kind at once. Prompt loading used to be fail-at-use, so a tenant
missing one kind booted clean and only died when the first unit of that kind was
dispatched, which could be weeks later if that kind was rare (#164). The check follows
the pipeline's resolved work order, so a kind you disabled needs no prompt file.

A key may point outside the runtime root. Being a loadable file is the rule, not
containment: `promptFiles: { issue: "../prompts/issues-prompt.md", … }` is how a
[`configDir`](#asset-directory-configdir) tenant reaches the prompts at its repo
root instead of keeping a second copy under `.phoebe/prompts/`, a copy that
receives no prompt improvement you later merge.

### Prompt variables that read GitHub

The engine fills these variables by reading GitHub itself, so a prompt that uses them needs no
GitHub token. The shipped prompts use them in place of the `gh` calls they used to make.

| Variable                | Holds                                                                                          | Needs          | Replaces                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{{ISSUE_JSON}}`        | The issue's number, title, body, label names and comment bodies, as JSON.                      | `ISSUE_NUMBER` | `gh issue view {{ISSUE_NUMBER}} --json number,title,body,labels,comments --jq '{number, title, body, labels: [.labels[].name], comments: [.comments[].body]}'` |
| `{{PR_JSON}}`           | The pull request's number, title, body, head and base branches, and merge state, as JSON.      | `PR_NUMBER`    | `gh pr view {{PR_NUMBER}} --json number,title,body,headRefName,baseRefName,mergeable,mergeStateStatus`, and the same call without the last two fields          |
| `{{RECENT_PHOEBE_PRS}}` | Up to 10 merged pull requests from Phoebe's branches, one `#<number> <title>` per line.        |                | `gh pr list --state merged --search "head:{{BRANCH_PREFIX}}" --limit 10 --json number,title --jq '.[] \| "#\(.number) \(.title)"'`                             |
| `{{WAYFINDER_MAPS}}`    | The number and title of up to 100 open issues labelled `wayfinder:map`, oldest first, as JSON. |                | `gh issue list --label "wayfinder:map" --state open --json number,title --jq '[.[] \| {number, title}]'`                                                       |
| `{{DEPENDENCY_MARKER}}` | The last `<!-- phoebe-dependencies … -->` marker in the issue's body, or `(no marker found)`.  | `ISSUE_NUMBER` | `gh issue view {{ISSUE_NUMBER}} --json body --jq '[.body \| scan("<!-- phoebe-dependencies [^>]*-->")] \| last // "(no marker found)"'`                        |

The engine reads GitHub only for the variables a prompt names, and reads again each time it
renders the prompt. A variable in the Needs column has a value only in a prompt that also gets
that number. The built-in kinds pass it. A custom kind passes it in `promptArgs`, and a value it
passes under one of these names is used as is.

These variables hold text that anyone who can edit the issue or pull request chose. The engine
never runs a `` !`…` `` block that arrives in one. It also refuses to render a prompt whose own
`` !`…` `` block names one, because the shell would run that text. A block that calls `gh` still
works, since the blocks keep `GH_TOKEN`.

## Container paths (derived, not configured)

`paths` is **no longer a config field**. It is derived from `repoSlug`, so a
tenant's on-disk layout can never drift from its identity. Every tenant nests
under one slug-keyed root on the `phoebe-data` volume:

| Derived path                           | Holds                                                                                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/data/repos/<owner>/<repo>/repo`      | The private clone (origin hub).                                                                                                                                                                    |
| `/data/repos/<owner>/<repo>/worktrees` | Per-unit git worktrees.                                                                                                                                                                            |
| `/data/repos/<owner>/<repo>/state`     | Per-tenant state: one `<pipeline>/status.json` per pipeline, plus the clone lock.                                                                                                                  |
| `/data/engine`                         | The **shared** engine checkout + the crash-loop record (`engine-crash-loop.json`) + Node's compile cache (`compile-cache/`, safe to delete), deployment-global, on its own `phoebe-engine` volume. |

The base is `/data/repos` in the container; `PHOEBE_DATA_DIR` overrides it for
host/dev. These map to the two named volumes in `compose.yml`. See
[`architecture.md`](architecture.md#named-volumes).

## Multiple repos (workspace tenants)

A deployment is **solo** or **workspace**, selected by the boot ladder: a root
`workspace` block → workspace; else solo. Workspace topology and the operator
runbook live in [`workspace.md`](workspace.md). Side by side:

```text
# Solo (phoebe init):            # Workspace (phoebe init --workspace):
.phoebe/                         workspace-root/
  phoebe.config.ts   ← the repo    phoebe.config.ts   ← SHARED ONLY: engine source + workspace block
  .env                             .env               ← supervisor's token only
  prompts/?                        widget/            ← a child checkout the operator placed
  container/                         phoebe.config.ts ← per-tenant (no engine field)
                                     .env             ← per-tenant secrets (co-located, 1:1)
                                     prompts/?        ← optional per-tenant overrides
                                   container/
```

- **Config↔env binding is 1:1 by co-location.** Each tenant dir has exactly one
  `phoebe.config.ts` and one `.env`; the bootstrapper reads that `.env` and hands
  the tenant's engine child **only** its own secrets (`buildEngineChildEnv`).
- **Engine source is shared** across the fleet. Set `engine` in the root
  `phoebe.config.ts` only; a tenant config carrying `engine` is ignored with a
  warning (one engine version for everyone).
- **`paths` still derives from each tenant's `repoSlug`**, identically in both
  modes. Scaffold a child with `init --tenant` after linking its checkout, then
  use `list` / `purge` to operate the fleet
  ([`workspace.md`](workspace.md), [`operating.md`](operating.md)).

See [`examples/workspace/`](../examples/workspace/) for a complete layout, with the
engine-only root config plus two placeholder children.

> The `repos/<owner>/<repo>/` (nested) layout was **removed in 0.4.0**. A
> deployment root still carrying a `repos/` directory fails boot with a message
> pointing here; move each tenant to a checkout under a workspace root.

## Asset directory (`configDir`)

Bootstrapper-only, per tenant. By default a tenant's `.env` (and any relative
`promptFiles`) sit **co-located** with its `phoebe.config.ts`. `configDir`
relocates them to a subdirectory of that dir, so a workspace child can reuse
its standalone `.phoebe/` folder instead of duplicating `.env`
and `prompts/` at the repo root:

```ts
// <repo>/phoebe.config.ts — stays at the repo root (see below)
import type { PhoebeUserConfig } from "phoebe-agent";

const config: PhoebeUserConfig = {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "pnpm install --frozen-lockfile",
  checkCommand: "pnpm run check",
  testCommand: "pnpm run test",
  configDir: ".phoebe", // read .env + prompts from <repo>/.phoebe/
};

export default config;
```

- The bootstrapper reads the tenant `.env` from `<dir>/<configDir>/.env` and runs
  the tenant's engine child with cwd `<dir>/<configDir>`, so relative
  `promptFiles` (and other cwd-relative assets) resolve there.
- **That includes prompts you did not move.** If your prompts stayed at the repo
  root, say so with `promptFiles: { issue: "../prompts/issues-prompt.md", … }`, and
  keep one tree. Copying them into `<configDir>/prompts/` instead is what let
  this repo's own dogfood run months-old prompts and lose a kind outright (#164);
  the startup check now catches the missing kind, but nothing catches a stale
  copy.
- **A `phoebe.config.ts` must stay at `<dir>`.** Workspace discovery skips
  dotfolders, so a tenant with nothing at its root is never found. That file can
  be the whole config, as above, or a pointer to one inside `configDir`
  ([below](#one-config-for-a-repo-deployed-two-ways)). `container/` is
  operator-run (never read by the engine), so it can live in `.phoebe/` too; you
  just point compose at it.
- Must be a **relative** path with no `..` (it stays inside the tenant dir).
  Default `"."` (co-located). Honored for fleet tenants (workspace children).
  Like `engine`, it is bootstrapper-only and `resolveConfig`
  drops it (the engine never sees it).

### One config for a repo deployed two ways

A repository can be a workspace child and a deployment in its own right at the
same time. The workspace reads the config at its root, and its own container
reads the one in `.phoebe/`. Kept as two files they drift, because nothing
compares them: this repo's own pair did, and ran the workspace on the shipped
default model for weeks while the copy in `.phoebe/` said Opus (#389).

Keep one. Put the config in the asset directory and shrink the root to a
**pointer**, a `phoebe.config.ts` that says where the config is and nothing else:

```ts
// <repo>/phoebe.config.ts — the pointer
import type { PhoebeUserConfig } from "phoebe-agent";

const config: Pick<PhoebeUserConfig, "configDir"> = { configDir: ".phoebe" };

export default config;
```

```ts
// <repo>/.phoebe/phoebe.config.ts — the config, for both deployments
import type { PhoebeUserConfig } from "phoebe-agent";

const config: PhoebeUserConfig = {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "pnpm install --frozen-lockfile",
  checkCommand: "pnpm run check",
  testCommand: "pnpm run test",
  engine: { source: "github", ref: "v1.2.3" }, // read by the standalone deployment only
};

export default config;
```

- **What makes a root a pointer.** It declares `configDir`, it declares no
  `repoSlug`, and `<dir>/<configDir>/phoebe.config.ts` exists. That file is then
  the tenant's **governing config**. The bootstrapper reads `repoSlug`,
  `gitIdentity`, the pipelines, `disabled` and `priority` from it, fingerprints
  it for reconcile, and runs the engine child on it with `<dir>/<configDir>` as
  the working directory. An edit to it relaunches the tenant's pipelines at the
  next unit boundary. Nothing else in the pointer is read.
- **A root that declares `repoSlug` governs itself**, whatever its asset
  directory holds. A tenant that carries two whole configs today keeps running
  on the one at its root across an engine upgrade. It changes hands when you
  delete the root's fields, and not before.
- **The governing config declares no `configDir`.** The relocation is said once,
  in the pointer. A second one is skipped with a warning that names the file.
- **`engine` in the governing config is ignored by the workspace**, as it is in
  any tenant config, so the file can carry the `engine` its standalone
  deployment runs.
- **Verbs run by hand follow the pointer.** `phoebe config`, `phoebe config set`,
  `phoebe secret` and `phoebe pipelines` run in the tenant's directory read and
  write the governing config, and `config set` leaves the pointer as it
  was. The engine itself does not follow: `phoebe --run-once` from the pointer's
  directory stops and names the directory to run from, because prompt paths
  resolve against the working directory.
- **Solo is unchanged.** A deployment root's own `phoebe.config.ts` is its
  config, run in place. Pointers are for workspace children.

## Commit attribution (`gitIdentity`)

Bootstrapper-only, per tenant. Declares how **this repo's** commits are signed,
so the answer travels with the repo instead of being restated in every
deployment's `.env`:

```ts
const config: PhoebeUserConfig = {
  repoSlug: "acme/widget",
  // …
  gitIdentity: { name: "Phoebe", email: "12345+phoebe@users.noreply.github.com" },
};
```

- **Both halves, always.** A name without the exact email is a trap: GitHub
  links a commit to an account by the _email_, so a name-only declaration would
  look like it worked and attribute the commits to nobody. A malformed value
  fails the tenant (skip-and-warn in a fleet, a hard boot error in solo) rather
  than silently falling back.
- **It sets all four vars:** `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` /
  `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL`. Author and committer are not
  separately expressible; "how are this repo's commits attributed" is one
  question.
- Like `engine` and `configDir`, it is bootstrapper-only: `resolveConfig` drops
  it and the engine never sees the field, only the env vars the bootstrapper sets
  from it.

### The precedence ladder

Four channels can name a git identity. Later wins:

| Rung | Channel                                              | Scope                        |
| ---- | ---------------------------------------------------- | ---------------------------- |
| 1    | The bootstrapper's own `GIT_*` (deployment env-file) | Every tenant it supervises   |
| 2    | The `app` arm's bot fallback (`<id>+<slug>[bot]@…`)  | Every minted tenant          |
| 3    | **`gitIdentity`**                                    | This repo, every deployment  |
| 4    | The tenant's co-located `.env`                       | This tenant, this deployment |

In one sentence: **the config field outranks anything said deployment-wide and
is outranked by anything said about this tenant specifically.** So a `.env` that
sets `GIT_AUTHOR_*` today keeps winning, and a repo that declares nothing is
attributed exactly as it was before the field existed.

Collisions are resolved **per variable**, not per identity: a tenant `.env` that
sets only `GIT_AUTHOR_NAME` takes the other three from `gitIdentity`.

**In solo there is no rung 1.** A solo deployment has exactly one env-file, and
it is _the tenant's_, the same co-located `.env` a fleet tenant carries, which
wins rung 4 there too. So it wins every variable it sets and `gitIdentity` fills
the rest; the same rule, read from the other end. (Rung 2 sits below it there as
well: the App arm's bot identity is applied as a fallback for vars still unset
by the time the engine runs.)

The consequence is worth stating plainly: on a solo deployment that already sets
`GIT_AUTHOR_*` in its `.env`, adding `gitIdentity` changes nothing until those
vars are removed. Boot says so at every launch rather than leaving the
declaration quietly inert:

```text
[phoebe] boot: gitIdentity declares Phoebe <12345+phoebe@users.noreply.github.com>,
  but this deployment's env already sets GIT_AUTHOR_NAME — the env wins (in solo
  it is this tenant's own env-file). Unset those vars to use the declaration.
```

**Editing it takes effect on the relaunch it already causes.** The config is
part of each tenant's reconcile fingerprint, so the child restarts with the new
identity at the next work-unit boundary, no container restart.

**Host-side runs are not covered.** The identity reaches the engine as env vars
set by `phoebe boot`; a bare `phoebe run` on your laptop uses your own
`~/.gitconfig`, which is what you want there.

## The deployment block (`deployment`)

Bootstrapper- and host-CLI-only, in two halves: the **lifecycle commands** below,
read by `phoebe start` / `phoebe stop`, and three **host knobs** read by
`phoebe boot`. It also holds the
[limits for tenants' containers](#limits-for-tenants-containers-containers). Either half stands alone — a block carrying only knobs leaves
compose driving start and stop, and a block carrying only commands leaves the
knobs at their defaults. `resolveConfig` drops the whole block, so the engine
never sees it.

### Host knobs

These protect the machine rather than describing the work, which is why they sit
on the deployment block rather than beside the tenant's fields. Each has a
derived env name that beats it, as env beats file everywhere.

| Field                 | Default            | Env name                                  | Meaning                                                                                                                   |
| --------------------- | ------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `slotCap`             | `max(concurrency)` | `PHOEBE_DEPLOYMENT_SLOT_CAP`              | Work units executing at once across the container. See [Concurrency](#concurrency-the-pipelines-knob-and-the-fleets-cap). |
| `slotFloorBudget`     | `1`                | `PHOEBE_DEPLOYMENT_SLOT_FLOOR_BUDGET`     | Over-cap grants allowed at once for starved pipelines. `0` is a hard ceiling.                                             |
| `reconcileIntervalMs` | `60000`            | `PHOEBE_DEPLOYMENT_RECONCILE_INTERVAL_MS` | How often boot samples the config and the tracked ref.                                                                    |

```ts
deployment: { slotCap: 3, slotFloorBudget: 0 },
```

The knobs are read **once, at boot**. Editing them relaunches nothing by itself;
they take effect at the next container start. (`slotCap` is also recomputed on a
reconcile that reshapes pipelines, because the derivation it replaces is.)

### Limits for tenants' containers (`containers`)

`deployment.containers` limits the memory and CPUs of each tenant that has
[a container of its own](#a-container-for-one-tenant-container). There is no default. Without
the block, one tenant's units can use all the memory of the machine.

```ts
deployment: {
  containers: {
    memory: "8g",
    cpus: 4,
    tenants: { "service-a": { memory: "12g" } },
  },
},
```

| Field     | Default  | Meaning                                                                                                                                             |
| --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory`  | no limit | The most memory each tenant's container can use, as a number with `m` or `g`. When it is set, swap is off for the container.                        |
| `cpus`    | no limit | The most CPUs each tenant's container can use. Fractions such as `1.5` work. Docker refuses more than the machine has.                              |
| `tenants` | none     | Other limits for single tenants. A field that a tenant's entry leaves out keeps the limit above. In the example, `service-a` gets `12g` and 4 CPUs. |

Name a tenant by its directory, the way `workspace.tenants` does. `phoebe start` and
`phoebe doctor` warn about a name that is no tenant's directory.

**Only the root config counts.** In a workspace, a tenant's own config cannot set or raise its
limits. `phoebe start` does not read a `deployment` block there, and Phoebe refuses `memory` and
`cpus` inside `container`. A tenant that runs alone has one config, and that is the root config.
The limits have no environment variables.

**`/dev/shm` counts toward the memory limit.** What a container keeps in `/dev/shm`, up to
1 GB, is part of the memory it uses. Phoebe keeps the output of running commands there. Allow
for that 1 GB when you choose `memory`.

When a container reaches the limit, the kernel kills a process in it. Phoebe
[reports that on the unit](operating.md#when-memory-runs-out-in-a-tenants-own-container).

To change the limits of a container that is running, change the root config and run `phoebe start`.
It [replaces the container](#a-container-for-one-tenant-container) without cutting off its units.

`phoebe doctor` shows each tenant's limits beside the most units it can run at once, and its
[disk use](operating.md#checking-the-deployments-health-phoebe-doctor). There is no disk limit.

These limits do not cover Renovate, which a [dependency kind](#the-dependency-kinds) runs in the
deployment's own container. Set `mem_limit` in `container/compose.yml` for that one.

### Lifecycle commands

`phoebe start` and `phoebe stop` drive the scaffolded
`container/compose.yml` with `docker compose` by default. The `deployment` block
replaces that driver with **literal shell command strings**, the same shape as
`installCommand`, `checkCommand`, and `testCommand` rather than a runtime name, for
deployments that are not plain `docker compose`. Design record:
[`research/lifecycle-runtime-seam.md`](research/lifecycle-runtime-seam.md) (#189).

| Field            | Required | Run by                                                                       |
| ---------------- | -------- | ---------------------------------------------------------------------------- |
| `startCommand`   | yes      | `phoebe start`, bring the deployment up.                                     |
| `stopCommand`    | yes      | `phoebe stop`, drain and stop the deployment.                                |
| `stopNowCommand` | no       | `phoebe stop --now`, short-grace stop. Omitted ⇒ `--now` runs `stopCommand`. |

When the block is absent (the default) nothing changes. When present, the
compose driver is bypassed entirely and each string runs via `/bin/sh -c` on the
host with inherited stdio. Exit 0 is success, non-zero is failure. Both
`startCommand` and `stopCommand` must be present and non-empty together
(`resolveConfig` rejects a half-declared block, or a blank `stopNowCommand`), so
a deployment that has bypassed compose for start can never silently fall back to
compose for stop. Like `engine`, `workspace`, and `configDir`, the block is host-side
only: `resolveConfig` drops it and the engine never sees it (the engine never
calls `phoebe start`/`phoebe stop`). The in-container refusal on `phoebe start`
/ `phoebe stop` still applies, because start and stop are host actions in every shape.

It is designed for three shapes: **podman** (or any other compose-compatible
CLI), **systemd** (a unit that wraps the container or runs the engine directly),
and **a different compose invocation** (extra `-f` files, a project name, a
remote context) that the scaffolded driver does not know about.

```ts
// podman-compose
deployment: {
  startCommand: "podman compose -f container/compose.yml up -d",
  stopCommand: "podman compose -f container/compose.yml stop -t 3600",
  stopNowCommand: "podman compose -f container/compose.yml stop -t 1",
},
```

```ts
// systemd
deployment: {
  startCommand: "systemctl start phoebe",
  stopCommand: "systemctl stop phoebe", // set TimeoutStopSec in the unit for drain grace
  stopNowCommand: "systemctl kill --signal=SIGTERM phoebe && systemctl stop phoebe",
},
```

**You own the drain grace.** With the compose driver, `phoebe stop` passes
`-t 3600` so an in-flight work unit can finish; on the literal-command path
nothing is appended to your string, so encode the timeout in `stopCommand`
yourself (`-t 3600`, `TimeoutStopSec=`, `--timeout=…`), and put the short-grace
variant in `stopNowCommand` if `--now` should mean something different.

**Not available on the literal-command path.** These are compose-specific and
are skipped when `deployment` is set:

- state queries, so no "already running" or "already stopped" pre-checks. Make
  `startCommand` idempotent if you care;
- the "exited immediately" post-start probe. Have `startCommand` verify the
  service is up before it exits 0, or accept that a fast-exit failure goes
  unnoticed;
- killed-mid-run detection (Docker's exit code 137);
- `.env` file discovery, since your command reads whatever environment it needs;
- `--build`, which is not forwarded, so `phoebe start --build` warns and runs
  `startCommand` unchanged. Encode the rebuild in `startCommand` or run it as a
  separate step.

## Engine source (`engine`)

Bootstrapper-only. `phoebe boot` reads this field to decide **where the engine
runs from**. The engine itself ignores it (`resolveConfig` drops it, and it never
reaches the resolved config). Omitted ⇒ `{ source: "github", ref: "main" }`.

| `engine` value                                | What `phoebe boot` runs                                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| _omitted_ / `{ source: "github", ref, repo }` | A git checkout of the engine repo. `ref` is any branch/40-char SHA/tag; `repo` defaults to `JesusFilm/phoebe`. |
| `{ source: "local" }`                         | The engine mounted at `/opt/phoebe-engine` (dev-only `compose.local.yml`); a missing mount fails loudly.       |

For `github`, first boot clones into `PHOEBE_ENGINE_DIR` (see runtime toggles)
and every boot fetches `ref` and checks it out. A branch tracks its tip, a SHA or tag
pins an exact commit. The clone authenticates with `GH_TOKEN`; the scaffolded
`compose.yml` points `PHOEBE_ENGINE_DIR` at the `phoebe-engine` named volume so
later boots fetch instead of re-cloning. (`engine` is not `PHOEBE_*`-overlayable
because it selects the engine before the engine's config pipeline runs.)

`phoebe boot` and every engine process it starts keep Node's compile cache in
`compile-cache/` under the same directory, for either `source`. It makes them
start faster and use less memory. It applies only to Phoebe's own processes, not
to the agent or your install command. If the directory is not writable, Phoebe
runs without the cache. Set `NODE_DISABLE_COMPILE_CACHE=1` on the container to
turn it off.

The bootstrapper in the image turns the cache on, so an existing deployment gets
it only after you raise `PHOEBE_AGENT_VERSION` in `container/Dockerfile` and
rebuild the image. Changing `engine.ref` alone does not turn it on.

`engine` is the **upgrade knob**: editing `ref` is how a deployment moves to a
new engine, and the running container picks it up without a rebuild or a restart
(see Reconcile below, and [`upgrading.md`](upgrading.md#upgrading)). When the
ref moves, run `phoebe migrate` to apply any config or artifact changes the new
engine requires. See [`upgrading.md` → What Phoebe may write](upgrading.md#what-phoebe-may-write-in-your-repos).

### Reconcile (config + ref watch)

`phoebe boot` launches the engine and then keeps the **right** engine
running. Every `PHOEBE_DEPLOYMENT_RECONCILE_INTERVAL_MS` — or
`deployment.reconcileIntervalMs`, default 60s — it samples two
things and compares them against what the running engine was launched from:

| Watched            | How it is sampled              | Relaunches when                                    |
| ------------------ | ------------------------------ | -------------------------------------------------- |
| The mounted config | one `stat` (mtime + size)      | the file changed, so the `engine` field is re-read |
| The tracked ref    | one `git ls-remote` (no fetch) | the branch advanced past the running commit        |

On a change, boot sends the engine `SIGTERM`. That is a **graceful drain** rather than a kill:
the engine finishes the work unit in flight, starts no new one, and exits 0.
Only then does boot re-resolve the source (re-read the config, fetch + check out
the new ref) and spawn the replacement, in the same container. So a reconcile
never interrupts a work unit and never restarts the container.

The ref-watch is **inert for a pinned `ref`**: a 40-char SHA is never even asked
about, and a tag is asked but never acted on. Pinning means pinning, so only a
config edit moves a pinned deployment. A `local` source has no ref to watch, so
only the config watch applies. A poll that finds nothing costs one stat plus at
most one `ls-remote`; a failed poll (network blip, unreadable mount) is logged
and treated as no change.

### Crash-loop fallback

Tracking a branch means eventually tracking it onto a commit that will not boot.
`phoebe boot` guards against that: it remembers which engine commits actually
ran, and pins back to the last good one rather than crash-looping an unattended
container.

| Constant               | Value   | Meaning                                                     |
| ---------------------- | ------- | ----------------------------------------------------------- |
| `CRASH_LOOP_THRESHOLD` | `3`     | Consecutive fast crashes before boot pins to the last-good. |
| `HEALTHY_RUN_MS`       | `60000` | How long a run must survive to prove its commit.            |
| `CRASH_BACKOFF_MS`     | `10000` | Wait before relaunching a crashed engine.                   |

Every finished run gets one of three verdicts:

| Verdict          | When                                                                           | Effect                       |
| ---------------- | ------------------------------------------------------------------------------ | ---------------------------- |
| **healthy**      | outlived `HEALTHY_RUN_MS`, or exited 0 unprompted                              | becomes the last-good commit |
| **crash**        | exited non-zero, of its own accord, inside the window                          | counts toward the threshold  |
| **inconclusive** | boot ended it early (reconcile drain or container stop), or a signal killed it | nothing moves                |

The third verdict is load-bearing: a container stop landing seconds into a
relaunch of a crash-looping commit must not credit that commit, or the fallback
would be disarmed for good. A commit that outlives the window is also banked as
last-good **while it is still running**, so an engine up for weeks that is then
killed outright (host reboot, OOM) still leaves a fallback target behind.

Each crash relaunches the engine after `CRASH_BACKOFF_MS`, deliberately not the
poll interval, so slowing the reconcile poll down does not also delay a fallback.
At the threshold boot checks out the **last-good commit** instead of the tip, and
the ref-watch stops treating the tip as a change while the branch still points at
the quarantined commit. When the branch advances past it, the quarantine lapses
and the next launch is an ordinary one. If the fallback crashes too the
quarantine still holds and the container exits, because boot has run out of better
commits, and says so.

The record lives at `/data/engine/engine-crash-loop.json` (last-good SHA,
quarantined SHA, crash count). It is deployment-global, beside the shared engine
checkout, since it is about the engine, not any tenant. A quarantine survives the
container restart a crash-looping engine causes. An unwritable dir is a warning,
not a failure:
the guard still works for the life of that container.

The guard is **inert** unless `engine.ref` is a moving branch. A `local` source
has no commit to pin, and a pinned SHA or tag means the operator chose that exact
commit, so boot crash-loops visibly rather than quietly serving different code.
It is also inert with nothing known-good yet: a first boot onto a broken ref
exits with the engine's status and lets the container's restart policy show the
failure. (A pinned launch still _records_ what it proved, which costs nothing,
and gives a deployment later moved onto a branch something to fall back to. It
simply never causes a fallback.) Every fallback event is logged with both SHAs
(`[phoebe] boot: …`).

## Crash reporting (`reporting`)

Bootstrapper- and operator-command-only, and off unless you say otherwise.
`reporting` says where Phoebe's **own** faults go — a failed engine clone, a
crash-loop quarantine, `phoebe upgrade` throwing — never a tenant's failures and
never anything from the work loop. It lives beside `engine` (the root config of
a workspace deployment, the tenant config of a solo one), is read at boot and by the operator
commands, and never reaches the resolved config: not `PHOEBE_*`-overlayable, not
an env var, so no kind can declare it.

| Field         | Default | Meaning                                                                                                                                                |
| ------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maintainers` | `false` | Send to the Phoebe maintainers' Sentry project, whose DSN is baked into the engine (a DSN is a public client key; rotating it is a release).           |
| `dsn`         | unset   | Send to your own Sentry (or GlitchTip) project. Both targets set means both get the same envelope.                                                     |
| `includeRef`  | `false` | Include the identifying fields — the tenant `repoSlug` and, where a fault names one, the unit ref — as one unit. Off, the tenant tag reads `redacted`. |

Neither target set means no client is built and no network call is made; that
absence is the opt-out, and there is no third switch. `phoebe init` asks the
`maintainers` question once on a TTY and writes the answer; `phoebe upgrade`
asks it once more only for a config that has no block at all, and a present
block, `true` or `false`, is never asked again. What each event carries and how
it is sent is [`operating.md` → Crash reporting](operating.md#crash-reporting).

## Remote access (`remote`)

Root-only, bootstrapper-only and boot-time. `remote` says the deployment can be
reached from another machine over Tailscale, and where Tailscale runs:

```ts
remote: { tailscale: "sidecar" },
// or
remote: { tailscale: "host", port: 7463, httpsPort: 443 },
```

| Field       | Arm    | Default | Meaning                                                                                                              |
| ----------- | ------ | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `tailscale` | both   | none    | `"sidecar"` runs a `tailscale/tailscale` container beside the deployment; `"host"` uses the machine's own Tailscale. |
| `port`      | `host` | `7463`  | The loopback port the host publishes the container's listener on.                                                    |
| `httpsPort` | `host` | `443`   | The tailnet-side port Serve listens on.                                                                              |

The two port fields are refused on the sidecar arm, where
`container/tailscale/serve.json` holds that arm's ports. The engine never reads
the block, `resolveConfig` drops it, no `PHOEBE_*` variable overlays it, and a
config edit from the console refuses it; a change takes effect at the next
`phoebe stop` and `phoebe start`. With no block the container listens on
nothing, exactly as before the field existed. The whole feature, both arms, the
pairing walkthrough and the sessions, is [`remote.md`](remote.md).

## Wake pacing (`wake`)

Root-only, bootstrapper-only and boot-time. A [wake](operating.md#waking-a-pipeline-phoebe-wake)
ends a pipeline's wait between passes. `wake` sets how the bootstrapper paces
wakes that come from GitHub events:

```ts
wake: { debounceMs: 3_000, minIntervalMs: 5_000 },
```

| Field           | Default | Meaning                                                                                          |
| --------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `debounceMs`    | `3000`  | A GitHub-event wake waits this long, and every such wake for the pipeline in that time joins it. |
| `minIntervalMs` | `5000`  | The shortest gap between two GitHub-event wakes of one pipeline.                                 |

Both are whole milliseconds, 0 or more. An operator's own wake (`phoebe wake`,
`POST /api/wake`) is sent at once and ignores both. GitHub-event wakes come
from the relay that `githubRelay` turns on:

```ts
wake: { githubRelay: { urlEnv: "PHOEBE_WEBHOOK_RELAY_URL", secretEnv: "PHOEBE_WEBHOOK_SECRET" } },
```

| Field                   | Default                    | Meaning                                                                   |
| ----------------------- | -------------------------- | ------------------------------------------------------------------------- |
| `githubRelay.urlEnv`    | `PHOEBE_WEBHOOK_RELAY_URL` | The root `.env` variable that holds the relay's `https://` stream URL.    |
| `githubRelay.secretEnv` | `PHOEBE_WEBHOOK_SECRET`    | The root `.env` variable that holds the secret set on the GitHub webhook. |

Both fields name variables. The values stay in the root `.env`, and no engine
or agent child sees them. With no `githubRelay` the bootstrapper dials nothing.
The relay, its security boundary and a reference relay are in
[`remote.md`](remote.md#github-webhooks-through-an-outbound-relay). `pollIntervalMs` is
unchanged either way and stays the fallback. The engine never reads the block,
`resolveConfig` drops it, a tenant config's `wake` is never read, and a change
takes effect at the next `phoebe stop` and `phoebe start`. A block that does
not validate is ignored at boot, and the defaults apply.

## Settings (`PHOEBE_*`)

Every setting Phoebe reads from the environment is one entry in the **settings
catalogue** (`src/settings-catalogue.ts`): a config path, one env name derived
from it, and any permanent aliases. There is one precedence rule, and it covers
all of them:

> **Env beats file at a path, and a more specific path beats what it would
> inherit.**

That is the whole of it. `PHOEBE_MODEL` sets the global `model` leaf; a kind's
own `model` is a more specific path and keeps winning; `PHOEBE_REVIEWS_MODEL`
sets that kind's leaf and beats the field. The timeout ladder
(`PHOEBE_REVIEWS_RUN_TIMEOUT_MS` → the kind's `runTimeoutMs` →
`PHOEBE_RUN_TIMEOUT_MS` → the tenant's `runTimeoutMs`) and the poll ladder (a
pipeline's `pollIntervalMs` → `PHOEBE_POLL_INTERVAL_MS`) fall out of the same
sentence. A kind's _config_ block outranking the _global_ env var is the rule,
not an exception to it: the block is the more specific path.

Three boundaries the rule does not cross:

- **Env addresses tenant-level and kind-level paths only** — `PHOEBE_<FIELD>`
  and `PHOEBE_<KIND>_<FIELD>`, with hyphens in a custom kind's name mapped to
  underscores (`stale-pr-nudger` → `PHOEBE_STALE_PR_NUDGER_MODEL`). **Named
  pipelines are file-only.** A pipeline's `pollIntervalMs` inherits from the
  tenant leaf `PHOEBE_POLL_INTERVAL_MS` sets; there is no
  `PHOEBE_<PIPELINE>_POLL_INTERVAL_MS`.
- **Env sets leaves only.** Records keyed by names you chose (`promptFiles`,
  `providerEnv`, `workOrder`, `defaultModels`, `defaultEfforts`) stay
  config-file territory. The `model` and `effort` leaves cover the one thing
  people reached into `defaultModels` for.
- **An empty value reads as unset**, so a compose file passing `"${VAR:-}"`
  through never forces a blank.

A bad value is an error, not a silent default: the enum and boolean settings
throw at startup naming the variable you set.

### Permanent aliases

Renamed settings keep answering to their old names **with no removal date**.
The old names live in `.env` files — the one file neither `phoebe migrate` nor
`phoebe upgrade` can edit — so a removal date would be a scheduled promise of
breakage. Set both and the canonical name wins.

| Old name                       | Canonical name                            |
| ------------------------------ | ----------------------------------------- |
| `PHOEBE_AGENT`                 | `PHOEBE_DEFAULT_PROVIDER`                 |
| `PHOEBE_<KIND>_AGENT`          | `PHOEBE_<KIND>_PROVIDER`                  |
| `PHOEBE_MAX_UNIT_TIMEOUTS`     | `PHOEBE_MAX_UNPRODUCTIVE_RUNS`            |
| `PHOEBE_MAX_CONCURRENT_AGENTS` | `PHOEBE_DEPLOYMENT_SLOT_CAP`              |
| `PHOEBE_SLOT_FLOOR_BUDGET`     | `PHOEBE_DEPLOYMENT_SLOT_FLOOR_BUDGET`     |
| `PHOEBE_RECONCILE_INTERVAL_MS` | `PHOEBE_DEPLOYMENT_RECONCILE_INTERVAL_MS` |

### The catalogue

`reader` says who reads the setting: the **engine**'s work loop, or the
**bootstrapper** (`phoebe boot`, `phoebe start`, `phoebe stop`). A
bootstrapper-only setting never reaches an engine child.

| Env var                                   | Config path                      | Reader       | Notes                                                                                                                                                        |
| ----------------------------------------- | -------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PHOEBE_REPO_SLUG`                        | `repoSlug`                       | engine       |                                                                                                                                                              |
| `PHOEBE_REPO_URL`                         | `repoUrl`                        | engine       |                                                                                                                                                              |
| `PHOEBE_DEFAULT_BRANCH`                   | `defaultBranch`                  | engine       |                                                                                                                                                              |
| `PHOEBE_BRANCH_PREFIX`                    | `branchPrefix`                   | engine       |                                                                                                                                                              |
| `PHOEBE_READY_LABEL`                      | `readyLabel`                     | engine       |                                                                                                                                                              |
| `PHOEBE_RESEARCH_LABEL`                   | `researchLabel`                  | engine       |                                                                                                                                                              |
| `PHOEBE_PROCESSING_LABEL`                 | `processingLabel`                | engine       |                                                                                                                                                              |
| `PHOEBE_MERGED_LABEL`                     | `mergedLabel`                    | engine       |                                                                                                                                                              |
| `PHOEBE_FEATURE_LABEL`                    | `featureLabel`                   | engine       |                                                                                                                                                              |
| `PHOEBE_PR_OPT_OUT_LABEL`                 | `prOptOutLabel`                  | engine       |                                                                                                                                                              |
| `PHOEBE_INSTALL_COMMAND`                  | `installCommand`                 | engine       |                                                                                                                                                              |
| `PHOEBE_CHECK_COMMAND`                    | `checkCommand`                   | engine       |                                                                                                                                                              |
| `PHOEBE_TEST_COMMAND`                     | `testCommand`                    | engine       |                                                                                                                                                              |
| `PHOEBE_READY_COMMAND`                    | `readyCommand`                   | engine       |                                                                                                                                                              |
| `PHOEBE_BLOCKED_BY_PATTERN`               | `blockedByPattern`               | engine       |                                                                                                                                                              |
| `PHOEBE_PART_OF_PATTERN`                  | `partOfPattern`                  | engine       |                                                                                                                                                              |
| `PHOEBE_REVIEWS_SUCCESS_HEADING`          | `reviewsSuccessHeading`          | engine       |                                                                                                                                                              |
| `PHOEBE_PR_SCOPE`                         | `prScope`                        | engine       | `phoebe` \| `all`. The array form is file-only. Per kind: `PHOEBE_<KIND>_PR_SCOPE`, same two values.                                                         |
| `PHOEBE_DRAFT_PRS`                        | `draftPrs`                       | engine       | `skip-non-phoebe` \| `skip-all` \| `include`.                                                                                                                |
| `PHOEBE_FEATURE_BRANCH_CATCH_UP`          | `featureBranchCatchUp`           | engine       | `true` \| `false`.                                                                                                                                           |
| `PHOEBE_CLEAR_ERRORS_ON_START`            | `clearErrorsOnStart`             | engine       | `true` \| `false`.                                                                                                                                           |
| `PHOEBE_DEFAULT_PROVIDER`                 | `defaultProvider`                | engine       | `claude` \| `cursor` \| `codex` \| `pi` \| `opencode` \| `antigravity` \| `grok`. Per kind: `PHOEBE_<KIND>_PROVIDER`.                                        |
| `PHOEBE_MODEL`                            | `model`                          | engine       | For the active provider. Per kind: `PHOEBE_<KIND>_MODEL`.                                                                                                    |
| `PHOEBE_EFFORT`                           | `effort`                         | engine       | For the active provider; `claude`, `pi`, `opencode`, `antigravity` and `grok` honour it. Per kind: `PHOEBE_<KIND>_EFFORT`.                                   |
| `PHOEBE_RUN_TIMEOUT_MS`                   | `runTimeoutMs`                   | engine       | Default 2700000 (45 min). Per kind: `PHOEBE_<KIND>_RUN_TIMEOUT_MS`.                                                                                          |
| `PHOEBE_MAX_UNPRODUCTIVE_RUNS`            | `maxUnproductiveRuns`            | engine       | Default 3. Consecutive unproductive, failed or timed-out runs before a unit is quarantined.                                                                  |
| `PHOEBE_RISK_LOW_MAX_LINES`               | `risk.lowMaxLines`               | engine       | Default 200. Read only when the tenant has a [`risk`](#risk-rules-risk) block.                                                                               |
| `PHOEBE_POLL_INTERVAL_MS`                 | `pollIntervalMs`                 | engine       | Default 300000. Env-only: a pipeline's own `pollIntervalMs` is the file channel.                                                                             |
| `PHOEBE_BASE`                             | `kinds.issues.base`              | engine       | Env-only. Forces the worktree base ref for issues, bypassing blocker resolution.                                                                             |
| `PHOEBE_BENCH_SUITE`                      | `kinds.bench.suite`              | engine       | The [`bench`](work-kinds.md#bench-measure-a-prs-prompt-and-model-against-the-default-branch-opt-in) kind's suite file, relative to the deployment directory. |
| `PHOEBE_BENCH_MAX_FIXTURES`               | `kinds.bench.maxFixtures`        | engine       | Default 10. The newest fixtures, by PR number.                                                                                                               |
| `PHOEBE_BENCH_REPEAT`                     | `kinds.bench.repeat`             | engine       | Default 1.                                                                                                                                                   |
| `PHOEBE_BENCH_JUDGE_PROVIDER`             | `kinds.bench.judge.provider`     | engine       | `claude` \| `cursor` \| `codex` \| `pi` \| `opencode` \| `antigravity` \| `grok`. The judge is on once its provider and model are both set.                  |
| `PHOEBE_BENCH_JUDGE_MODEL`                | `kinds.bench.judge.model`        | engine       |                                                                                                                                                              |
| `PHOEBE_BENCH_BENCH_NEW_DEFAULT`          | `kinds.bench.benchNewDefault`    | engine       | Default `false`. `true` runs a [default-model bench](work-kinds.md#default-model-bench) when a release changes the engine's default model.                   |
| `PHOEBE_DEPLOYMENT_SLOT_CAP`              | `deployment.slotCap`             | bootstrapper | Default `max(concurrency)` across live pipelines. See [Concurrency](#concurrency-the-pipelines-knob-and-the-fleets-cap).                                     |
| `PHOEBE_DEPLOYMENT_SLOT_FLOOR_BUDGET`     | `deployment.slotFloorBudget`     | bootstrapper | Default 1. `0` makes the cap a hard ceiling.                                                                                                                 |
| `PHOEBE_DEPLOYMENT_RECONCILE_INTERVAL_MS` | `deployment.reconcileIntervalMs` | bootstrapper | Default 60000.                                                                                                                                               |
| `PHOEBE_SPEND_WARN_USD24H`                | `spend.warn.usd24h`              | bootstrapper | No default. See [Spend limits](#spend-limits-spend).                                                                                                         |
| `PHOEBE_SPEND_WARN_USD7D`                 | `spend.warn.usd7d`               | bootstrapper | No default.                                                                                                                                                  |
| `PHOEBE_SPEND_WARN_TOKENS24H`             | `spend.warn.tokens24h`           | bootstrapper | No default.                                                                                                                                                  |
| `PHOEBE_SPEND_WARN_TOKENS7D`              | `spend.warn.tokens7d`            | bootstrapper | No default.                                                                                                                                                  |
| `PHOEBE_SPEND_CEILING_USD24H`             | `spend.ceiling.usd24h`           | bootstrapper | No default. At or above the matching warning limit.                                                                                                          |
| `PHOEBE_SPEND_CEILING_USD7D`              | `spend.ceiling.usd7d`            | bootstrapper | No default.                                                                                                                                                  |
| `PHOEBE_SPEND_CEILING_TOKENS24H`          | `spend.ceiling.tokens24h`        | bootstrapper | No default.                                                                                                                                                  |
| `PHOEBE_SPEND_CEILING_TOKENS7D`           | `spend.ceiling.tokens7d`         | bootstrapper | No default.                                                                                                                                                  |

`phoebe --help` prints this list from the same catalogue, so the two cannot
drift apart. A test fails the build on any `PHOEBE_*` name in the tree that is
neither catalogued nor declared a deployment fact below.

### Facts, not settings

Four `PHOEBE_*` names are **not** settings. The first two say where things are — written
by the scaffolded compose file, reported in the deployment report, never knobs
you turn to change behaviour. The other two hold values a tenant keeps out of its
config file, and [`phoebe secret`](#tenant-secrets-the-store-and-phoebe-secret) sets them:

| Env var                | Default              | Meaning                                                                                                            |
| ---------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `PHOEBE_ENGINE_DIR`    | `<tmp>/phoebe-agent` | Base dir `phoebe boot` clones a `github` engine source into. Put it on a persistent volume to fetch, not re-clone. |
| `PHOEBE_DATA_DIR`      | `/data/repos`        | Base dir for derived tenant paths. Each tenant nests under `<base>/<owner>/<repo>/`.                               |
| `PHOEBE_NOTICE_URL`    | none                 | The `https` URL [notices](#notices-notice) go to, unless the block's `urlEnv` names another variable.              |
| `PHOEBE_NOTICE_SECRET` | none                 | The secret notices are signed with, unless the block's `secretEnv` names another variable.                         |

`PHOEBE_GH_LOGIN` is neither: it is a credential Phoebe mints and passes along.

Secrets (`GH_TOKEN` and the active provider's key) are also read from the
environment. See [`ai-install.md`](ai-install.md) and `.env.example`. In a
workspace deployment each tenant's secrets live in its own co-located
`.env`, read by the bootstrapper and scrubbed so a tenant's engine child sees only
its own (workspace two-tier model: [`workspace.md`](workspace.md)).

## Tenant secrets: the store and `phoebe secret`

A `.env` is a file, and editing a file means reaching the machine it is on. The
**secret store** is the other way in: one file per tenant on the data volume,
`<data>/<owner>/<repo>/state/secrets.json` at mode `0600`, holding values an
operator set without touching `.env`.

```sh
printf %s "$ANTHROPIC_API_KEY" | phoebe secret set ANTHROPIC_API_KEY
phoebe secret ls              # which keys are set, and from where
phoebe secret clear ANTHROPIC_API_KEY
```

The value is read from **stdin only**, to the end of the stream with one trailing
newline stripped. Never as an argument: an argument lands in shell history and in
`/proc/<pid>/cmdline`, which a co-tenant sharing the container's uid can read.
Nothing prints a value back. Not `ls`, not `phoebe config`, not the deployment
report. Write-only is the point.

**The store is the tier above the `.env`.** A key set in both is the store's, and
both `phoebe config` and `phoebe doctor` say so. The `env` section flags the key
`shadowed`, and doctor raises a warn naming it. Clearing removes the entry so the
`.env` (or the ambient env) governs again. There is no tombstone, because
revoking a secret means rotating it, not deleting it.

**What may be set is derived from your own config**, never a fixed list: every env
key a scheduled work kind declares in `requiredEnv`, plus `GH_TOKEN`, plus the
variable names in `providerEnv`, plus the two variables a [`notice`](#notices-notice)
block names. Write a custom kind and its key is settable the same day. Three families are refused. The GitHub App credentials are deployment
scope, with a blast radius spanning every repo the App is installed on, so they
stay in the deployment's env-file. The `PHOEBE_*` settings are knobs, not
secrets. The variables a `notice` block names are the only `PHOEBE_*` names the store takes. The git identity variables belong to `gitIdentity`.

Delivery reuses what already exists. The supervisor's credential lease re-reads
the store on every request, so a `GH_TOKEN` rotation reaches a running child in
place. Every other key rides the reconcile digest, so setting one relaunches the
children that would hold it. A successful `set` then runs `phoebe doctor`, which
is what tells you the key is where the child will look for it. `--no-doctor`
skips that for a scripted rotation.

Two costs, both deliberate. The store does not survive `docker compose down -v`:
it lives on the data volume, and wiping the volume wipes it. And it holds
plaintext at rest, in exactly the place a tenant `.env` already sits. See
[`trust.md`](trust.md#one-container--one-trust-domain).

In solo the store is the only channel. The deployment's `.env` is Compose's
create-time input and is masked inside the container, so changing a value there
means recreating the container. Solo's `GH_TOKEN` is two secrets wearing one
name, the agent's and the engine clone's, so a store rotation moves the agent's
and leaves the clone on the old one until the next recreate. A stale-but-valid
clone token keeps working; a revoked one surfaces as the reconcile failure the
deployment report already carries.

**From the companion, on an install of your own**, the same store is one form on
the install tab — and which file takes the value depends on whether the container
is up. Running, the companion execs this verb inside it, with the value on the
child's stdin for the reason above. Stopped or not yet started, there is no
container to reach, so it writes the deployment `.env` instead: the file you would
have opened in an editor, and the only place a first `GH_TOKEN` can go. The form
says which before you paste anything, and the run says which afterwards.

## Seeing what applies: `phoebe config`

Reading the ladder above and reading your own deployment are different jobs.
The second one is a command:

```sh
phoebe config              # every setting, its value, and where it came from
phoebe config --json       # the same object, for a script or a console
```

Each line is one setting, with its source in brackets:

```
  defaultProvider = "claude"  (overlay via PHOEBE_AGENT from tenantEnv)
    shadowed: (file via phoebe.config.ts) = "cursor"
```

| Source      | What it means                                                |
| ----------- | ------------------------------------------------------------ |
| `default`   | Nothing said otherwise; this is what Phoebe ships.           |
| `file`      | Your `phoebe.config.ts`, named by `via`.                     |
| `alias`     | A permanent older name — the table above.                    |
| `overlay`   | A `PHOEBE_*` variable under its catalogued name.             |
| `derived`   | Computed from another setting (`defaultModels`, `repoSlug`). |
| `inherited` | A shallower path's value, taken unchanged.                   |

The `shadowed` lines are what lost, and they exist for one question: why isn't
my config file value taking effect? Whatever beat it is on the line above.
Nothing is hidden — defaults print too, and every pipeline's kinds print the
values they will actually use, inherited ones included.

Below the tree is an `env` section. It says that a variable is set and which
file set it, never what it holds, so you can check a key reached the container
on a screen somebody else can see. A key the secret store supplied reads
`present (store)`, and `shadowed` beside it means the `.env` sets that key too
and is being outranked. Then `warnings`, which lists the deprecated aliases this
tenant is using so you do not have to hunt for them in the tree.

Run it against a workspace root and every tenant reports. A tenant whose config
will not load is one row carrying its error; the exit code turns non-zero only
when no tenant loaded at all.

**You rarely need to run it to read it.** The same object rides in the
deployment report as its `config` section, so `phoebe status --json` and the
console both show a tenant's settings without asking the deployment a second
question. The text `phoebe status` leaves it out, because settings are
what this verb is for and a status screen reciting every leaf would bury the
question it exists to answer. The section also carries a content hash of the root
`phoebe.config.ts` it was read from, which is what a later edit checks itself
against before writing.

One deployment writes one file, so the section has a byte budget. On a workspace
far larger than any Phoebe has run, the first tenants by id carry their configs
and the rest are counted in `config.omitted`. Run `phoebe config` in the
container to read one of those.

## Changing one field: `phoebe config set`

```sh
phoebe config set pipelines.work.pollIntervalMs 30000
phoebe config set defaultProvider claude
phoebe config set prScope '["phoebe/", "renovate/"]'
```

The path is the one `phoebe config` printed. The value is read as JSON when it
parses as JSON (`42`, `true`, `null`, `"two words"`) and as a plain string
otherwise, so `claude` and `"claude"` mean the same thing.

A field that takes a list, which today means `prScope` at either depth, takes a
JSON array of strings. Quote it for your shell. An array holding anything but
strings is refused, and the message names the element that isn't one.

What happens is deliberately small. The file is parsed, one literal is replaced,
and every other byte — your comments, your key order, your formatting — is left
exactly as you wrote it. The result is loaded through the engine's own loader
before anything is written, so a value the config rejects costs you a message
and nothing else. Then the file is written in place and the deployment
reconciles onto it the way it would onto an edit you made by hand.

**What it will not change**, each refused by name:

| Refused                                         | Because                                                                      |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `workspace.*`                                   | Your fleet declaration is a git edit.                                        |
| `engine.*`                                      | The engine pin moves with `phoebe upgrade`, so the new ref's migrations run. |
| `deployment.*`                                  | The host's, not the container's.                                             |
| A work kind's declaration, `paths.*`            | Code, and a derivation — neither is a literal to set.                        |
| A leaf a `PHOEBE_*` variable already sets       | Env beats file, so the write would be shadowed.                              |
| A value in the file that is not a plain literal | Replacing a computed value is a guess about intent.                          |

A kind's _settings_ are fine — `pipelines.work.kinds.issues.model` is a literal
and moves like any other. It is the block itself, which may name a module or hold
an inline definition, that a splice cannot see inside of.

Every refusal prints the exact edit to make by hand, which is also what the
console shows when it cannot apply one for you.

In a workspace, this writes the **root** config only. A tenant's own
`phoebe.config.ts` lives in that tenant's checkout, and you edit it there and
commit it, the way you always have — pass `--config` to point the verb at one
from a shell.

Two flags matter when something else is driving:

- `--fingerprint <sha256:…>` refuses the write unless the file still hashes to
  what you were shown. The deployment report's config section carries that hash;
  a console sends it back, and a file that moved in between is refused rather
  than merged.
- `--id <id>` makes the edit idempotent. Applied edits are recorded in
  `state/config-edits.json` on the data volume, so the same id twice is one
  write and the second call gets the first one's receipt back. The record rolls
  off as soon as you edit or commit the file yourself.

### The same verb, from the companion

The companion drives the same verb for an install on your own machine, from the
config tab. It sends the fingerprint the tab is showing without asking you for
one, and it keeps no ledger — the ledger answers a message delivered twice, and
there is no message. So an edit made in the window while a terminal is editing the
same file is refused `stale`, with the same line telling you what to type.

## GitHub App arm

Two variables in the **deployment** env-file select the `app` credential arm.
boot mints a per-tenant installation token from the App instead of reading each
tenant's `GH_TOKEN`. The App arm is available in solo and workspace deployments.

| Env var              | Form               | Meaning                                                                                              |
| -------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- |
| `GH_APP_ID`          | integer as string  | GitHub App id, visible on the App's settings page under "General".                                   |
| `GH_APP_PRIVATE_KEY` | base64-encoded PEM | App private key encoded as a single line (`base64 -w0 key.pem` on Linux, `base64 key.pem` on macOS). |

Both must be set together; a partial declaration (one without the other) is a fatal boot error.
Set neither to stay on the `pat` arm.

**No file-path alternative.** A mounted key file is readable by every tenant in the container
(all tenants share the same uid), so the file-path option does not exist rather than merely being
discouraged. Base64 in the env-file is the only supported form.

These variables are deployment env-file only. They live beside `GH_TOKEN` in the deployment
root `.env`, never in a tenant's co-located `.env`. The bootstrapper withholds them from every
engine child.
</content>
