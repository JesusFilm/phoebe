# Work kinds

**Who this is for:** anyone asking why Phoebe picked the unit it picked — and,
at the end, anyone writing a kind of their own. It answers how each of the five
built-in kinds selects and executes one unit, then documents the contract every
kind (built-in or custom) implements.

This is the view from inside **one pipeline**. A pipeline is one pipeline of work a
tenant runs in its own process, with its own order, cadence and concurrency;
every tenant has at least one, and a config that never mentions them has exactly
one, called `work`. A kind belongs to exactly one pipeline. Everything below
describes what that pipeline does with the kinds it owns. For the pipelines themselves, how
they are declared, supervised and watched, read [`pipelines.md`](pipelines.md).

A kind is one registered **definition** — name, prompt, eligibility, reporting,
and a `fetch`/`select`/`run` triple. Five ship built-in: three **janitors** that
keep open PRs moving (`conflicts`, `checks`, `reviews`) and two **producers**
that start new work (`issues`, and `research` for wayfinder research tickets).
Ten more ship as **catalog kinds**, registered only when a tenant declares them:
[`sentry`](#sentry-triage-production-errors-opt-in), which turns production
errors into agent-ready issues,
[`dependency-updates`](#dependency-updates-file-dependency-tickets-opt-in), which
files dependency tickets,
[`dependency-security`](#dependency-security-file-security-advisories-opt-in), which
files the severe advisories among them, and
[`dependencies`](#dependencies-finish-a-dependency-upgrade-opt-in), which works
them, and [`skill-updates`](#skill-updates-propose-newer-upstream-skills-opt-in),
which opens PRs for newer upstream skills, and
[`observer`](#observer-propose-fixes-for-what-keeps-going-wrong-opt-in), which
reads unit history and files proposals for what keeps going wrong,
[`doc-updates`](#doc-updates-correct-docs-that-merged-code-made-false-opt-in), which
opens a PR correcting docs that merged code made false,
[`bench`](#bench-measure-a-prs-prompt-and-model-against-the-default-branch-opt-in),
which benches a labelled PR's prompt, model, `AGENTS.md` and skills against the default branch's, and the
engine's new default model when `benchNewDefault` is on,
[`plan`](#plan-turn-a-spec-into-tickets-once-a-person-approves-opt-in), which proposes
the tickets for a labelled spec issue and creates them after approval, and
[`flaky-tests`](#flaky-tests-find-tests-that-fail-on-and-off-opt-in), which files a
ticket for each test file that fails on and off in CI. A tenant may
register more directly under
[`pipelines.<pipeline>.kinds`](configuration.md#custom-work-kinds)
(see [Writing your own kind](#writing-your-own-kind)). Field references point at
[`configuration.md`](configuration.md); the runtime plumbing is
`src/work-kinds/`, `src/orchestrator.ts` and `src/main.ts`.

## The poll loop and `order`

```yaml
pipelines: { work: { order: ["conflicts", "checks", "reviews", "issues", "research"] } } # default
```

Each pass the pipeline gathers work data for the kinds it owns, then `selectWorkUnits`
walks them in `order` order and takes units until the pipeline's free slots are full —
one slot by default, so one unit. The walk is depth-first: a kind is asked again
and again until it runs out before the next kind is asked at all. Order is
priority, so with the default a conflicting PR is reconciled before a red-CI PR,
before review feedback, before a brand-new issue, before a research ticket. That
keeps already-open work flowing rather than piling up new branches.

Priority is all it is. A kind left out of `order` still runs, after the named
ones; taking one out of rotation is `disabled: true` on its tuning block. The
top-level `workOrder` is now the deprecated alias for `pipelines.work.order`.

Above one slot the pass tops the pipeline up and waits on whichever comes first: a
unit settling, the poll interval, or a drain. See [`pipelines.md` → Units in
flight](pipelines.md#units-in-flight).

- **Persistent mode** (no flags) runs all the pipeline's kinds and sleeps the pipeline's
  `pollIntervalMs` (default 300000) between empty cycles.
- **`--run-once`** works at most one unit of the first _one-shot-eligible_ kind
  and exits, with `concurrency` pinned to 1. `issues` and `research` are
  one-shot-eligible; the three janitor kinds are **persistent-mode only**. Under
  `--run-once` with nothing to work, Phoebe prints "Nothing to do" and exits.
- **`--dry-run`** prints the unit it would pick without executing (host-safe).
- **`--pipeline <name>`** picks the pipeline; absent it, the pipeline is `work`. All three
  flags combine.

A failed unit in persistent mode is logged and skipped; the pipeline continues to the
next cycle. Under `--run-once`, a failure throws.

## Which PRs the janitors scan

All three janitors scan open PRs based on the same scope rules (`isPrInScope`):

1. **Cross-repository PRs (forks) are always excluded.**
2. PRs carrying `prOptOutLabel` (default `ready-for-human`) are excluded.
3. `prScope` decides whose branches qualify: `"phoebe"` only `branchPrefix`
   ones, `"all"` any same-repo PR, an array exactly the prefixes it names. Each
   janitor can carry its own
   ([`configuration.md`](configuration.md#the-array-form-and-per-kind-scope)), so
   the cycle lists the union of the three and each kind then turns away what its
   own scope does not admit.
4. Drafts are filtered by `draftPrs`: `skip-all` drops every draft;
   `skip-non-phoebe` drops drafts on non-Phoebe branches; `include` keeps them.

PRs are listed once per base: `defaultBranch`, plus the branch of every live
feature ([#341](https://github.com/JesusFilm/phoebe/issues/341)). A member PR
targets its feature branch, so this is what puts it in front of the janitors —
without it a red member PR sits red and the feature stalls without a word. A
feature retires when its integration PR merges or closes, and `prOptOutLabel` on
that PR takes the whole feature out of scope; either way it contributes no
listing.

## PR titles

Phoebe titles each PR it opens by the rule the repository sets. It reads the
rule from `origin/<defaultBranch>`, and reads it again when that branch moves.
It looks for these, in order:

1. A commitlint config: `commitlint.config.*`, `.commitlintrc*`, or a
   `commitlint` key in `package.json`. Phoebe reads the config as text and
   never runs it. A `type-enum`, `scope-enum` or `header-max-length` written in
   the file applies, and a `scope-empty` set to `never` makes a scope
   required. An `extends` of `@commitlint/config-angular` drops `chore`.
   Phoebe takes any other preset to be `@commitlint/config-conventional`, which
   most shared configs extend.
2. A workflow under `.github/workflows/` that runs
   `amannn/action-semantic-pull-request` or a similar title action, or that
   pipes `pull_request.title` to commitlint. The action's `types`, `scopes`
   and `requireScope` inputs apply.
3. A `dangerfile.*` that lints `pr.title` with commitlint.
4. A Conventional Commits rule written in `AGENTS.md`, `CLAUDE.md`,
   `CONTRIBUTING.md`, `.github/CONTRIBUTING.md`, `docs/CONTRIBUTING.md` or
   `.github/pull_request_template.md`. Phoebe reads these only when it found
   none of the above.
5. The titles of the last 20 merged PRs not on a `branchPrefix` branch, read
   only when it found none of the above. When five or more of them do not start
   with `Phoebe:` and at least 80% of those read `<type>: <subject>`, the rule
   is Conventional Commits.

A repository with none of these keeps today's titles, `Phoebe: …`. Under a
Conventional Commits rule:

- The `issues`, `dependencies` and `checks` prompts get the rule as
  `{{PR_TITLE_RULES}}`: the allowed types and scopes, the length limit, and,
  when the repository has a commitlint config, the command that checks a title
  with the installed commitlint. A prompt override that leaves the placeholder
  out still gets its PR retitled, after the run or by the sweep.
- A PR the engine opens takes its type from the work: `fix(deps)` for a
  security or production dependency bundle, `chore(deps)` for any other
  bundle, `chore(skills)` for a skill update, `docs` for a doc update, `chore(phoebe)` for an observer
  proposal, and `feat` for a feature's integration PR. An issue's PR goes by
  the first verb of the issue title: `fix` for "Fix …", `feat` for "Add …",
  and `chore` when the verb says nothing.
- A type the repository does not allow becomes the nearest one it does, such
  as `build` for `chore` under config-angular. A scope it does not allow is
  dropped, and so is an optional scope when the limit leaves no room for a
  subject after it. A `!` that marks a breaking change stays. Phoebe never
  makes up a scope, so under a rule that requires one, a title passes only
  when whoever wrote it, the agent or a person, gave it a scope. A title stays 10 characters under the header limit, which leaves
  room for the ` (#123)` a squash merge appends.
- After an issue run the engine checks the title of the issue's PR, whether
  or not the run made commits. It uses the checkout's
  `node_modules/.bin/commitlint` when the install put one there, and its own
  reading of the rule otherwise. A title that fails is rewritten.
- Each pass of a pipeline that schedules a janitor runs the title sweep. Every
  open PR on a `branchPrefix` branch that is not a fork and lacks
  `prOptOutLabel` is checked, and one whose title breaks the rule is retitled.
  The sweep changes the title and nothing else. A title that passes stays, so a
  PR someone retitled by hand is left alone.
- Commit subjects on Phoebe's branches keep the `Phoebe:` prefix, which the
  prompts get as `{{COMMIT_RULES}}`. When a workflow lints the branch's
  commits, with `wagoid/commitlint-github-action`, `commitlint --from`, or a
  title action's `validateSingleCommit`, commits follow the title rule too.

Nothing in the engine reads the `Phoebe:` prefix to find Phoebe's work. It finds
its PRs by their `branchPrefix` branch and the markers in their bodies, and the
prompts list recent Phoebe PRs with `{{RECENT_PHOEBE_PRS}}`, a search for `head:<branchPrefix>`.

## Risk grades

A tenant with a [`risk`](configuration.md#risk-rules-risk) block has every pull request
Phoebe opens graded low, medium or high. The grade comes from the tenant's rules. No unit
tool and no prompt argument lets an agent set it.

The engine grades the whole diff against the pull request's base:

- when the pull request opens, whichever kind opens it. That includes `observer`,
  `skill-updates` and `doc-updates`, which write bodies of their own.
- each time Phoebe pushes to it, from any kind. That includes a catch-up merge no agent
  took part in.

A person's push does not change the grade, so the line in the body names the commit that
was graded. A feature's integration pull request is never graded. A janitor with a wide
[`prScope`](#which-prs-the-janitors-scan) may push to a pull request Phoebe did not open.
That one is not graded either.
The engine takes a pull request as its own when its branch starts with `branchPrefix` or its
body already has a risk line.

The label is `phoebe:risk-low`, `phoebe:risk-medium` or `phoebe:risk-high`. The engine
creates one that is missing. At each grade it removes the other two, so a label changed by
hand lasts until Phoebe's next push. The line comes last in the body, after the review tour
and the pre-review:

```text
Risk: high. `src/scheduler/admit.ts` matches `src/scheduler/**`. Graded at `abc1234`.
```

A later `set_pr_description` keeps the line. The unit's record in `units.jsonl` has the
grade and the rule that decided it in `risk`. A unit that graded several pull requests
records the highest grade.

**A pre-review can turn a low grade into medium.** That happens when the
[pre-review](#pre-review-before-the-pull-request) left a rejected or unanswered objection, or
did not finish. On a later push the engine reads the result from the body's `Pre-review`
section. A pre-review never makes a pull request high.

**A dependency pull request is graded on its updates.** On a pull request from the
`dependencies` kind, manifests and lockfiles are left out of the path rules and the line
count. They count as low when every update in the issue's table is a `lockfile`, `pin`,
`digest` or `patch` one, or a `minor` one on a `dev` dependency. Any other update makes them
medium. The path rules grade every other file, and the pull request takes the higher of the
two grades. Advisories do not count.

A file is a manifest when the issue's table names it as a workspace. `package.json`,
`pnpm-workspace.yaml`, `Cargo.toml`, `pyproject.toml` and `requirements*.txt` always are.
The table has to be the one the pull request was opened for. When the detector has since
refreshed the issue with other versions, the pull request is medium at the next push, or high
when the path rules say so. The line of a medium one says the updates could not be read.

A failure never stops a push or a pull request. The engine logs it and does not retry. When
the grade cannot be computed, the label and the line stay as they were. When only one of the
two cannot be written, they can disagree until Phoebe's next push.

## `issues`, start new work

The producer. Selection (`selectIssue`):

1. List open issues labelled `readyLabel`, oldest-created first.
2. Sort by **priority** then age then number. Priority is inferred from the
   title + body text: `bug` (bug/broken/crash/regression/fix) → `tracer`
   (tracer/wire/poc) → `polish` (default) → `refactor`.
3. For each candidate in order, resolve a worktree base; take the first issue
   that resolves.

A base has three arms: the default branch, a blocker's branch when the work
stacks, and a feature's integration branch when the issue belongs to a live
feature. The third one is more than a base. Its opt-in label, who counts as a
member, the integration PR, how member issues close, and how a feature is
cancelled are [`feature-branches.md`](feature-branches.md).

**Base resolution** (`resolveWorktreeBase`) handles blockers and feature
membership together:

- `PHOEBE_BASE` set → use it verbatim (escape hatch, no blocker logic).
- No `Blocked by #N` reference → base `origin/main`, or `origin/<feature branch>`
  when the issue belongs to a live feature
  ([#341](https://github.com/JesusFilm/phoebe/issues/341)).
- Blocked by an issue on the **same side** of the feature boundary — both
  members of one feature, or neither in a feature — with the blocker PR
  **open** → **stack** on `origin/<blocker branch>`; the opened PR targets the
  blocker's branch and is added to the blocker's native GitHub stack (created if
  the blocker has none), so merge ordering and post-merge rebase/retarget are
  GitHub's job. Inside a feature the stack's floor is the feature branch rather
  than the default one: the bottom layer is the blocker's own PR, which already
  targets it. When the Stacks API is unavailable (it is a public preview), the PR
  gets a ⛓️ banner comment warning not to merge before the blocker, and is
  retargeted to the default branch — except for a member, whose base is left
  alone. Retargeting a member would take its work off the feature branch, which
  is the point of the whole arm
  ([#383](https://github.com/JesusFilm/phoebe/issues/383)).
- Blocked **across a feature's boundary** → **skip** this cycle; the idle log
  names the blocker. Neither side can stack on the other, because the two
  branches are bound for different places. A member blocked by an outsider waits
  for that PR to merge into the default branch, after which the
  [catch-up](#the-feature-branch-catch-up) carries the work onto the feature
  branch and the member proceeds normally. An outsider blocked by a member waits
  for the feature itself: a member's work reaches the default branch only when
  the integration PR merges.
- Blocked, blocker PR **merged** → base `origin/main`, or the feature branch for
  a member (the blocker work is already in the base, or on its way there via the
  catch-up).
- Blocked, no blocker PR either way, but the blocker **issue is closed as
  completed** → the same base as a merged blocker, unstacked. The work landed
  outside `branchPrefix` (a human's branch, another tool's) and who built it is
  not Phoebe's business. The `gh issue view` that answers this fires only when
  both PR lookups come back empty. Closed as **not planned** does not count,
  because an abandoned blocker leaves the dependent on unbuilt ground.
- Blocked, blocker has **no** open or merged PR and is not closed as completed →
  **skip** this cycle. The idle log names the blockers it is waiting on.

Blocker references are parsed with `blockedByPattern` (capture group 1 = blocker
issue number).

**Execution** (`runOneIssue`):

1. Create branch `<branchPrefix>issue-<n>` off the resolved base in a worktree.
2. Run `installCommand`, then the agent with the `issue` prompt
   (`{{ISSUE_NUMBER}}` supplied).
3. Count commits since the base. If zero, no PR is created.
4. With `creditIssueAuthor` (default on), stamp those commits with a
   `Co-authored-by:` trailer for the issue's author. See
   [`configuration.md`](configuration.md#issue-author-credit).
5. Push. If no open PR exists for the branch, open one. When the agent called
   `set_pr_description`, the PR takes the agent's title and body, with
   `Closes #<n>` put first if the body does not already close the issue, and the
   engine comments `Addressed by Phoebe: #<pr>` on the issue. A title that breaks
   the repository's title rule gives way to the engine's own. Without a
   description, the PR is titled `Phoebe: <issue title> (#<n>)`, or by the
   repository's title rule when it has one ([PR titles](#pr-titles)), with body
   `Closes #<n>`. Either way a "stacked on" note follows when applicable. If a
   PR is already open, post a follow-up note, rewrite its body and title to the
   agent's description when there is one, and retitle it when its title breaks
   the rule. An open PR takes a new description even from a run that made no
   commits. A description's `tour` becomes the body's
   [review tour](#the-review-tour), and the engine adds its `labels` to the PR. A
   label GitHub refuses is logged and does not fail the unit.
6. For stacked work, put the PR into the blocker PR's native stack
   (`stackPrOnto`): join the blocker's stack when the blocker is its top open
   layer, found a stack when it has none. When the PR cannot be stacked — the
   preview API is absent, or the blocker is buried under another layer — post
   the ⛓️ banner comment (once) and retarget the PR onto the default branch. A
   feature member gets the banner and keeps its base: it waits on its blocker,
   and GitHub carries it onto the feature branch when that blocker merges.

With `preReview` set, a [pre-review](#pre-review-before-the-pull-request) runs
between steps 3 and 4.

The issue prompt has the agent claim the issue first, swapping `readyLabel` for
`processingLabel`, so parallel operators and humans see it is in flight.

### Pre-review before the pull request

A kind that opens a pull request from an issue can have a second agent run read
the unit's commits first, with none of the implementer's context. Turn it on with
[`preReview`](configuration.md#pre-review-a-second-reader-before-the-pull-request).
It works the same for `issues`, `research`, `dependencies` and a custom kind that
calls `ctx.agent.issueWorkflow`.

1. The implementer's run ends. With no new commits there is no pass.
2. The reviewer runs in the same worktree on a session of its own. Its prompt
   holds the issue and the diff of the whole branch against the pull request's
   base. It gets the read tools and `report_objections`, no GitHub token, and no
   way to ask a person. If it changes a file or moves the branch, the engine puts
   both back. When a file cannot be put back, there is no fix run.
3. It reports every objection in one call, each with a file, a line and a
   description. An objection is a bug, something the issue asks for that the
   change misses, or a broken rule from `AGENTS.md`.
4. With at least one objection, the implementer runs once more on the provider,
   model and effort it already used. The engine resumes its session when the
   provider can, and otherwise starts the kind's prompt again with the objections
   attached. The implementer fixes or rejects each one, runs the gate, commits,
   and reports through `answer_objections`.
5. The engine pushes and opens the pull request. Nobody reviews the fix, and there
   is no second round.

The pull request's body gets a `Pre-review` section after everything the agent wrote. It names the reviewer's
provider and model and counts the objections. A rejected or unanswered objection
appears in full, with the implementer's reason when there is one. A fixed one gets
one line. A later `set_pr_description` keeps the section. A later run that adds
commits gets a new pass over the whole branch, and its result replaces the
section.

A pre-review that fails never stops the pull request from opening:

- A reviewer that crashes, cannot start or never reports leaves a section saying
  the pre-review did not finish.
- A fix run that ends without its answer keeps its commits, and every objection is
  listed as unanswered.
- Both runs share the unit's `runTimeoutMs`. When it runs out during the reviewer's
  run, the pull request opens from the implementer's commits. When it runs out
  during the fix run, the engine drops what that run did and lists every objection
  as unanswered.

None of these changes the unit's outcome or counts toward quarantine.

The unit's record in `units.jsonl` lists both runs in `agentRuns`, with `role` set
to `pre-review` or `fix`, and their cost counts toward spend limits. Its
`preReview` field holds the state (`clean`, `objected` or `unfinished`) and the
number of objections fixed, fixed another way, rejected and unanswered.

On a `dependencies` pull request the section goes above the ticket's marker. When a
prompt override has the agent open its own pull request, the pass runs after that, and the
engine pushes the fix and adds the section.

### The review tour

`set_pr_description` takes an optional `tour`: up to 8 stops, in reading order, each with
a `path`, a `line` and a one-line `note` of at most 500 characters. The shipped `issues`
prompt asks for one. The tool refuses a call with more stops and names the limit. A
prompt of your own that never mentions the tour keeps working and gets no section. There is
no setting for it.

Once the branch is pushed, the engine checks each stop. It keeps a stop when the PR changes
that file against its base and the line exists in the file at the pushed commit. For stacked
work the base is the blocker's branch. The engine drops any other stop and logs the reason:

```text
Dropped review tour stop src/widget.ts:90: the file has 41 line(s).
```

The stops left become a `Review tour` section after the agent's text and the "stacked on"
note. Each one is a link to its file and line, followed by its note. The links point at the
branch head on origin after the push, which includes the author credit, and the section names
that commit. When no stop is left, the body has no section.

A later description replaces the section with its own tour, or removes the section when it
has none. A push from `checks`, `reviews` or `conflicts` leaves the section alone, so its
links keep opening the commit it names.

## `research`, resolve wayfinder research tickets

The second producer. It picks up wayfinder research tickets, meaning open issues
labelled `researchLabel` (default `wayfinder:research`), which in wayfinder are
child issues of a `wayfinder:map`. The engine keys off the label alone, not the
parent-map relationship. It then follows
[wayfinder's](../.agents/skills/wayfinder/SKILL.md) resolution protocol:
investigate primary sources, produce a Markdown summary, post a resolution
comment, close the ticket, and append a pointer to the map's _Decisions so far_.

Selection **reuses the `issues` path** (`selectIssue`) against the
`researchLabel`-tagged open issues rather than the `readyLabel` set: same
priority/age ordering, same `Blocked by #N` handling and base resolution
(blocked tickets with no blocker PR are skipped this cycle). It is _not_ full
wayfinder-native selection. There is no querying of map children, no GitHub
native `blocked-by`, and no assignment-as-claim. Those are follow-ups. Double-work
avoidance relies on branch/PR existence, same as `issues`.

This kind was built against wayfinder's protocol on purpose: research tickets are
the part of planning that can itself run unattended. The coupling stops at the label,
though, and the default is only a default. See
[`preparing-work.md`](preparing-work.md) for the pipeline this sits at the end of.

**Execution** reuses `runOneIssue` with the `research` prompt: branch off the
resolved base, run the agent, and push and open a PR, but **only when the agent
left commits**. The output shape is adaptive, decided by the prompt rather than
the engine:

- **Issue-level artifact (default):** the prompt posts the summary/answer as a
  comment, closes the ticket, and updates the map. No commits → no PR.
- **Committed doc (PR):** when the finding naturally belongs in the repo, the
  prompt writes and commits the doc; the engine pushes and opens a PR whose body
  closes the ticket on merge.

The engine stays map-agnostic. It only selects the ticket, allocates the
worktree, and runs the prompt. The resolution comment, close, and map update all
happen inside the prompt. Disable the kind for a repo with
`research: { disabled: true }` on its tuning block.

## `conflicts`, reconcile PRs that conflict with the base

Selection (`selectFirstWorkUnit`, via `selectConflictFixCandidates` → oldest
eligible PR number):

1. Scan in-scope open PRs; a PR is a candidate when `mergeable` is
   `CONFLICTING`, or `UNKNOWN` while `mergeStateStatus` is `DIRTY` (GitHub may
   still be computing mergeability, so the engine retries a few times).
2. A feature's **integration PR** is a candidate on a different test: whether
   `defaultBranch` carries commits its branch does not
   ([#341](https://github.com/JesusFilm/phoebe/issues/341)). See
   [the feature-branch catch-up](#the-feature-branch-catch-up) below.
3. Skip PRs whose issue is **stacked on an open blocker**, where divergence from
   the base is expected rather than a real conflict.
4. Skip PRs whose latest **failure watermark** matches the current PR head _and_
   base head. A prior fix attempt already failed against this exact pair, so
   retrying would loop until either side moves.

**Execution** (`fixOnePrConflict`):

1. Compute merged-blocker PR numbers for stacked catch-up (bottom-up order).
   This is the fallback path's machinery: a natively stacked PR is rebased and
   retargeted by GitHub when its blocker merges, so it rarely reaches here.
   When one does (later divergence, and a blocker that was squash-merged), the
   blocker-head merge can itself conflict — which lands in the agent's lap like
   any other conflict, one step later than it needed to be.
2. Try a **clean, agent-free merge** first: merge each merged-blocker PR head,
   then the PR's **own base** (`origin/<baseRefName>`), and push. If it
   succeeds, done (a stacked catch-up posts a retraction comment noting the
   branch is now independently mergeable). The base is `defaultBranch` for an
   ordinary PR and for an integration PR; for a feature **member** it is the
   feature branch, which is the merge GitHub was reporting a conflict against
   ([#392](https://github.com/JesusFilm/phoebe/issues/392)). Merging
   `defaultBranch` there would resolve a different merge and push commits the
   member's reviewer never asked for.
3. If the clean merge conflicts, hand off to the agent with the `conflict`
   prompt (worktree pre-staged with the attempted merge; `BLOCKER_PR_NUMBERS`
   and `BASE_BRANCH` supplied). The agent resolves, verifies, and pushes.
4. If neither the agent nor the merge produced commits and the PR still
   conflicts, post a failure comment carrying a fresh watermark
   (`prHead` + `mainHead`) and leave the branch untouched for a human.

### The feature-branch catch-up

A feature branch is long-lived by construction — it exists because its members
are not landing on `defaultBranch` one at a time. So `defaultBranch` moves under
it, and a branch that has merely fallen behind conflicts with nothing yet:
nothing in a mergeability read would ever nominate it. Left alone it drifts
until the PR a human opens at the end of the feature is a conflict pile instead
of a review.

`conflicts` therefore selects a feature's integration PR whenever
`origin/<defaultBranch>` carries commits its branch does not, and then works it
down the ordinary execution path above: the clean merge first, the `conflict`
prompt when that dirties, the `prHead` + `mainHead` watermark when neither
resolves it. A caught-up branch is zero commits behind, so it drops out of the
listing the moment the merge lands.

`featureBranchCatchUp: false` retires the catch-up tenant-wide.
`prOptOutLabel` (default `ready-for-human`) on one integration PR takes that
feature out of janitor scope entirely, members included — which is why the
config knob is global-only. And the integration PR is a draft, so a tenant on
`draftPrs: "skip-all"` never sees it and gets no catch-up whatever the knob
says.

## `checks`, fix failing CI

Check state comes from the REST Actions API (`gh run list`), not GraphQL
`statusCheckRollup`, because fine-grained PATs cannot read the rollup. (The App
arm does not share this limitation, but Phoebe uses REST regardless, keeping one
code path for both credential arms.) Only the
newest run per workflow counts; a rollup is `FAILURE` only when at least one
check failed and **none are pending**.

Selection (`selectFirstWorkUnit`, via `selectChecksCandidates` → oldest eligible
PR number):

1. Scan in-scope open PRs; candidate when the combined rollup is `FAILURE`.
2. Skip conflicting PRs (those belong to `conflicts`).
3. Skip stacked-on-open-blocker PRs and watermarked PRs (`prHead` unchanged
   since the last failed attempt).

**Execution** (`fixOnePrChecks`):

1. If the PR is `BEHIND` the base, try a clean catch-up merge against that base
   first (including merged-blocker PRs); if that conflicts, defer to the
   `conflicts` kind next cycle.
2. Otherwise run the agent with the `checks` prompt; the formatted list of
   failing checks is passed as `{{FAILING_CHECKS}}`, and the PR's base as
   `{{BASE_BRANCH}}`. The agent's baseline check runs against that base, not the
   default branch, so a test that is red on `main` but green on a feature
   branch still counts as the PR's to fix.
3. Push new commits. If the agent produced nothing and origin is unchanged, post
   a failure comment with a `prHead` watermark.

## `reviews`, address review-thread feedback

Selection (`selectFirstWorkUnit`, via `selectReviewsCandidates` → oldest eligible
PR number). This kind needs the
bot's own GitHub login (`phoebeLogin`), fetched once per cycle:

1. Scan in-scope open PRs and read all of each one's `reviewThreads`.
2. A PR qualifies when an **unresolved** thread has a comment from someone
   **other than Phoebe and other than the PR author**, newer than the PR's
   `handled` watermark. An outdated thread counts like any other, because GitHub
   marks a thread outdated when its lines change, whether or not anyone dealt
   with the comment.
3. Skip conflicting PRs and stacked-on-open-blocker PRs.
4. A feature's **integration PR is never a unit here**. Review activity on it is
   a human reviewing the whole feature, so Phoebe answering it would be Phoebe
   reviewing the human's review of Phoebe. `conflicts` and `checks` still work
   it.

**Execution** (`fixOnePrReviews`):

1. Run the agent with the `reviews` prompt. It triages every unresolved thread,
   outdated ones included, makes code changes where needed, and posts a summary
   comment containing `reviewsSuccessHeading`. A run that could not finish (the
   thread fetch failed, the gate stayed red) posts `## Review feedback not
   handled` instead, prompt arg `{{REVIEWS_FAILURE_HEADING}}`.
2. Push new commits (or detect the agent already pushed).
3. Post a `handled` watermark comment stamped with the newest activity time from
   the **pre-run** snapshot, so feedback posted _during_ the run is not marked
   handled and correctly re-selects the PR next cycle. If the agent posted the
   failure heading, or produced no summary and no push, the comment notes the
   failure and Phoebe retries on new activity.

## `sentry`, triage production errors (opt-in)

A **catalog kind**: it ships in the engine checkout but registers only
when a tenant declares it, so no deployment carries it by accident and no boot
demands a Sentry token nobody set. It polls one Sentry project for unresolved
error groups, triages each new one against the repository with a read-only
agent run, and files a GitHub issue that clears the bar in
[`preparing-work.md`](preparing-work.md): the located cause and the decision,
not the symptom. The `issues` kind then picks the issue up on a later cycle.
Phoebe hosts no receiver and opens no port; the collector is Sentry (SaaS or
self-hosted), or GlitchTip, which speaks the same read protocol. The kind reaches
it with `fetch` straight from the engine child, the same way it reaches GitHub;
there is no proxy knob.

Declare it under a pipeline of its own so its token never reaches the `work`
pipeline's child:

```ts
pipelines: {
  intake: {
    pollIntervalMs: 300_000,
    kinds: {
      sentry: {
        path: "phoebe-agent/kinds/sentry",
        org: "acme",
        project: 4507000000000000, // the `project=` value in any Sentry issues URL
        // url: "https://sentry.io", collector: "sentry",
        // window: "24h", minEvents: 2, environments: ["production"], levels: ["error", "fatal"],
        // label: "sentry", triagedLabel: "triaged", applyReadyLabel: false,
      },
    },
  },
},
```

The `phoebe-agent/` prefix resolves against the engine checkout rather than the
config file's directory ([`configuration.md`](configuration.md#custom-work-kinds));
everything else about the block is a custom kind's. The token is the one env
key: `SENTRY_AUTH_TOKEN` in the tenant's `.env`, scope `event:read`, declared
as `requiredEnv` and never opened to the agent. Only the two required fields
have no default:

| Option            | Default               | Meaning                                                                                                                                                                                      |
| ----------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org`             | required              | The organization slug in every Sentry URL.                                                                                                                                                   |
| `project`         | required              | The **numeric** project id (`project=` in a Sentry issues URL); slug resolution needs a wider scope.                                                                                         |
| `url`             | `"https://sentry.io"` | The collector's origin, for self-hosted Sentry or GlitchTip.                                                                                                                                 |
| `collector`       | `"sentry"`            | `"sentry"` or `"glitchtip"`: the read-surface policy. Bugsink reads differently and is not covered.                                                                                          |
| `window`          | `"24h"`               | A group must have been seen inside this period. Sentry's `statsPeriod` grammar: `30m`, `24h`, `7d`, `2w`.                                                                                    |
| `minEvents`       | `2`                   | Events in the window before a group is a candidate.                                                                                                                                          |
| `environments`    | `["production"]`      | Environments a candidate must have been seen in. `[]` turns the filter off, which is how to reach events with no environment. Sentry answers 404 for a name the organisation has never seen. |
| `levels`          | `["error", "fatal"]`  | Levels a candidate may carry.                                                                                                                                                                |
| `label`           | `"sentry"`            | On every filed issue, for humans to filter by. Created on demand.                                                                                                                            |
| `triagedLabel`    | `"triaged"`           | On a ready verdict when `applyReadyLabel` is off; a human flips it to `readyLabel`. Created on demand.                                                                                       |
| `applyReadyLabel` | `false`               | Apply the tenant's `readyLabel` to a ready verdict directly.                                                                                                                                 |

A bad block fails registration, so `phoebe pipelines` and the pipeline's boot
name the field rather than a unit dying later. The tuning knobs (`model`,
`effort`, `runTimeoutMs`, `disabled`, `promptFile`) and `PHOEBE_SENTRY_*` apply
as for any kind. The definition defaults to the provider's most capable model at
high effort: one triage per group per release is cheap next to a confident
wrong ticket. Its prompt is an absolute path into the engine checkout; a tenant
who wants to edit it copies it out and re-points `promptFile`.

**One unit is one group**, `ref` `sentry:<groupId>`. Sentry already merges
events across releases into a group, so a per-release unit would file the very
duplicate the watermark prevents. The unit's `revision` is the latest event's
release string: a group whose triage keeps timing out is quarantined in memory
and gets out again only when a release moves, which is the one moment a
re-triage is worth paying for. `is:unresolved` is not a gate but the
definition of a candidate: a group a person resolved or ignored in Sentry is
simply not a unit. Selection takes the highest event count first, ties by the
most recent sighting: the loudest crash costs the most right now. Two bounds
keep a cycle short whatever the project's size: the list walk stops after five
pages of a hundred, and only the ten loudest unfiled groups have their latest
event read in one cycle (the rest are counted as skipped and come round again).
A project that runs into either bound wants a tighter `minEvents` or `window`.

**The watermark is GitHub itself.** Every filed issue carries
`<!-- phoebe-sentry group=<id> -->`, and each cycle runs one search for that
marker across every state. Then, per group:

| Linked issue          | Group                        | Action                                                          |
| --------------------- | ---------------------------- | --------------------------------------------------------------- |
| open                  | any                          | skip (`already filed`)                                          |
| closed as not planned | any                          | skip forever (`closed as not planned`): a person decided        |
| closed as completed   | last seen after `closed_at`  | file a **new** issue opening "Regression of #N", same marker    |
| closed as completed   | last seen before `closed_at` | skip (`fixed, awaiting resolution`): Sentry has not aged it out |

A new issue rather than a reopen, because the old ticket's front-loading is
stale; and never a comment, which the `issues` kind cannot see on a closed
issue. Nothing is ever written to Sentry.

**The agent does the front-loading; the kind files.** `run` writes the group
and its latest event to `scratch/group.json` and `scratch/event.json`, runs the
prompt in a `readonly` checkout of the default branch (the fix lands there, so
the ticket is about the code as it is now), and reads back
`scratch/triage.json`: a `verdict` of `ready` or `not-ready`, with `cause`,
`change`, `test`, an `openQuestion` for the not-ready case, and `duplicateOf`
when a human already filed it. The kind renders the symptom block from Sentry
data so it cannot be hallucinated (title, culprit, level, count in window,
first and last seen, release, transaction, the in-app frames, the permalink),
adds the agent's sections, stamps the marker, sets the labels and creates the
issue as `Sentry: <title> (<culprit>)`. The `issues` kind's priority inference
reads crash and error wording, so these sort as bugs for free.

To look for an issue a human already filed, the agent calls `search_open_issues`, a
[unit tool](#unit-tools-mcptools) this kind adds. The engine runs the search, so the
agent holds no GitHub token. The tool returns up to 30 open issues that contain every
word the agent gave. If you copied the prompt before this tool existed, your copy still
runs `gh issue list`, which now fails for lack of a token. Change that step to call
the tool.

A tenant with [a container of its own](configuration.md#a-container-for-one-tenant-container)
can schedule this kind.

Two outcomes, never none: every successful run files an issue, because without
one there is no watermark. A ready verdict wears `label` plus `triagedLabel`, or
plus `readyLabel` when `applyReadyLabel` is on. A not-ready verdict wears
`label` alone and says what is still open; a "this is noise" verdict is a
not-ready issue the human closes as not planned, which the regression rule then
honours forever. A duplicate files not-ready, says "Possibly duplicate of #N",
and the kind posts one comment on #N if it is open. An absent draft throws (a
failed run in the contract's own terms; nothing is filed because there is
nothing to say); a present but unparseable one files not-ready with the raw text
under **Agent output (unparsed)**.

## `dependency-updates`, file dependency tickets (opt-in)

The daily detector of the dependency feature
([ADR 0003](adr/0003-dependency-updates-are-three-kinds-over-one-candidate-contract.md)).
It finds what is outdated, applies the maturity and grouping policy, and files
one issue per bundle for the
[`dependencies`](#dependencies-finish-a-dependency-upgrade-opt-in) kind to
work. It writes no code and opens no PR.

```ts
pipelines: {
  deps: {
    pollIntervalMs: 600_000,
    kinds: {
      "dependency-updates": {
        path: "phoebe-agent/kinds/dependency-updates",
        // every: "1d", sources: ["native", "agent", "renovate"],
        // maturity: { patch: 3, minor: 7, major: 14 }, prConcurrentLimit: 5,
      },
      dependencies: { path: "phoebe-agent/kinds/dependencies-work" },
    },
  },
},
```

Every option has a default, so an empty block is a working detector:

| Option              | Default                               | Meaning                                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `every`             | `"1d"`                                | How long one scan's results stand. `30m`, `12h`, `1d`, `1w`. [The interval survives a restart](#scan-interval).                                                                                                                                                   |
| `sources`           | `["native", "agent", "renovate"]`     | The sources to run, in order of trust. When two report the same update, the earlier one's fields win.                                                                                                                                                             |
| `ignore`            | `[]`                                  | Package names never proposed. `*` matches any run of characters: `"@types/*"`.                                                                                                                                                                                    |
| `maturity`          | `{ patch: 3, minor: 7, major: 14 }`   | Days a release must age before it is proposed. `undated: "hold"` holds back a release with no publish date instead of proposing it at once.                                                                                                                       |
| `minSeverity`       | `{ prod: "high", dev: "critical" }`   | The severity `dependency-security` files on its own: one severity for both sides, or `{ prod, dev }`. The release that fixes an advisory under its side's threshold skips the maturity wait here; an advisory at or over it does not. Keep the two kinds in step. |
| `grouping.strategy` | `{ prod: "by-relation", dev: "all" }` | `individual`, `all`, `by-dependency-type`, `by-workspace` or `by-relation`, for both sides or each. Production covers `prod`, `optional` and `peer` dependencies.                                                                                                 |
| `grouping.groups`   | `[]`                                  | `{ pattern, group }` overrides. A package matching `pattern` goes in the named bundle, production and development alike. The first match wins.                                                                                                                    |
| `majors`            | `"individual"`                        | `"follow-strategy"` groups a major like the rest, unless its package also has a smaller update.                                                                                                                                                                   |
| `label`             | `"phoebe:dependencies"`               | The routing label. It must match the `dependencies` kind's `label`, and it may not be the tenant's `readyLabel`.                                                                                                                                                  |
| `prConcurrentLimit` | `5`                                   | Open routed bundles allowed at once. `0` turns the cap off.                                                                                                                                                                                                       |
| `bootstrapperPin`   | `"skip"`                              | `"skip"` leaves the `phoebe-agent` pin in a Dockerfile to `phoebe upgrade`, which moves it with the engine ref. `"propose"` files it like any other dependency.                                                                                                   |

An unknown option fails registration, as for `sentry`. The tuning knobs and
`PHOEBE_DEPENDENCY_UPDATES_*` apply as for any kind. The kind's prompt is the
agent source's, `prompts/dependency-detect-prompt.md`; to edit it, copy it out
and re-point `promptFile`.

**One unit is one scan**, `ref` `dependency-updates:scan`, with
`unitKey: "none"`. `fetch` reads nothing over the network. Inside the `every`
window since the last scan it gathers nothing; past it, the one unit. The
window counts from the start of the scan, so a scan that fails waits for the
next window too.

<a id="scan-interval"></a>

**The interval survives a restart.** When a scan ends, finished or failed, the
kind saves the time it started in the pipeline's state directory, in
`state/<pipeline>/dependency-updates.json`. A restart inside the window does not
scan again. A scan that a restart stopped partway saved nothing, so it runs
again, and the marker below keeps it from filing anything twice. If the file is
missing or cannot be read, a scan is due, and the kind logs the file it could
not read. A changed `every` applies at the restart, measured from the saved
time. Other changed options wait for the next scan. To scan at once, delete the
file and restart the pipeline.

**The `renovate` source needs memory.** It runs in the deployment's container, also
for a tenant with a container of its own. If you limit that container's memory, allow at least
4 GiB on a repo the size of `JesusFilm/core`. Renovate peaked near 3 GiB there,
a 2 GiB limit killed it with no report, and 4 GiB passed; nothing between was
tested ([the spike](research/renovate-extraction-spike.md#4-time-and-memory-on-jesusfilmcore)).
Below that, take `renovate` out of `sources`. `phoebe doctor` warns when the limit is lower.

**Renovate gets a checkout of its own.** It runs in the engine, while package
managers and the agent run in the unit, so a scan with the `renovate` source
checks the default branch out twice. The second copy is removed with the scan.

**A skill is named by its source.** The `agent` source lists the skills in a
`skills-lock.json`, and Phoebe names each one by its entry's `source`
(`mattpocock/skills`), not its key. Skills from one source that move to one
commit are one row. Write `ignore` and `grouping.groups` patterns against the
source. An issue that lists a skill under its key still counts as that skill's
issue, whether it is open or closed.

**The sources run at once**, each under its own deadline: 15 minutes for
`native`, 30 for `agent`, and 21 for `renovate`, a minute past Renovate's own.
The native rows' detection runs first, because the agent is told which
manifests they claimed. A source that fails or times out costs one log line and
the rest stand. The run fails only when every source did. What comes back is
unioned, and then:

1. The `phoebe-agent` pin in a Dockerfile goes, unless `bootstrapperPin` is
   `"propose"`. It has to move with the engine ref, and a dependency PR would
   move it alone ([`configuration.md`](configuration.md#the-dependency-kinds)).
2. Override entries go. These are `overrides` in `package.json` or
   `pnpm-workspace.yaml`, `pnpm.overrides`, and yarn `resolutions`. Each one
   pins a package for the dependencies that pull it in, and those dependencies
   declare the range it belongs in. Proposing its newest release would carry
   them onto a version they were not written for. Only
   [`dependency-security`](#dependency-security-file-security-advisories-opt-in)
   moves an override, to the fix an advisory names. The scan logs how many it
   skipped.
3. Packages matching `ignore` go.
4. A release still inside its maturity wait goes. The one exception is the
   release that fixes an advisory under `minSeverity`, which ships at once.
   With the defaults that covers a high on a development dependency, which
   `dependency-security` does not file. A release past the fix waits like any
   other. The native source proposes two releases on the current major, and
   two on the newest major when that is a move: the newest release, and the
   newest one past the wait. A package that ships more often than its wait
   always has a newest release still ageing, so without the second it would
   never be proposed.
5. Of several targets for one dependency, the highest that survived is kept,
   one for the majors and one for the rest. That is the newest release once it
   has aged, and the newest mature one until then. When a newer release
   matures, the next scan files it in place of the older one. While the newest
   release ages, the fix release can go out alone.
6. A bump the implementer dropped (a ``- `<package>@<version>` `` line under
   `## Dropped`) is pulled out and filed on its own, its body opening
   "Failed in #N". The scan reads the section from dependency PR bodies, and
   from Phoebe's comments on tickets parked under `phoebe:blocked`, where it
   lands when every bump in a bundle dropped and there is no PR. Each PR or
   ticket counts once. After two of them drop the same package-version, it is
   not filed again. An entry tagged `(too new)` counts nothing: the package
   manager refused the release only for its age, and it passes once it ages.
7. The rest are grouped, production and development each by its own strategy.
   A bundle never spans two managers, except for one package going to one
   target under several, such as `pnpm` in `package.json`'s `packageManager`
   and a Dockerfile `ARG`. Those copies join one bundle, under the manager
   with the most candidates, so one PR moves every copy.

**Filing reads GitHub, not memory.** Each issue body ends with
`<!-- phoebe-dependencies bundle=<key> fingerprint=<hex> -->`, and the
engine copies it into the PR it opens for the `dependencies` kind. Each scan
runs one search for issues carrying it and one for PRs. Then, per bundle, it
first drops every row a closed issue vetoed and every row a PR merged during the
scan, then decides what to do with what is left:

| What GitHub holds                                       | Action                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------- |
| an open issue with the same key and fingerprint         | leave it                                                       |
| an open issue with the same key and another fingerprint | replace its body and post one comment naming both fingerprints |
| every row vetoed                                        | skip: a person closed an issue listing them                    |
| every row merged during the scan                        | skip: the checkout is older than the merge                     |
| nothing open                                            | create the issue, labelled `dependencies` and `label`          |

A closed issue that no merged PR closed vetoes each row it listed: one package
in one workspace, moving to one target. The veto follows the row into any
bundle and lifts once that package's target moves or it carries an advisory the
issue did not list. So a person who closes "Update 2 npm dependencies (dev:all)"
does not see those two bumps again when a third package joins the bundle; the
third files alone. The scan log names each row held back and the issue that
vetoed it (`npm:dev:all: held back electron@45.3.2 (vetoed by #855)`), since
nothing on the tracker shows it. A closed issue whose body has no table to read
vetoes its fingerprint instead, which covers the package-version pairs and the
advisory ids. A merged PR
counts as closing an issue when it names it with a closing keyword
(`Closes #N`) or carries its marker.

A scan reads a checkout that can be several minutes old when it files. When a
PR merges in that time, the checkout still shows the old version, so the scan
drops each row that the PR's issue listed, unless the PR body names the row
under `## Dropped`. The log names the row and the PR
(`held back pnpm@12.31.0 (merged in #1391 after the scan started)`). If the
issue was refreshed after its PR opened, the rows the refresh added wait for the
next scan too. A PR that merged before the scan started holds nothing: if the
checkout still shows the old version, someone reverted the update, and the scan
proposes it again.

New issues stop once the open routed
issues and open dependency PRs reach `prConcurrentLimit`; an issue and the PR
working it share a bundle and count once. Refreshing an open issue is never
capped. Advisory-carrying bundles are filed first.

The kind never adds the tenant's `readyLabel`. A pipeline running `issues`
would take a ticket wearing it for its own, so the factory refuses a `label`
equal to it.

## `dependency-security`, file security advisories (opt-in)

The hourly detector of the dependency feature
([ADR 0003](adr/0003-dependency-updates-are-three-kinds-over-one-candidate-contract.md)).
It shares the sources, the filing and the marker with
[`dependency-updates`](#dependency-updates-file-dependency-tickets-opt-in). Only
the policy differs. It files every advisory at or above the `minSeverity` of
its dependency type, one issue per package
([ADR 0005](adr/0005-security-relevance-is-asked-where-the-fix-costs-something.md)).
The daily pass acts on the rest where it can: on a direct dependency, once a
release fixes the advisory.

```ts
pipelines: {
  deps: {
    pollIntervalMs: 600_000,
    kinds: {
      "dependency-security": {
        path: "phoebe-agent/kinds/dependency-security",
        // every: "1h", sources: ["native", "agent"],
        // minSeverity: { prod: "high", dev: "critical" },
      },
      "dependency-updates": { path: "phoebe-agent/kinds/dependency-updates" },
      dependencies: { path: "phoebe-agent/kinds/dependencies-work" },
    },
  },
},
```

| Option              | Default                             | Meaning                                                                                                                                                                                                                                                                                                  |
| ------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `every`             | `"1h"`                              | How long one scan's results stand. [The interval survives a restart](#scan-interval).                                                                                                                                                                                                                    |
| `sources`           | `["native", "agent"]`               | The sources to run, in order of trust. `renovate` is allowed too.                                                                                                                                                                                                                                        |
| `minSeverity`       | `{ prod: "high", dev: "critical" }` | `low`, `moderate`, `high` or `critical`: one severity for both sides, or `{ prod, dev }`, where a side left out keeps its default. Production covers `prod`, `optional` and `peer` dependencies. Advisories under their side's threshold are not filed here. Set the same value on `dependency-updates`. |
| `label`             | `"phoebe:dependencies"`             | The routing label. It must match the `dependencies` kind's `label`, and it may not be the tenant's `readyLabel`.                                                                                                                                                                                         |
| `prConcurrentLimit` | `5`                                 | Open routed security bundles allowed at once, an issue and the PR working it counted once. `0` turns the cap off. A bundle with a critical advisory is filed whatever the count.                                                                                                                         |
| `transitive`        | `"bundle"`                          | `"bundle"` files every transitive fix of a manager as one issue of lockfile fixes. `"individual"` files one issue per package.                                                                                                                                                                           |
| `bootstrapperPin`   | `"skip"`                            | As on `dependency-updates`: `"skip"` files nothing for the `phoebe-agent` pin in a Dockerfile, `"propose"` files its advisories.                                                                                                                                                                         |

**The open cap counts security bundles alone.** New routed issues stop once
`prConcurrentLimit` of this kind's bundles are open, so the first scan of a
repository with a backlog files five and leaves the rest for a later scan,
which files them as slots free. The bundles `dependency-updates` has open are
not counted, or a security fix would wait behind routine bumps. A bundle with
a critical advisory is filed whatever the count, then holds a slot like any
other, so highs queue behind criticals. A tracking issue is filed whatever the
count and holds no slot, and a ticket parked under `phoebe:blocked` holds none
either. Refreshing an open issue is never capped, which includes the pass that
routes a tracking issue.

An unknown option fails registration. The window, the unit
(`dependency-security:scan`) and the per-source deadlines work as they do for
`dependency-updates`. [The interval survives a restart](#scan-interval) here too,
in `state/<pipeline>/dependency-security.json`.

**The native source is cheaper here.** It lists each project with the rows,
sends one OSV batch for the listed versions, runs the managers' audits, and
fetches an advisory from OSV only when its `modified` stamp moved. It never
asks deps.dev, because every target comes from an advisory's fixed version. The
audits cover transitive packages too. pnpm, npm and yarn classic report the path
to each one, so the issue names the direct dependencies it comes through. For
the other managers it says the route is not known.

**Each pass:**

1. Sets aside the `phoebe-agent` pin in a Dockerfile, unless `bootstrapperPin`
   is `"propose"`.
2. Collapses every source's proposals for one occurrence of a package (manager,
   package, current version, dependency type, workspace), unioning the
   advisories by id.
3. Drops advisories under the `minSeverity` of the occurrence's dependency
   type. An occurrence left with none is not filed. A transitive package takes
   the type of what pulls it in, and counts as production when any of those is
   not a development dependency. On a direct dependency `dependency-updates`
   reads the dropped advisories and lets their fix release skip the maturity
   wait.
4. Targets the fix release exactly, the highest `fixedIn` among what is left.
   OSV's `fixedIn` is the first fix above the installed version. It is
   usually on the package's current release line, but when that line has no fix
   it can be a later major. Only that release skips the maturity wait, so a
   newer target would leave the advisory open while it aged.
5. Drops a transitive occurrence with no fix released, unless one of its
   advisories is critical. Nobody can act on it, so it gets no tracking issue
   and no row in a routed one. The scan's log line counts them.
6. Puts every transitive occurrence with a fix and no critical advisory into
   the transitive bundle, one per manager, whatever the workspaces. A row that
   bundle's implementer dropped is left out of it from then on.
7. Groups the rest by package: one bundle per manager and package.
8. Orders the bundles for the cap: routed ones with a critical advisory, then
   the transitive bundle and the other routed ones, then the tracking issues.

| The package's advisories                                                                      | What it files                                                                                         |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| a transitive package has a fix and no critical                                                | a row in the transitive bundle, a routed issue the `dependencies` kind works with lockfile fixes only |
| at least one has a fix                                                                        | a routed issue labelled `dependencies`, `security` and `label`, which the `dependencies` kind works   |
| none has a fix yet, on a direct dependency, a critical, or a package whose route is not known | a tracking issue labelled `dependencies` and `security` only, which no kind works                     |
| none has a fix yet, on a transitive package, and none is critical                             | nothing, until a fix ships                                                                            |
| every one is under the threshold                                                              | nothing; `dependency-updates` ships the fix on a direct dependency, once one is released              |

**A dev-only high is filed by neither kind in two cases.** `dependency-updates`
lists direct dependencies only, and it files moves to a newer version. So an
advisory under the threshold has no second reader on a transitive package, or
on a direct dependency with no release that fixes it. With the defaults that is
every high on a package reached only through development dependencies, and
every high on a direct development dependency until its fix ships. The scan's
log line counts both. To have them filed, set `minSeverity: { dev: "high" }`.

**Transitive fixes ride in one bundle per manager.** Its issue is titled
`Security fixes for transitive packages (<manager>)` and its key is
`<manager>:security-transitive`. The table has one row per package and version,
with the workspaces listed in one cell, and a veto still applies per workspace.
The body tells the implementer to make lockfile fixes only: run the package
manager's update for each package, keep the rows the lockfile brings to their
fixed version, and edit no manifest. The detector cannot tell beforehand which
rows those are, because an audit prints the names on a path and not the ranges.

A row the lockfile cannot fix is dropped under `## Dropped` with the
`(needs override)` tag. The next scan reads that section from the bundle's PR,
or from Phoebe's own comment on the issue when every row dropped and there is
no PR, and files the row as a per-package issue whose body opens
`Dropped from #N; it needs more than a lockfile fix.` That issue allows a
manifest fix. A row dropped for failing the gate moves the same way, and one
dropped as `(too new)` stays in the bundle. A drop names one target version, so
a package whose fix later moves goes back to the bundle.

When every row has moved, the bundle's issue is parked under `phoebe:blocked`
with nobody to act on it. The scan retires it, as described under
[retirement](#retirement) below. A parked bundle that still has rows after the
refresh has `phoebe:blocked` lifted instead.

GitHub refuses a body over 65,536 characters. A bundle that would pass 60,000
keeps the rows that fit, in table order, and the scan logs how many it left out.
They come in once earlier rows merge. A row a closed issue vetoes, or an open
issue already proposes, takes no room: the rows after it move up.

`transitive: "individual"` turns the bundle off and files every package on its
own. A bundle issue left open across the switch is retired by the next scan,
and its rows are filed per package on that scan. One with a run or a PR in
flight stays until that ends. Do not close it by hand: a hand close vetoes its
rows. If you already did, reopen it and the scan retires it.

A per-package issue's table gives each occurrence's version, its fixed version,
and how it is reached: `direct`, `transitive, through` the direct dependencies
on its path, or `not known`. When a row is not direct, the body tells the
implementer to bump the dependency that pulls the package in or, failing that,
to pin it with the package manager's override.

**A ticket that needs a manifest fix ends in a verdict.** The implementer
reaches one on a per-package ticket whose body opens `Dropped from #N`, before
it attempts the fix. On any other per-package security ticket it tries the
lockfile fix and then the manifest fix, and reaches a verdict only if the fix
still fails the gate. The transitive bundle never gets one. A verdict covers
the whole ticket, because an override applies to the package everywhere.

| Verdict      | What it takes                                                                                                                                                                      | What happens                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| affected     | any row is exposed                                                                                                                                                                 | the manifest fix, with the reasoning under `## Verdict` in the PR body       |
| not affected | the vulnerable function or input the advisory names, the dependency that reaches the package, and why that path never sees attacker-controlled input or never runs outside a build | a comment with that evidence, and no commit                                  |
| can't tell   | any of the three is missing                                                                                                                                                        | the fix, as for affected; if it fails the gate the ticket is parked as usual |

**A not-affected verdict is carried out by the scan, not the implementer.** The
implementer hands the verdict to `mark_blocked`, whose comment ends with
`<!-- phoebe-verdict not-affected -->` and `<!-- phoebe-blocked -->`, so the ticket is parked at once. The next scan reads
Phoebe's own comments on its open, routed, per-package issues. A comment from
any other login is ignored, so nobody can dismiss an advisory by pasting the
marker.

- No advisory on the ticket is critical: the scan closes the issue as not
  planned and takes `phoebe:blocked` off. This is a **dismissal**.
- One is critical: the scan takes the routing label off and leaves the ticket
  parked. A maintainer closes it, or puts the label back and removes
  `phoebe:blocked` to have it fixed. An advisory the ticket lists as high
  counts as critical here once the scan's sources rate it so.

The scan's comment carries `<!-- phoebe-verdict-ack -->`, and a verdict older
than the newest one is spent. Reopening a dismissed issue therefore puts it
back in the queue, and the implementer treats the reopen as a person overruling
the verdict and applies the fix.

**A dismissal has no expiry and nothing re-checks it.** It stands until a new
advisory lands on the package, which is how a closed issue's veto already
lifts, or until a person reopens the issue. If the repository's code later
starts using the vulnerable path, Phoebe will not notice. An agent's wrong
"not affected" on a high closes the ticket with nobody looking, so read the
`## Verdict` comments on closed security issues from time to time.

**A tracking issue turns into a routed one in place.** Its bundle key
(`<manager>:security:<package>`) stays the same when a fix ships, but the target
moves, so the fingerprint does too. That pass rewrites the body, posts the
refresh comment and adds `label`. Only that pass adds it, so a label a person
takes off later stays off. Until then, each pass leaves the tracking issue alone
unless an advisory comes or goes.

**A tracking issue the plan no longer produces is left open.** That is one
filed for a transitive high before this rule, such as a package reached only
through a build tool. Phoebe does not close it and no longer refreshes it, so
close it by hand. The veto that leaves is keyed on the version the row targets,
and a fix changes that, so the fix is still proposed.

<a id="retirement"></a>

**A routed issue the plan no longer covers is retired.** Filing reaches an
open issue only through the bundle planned under its key. When that key is no
longer planned, the scan rewrites the body to list no rows, comments with the
reason for each package, and closes the issue. That is a **retirement**. A body
with no rows vetoes nothing, so a row that needs a fix again gets a new issue.
The issue's slot in `prConcurrentLimit` is free on the same scan.

| Why the key is no longer planned                                              | When it is retired                        | Closed as   |
| ----------------------------------------------------------------------------- | ----------------------------------------- | ----------- |
| every row of the transitive bundle moved to an issue of its own               | the scan that sees it                     | completed   |
| the tenant set `transitive: "individual"`                                     | the scan that sees it                     | not planned |
| the fix landed outside the issue's own PR, or the package is gone             | the second scan in a row that finds it so | completed   |
| every advisory is under `minSeverity` now, after the tenant raised it         | the second scan in a row that finds it so | not planned |
| what is left is a transitive package with no fix released, which is not filed | the second scan in a row that finds it so | not planned |

The last three are read from what the sources did not report, so they count
only on a scan where every source finished and answered in full. A failed
source, a failed audit, a failed OSV call, a project that would not list, a
package manager or audit tool that is not installed, and an agent record that
failed its check each put retirement off, and the scan logs how many issues
are waiting. Such a scan also breaks the run of two, so the count starts
again. The count is saved with the time of the scan, so it survives a restart. A tenant whose container lacks an audit tool, `pip-audit` or
`cargo-audit`, never has a full answer, so none of these three is retired
there.

Three kinds of issue are never retired: one wearing `processingLabel` or with
an open PR that carries its marker, because a run is in flight; one without
the routing label, which is a tracking issue or one a person took out of
Phoebe's hands; and a per-package issue that still holds a row the plan now
files in the transitive bundle. That last one was filed before the bundle
existed. It keeps its row, the bundle holds that row back, and the
`dependencies` kind still works it.

Lowering `minSeverity` again files a retired issue's rows as a new issue.

Filing follows the [`dependency-updates` rules](#dependency-updates-file-dependency-tickets-opt-in):
the same marker, the same two searches, the same veto. Closing a tracking issue
by hand vetoes its rows, and a fix or a new advisory lifts the veto.
Routed security issues also count toward `dependency-updates`' open cap, which
counts every open routed bundle. Their own cap is `prConcurrentLimit` above.

## `dependencies`, finish a dependency upgrade (opt-in)

The implementer half of the dependency feature
([ADR 0003](adr/0003-dependency-updates-are-three-kinds-over-one-candidate-contract.md)).
A detector files one issue per bundle under `phoebe:dependencies`. Each issue
holds a table of bumps, the changelog links, any advisories and a hidden
`<!-- phoebe-dependencies bundle=… fingerprint=… -->` marker. This kind picks
those issues up one at a time and finishes the upgrade. Opening a PR is the easy
part. The work is reading the changelog when the tests go red and fixing the
code the bump broke.

It is the `research` shape, one call to the issue-producer helper with its own
label and prompt, declared the way `sentry` is:

```ts
pipelines: {
  deps: {
    kinds: {
      dependencies: {
        path: "phoebe-agent/kinds/dependencies-work",
        // label: "phoebe:dependencies",
      },
    },
  },
},
```

| Option  | Default                 | Meaning                                                                 |
| ------- | ----------------------- | ----------------------------------------------------------------------- |
| `label` | `"phoebe:dependencies"` | The label the detectors file under, and the only label this kind lists. |

An unknown option fails registration. The tuning knobs and
`PHOEBE_DEPENDENCIES_*` apply as for any kind. The prompt is
`prompts/dependencies-prompt.md` in the engine checkout; to edit it, copy it
out and re-point `promptFile`.

**One unit is one issue**, `unitKey: "issue"` with `unitLabel` set to the
option, so the stranded sweep re-arms a dead claim with this label. Selection,
blockers, the processing-label claim and the worktree branch are the `issues`
kind's. The kind never adds the tenant's `readyLabel`, on claim, failure or
re-file. A pipeline running `issues` would treat a ticket wearing it as its
own, and keeping it off is what makes a `deps` pipeline safe beside `work`
(see [`unitKey`](#the-unit-and-its-ref)).

**The prompt** tells the agent to apply exactly the bumps the table lists,
run install, check and test, and read the linked changelog to fix what fails.
A package that still cannot pass is reverted and recorded under a `## Dropped`
heading in the PR body, and the agent carries on with the rest. It follows the
repo's own instructions for the changeset gate and refactors nothing the bump
does not need. It commits, then calls `set_pr_description` with a title naming
the bundle and any label the changeset gate asks for. The engine pushes, opens
the PR and links it from the issue, as it does for `issues`. Each dropped entry is
one line, ``- `<package>@<version>`: <reason>``, followed by the
failing output in a `<details>` block. `parseDropped` in
`kinds/dependencies-work/dropped.ts` reads that list back so the detector can
re-file each drop on its own.

When every bump drops there is no commit and no PR. The agent calls
`mark_blocked` with the same `## Dropped` section as the reason. The tool posts
it on the issue, and the engine parks the ticket under `phoebe:blocked` and
counts no unproductive run. A bump the package manager
refused only because the release is younger than its minimum release age (pnpm's
`minimumReleaseAge`) is tagged ``- `<package>@<version>` (too new): <reason>``.
A later `dependency-updates` scan lifts the label without a person when it
still plans the bundle and every drop on the ticket was too new, or when it
refreshes the bundle. That is at most one more run per scan. A ticket parked
for a real failure keeps the label until someone removes it. The scan lifts
the label before it saves a refresh. If the label will not come off, it leaves
the refresh for the next scan, which tries both again.

The PR body carries the issue's marker on its last line, so the detector can
match a PR to the bundle it came from. The kind hands the
marker to the engine, which writes it there. `set_pr_description` refuses a body
that carries one.

A tenant with a [`container` block](configuration.md#a-container-for-one-tenant-container)
can schedule `dependencies`. Its agents need no GitHub token, and every command
and file of its units goes through the execution backend.

## `skill-updates`, propose newer upstream skills (opt-in)

Keeps the skills a repository vendors under `skills-lock.json` in step with
upstream
([ADR 0004](adr/0004-skill-updates-are-one-kind-that-syncs-in-the-engine.md)).
It opens one PR per [skill source](../GLOSSARY.md), and a person merges it.
Unlike the dependency feature it files no issue: the PR is where the bump gets
reviewed.

```ts
pipelines: {
  skills: {
    pollIntervalMs: 600_000,
    kinds: {
      "skill-updates": {
        path: "phoebe-agent/kinds/skill-updates",
        // every: "1d", minAge: "3d", ignore: ["ask-matt"], labels: ["skills"],
      },
    },
  },
},
```

| Option     | Default              | Meaning                                                                                    |
| ---------- | -------------------- | ------------------------------------------------------------------------------------------ |
| `every`    | `"1d"`               | How long one scan's results stand. [The interval survives a restart](#scan-interval).      |
| `minAge`   | `"3d"`               | How old a commit must be before a SHA-pinned source moves to it. `"0d"` waits for nothing. |
| `ignore`   | `[]`                 | Skill names never synced. Their files and lock entries stay as they are.                   |
| `lockPath` | `"skills-lock.json"` | Where the lock is, relative to the repository root.                                        |
| `labels`   | `[]`                 | Labels added to every PR the kind opens.                                                   |

An unknown option fails registration. The tuning knobs and
`PHOEBE_SKILL_UPDATES_*` apply as for any kind. The prompt is
`prompts/skill-updates-prompt.md` in the engine checkout; to edit it, copy it
out and re-point `promptFile`. There is no skills-folder option. Vendored
skills sit in `.agents/skills/<name>/` beside the lock, where the `skills` CLI
puts them, and each entry's `skillPath` says where the skill sits upstream.
The kind needs no credential beyond the container's git and `gh` ones, and it
never calls skills.sh.

**A scan** runs once per `every` window. It reads the lock off the default
branch and refuses one whose `version` is not 2, with a log line and no PR. It
groups the entries by `source` and works out each source's next ref:

- **A tag-pinned source** (its entries' `ref` is a release tag such as
  `v1.3.2`) moves to the newest tag on its current major first, then to the
  newest tag of each later major, one PR at a time. With the lock on `v1.3.2`
  and upstream at `v1.4.0` and `v2.0.0`, it proposes `v1.4.0`, and `v2.0.0`
  once that PR merges or is closed. `git ls-remote --tags` is the whole read.
- **A SHA-pinned source** (no tag `ref`) moves to the newest commit on its
  branch, the default one unless the entries name another, that is at least
  `minAge` old. While every newer commit is younger, it proposes nothing. The
  scan reads the branch's history from a treeless clone. A `ref` that is a full
  commit SHA names no branch. The source follows the default branch, and the
  sync moves that `ref` along with `commit`.

Then it reads the PRs on the source's branch, `<branchPrefix>skill-updates/<source>`:

| What the branch holds                                      | What the scan does                                       |
| ---------------------------------------------------------- | -------------------------------------------------------- |
| no open PR                                                 | a unit that opens one                                    |
| an open PR whose marker names the proposed ref             | nothing                                                  |
| an open PR on an older ref, every commit Phoebe's          | a unit that re-syncs, force-pushes and rewrites the body |
| an open PR on an older ref, with a commit from anyone else | a unit that comments once that the newer ref is out      |

Each source with something to do is one unit, `ref`
`skill-updates:<source>`, with `unitKey: "none"`. Units the pipeline has not
finished yet are saved with the time of the scan, in
`state/<pipeline>/skill-updates.json`. They survive a restart and wait until the
next scan replaces them. An update whose run a restart stopped is offered again.
After a restart, a saved update is dropped if the lock's pin for its source has
moved, or if a closed PR now vetoes its ref.
A saved comment about a newer ref is decided again against the branch's PR as it
is now, so if that PR has since closed, the update opens a new one.
A source the token cannot read fails its own scan with a log line, and the other
sources still run. "Phoebe's" means committed under the engine's own git identity, so a fix
a janitor pushed counts as Phoebe's and a GitHub "Update branch" does not.

**A run** works in a detached checkout of the default branch. The engine fetches the
source and does the push, because both can need its git credentials. Everything else
runs where the unit's work runs, without a GitHub token. A tenant with a
[`container` block](configuration.md#a-container-for-one-tenant-container) can schedule
this kind.

1. **Sync.** Shallow-fetch the source at the target, copy each locked skill's
   folder over `.agents/skills/<name>/`, and rewrite the entry's `ref`,
   `commit`, `skillPath` and `computedHash`. A skill whose `skillPath` is gone
   upstream is looked for by folder name. One hit is a move, and `skillPath`
   follows it. Two or more are skipped and reported, and none is a removal,
   reported and left alone. A folder that already did not match its hash is
   overwritten and listed under "Local edits discarded". Skills in `ignore`
   are not touched. This step is committed on its own.
2. **Agent pass.** The agent reads the sync's diff and fixes repo-local
   references the change broke, such as an `AGENTS.md` rule or a doc link that
   names a moved skill. It writes a per-skill summary of what changed in
   behaviour, and flags upstream lines that read like prompt injection: new
   instructions to fetch URLs, run commands, read secrets or skip review. It
   commits and pushes nothing.
3. **Revert.** Anything the agent changed under the lock or a vendored folder
   is put back, and listed under "Agent edits reverted". Its other changes are
   committed.
4. **Hash check.** Every synced skill must hash to its new lock entry, or the
   run fails before the push.
5. **Push and PR.** Force-push the source's branch, with a lease on the head
   it just read, and open its PR or rewrite the open one. A PR with flagged lines
   opens as a draft, or is turned into one, with a "Review before merging"
   section at the top.

**The PR body** has the agent's summary, a table of the synced skills
(updated, unchanged, or moved from one path to another), the skills upstream
added or removed, and anything skipped. A skill added upstream is never
vendored and a removed one is never deleted. Either changes what agents are
told, and a person should choose that. The body ends with
`<!-- phoebe-skills source=<source> ref=<ref> -->`. Closing the PR unmerged
vetoes that `source@ref`. The veto holds that exact ref, so a newer release
on the same major lifts it, and a vetoed minor does not hold back the next
major.

The kind never merges. Vendored skills are instructions every agent in the
repository follows, so a person reads every bump.

## `observer`, propose fixes for what keeps going wrong (opt-in)

Reads the tenant's unit history, finds the problems that keep recurring, and
files one [proposal](../GLOSSARY.md) per [finding](../GLOSSARY.md) for a person
to review. It runs in a pipeline of its own:

```ts
pipelines: {
  observe: {
    kinds: {
      observer: {
        path: "phoebe-agent/kinds/observer",
        every: "7d",
        // lookback: "14d", mode: "pr", maxProposals: 3, bench: false,
      },
    },
  },
},
```

| Option         | Default | Meaning                                                                                                  |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `every`        | none    | How long after its last completed run it runs again. Without it the observer runs only when asked.       |
| `lookback`     | `"14d"` | How far back a run reads the other pipelines' history.                                                   |
| `mode`         | `"pr"`  | Where proposals go. `"pr"` opens a PR for a convention or factory finding; `"issues"` files only issues. |
| `maxProposals` | `3`     | The most new proposals one run files. New evidence added to an open proposal does not count.             |
| `bench`        | `false` | Whether it labels its PR proposals `phoebe:bench`. See [Benching proposals](#benching-proposals).        |

An unknown option fails registration. So does declaring the observer in a
pipeline that runs any other kind, `work` included, because the observer never
reads its own pipeline's history. `bench: true` also fails registration when no
pipeline declares the `bench` kind, and when `mode` is `"issues"`. The tuning
knobs and `PHOEBE_OBSERVER_*` apply as for any kind. The prompt is
`kinds/observer/prompt.md` in the engine checkout. It needs no credential beyond
the container's `gh` one.

**What its agents can read.** Neither the grouping run nor an edit run gets a GitHub
token. Both get a unit tool, `read_issue_or_pr`, which reads any issue or pull request
of the repository by its number and writes nothing. It returns the title, state, labels,
body and comments, and for a pull request also the commits, reviews and review threads.
It returns at most the newest 100 of each. A long answer comes in pages.

**A tenant with its own container.** A tenant with a
[`container` block](configuration.md#a-container-for-one-tenant-container) can schedule
the observer. The kind's git, its files and its agents go through the unit's execution,
and the engine pushes each proposal.

**The model.** The observer has no model default of its own. Its grouping run
and its edit runs use the tenant's default provider, model and effort unless
the block names its own:

```ts
observer: {
  path: "phoebe-agent/kinds/observer",
  every: "7d",
  provider: "claude",
  model: "claude-opus-5-6",
  effort: "low",
},
```

`PHOEBE_OBSERVER_PROVIDER`, `PHOEBE_OBSERVER_MODEL` and `PHOEBE_OBSERVER_EFFORT`
override the block, as for any kind.

**The schedule.** Each poll, the kind reads its own pipeline's
`units.jsonl` and offers one unit, ref `observer`, once `every` has passed since
its last completed run. The history is on disk, so a restart inside the window
waits like any other poll. A failed or timed-out run is tried again an hour
later, or after `every` if that is shorter.

**Manual runs.** `phoebe observe` ([`operating.md`](operating.md)) and
`POST /api/observe` ([`remote.md`](remote.md)) start a run now. The
bootstrapper sends the ask to the observer's pipeline over IPC, which ends that
pipeline's idle wait, and the next fetch offers the unit whether or not
`every` is set or due. `lookback` given with the ask applies to that run only.
The bootstrapper refuses the ask with a reason, and queues nothing, when the
fleet is stopped, when the tenant does not declare the observer, or when a run
is already in flight there. A manual run counts as the last completed run for
`every`.

**A run** reads `state/<pipeline>/units.jsonl` of every other pipeline the
tenant declares, read-only, and flags each unit that started inside `lookback`
and was unproductive, failed, timed out, was abandoned or was quarantined.
An unproductive unit's run ended normally but left its issue claimed with no
PR. It also flags a unit
by what became of its pull request once that PR merged or closed:

| Flag                | When                                                                            |
| ------------------- | ------------------------------------------------------------------------------- |
| `changes-requested` | a review requested changes                                                      |
| `review-threads`    | the PR has review threads                                                       |
| `outside-commits`   | another git identity pushed a content commit, not a merge, after Phoebe's first |
| `closed-unmerged`   | it closed without merging                                                       |
| `reverted`          | a merged revert PR names it, or a revert commit on the default branch does      |
| `actions-failed`    | a GitHub Actions run on its branch failed while it was open                     |
| `slow-merge`        | it took more than seven days to merge                                           |

A record that has no PR number is matched to a PR by its branch. Phoebe's git
identity is the engine's `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL`, or the PR's
first commit when those are unset. Only Actions runs count, since no credential
arm can read other checks or `statusCheckRollup`. Reverts are found from the
revert side: one search for PRs titled "Revert", and `git log` on the run's
read-only checkout. For 20 PRs the reads are about four GraphQL queries and one
REST call per settled PR. A unit on an observer proposal is never flagged: one
that ran on a proposal issue, or on a PR that carries `phoebe:observer`, the
marker, or closes a proposal. With nothing flagged the run stops there and
spends no agent run. Otherwise one read-only agent run sees the
flagged units and the proposals already filed, each with its title and the
first paragraph of its problem, and writes findings to scratch. Each finding
has a title, the problem, a suggested fix, the units that show it, a target (a
file such as `AGENTS.md`, or a short slug), and one of four categories. The
problem opens with the cause in one sentence.

| Category     | Where the fix belongs                               |
| ------------ | --------------------------------------------------- |
| `ticket`     | better tickets                                      |
| `convention` | `AGENTS.md` or a repo-authored skill                |
| `factory`    | `prompts/` or the governing `phoebe.config.ts`      |
| `engine`     | Phoebe itself, filed on the tenant's own repository |

The grouping run leaves out a problem whose fix merged after the units that
showed it, and lists it under `omitted` with its cause and the PR, commit or
issue that fixed it. The kind files nothing from `omitted`.

The kind checks every finding and files from it. It drops a finding whose
units ran on fewer than two distinct issues or PRs, and logs why. Several units
on one issue count once, and a unit on a PR counts as the issue that PR was
opened for. A finding's key is
`<category>:<target>`. Proposals are issues and PRs alike, and a merged PR
counts as completed:

| What the proposals with that key show                    | What the run does                                  |
| -------------------------------------------------------- | -------------------------------------------------- |
| none                                                     | files a new proposal                               |
| one is open                                              | comments on it, listing the units it does not list |
| the newest closed as completed, or merged                | files a new proposal opening "Regression of #N"    |
| the newest closed any other way, within the last 90 days | nothing                                            |
| the newest closed any other way, more than 90 days ago   | files a new proposal                               |

A regression counts only the units that started after the fix closed. Every
proposal is labelled `phoebe:observer`, never the ready label, so Phoebe works an
issue only after a person gives it the ready label. Its body carries
`<!-- phoebe-observer finding=<category>:<target> -->` and a hidden list of the
units it names. A comment that adds units to an open proposal opens with the
finding's cause, so a person can spot a unit that does not belong. Findings
with more units file first, and the rest past `maxProposals` are skipped.

**PR mode**, the default, files a `convention` or `factory` finding as a PR.
`ticket` and `engine` findings are always issues. For each PR proposal one
agent run edits a fresh checkout of the default branch, with the prompt
`kinds/observer/edit-prompt.md`. Code then reads every path the edit changed and
checks it against the allowlist:

- `AGENTS.md`
- `prompts/**`
- `phoebe.config.ts`, the governing config
- files inside a skill directory under `.agents/skills/` that `skills-lock.json`
  does not list

| What the edit changed                                                     | What the run files                              |
| ------------------------------------------------------------------------- | ----------------------------------------------- |
| only allowlisted paths                                                    | a PR on `<branchPrefix>observer/<key>-<hash>`   |
| any other path, a vendored skill or `skills-lock.json` included           | an issue naming the paths outside, and no PR    |
| `prompts/**` or `phoebe.config.ts` where the repository does not track it | an issue carrying the suggested diff, and no PR |
| nothing                                                                   | an issue saying so                              |

When the repository does not track the governing config or a prompt at those
paths, as in a workspace whose config lives elsewhere, the kind copies the live
files from the runtime root into the checkout first. The edit run then changes
the real files, and the diff in the issue applies where they live.

A PR carries one commit with the edit alone, based on the default branch. It
is an ordinary Phoebe PR, so `reviews`, `checks` and `conflicts` work it, and
Phoebe never merges it. The PR body ends with a line saying that the
`phoebe:bench` label measures the change, whichever allowlisted path it edits,
with the [`bench`](#bench-measure-a-prs-prompt-and-model-against-the-default-branch-opt-in)
kind. The observer adds that label itself only with
[`bench: true`](#benching-proposals). A run that opens three PRs makes four
agent runs: the grouping run and one edit run each. With `mode: "issues"` every
finding is an issue and a run makes one agent run.

<a id="benching-proposals"></a>

**Benching proposals.** With `bench: true` the observer adds `phoebe:bench` to
each PR proposal when it opens it. The body then says that the observer
requested a bench, and does not ask the reader to add the label. Proposals filed
as issues get no label. The observer creates the label when the repository has
none. It adds the label once, so new evidence on an open proposal does not start
another bench. If it cannot add the label, it logs the failure and comments on
the PR asking a person to add it. The proposal still counts as filed. The
observer does nothing with the comparison, which the `bench` kind comments on
the PR for a person to read.

One observer run can start up to `maxProposals` benches, and the `bench` kind's
`maxFixtures` and `repeat` set the size of each. Nothing else limits them, so set
a [spend ceiling](configuration.md#spend-limits-spend) on the bench pipeline
before you turn this on:

```ts
pipelines: {
  observe: {
    kinds: { observer: { path: "phoebe-agent/kinds/observer", every: "7d", bench: true } },
  },
  bench: {
    kinds: { bench: { path: "phoebe-agent/kinds/bench", suite: "bench/suite.json" } },
    spend: { ceiling: { usd7d: 50 } },
  },
},
```

A bench evaluates the PR head's `phoebe.config.ts` as code, without GitHub
credentials or provider keys in its environment. With `bench: true` that happens
before a person has read the PR.

The run's summary is the `detail` of its unit record, so `phoebe history` shows
what it did:

```text
2 proposals filed (#41, #42), 1 folded into #38, 1 skipped; coverage work 14d, intake 9d
```

Each problem the grouping run omitted as fixed follows the coverage, as its
cause and the ref that fixed it:

```text
nothing filed; coverage work 14d, intake 9d; omitted as fixed: The image could not run pnpm 12. (#872)
```

Coverage names each pipeline it read and how far back that history reaches,
which is less than `lookback` when the pipeline is new or its older units have
rotated out.

## `doc-updates`, correct docs that merged code made false (opt-in)

Reads what merged into the default branch since its last run, finds the
[doc drift](../GLOSSARY.md) it caused, and opens one pull request with the
corrections. A person merges it. It does not audit the whole tree, so text that
was already false before the first run stays as it is.

```ts
pipelines: {
  docs: {
    kinds: {
      "doc-updates": {
        path: "phoebe-agent/kinds/doc-updates",
        // every: "7d", lookback: "14d", maxMerges: 50, labels: ["docs"],
      },
    },
  },
},
```

| Option      | Default   | Meaning                                                                      |
| ----------- | --------- | ---------------------------------------------------------------------------- |
| `paths`     | see below | Glob patterns for the docs it may correct, relative to the repository root.  |
| `every`     | `"7d"`    | How long after its last finished run it runs again.                          |
| `lookback`  | `"14d"`   | How far back it reads when it has no saved position, as on the first run.    |
| `maxMerges` | `50`      | The most merges one run reads, oldest first. The rest wait for the next run. |
| `labels`    | `[]`      | Labels added to the pull request it opens. A missing one is created.         |

An unknown option fails registration. The tuning knobs and
`PHOEBE_DOC_UPDATES_*` apply as for any kind, and it can share a pipeline with
other kinds. The prompt is `kinds/doc-updates/prompt.md` in the engine checkout;
to edit it, copy it out and re-point `promptFile`. The kind needs no credential
beyond the container's git and `gh` ones.

**The files.** The default `paths` cover every `AGENTS.md`, `CLAUDE.md`,
`GLOSSARY.md`, `GLOSSARY-MAP.md`, `CONTEXT.md` and `README.md` at any depth, and
the Markdown files directly in `docs/`. A `paths` in the block replaces that
list. These are never edited, even when `paths` matches them:

- ADRs, which are files in a folder named `adr` or `adrs`, or in
  `docs/decisions/`, `doc/decisions/` or `architecture/decisions/`, and files named
  like `adr-0001-title.md`.
- Vendored skills, which are the ones a `skills-lock.json` names.
- Changelogs, which are files whose name starts with `changelog`, `CHANGES.md`,
  `HISTORY.md`, and anything in a `changelog/` folder.
- Anything under `.changeset/`.
- Symlinks. The file a symlink points at is edited when `paths` covers it.

**The schedule.** Each poll, the kind offers one unit, ref `doc-updates`, once
`every` has passed since its last finished run. The time is saved in the state
file, so a restart does not start a run. A failed or timed-out run is tried again
an hour later, or after `every` if that is shorter. After `maxUnproductiveRuns`
of them in a row, the kind waits until the default branch moves or the pipeline
restarts.

**A run** does this:

1. **Read the merges.** It takes the commits on the default branch's first-parent
   history after the last one it read. A feature branch that lands is one merge.
   A commit pushed straight to the default branch counts too. The kind leaves out
   its own merged pull requests. With no merges to read, the run finishes without
   an agent run.
2. **Agent pass.** The agent reads the merges against the covered docs. It
   corrects or removes statements the merges made false, and adds missing entries
   to a list or table that is meant to be complete. For each file it edits, it
   names the merge that made the text false and a path in the code that shows it.
   It commits and pushes nothing.
3. **Check.** Code checks that the run read that merge, and that the path is on
   the default branch or that merge removed it. A file with no valid proof is
   reverted. So is a new file, a deleted one, and any edit outside the covered files.
4. **Pull request.** The edits that stay are committed and pushed to a branch
   under `<branchPrefix>doc-updates/`. When nothing stays, there is no pull
   request, and the log says what was reverted.

**The pull request** lists each corrected file with its merge, its code and the
agent's reason. It then lists the reverted edits and why. A rule that
merged code breaks is not changed, because the code may be what is wrong. An
edit to a line that holds such a rule reverts the file. The rule and the merge go
under "Needs a decision". A run that finds a broken rule but corrects nothing only
logs it.

Each commit the kind makes lists all its corrections, with the merge, the code and
the reason. The body shows 50 corrections a run. When it would grow past 64,000
characters, the new run is listed by count and the oldest runs are dropped from the
body, and their commits still list them.

**One is open at a time.** While it is open, the next run merges the default
branch into it, adds a commit, and adds a section to the body. It never rebases or
force-pushes, so commits other people pushed stay. When the default branch
conflicts with it, the kind logs that once and waits for the conflict to be
resolved, by a person or by the `conflicts` janitor.

**Closing it unmerged turns its corrections down.** They are not proposed again,
because the next run reads only newer merges. They come back only when a later merge
makes the text false again.

**An open [`observer`](#observer-propose-fixes-for-what-keeps-going-wrong-opt-in)
pull request** holds the files it changes. This kind leaves them alone. The first
run after that pull request closes also reads the merges those files missed. When
they missed more than `maxMerges`, they catch up over several runs.

**The saved position** is the last commit read. It is in `doc-updates.json` in the
pipeline's state directory, and it moves only when a run finishes. The pull request
has it too, in `<!-- phoebe-doc-updates commit=<sha> -->`. When the state file is
lost or names a commit that left the default branch's history, the kind reads the
position from its newest pull request, open or closed. The
list of files an observer pull request held is only in the state file, so losing it
loses the merges they missed. When neither the file nor a pull request names a
commit in that history, the kind goes back `lookback`.

The kind never merges. Agents read these files before anything else, so a person
reads every correction.

**A tenant with its own container.** A tenant with a
[`container` block](configuration.md#a-container-for-one-tenant-container) can schedule
`doc-updates`. The kind's git, its files and its agent go through the unit's execution
and get no GitHub token. The engine pushes the corrections and keeps the saved position.

**Git LFS.** With or without that block, the kind's git does not download LFS files,
because a download can need the token. When it merges the default branch into an open pull
request, the agent sees each LFS file that the merge changed as a pointer.

## `bench`, measure a PR's prompt and model against the default branch (opt-in)

When an open PR gets the `phoebe:bench` label, from a person or from an observer
with [`bench: true`](#benching-proposals), the kind replays the deployment's
bench suite twice: once with the default branch's `issues` prompt, settings and
guidance, and once with the PR head's. Guidance is every `AGENTS.md`, everything
under `.agents/skills/` and `.claude/skills/`, and `skills-lock.json`.
`CLAUDE.md` is not guidance. The kind then comments the two sets of figures on
the PR. It runs in a pipeline of its own:

```ts
pipelines: {
  bench: {
    kinds: {
      bench: {
        path: "phoebe-agent/kinds/bench",
        suite: "bench/suite.json",
        // maxFixtures: 10, repeat: 1, judge: { provider: "claude", model: "claude-opus-5-6" },
        // benchNewDefault: true,
      },
    },
  },
},
// A bench replays up to maxFixtures × 2 × repeat trials in one unit.
workKinds: { bench: { runTimeoutMs: 12 * 60 * 60 * 1000 } },
```

| Option            | Default | Env                                                       | Meaning                                                                                                      |
| ----------------- | ------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `suite`           | none    | `PHOEBE_BENCH_SUITE`                                      | The suite file, relative to the deployment directory. Required.                                              |
| `maxFixtures`     | `10`    | `PHOEBE_BENCH_MAX_FIXTURES`                               | How many fixtures a bench replays. It takes the newest, by PR number.                                        |
| `repeat`          | `1`     | `PHOEBE_BENCH_REPEAT`                                     | How many times each fixture and contender pair is replayed.                                                  |
| `judge`           | off     | `PHOEBE_BENCH_JUDGE_PROVIDER`, `PHOEBE_BENCH_JUDGE_MODEL` | A provider and a model that judge each trial with commits. See [The judge](operating.md#the-judge).          |
| `benchNewDefault` | `false` | `PHOEBE_BENCH_BENCH_NEW_DEFAULT`                          | Bench the engine's default model when a release changes it. See [Default-model bench](#default-model-bench). |

An env name beats the file, as for every catalogued setting. A judge needs both
its provider and its model, from either place. An unknown option fails
registration. So does declaring the kind in a pipeline that runs any other
kind, and so does a `concurrency` above 1. The kind never takes a slot the work
pipeline wanted. The kind sets no run budget of its own, so the 45-minute default
applies until you raise it with `PHOEBE_BENCH_RUN_TIMEOUT_MS` or
`workKinds.bench.runTimeoutMs`. Set it high enough for a whole bench, since the
deadline covers the bench, not one trial. A bench that outruns it is aborted and
the label stays, so every retry fails the same way until the PR is quarantined.
Each trial still uses the tenant's `issues` run budget.

**Fetch and select.** Each poll lists the 100 oldest open PRs that carry the
label and not `phoebe:quarantined`. Quarantined PRs are left out before the
limit applies, so they never crowd out a PR bench could run. Each PR listed is a
unit, ref `pr:<n>`, whose revision is the PR's head. A PR already in flight is
skipped.

**A run** does one of five things:

| What the run finds                                                                                 | What it does                                                                       |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| no file at `suite`                                                                                 | comments `phoebe bench select > bench/suite.json`, removes the label, runs nothing |
| a suite that does not parse                                                                        | comments the error, removes the label, runs nothing                                |
| the PR head's `issues` prompt, provider, model, effort and guidance all match the default branch's | comments that there is nothing to measure, removes the label, runs nothing         |
| a suite where every fixture's merged PR changed guidance                                           | comments that no fixture is left to replay, removes the label, runs nothing        |
| anything else                                                                                      | runs the bench, posts a new comment, removes the label                             |

The bench has two contenders. `main` uses the default branch's `issues`
prompt, provider, model, effort and guidance. `pr` uses the PR head's. Bench
reads each prompt as text through `git show` in the hub clone. It gets each side's
settings by evaluating that commit's governing config in a child process. The
child's environment is the agent allowlist with every GitHub credential and
every provider key taken out, and a HOME of its own. Only the resolved
settings come back, as JSON. The child reads the config file alone, with no
`PHOEBE_*` names applied, so both sides are read the same way. A commit that
does not track the governing config leaves that side on the deployment's own
settings.

Bench looks for the governing config and the prompt in the repository under the
path the deployment reads them from. When the deployment directory sits inside
a git work tree, bench tries the path relative to that tree's root first. Then
it tries the path relative to the repository root, the layout the observer's
PR proposals assume.

**Guidance is carried into every trial**, whether or not the PR changes it. A
trial's repository starts at the fixture's `baseSha`. Before the agent starts,
bench makes the guidance there match its contender's commit exactly, and
removes any guidance file that commit lacks. This goes in as one commit on top
of `baseSha`. The trial is measured from that commit, so its commit count, its
diff stats, its patch and what the judge reads hold only the agent's own work.
An agent's own edit to `AGENTS.md` still counts. Bench copies the files in from
the hub clone, and no later commit comes with them.

Each fixture's baseline carries the default branch's guidance over the merged
PR's head before its gates run. A repository whose checks read those files can
fail there. That fixture is then unstable for the run,
and none of its trials run.

A fixture whose merged PR itself changed guidance is not replayed, because
carrying guidance in would undo that change or show it to the agent. The
kind leaves these fixtures out first, then takes the newest `maxFixtures` of
the rest.

Bench reads each side's guidance as it stands, as it does the prompts. When the
default branch changed a guidance file after the PR branched and the PR's head
lacks that change, the comment says the PR is behind and names the files.

The run then calls `runBench`, the same function `phoebe bench run` uses. It
passes those fixtures, both contenders, `repeat` and the
judge, and records the run under `bench/<runId>/` like any bench run.
Baselines and unstable fixtures work as described in
[Baselines and unstable fixtures](operating.md#baselines-and-unstable-fixtures).
Bench stores no reference report between runs.

**The comment** is a new one for every bench. It names the head SHA and the
`runId`, and puts `main` and `pr` side by side: settings, prompt, guidance,
trials, test pass rate, no-change count, median tokens, median cost per trial,
and judge verdicts when the judge is on. Under the table it names the guidance files that
differ, the fixtures it did not replay and the unstable fixtures, which no
score counts, and gives the bench's total cost. The comment sets no check status and fails
nothing.

**The label.** Bench removes the label after it posts the comment, so adding
the label again runs a new bench. A new push does not start one. When the deployment
restarts or the run deadline expires mid-bench, the label stays on, and the
next poll runs the bench again.

**Spend.** The bench's unit record in `units.jsonl` holds every agent run its
trials and its judge made, with the same usage and cost as
`bench/<runId>/trials.jsonl`. Unit history, `phoebe history`, the console and
[spend limits](configuration.md#spend-limits-spend) count them like any other
unit's. The trials themselves stay in the run directory, so a trial's outcome
never counts as work. A baseline starts no agent and costs nothing. Limits are
weighed when the record is written, so a bench in flight finishes and can take
the spend past a ceiling. A bench that fails or is cut off is recorded with the
runs of the trials that had finished. If the engine process ends mid-bench, the
unit is abandoned and its record has no agent runs, so that spend is not counted.

**Quarantine.** A bench that fails after a trial is recorded, with at least one
agent run in it, counts toward `maxUnproductiveRuns`, like any PR unit that fails
after its agent ran. At the limit the engine labels the PR `phoebe:quarantined`.
A bench that fails before any trial is recorded does not count, even when the
failing trial's agent ran. A bench that outruns its budget always
counts, as any PR unit's timeout does. A pipeline that runs a PR janitor lifts the
label once a push moves the PR's head. Without one, remove the label by hand.

### Default-model bench

The engine ships a default model for each provider, and a release can change one.
With `benchNewDefault: true`, the kind then benches the new default against the
model `issues` ran on before, and files the comparison as an issue. No PR or
label is involved. The option is off by default.

**What starts one.** Each cycle reads two values: the model `issues` resolves to for
this tenant, and the engine's default model for the `issues` provider. A
`defaultModels` override in the config changes the first and never the second.
The kind keeps both in `default-model.json` in its pipeline's state directory, so
they survive a restart at a new engine ref.

| What the cycle finds                                 | What it does                                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| no state file, on the first cycle with the option on | records both values, starts nothing                                                             |
| the same default model                               | records the current `issues` model, starts nothing, so changing your own model never starts one |
| another `issues` provider                            | records the new values, drops any pending change, starts nothing                                |
| a new default model                                  | holds the change as pending, to bench the recorded `issues` model against the new default       |

A tenant on the defaults gets the old default against the new one. A tenant that
names a model gets that model against the new default. When the two are the same
model, or that pair was benched before in either order, nothing runs and no issue is
filed. A newer change replaces a pending one.

**The run.** The two contenders are `before` and `new-default`. Both use the
`issues` provider, effort and prompt file as the tenant resolves them now,
its `PHOEBE_*` names included, and differ only in model. The kind carries no
guidance into these trials: each reads the `AGENTS.md` and skills in its
fixture's own tree, as under `phoebe bench run`. So a fixture whose merged PR
changed guidance is replayed too. `suite`, `maxFixtures`, `repeat` and `judge`
apply as they do to a PR. A labelled PR is always benched first.

**The issue** names both models, both default models and the `runId`, and shows
the table a PR comment shows, with the unstable fixtures and the total cost. It
says how to name a model for `issues`. It wears no label, so nothing picks it up
as work. When every trial of one contender failed or timed out, the issue opens
with a warning. The provider CLI in your image may be too old for that model, or
the model may no longer be offered. A trial also fails when its commits fail
`checkCommand` or `testCommand`, so the warning says how many of the trials left commits.

With no suite file, or one that does not parse, the kind files an issue that says
nothing ran and how to pin a suite. That change is then done. It is not benched
once you add a suite.

**Until the issue is filed**, the change stays pending through a restart, a spend
hold or a failed bench. When the bench finished but GitHub refused the issue, the
next cycle files it without benching again. A bench that fails after a trial
with an agent run is recorded, or outruns its budget, counts toward `maxUnproductiveRuns`. It has no
PR to label, so at the limit the engine stops offering it until the process
restarts. Its trials count toward unit history and spend limits as a PR
bench's do.

## `plan`, turn a spec into tickets once a person approves (opt-in)

When a person puts the `phoebe:plan` label on an open issue, the kind reads it as a spec.
An agent proposes the tickets that build it and the order they depend on each other. A
person approves the [plan](../GLOSSARY.md) in a comment, and the engine creates the
tickets:

```ts
pipelines: {
  work: {
    kinds: {
      plan: {
        path: "phoebe-agent/kinds/plan",
        // label: "phoebe:plan", maxTickets: 12, applyReadyLabel: false,
      },
    },
  },
},
```

| Option            | Default         | Meaning                                                                                                                      |
| ----------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `label`           | `"phoebe:plan"` | The label that asks for a plan. The first poll that finds no issue wearing it creates it in the repository if it is missing. |
| `maxTickets`      | `12`            | The most tickets one plan proposes.                                                                                          |
| `applyReadyLabel` | `false`         | Whether every ticket the kind creates gets the `readyLabel`. Off, a person adds it.                                          |

The tuning knobs and `PHOEBE_PLAN_*` apply as for any kind. An unknown option fails
registration. The kind pauses for approval and resumes its session for a revision, so it
needs a provider that can resume one: `claude`, `codex`, `pi`, `opencode` or `grok`. If the kind resolves to `cursor` or `antigravity`,
on its first run or on a step-up, `phoebe pipelines` and the pipeline's boot fail with a
message that names the provider. `pausable: false` fails them too. The kind never runs under
`--run-once`, which cannot pause.

A tenant with a [`container` block](configuration.md#a-container-for-one-tenant-container)
can schedule `plan`.

Do not leave the `readyLabel` on a spec. The `issues` kind would work the spec itself.

**Fetch and select.** Each poll lists the open issues with the label and takes the oldest. It
skips one that wears `phoebe:blocked`, `phoebe:quarantined` or the `processingLabel`, and one
that is paused on a question.

**The run.** The agent works in a read-only checkout of the default branch and commits
nothing. It reads `AGENTS.md`, the glossary and the ADRs, then the spec, its comments, and the
spec's sub-issues, open and closed. If the repository has a `to-tickets` skill, the agent
slices by its rules, and otherwise by the prompt's: each ticket is one pull request, covers
every layer it needs, and names its blockers. The prompt is
[`kinds/plan/prompt.md`](../kinds/plan/prompt.md). Copy it and point `promptFile` at the copy
to change it.

**The plan.** The agent hands every ticket to one unit tool, `propose_plan`. Each ticket
has a title, what to build, acceptance criteria, what is out of scope, and its blockers. A
blocker is another ticket of the plan or an issue already in the repository. The tool refuses a
plan and tells the agent why when it:

- has no tickets, or more than `maxTickets`
- has a blocker that is no ticket of the plan and no issue in the repository, or is a pull
  request or the spec itself
- has blockers that form a cycle
- carries a `<!-- phoebe… -->` marker
- does not fit in one GitHub comment, 65,536 characters

**Approval.** An accepted plan pauses the unit like any
[question for a person](configuration.md#questions-for-a-person-paused-units). The comment
on the spec lists the tickets in blocking order as `T1`, `T2` and so on, with each ticket's
full body folded below. It offers `1. Approve` and `2. Revise`.

- A reply of `1` or `Approve` and nothing else approves the plan. The engine creates the
  tickets it posted. No agent runs.
- Any other reply asks for a revision, including "approve, but drop the second ticket". The
  engine creates nothing, resumes the agent's session with the reply, and the agent proposes
  again.

Plans and `ask_human` questions share `maxQuestionsPerUnit`. When the budget is used up,
the next plan is posted and the spec is parked as `phoebe:blocked`.

**What approval creates.** The engine creates the tickets in blocking order. For each one it:

1. Creates the issue, with a `Blocked by #N` line in the body for each blocker. A tenant that
   changed `blockedByPattern` needs one that still reads that line.
2. Makes it a native sub-issue of the spec.
3. Records each blocker as a native blocking edge.
4. Adds the `readyLabel` when `applyReadyLabel` is on. Selection holds a blocked ticket back
   by its `Blocked by #N` lines, so every ticket gets the label at once.

It then takes the kind's label off the spec and comments with the created tickets in order.
The spec stays open. The unit's record says `completed` and names the tickets.

**When creation fails**, the next pass tries again and creates only what is missing. The
engine records each ticket in `state/<pipeline>/plans/<spec>.json` as it creates it, and each
ticket's body carries a hidden marker that finds one whose creation was never recorded. After
`maxUnproductiveRuns` failures in a row the engine parks the spec as `phoebe:blocked`, with a
comment that says which tickets exist, which do not, and what failed. If you then remove
`phoebe:blocked`, the kind plans the spec again, and tells the agent about the tickets that are
its sub-issues.

**A spec that is not ready.** The agent asks through `ask_human` for a decision the spec
leaves open. It parks the spec with `mark_blocked` when a decision is missing that it cannot
ask for, or when the work needs more than `maxTickets` tickets. The comment says which.

**Planning again.** Put the label back on a spec to plan what its sub-issues do not cover. The
kind never edits, closes or relinks a ticket that already exists.

## `flaky-tests`, find tests that fail on and off (opt-in)

Reads the repository's GitHub Actions history once a day, finds the test files
that fail on and off, and files one ticket for each with the cause it found. A
test file like that is a [flake](../GLOSSARY.md). The kind never starts a
re-run, never runs a test, and leaves the fix to the
[`issues`](#issues-start-new-work) kind once a ticket has the `readyLabel`.

```ts
pipelines: {
  ci: {
    pollIntervalMs: 600_000,
    kinds: {
      "flaky-tests": {
        path: "phoebe-agent/kinds/flaky-tests",
        // every: "1d", lookback: "14d", minBranches: 3, maxTickets: 3,
        // label: "phoebe:flaky", triagedLabel: "triaged", applyReadyLabel: false,
      },
    },
  },
},
```

Every option has a default, so a block with only its `path` works:

| Option            | Default          | Meaning                                                                                                                                        |
| ----------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `every`           | `"1d"`           | How long one scan's results stand. `12h`, `1d`, `1w`.                                                                                          |
| `lookback`        | `"14d"`          | How far back a scan reads workflow runs.                                                                                                       |
| `minBranches`     | `3`              | Branches a file must fail on to be a suspect without a passing re-run.                                                                         |
| `maxTickets`      | `3`              | The most new tickets one scan files. It is also how many suspects one scan has investigated.                                                   |
| `label`           | `"phoebe:flaky"` | On every ticket. Created on demand.                                                                                                            |
| `triagedLabel`    | `"triaged"`      | On a ticket whose cause was found, when `applyReadyLabel` is off. Created on demand.                                                           |
| `applyReadyLabel` | `false`          | Give a ticket whose cause was found the tenant's `readyLabel` instead.                                                                         |
| `logsPromptFile`  | the engine's own | The prompt that reads test names out of job logs. `promptFile` re-points the investigation's prompt. Both resolve against the asset directory. |

An unknown option or a bad value fails registration. So does a `label` or
`triagedLabel` that is the tenant's `readyLabel`. The tuning knobs and
`PHOEBE_FLAKY_TESTS_*` apply as for any kind. The prompts are
`kinds/flaky-tests/prompt.md` and `kinds/flaky-tests/logs-prompt.md` in the
engine checkout. To edit one, copy it out and re-point it.

**The permission it needs** is `Actions: read`, which Phoebe already asks for.
There is no new token. The engine makes every GitHub call, and the kind's agents
hold no GitHub credential, because the logs they read are untrusted. A tenant
that sets `legacyAgentGitHubToken` for all its kinds
overrides that.

**What counts as a flake.** A test file is a suspect when, inside `lookback`,
either is true:

- One of its tests failed, and the same job passed in a later attempt of the
  same run. Once is enough.
- Its tests failed on at least `minBranches` branches. A pull request and its
  merge queue run count as one branch.

Branches can also fail together because they share a broken commit, so a suspect
is only a ticket after an agent has looked at it.

**One scan** is one unit, `ref` `flaky-tests:scan`:

1. It lists the runs that started inside `lookback`, however many there are, and
   leaves out every run whose head is a fork. A run that passed on its first
   attempt has nothing to read.
2. It reads the failed jobs of every attempt, and each failed job's log. A log
   that has expired or cannot be read is logged and passed over.
3. An agent names the failing tests, ten logs to an agent run, so any test runner
   works.
   Code keeps a name only when the log has it and has its file, and the file is in
   the default branch's checkout. A path relative to a package counts when exactly
   one file in the repository ends with it. An absolute path has to lead to the file
   from the root of the job's checkout. A job that failed for another reason,
   such as a checkout or an install, names no test.
4. It queues up to `maxTickets` suspects, those with the most failed jobs first.
   The rest wait for the next scan. A suspect whose investigation failed goes behind
   the ones not tried yet.

A log read in one scan is not fetched or read again, so the first scan is the
long one. What each batch of logs named is saved as it goes. A scan that runs out
of `runTimeoutMs` is tried again an hour after it started and carries on from
there. Raise `runTimeoutMs` on the block if a busy repository needs several
tries.

**One investigation** is one unit per suspect, `ref` `flaky-tests:<path>`. An
agent reads the failures, the code and the git history in a `readonly` checkout of
the default branch, along with the open issues people wrote that name the file. It
ends on one of these:

| Decision            | What happens                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| flake, cause found  | A ticket with the cause, the change and how to tell it worked. It wears `label` and `triagedLabel`, or `label` and `readyLabel` when `applyReadyLabel` is on.   |
| flake, no cause yet | A ticket with what was learned and what is still open. It wears `label` alone.                                                                                  |
| not a flake         | Nothing is filed. The reason is logged and the file is left alone for 7 days. A passing re-run ends that at once, and rules this decision out for that suspect. |
| already reported    | Nothing is filed, because an open issue a person wrote covers the file. The reason is logged and the file is left alone for 7 days.                             |

A run that leaves no usable result fails and files nothing. A later scan tries the
suspect again.

**The ticket** is `Flaky test: <path>`, one per file. Code writes the evidence from
CI data: each failing test, how often and on how many branches it failed, the first
and last failure, and links to the failed runs and to the passing re-run. The
agent's sections follow, with secret-shaped text redacted. Every ticket says that
the cause has to be fixed, that retries, skipping the test and deleting it are not
fixes, and that a longer timeout needs a reason in the ticket.

**What is already filed** lives on GitHub. Every ticket carries
`<!-- phoebe-flaky-test file=<path> -->`, and each scan and investigation reads
those markers back. It also reads the newest issues, because search can lag a
ticket that was only just filed:

| Tickets for the file                            | What the scan does                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| one is open                                     | nothing                                                                                                            |
| any was closed as not planned or as a duplicate | nothing, until a person reopens it                                                                                 |
| all were closed as completed                    | files a new ticket that opens "Regression of #N", when runs first started after the newest close make it a suspect |

The data volume keeps the logs already read, the queue, and the decisions that
filed nothing. Losing it costs repeat reads and agent runs, never a second ticket.

## Watermarks

Janitors record their progress as **hidden HTML-comment markers** on the PR so
state survives across engine restarts (nothing is kept in memory between
cycles). The parser reads comments newest-first and takes the first marker it
finds, so the latest matching marker wins when several exist. Deleting the newest
one falls back to the next-newest rather than to a clean slate. To reset state,
move whatever the marker is keyed on (see the table below) or remove the newest
matching comment. See [`operating.md`](operating.md#watermark-comments) for the
operator's view.

| Kind                  | Marker                   | Keyed on                          | Effect                                                                                                                                                                                               |
| --------------------- | ------------------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conflicts`           | `phoebe-conflict-fail`   | `prHead` + `mainHead`             | Skip re-fixing until either the PR or the base moves.                                                                                                                                                |
| `checks`              | `phoebe-checks-fail`     | `prHead`                          | Skip re-fixing until the PR head moves.                                                                                                                                                              |
| `reviews`             | `phoebe-reviews-handled` | `latest` activity timestamp       | Only re-run on review activity newer than this.                                                                                                                                                      |
| `sentry`              | `phoebe-sentry`          | the Sentry group id               | In the filed issue's body, not a comment; read back by one search per cycle across every state ([above](#sentry-triage-production-errors-opt-in)).                                                   |
| `dependency-updates`  | `phoebe-dependencies`    | the bundle key and fingerprint    | In the filed issue's body and the PR opened from it; read back by one issue search and one PR search per scan ([above](#dependency-updates-file-dependency-tickets-opt-in)).                         |
| `dependency-security` | `phoebe-dependencies`    | the bundle key and fingerprint    | As for `dependency-updates`; its keys are `<manager>:security:<package>` ([above](#dependency-security-file-security-advisories-opt-in)).                                                            |
| `observer`            | `phoebe-observer`        | the finding's category and target | In the proposal's body, issue or PR, not a comment; read back by one issue search and one PR search per run across every state ([above](#observer-propose-fixes-for-what-keeps-going-wrong-opt-in)). |
| `doc-updates`         | `phoebe-doc-updates`     | the last commit read              | In the pull request's body, not a comment; read back when the saved position in the pipeline's state directory is lost ([above](#doc-updates-correct-docs-that-merged-code-made-false-opt-in)).      |
| `flaky-tests`         | `phoebe-flaky-test`      | the test file's path              | In the ticket's body, not a comment; read back by one search and one issue list per scan and per investigation, across every state ([above](#flaky-tests-find-tests-that-fail-on-and-off-opt-in)).   |

## Writing your own kind

A custom kind is authored code implementing the same contract as the five
built-ins, declared under any non-built-in `kinds.<name>` key (field syntax and
the declaration arms live in
[`configuration.md` → Custom work kinds](configuration.md#custom-work-kinds)).
After boot-time registration the engine cannot tell a built-in from a custom
kind: `workOrder`, `workKinds` tuning blocks, `PHOEBE_<KIND>_*` env vars
(hyphens in the name become underscores), quarantine, concurrency slots, the
run deadline, and the prompt-existence check all apply uniformly.

The run deadline wraps your whole `run`, not just the agent spawn. When the
budget expires, the engine races the deadline against `definition.run`,
propagates `RunTimeoutError`, releases the concurrency slot, and counts the
timeout toward quarantine once an agent has run (a deadline that expires first
releases the claim uncounted) — regardless of where in `run` execution is. Your
`run` receives `ctx.signal`, an `AbortSignal` that fires on expiry; a
cooperative kind passes it to async operations (network calls, `sleep` loops)
or polls `signal.aborted` to stop early. The engine races the deadline
regardless, so an uncooperative `run` still hits the same accounting path — it
just keeps executing as an orphan until it finishes or errors on its own.

A kind is ordinary code in the engine process — nothing sandboxes it, and the
`ctx` surface is an ergonomics contract, not a capability boundary.
Registering one is the same trust decision as editing the config itself:
see [`trust.md` → The config is code](trust.md#the-config-is-code).

Start from [`examples/custom-kind/`](../examples/custom-kind/) — a full-form
kind (a stale-PR nudger) beside the inline prompt-only-producer cheap case.
Copy-from-example is the supported path; there is no scaffold command.

### The definition object

```ts
import type { WorkKindDefinition } from "phoebe-agent";

type Gathered = /* whatever your fetch collects */;
type Unit = { ref: string; github?: { objectType: "issue" | "pr"; id: number }; /* … */ };

export default {
  name: "my-kind",              // must match the kinds.<name> key
  oneShotEligible: false,       // may a unit run under --run-once?
  promptFile: "prompts/my-kind-prompt.md",
  workspace: "worktree",        // or "scratch" / "readonly" — modes below
  unitKey: "issue",             // or "pr" / "none" (the default) — which sweeps cover it
  unitLabel: "my-queue",        // with unitKey "issue" only: the queue label its tickets wear
  requiredEnv: ["SLACK_BOT_TOKEN"],  // env keys this kind's code reads
  agentEnv: ["SLACK_BOT_TOKEN"],     // the subset its agent children may see
  usesExecutionBackend: true,   // its commands and files go through ctx.execution (see below)
  mcpTools: [/* … */],          // unit tools its agent runs get (see Unit tools below)
  pausable: true,               // may its units pause on a question for a person?
  wakeEvents: ["issues"],       // GitHub events that wake its pipeline early (see below)
  model: "…", effort: "…",      // optional agent defaults (see tuning below)
  stepUps: [{ model: "…" }],    // settings for the runs after a bad run (see tuning below)
  preReview: true,              // with unitKey "issue" only: a second reader before the PR (see tuning below)
  report: {
    noun: "…(s)",               // idle-report noun
    describe: (unit) => "…",    // one line naming a unit in logs
  },
  async fetch(ctx) { /* gather this cycle's candidates */ },
  select(gathered, ctx) { /* { unit, skipped, total } */ },
  async run(unit, ctx) { /* work the unit; throw = failure; may return { summary } */ },
  async onAnswer(unit, answered, ctx) { /* optional: act on the answer to your tool's question */ },
} satisfies WorkKindDefinition<Gathered, Unit>;
```

A module may instead default-export a factory `(config) => definition` — the
shape the built-ins themselves use — to bake resolved-config values in.

**Fetch** gathers everything `select` will need; its return value is opaque to
the engine and handed back to your `select` (and only yours). Per-unit read
failures should be absorbed (warn and drop the candidate); a _thrown_ fetch
kills the whole cycle, and the bootstrapper's restart loop is the recovery.
**Select** must be pure over the gathered data plus the cycle services — the
engine gathers every kind before selecting any, so a select that re-fetches
would see a different world than its neighbours (`select` receives `ctx`, but
must not touch `ctx.github`). **Run** owns every consequence of the unit —
pushes, comments, watermarks; the engine's interest is limited to success
(return) vs. failure (throw), the run deadline, and quarantine accounting. A
`run` may resolve with `{ summary: "one line" }`, and that line becomes the
`detail` of the unit's record in the pipeline's unit history, where a failed
unit's error text goes. `phoebe history` and the console show it.
**OnAnswer** is optional. The engine calls it with the answer to a question one of
the kind's own tools paused on, before any agent resumes
([Pausing on the kind's own question](#pausing-on-the-kinds-own-question)).

### The unit and its `ref`

Units are kind-defined payloads with one structural obligation: a `ref` string
— non-empty, single-line, stable across cycles for the same logical unit, and
unique within the kind. Every engine consumer (quarantine, logs, status
snapshots, idle reports) keys `(kind, ref)`; nothing ever parses a ref.
Built-ins use `pr:123` / `issue:88` as convention. The optional `github` field
is the timeout-escalation target: with it set, a unit that repeatedly times out,
or throws after its agent ran, gets the timeout marker, the `phoebe:quarantined`
label and the escalation comment exactly like a built-in unit; without it, those
runs are counted in memory only and the engine logs that the unit has no
escalation surface. It is
also the admission exclusion: the engine refuses to start a unit whose `github`
object another running unit already holds, and a unit that declares none gets no
exclusion and a log line saying so.

The optional `revision` field is what "the content advanced" means for a unit
the engine cannot see — a Slack thread's newest message `ts`, a row version, any
string that changes when the unit does. It is the exit from the in-memory
quarantine below; a unit that never sets it keeps its timeout count for the
process's life. Nothing else reads it, and no built-in sets it. It exists for
units the engine cannot see ([`pipelines.md`](pipelines.md#units-the-engine-cannot-see)).

The optional `unitKey` field says what your units are on the tracker, and the
tracker sweeps read it to decide whether they cover your kind. Declare `"issue"`
when a unit is a queue-labelled issue your run claims with `processingLabel`, as
`issues` and `research` do, and name that queue label in `unitLabel`. A pipeline
scheduling your kind then re-arms a claimed issue left with no PR, lifts
`phoebe:quarantined` from an issue whose content moved on, and keeps the stacked
and feature-integration PRs its runs open up to date. Declare `"pr"` when a unit
is one of Phoebe's open PRs, as the three janitors do, and the PR half of the
quarantine sweep covers it. Leave it out or write `"none"` and no sweep touches
your kind's objects.

Every issue kind claims with the same `processingLabel`, so the stranded sweep
tells a claimed ticket's kind by the queue label it still wears. A kind owns a
ticket only when the ticket wears that kind's `unitLabel`. `readyLabel` is the
weakest claim: a ticket wearing it beside another kind's label belongs to the
other kind. The sweep leaves a ticket that two kinds could claim, or that wears
no queue label the pipeline knows, claimed for a person, and a re-arm only
removes `processingLabel`, never adds a label. That makes it safe to run your
issue kind in a pipeline of its own, with one rule: never put `readyLabel` on
your kind's tickets. A pipeline only knows its own custom kinds, so a pipeline
running `issues` would read such a ticket as its own, and `issues` would select
it too.

The same sweep reads one line from your agent. If a claimed ticket has no PR and
the run's comment holds a `<!-- phoebe-blocked -->` line, the sweep doesn't
re-arm the ticket. It swaps `processingLabel` for `phoebe:blocked` and counts no
unproductive run. That is how the shipped `issues` and `research` prompts hand a
person a ticket only a person can move. The built-in kinds skip that label when they select.
A custom kind has to filter it out in `select` itself, the same way it filters
`phoebe:quarantined`.

A unit that throws before it runs any agent is not counted against its ticket.
For an issue-keyed kind the engine removes `processingLabel` from the claimed
ticket, posts no counter comment, records the unit `failed`, and waits for the
next pass before the ticket can be picked again. A setup failure says nothing
about the ticket, so it never leads to `phoebe:quarantined`. The stranded-unit
sweep still counts a claim whose unit never settled.

Every kind's units also feed the pipeline's failure hold. When three units in a
row end `failed`, `unproductive` or `timed-out` and cover at least two targets,
the pipeline admits no unit for 5 minutes. A unit's target is its `github`
object. A unit with no `github` object is its own target, keyed by its ref. The
next hold with no completed unit between lasts 10 minutes, and holds stop
growing at 60 minutes. A completed unit resets the length.
Three failures on one target start no hold, so quarantine still catches a
ticket that fails on its own. [`operating.md`](operating.md#processinglabel-means-in-flight)
has the operator's view.

### The `ctx` surface

Kind code can never import the engine — configs and kind modules load from a
container mount with no reachable `node_modules`, so value imports cannot
resolve. Everything arrives on `ctx` (types via `import type` from
`phoebe-agent`):

- `ctx.kind` — this kind's registered name.
- `ctx.config` — the full resolved config, read-only. A kind is trusted as the
  tenant; depend on what you need, sparingly.
- `ctx.options` — the declaration block's root fields beside `path` and the
  tuning knobs (`unknown`; validate it yourself). Inline definitions close over
  their values instead.
- `ctx.env` — the engine's environment, credentials included (`GH_TOKEN`, the
  provider key). A kind is trusted with them. Custom knobs ride the tenant
  `.env`.
- `ctx.github` — the cycle-scoped GitHub client (memoized `openPrs`/`mergeInfo`
  per cycle) plus the always-fresh `currentMergeInfo` for post-run re-checks.
  During `fetch`, one query reads the merge state, comments and review threads of
  every PR `openPrs` listed, and `mergeInfo`, `prCommentBodies` and
  `reviewThreads` answer from it. Looping over the PRs with them costs no extra
  calls. In `run` the comments and threads are read live.
  Three of its calls link issues of the tenant's repository to each other:
  - `addSubIssue(parent, child)` makes one issue a native sub-issue of another.
    A child that already has a different parent is an error.
  - `listSubIssues(parent)` returns every sub-issue, open and closed, as
    `{ number, title, state }`.
  - `addBlockedBy(issue, blocker)` records a native issue dependency. Phoebe's
    own selection does not read it. It holds an issue back on the
    `Blocked by #N` line in the body, so write that line as well.

  A link or an edge that is already there is left alone, so each call is safe to
  repeat. A tool's handler and `onAnswer` have the same `ctx.github`.

- `ctx.origin` — read-only views of the private clone: `fetch()` and
  `branchHead(branch)` for watermark snapshots, and `titleConvention()`, the
  repository's PR title rule as data ([PR titles](#pr-titles)):
  `{ style: "free" }`, or `{ style: "conventional", types, scopes, maxLength, … }`.
  A kind that opens PRs titles them by it.
- `ctx.cycle` — the shared stack facility: `issueBody(n)` (cycle-cached; `null`
  means unreadable — drop that candidate), `registerIssues(issues)` (feed the
  blocker index during fetch), `blockerStates()` (read it during select).
- `ctx.clock` — `now()` / `sleep(ms)`, injected so time is testable.
- `ctx.inFlight` — this kind's refs running right now, including any admitted
  earlier in the same pass. `select` must not offer one of them. Filtering on
  it is what lets your kind fill several slots when the pipeline's
  `concurrency` is above 1 ([`pipelines.md` → Units in
  flight](pipelines.md#units-in-flight)); ignore it and the engine drops the
  repeated pick, stops asking your kind for the rest of the pass, and logs why —
  so the cost is one unit at a time, never two agents on one unit.
- `ctx.quarantined` — this kind's refs the engine has quarantined in memory:
  units with no `github` target whose timeouts reached the threshold, so there
  was nowhere to write the `phoebe:quarantined` label. Filter them out of
  `select` the way you filter `ctx.inFlight`. Empty for every kind whose units
  carry `github` — those take the label path. See [Units the engine cannot
  see](#units-the-engine-cannot-see).
- `ctx.takeManualRun?.()` returns the manual run the bootstrapper forwarded
  for this kind and removes it, or null. Only the observer is ever asked
  (`phoebe observe`), and the member is absent outside a supervised engine.
- `ctx.dryRun` is `true` under `--dry-run` and absent otherwise. A `fetch` that would
  write anything has to check it first.
- `ctx.log(message)` — logs with the uniform `[phoebe][<kind> <ref>]` prefix.

`run` receives the same surface widened with:

- `ctx.workspace` — `{ mode, dir, scratch }`: the workspace your definition's
  `workspace` field asked for, prepared and removed by the engine, and the
  default cwd for a bare `ctx.agent.run(...)`. `dir` is the git shape the mode
  names; `scratch` is a directory of your own to write anything into, and is on
  every handle whatever the mode. Three modes:
  - `"worktree"` — a git worktree of the default branch, off the tenant's
    private clone, on the engine-named `<branchPrefix>workspace` branch. Repo
    context, and a branch to commit on.
  - `"scratch"` — one empty directory: no clone, no branch, no git state. What
    a kind that only needs somewhere to write files wants — drafts, a generated
    report, a fetch-and-transform pass — without the cost and the branch
    semantics of a checkout. Nothing stops a `"scratch"` kind from reaching git
    through `ctx.agent.prWorkflow` / `issueWorkflow`, which build their own
    branch-specific worktrees; the field governs the workspace the _engine_
    prepares, not what your kind may do.
  - `"readonly"` — the same worktree, _detached_ at the default branch. Repo
    context and no branch: nothing is created or moved in the clone, and a bare
    `git push` fails for want of a refspec. What a kind that reads the repo and
    publishes elsewhere wants — an audit that files issues, a summary posted to
    a channel. Read [The don't-push contract](#the-dont-push-contract) for what
    the mode does and does not promise.

  Both are created the first time they are read, and independently, so a kind
  that builds its own worktrees (as all five built-ins do) never pays for one,
  and a kind that reads neither gets no directory at all. Both are per unit:
  two units of your kind in flight together — which is what a pipeline's
  `concurrency` above 1 means — never share a path, so one unit's preparation
  cannot clear the other's work ([`pipelines.md` → What a pipeline owns on
  disk](pipelines.md#what-a-pipeline-owns-on-disk)).

  `scratch` is why a `"readonly"` kind is usable and not merely safe. Reading
  the repo and producing something needs a reading room _and_ a desk, and the
  mode used to give you one or the other. It does leave `"scratch"` reading a
  little oddly: it now means "no git shape, plus the scratch every kind has",
  with `dir` and `scratch` the same directory. The mode is not renamed, so
  nothing you have declared changes.

- `ctx.execution` runs commands and uses files where the unit's work runs. See
  [Commands and files](#commands-and-files-ctxexecution).
- `ctx.engineWorkspace` is a second `{ mode, dir, scratch }` that belongs to the
  engine: a detached checkout of the default branch and an empty directory. Use
  it for a tool that runs in the engine, beside its secrets. No unit process is
  started there or given its path. That is the only protection in the shared
  container, where a unit runs as the engine's own user. Both directories are
  made the first time they are read and removed with the unit. Absent outside
  the engine loop.
- `ctx.signal` — an `AbortSignal` that fires when the unit's wall-clock budget
  expires. Pass it to async operations (fetch, sleep, agent helpers) or poll
  `signal.aborted` to stop early and let the slot release cleanly. The engine
  races the deadline regardless, so honouring the signal is cooperative rather
  than required.
- `ctx.agent` — the sanctioned agent machinery: `run` (the low-level spawn:
  provider ladder, prompt render, and env allowlist are engine-fixed; you supply
  `promptArgs` and optionally a `promptFile` override, and may pass `mcpTools`
  for that one call; pass `ISSUE_NUMBER` or `PR_NUMBER` in `promptArgs` and the prompt can use
  the [variables that read GitHub](configuration.md#prompt-variables-that-read-github)), `recordRun` (below), the two skeletons the
  built-ins share — `prWorkflow` (the PR-fix shape) and `issueWorkflow` (the
  issue-producer shape; a prompt-only producer is a kind whose `run` is one
  call to it) — `cleanMerge` (the no-agent catch-up merge; `await` its outcome), `withCheckout`
  (below), and `regradePr` (below). Both merge
  helpers take the branch to catch up _with_: `cleanMerge`'s third argument and
  `prWorkflow`'s `baseBranch`, each defaulting to `defaultBranch`. Pass the
  PR's own base. Each helper passes `ctx.signal` to the agent subprocess
  automatically. `prWorkflow` hands `onResult` a `push()` that has the engine push the
  commits to the PR branch. Write `await push()`. It returns a promise, and in a tenant's own
  container it rejects when the push fails.

  `recordRun(run)` is for a kind that starts an agent without these helpers. It
  adds an `AgentRunRecord` (from `phoebe-agent/contracts`) to the unit's record,
  so unit history and spend limits count that run. The helpers add their own
  runs, so never pass one of those. Call it as each run ends, not once at the end
  of `run`. A unit that throws or outruns its budget is recorded with the runs
  added by then. A failure with at least one run counts toward quarantine. On a
  PR target it counts on the PR. On an issue target it counts only while the unit
  holds the issue's claim: the issue is open and carries `processingLabel`, and
  this kind owns it. Without that claim the failure is recorded and nothing is
  counted.

  `withCheckout(work)` is for a kind that commits a change itself. It makes a fresh,
  detached checkout of the default branch, hands it to `work`, and removes it when
  `work` is done, whatever the checkout holds. It also goes when the unit fails or is stopped.
  The call resolves with what `work` returned. `dir` is the checkout's folder.
  `push(branch)` has the engine push the checkout's current commit to a branch on GitHub.
  It replaces what that branch held, and it opens no pull request. Run git in the
  checkout with `ctx.execution.run({ file: "git", args, cwd: dir })`, which gets no GitHub
  token. Run an agent there with `ctx.agent.run({ worktreeDir: dir })`. For example:

  ```ts
  await ctx.agent.withCheckout(async ({ dir, push }) => {
    const git = async (...args: string[]) => {
      const { code, stderr } = await ctx.execution.run({ file: "git", args, cwd: dir });
      if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`);
    };
    await ctx.execution.files.write(`${dir}/NOTES.md`, notes);
    await git("add", "NOTES.md");
    await git("commit", "-m", title);
    await push(branch);
    ctx.github.createPullRequest({ head: branch, base: ctx.config.defaultBranch, title, body });
  });
  ```

  `scratch` is an empty folder that is removed with the checkout. Put a file there when a
  command or an agent in the checkout has to read or write it. In a tenant's own container
  the checkout is a clone with a Linux user of its own, and that user cannot read
  `ctx.workspace.scratch`.

  To add to a branch that other people may push to, start from it with
  `withCheckout(work, { branch })` and push with `push(branch, { fastForward: true })`.
  That push is refused when the branch holds a commit the checkout lacks. The checkout's
  `fetch([branch])` brings the branch's newest commits in as `origin/<branch>`, so the
  kind can merge them and push again. Fetch any other branch the same way before you read
  it. In a tenant's own container the checkout starts with only the default branch and
  `branch`.

  To replace a branch only while it is where you last saw it, push with
  `push(branch, { expected })`. `expected` is that commit, or `null` when GitHub should not
  have the branch. If the branch is somewhere else, the push rejects and changes nothing. No
  push goes through once the unit's budget has run out.

  `withCheckout` needs the origin hub, the engine's own clone. A pipeline whose kinds all declare the
  `scratch` workspace has none, so declare `readonly` or `worktree`.

  In a tenant's own container, reading `ctx.workspace.dir` in a kind that declares the
  `worktree` workspace throws an error that says it does not work there yet. The kind's
  `withCheckout`, `prWorkflow`, `issueWorkflow` and `cleanMerge` calls do work there.

  `regradePr(prNumber)` puts a pull request's [risk grade](#risk-grades) to its
  new diff. Call it after your kind pushes to an open pull request with git of its
  own. The helpers here regrade after their own pushes, and `ctx.github` grades a
  pull request as it opens it. It does nothing on a tenant with no `risk` block.

### Commands and files: `ctx.execution`

`run` gets `ctx.execution`, which runs a command and uses files in the place the
unit's work runs. That is the engine's own container. For a tenant with a
[`container` block](configuration.md#a-container-for-one-tenant-container) it is
the tenant's container, where `node:child_process` and `node:fs` cannot reach.

```ts
async run(unit, ctx) {
  const { code, stdout, stderr } = await ctx.execution.run({
    file: "npm",
    args: ["audit", "--json"],
    timeoutMs: 60_000,
  });
  if (code === null || code > 1) throw new Error(`npm audit failed: ${stderr}`);
  const report = `${ctx.workspace.scratch}/audit.json`;
  await ctx.execution.files.write(report, stdout);
  await ctx.agent.run({ promptArgs: { REPORT: report } });
},
```

`ctx.execution.run(command)` waits until the command has ended and resolves with
`{ code, stdout, stderr }`.

- A non-zero exit does not reject, so check `code`. It is `null` when a signal ended
  the command.
- The call rejects when the command cannot start, runs past `timeoutMs`, or is still
  running when `signal` or the unit's budget stops it. Phoebe then kills the command and
  what it started.
- `cwd` defaults to `ctx.workspace.dir`. `input` is everything the command reads on its
  stdin.
- There is no shell. For a pipe or a glob, run `/bin/sh` with `["-c", "…"]`.
- The command gets the environment the install command gets. That leaves out
  `GH_TOKEN`, the provider keys and every key a kind declares. To hand one over, name it
  in `env`: `env: { SLACK_BOT_TOKEN: ctx.env.SLACK_BOT_TOKEN }`.

`ctx.execution.files` has four calls, and each returns a promise:

| Call                | What it does                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read(path)`        | Resolves with the file as a `Buffer`, or `null` when it is not there.                                                                                                                              |
| `write(path, data)` | Replaces the file with a string or bytes, and creates the folders it needs.                                                                                                                        |
| `list(path)`        | Resolves with a `{ name, kind }` for each thing in a folder, sorted by name. `kind` is `"file"`, `"folder"` or `"other"`, and a link is `"other"`. The list is empty when the folder is not there. |
| `remove(path)`      | Removes a file, a link or a whole folder. It is not an error when there is nothing to remove.                                                                                                      |

Paths are absolute. They have to be inside `ctx.workspace.dir`, `ctx.workspace.scratch`,
a worktree that `prWorkflow` hands to `beforeAgent` or `onResult`, or the `dir` or `scratch`
of a checkout from `withCheckout`. Any other path is
refused unless you opened it with `openFolder`. A link that leads out of those folders is
refused too. Once the unit's budget runs out, `read`, `write` and `list` reject, and
`remove` still works. `beforeAgent` may return a promise, so it can write files before the
agent starts.

Two more calls cover what those do not:

- `ctx.execution.start(command)` starts a process and returns it while it runs, so you can
  stream its output or stop it yourself. It gets exactly the `cwd` and `env` you give it.
  The unit's budget does not stop it at once. Phoebe ends it with the unit.
- `ctx.execution.openFolder({ temporary: "prefix-" })` makes a new folder that `files` can
  then use, and resolves with its path. Remove it when you are done. `{ dir }` adds a
  folder by its path instead.

`files` refuses `ctx.engineWorkspace`, because that belongs to the engine. Do not pass
its paths to `openFolder` or to a command.

**Declare it with `usesExecutionBackend: true`.** The setting says that every command
`run` starts, and every file of the unit it touches, goes through `ctx.execution` or
`ctx.agent`. A tool that needs the engine's credentials is the exception. It runs in the
engine and works only in `ctx.engineWorkspace` or the origin hub, never in the unit's
folders. Phoebe does not check that the setting is true. If the tenant has no `container`
block, a kind without the setting runs as it always has. If the tenant has one, the
engine refuses to start while such a kind is scheduled, and `phoebe doctor` reports it
as `container-kinds`. The same goes for a module that replaces a built-in kind.

A kind that sets `legacyAgentGitHubToken` is refused there as well, because agents in a
tenant's own container get no GitHub token. None of the kinds Phoebe ships
sets it.

A tenant with a `container` block can schedule these catalog kinds:

- [`observer`](#observer-propose-fixes-for-what-keeps-going-wrong-opt-in)
- `dependency-updates` and `dependency-security`. Renovate still runs in the engine's
  container, in `ctx.engineWorkspace`.
- [`plan`](#plan-turn-a-spec-into-tickets-once-a-person-approves-opt-in)
- [`flaky-tests`](#flaky-tests-find-tests-that-fail-on-and-off-opt-in)
- `dependencies`, which works the tickets that `dependency-updates` and
  `dependency-security` file
- [`sentry`](#sentry-triage-production-errors-opt-in)
- [`doc-updates`](#doc-updates-correct-docs-that-merged-code-made-false-opt-in)
- [`skill-updates`](#skill-updates-propose-newer-upstream-skills-opt-in)

`bench` does not declare `usesExecutionBackend` yet, so Phoebe refuses it there.

**A tenant's container does not isolate a custom kind.** The kind's own code runs in the
engine's process, beside the engine's secrets, with or without `usesExecutionBackend`.
Only its agents and the commands it starts through `ctx.execution` run in the
tenant's container. `fetch`, `select`, `onAnswer` and the handlers in `mcpTools` have no
`ctx.execution`.

### The don't-push contract

`"readonly"` is a shape, not a guard. Your kind gets `ctx.env` with the GitHub
token in it, because a kind is trusted as the tenant. An engine that then tried
to stop a determined kind from pushing would be theatre. So the mode covers
accident instead, and it covers it by leaving nothing around to push. The
worktree is detached, no branch is created or moved in the clone, and `git push`
with no refspec fails on the spot.

The engine makes one check, at the unit boundary. A readonly tree left dirty or
carrying commits is about to be deleted, so the engine warns as it deletes it:

```
[phoebe] my-kind issue:88: the readonly workspace was modified (2 changed file(s), 0 commit(s))
and is being discarded with the unit. A kind that means to publish should build its own
worktree through ctx.agent.
```

That reports work being lost. It is not a refusal, and the unit still succeeds.
The warning is about the _tree_: writing under `ctx.workspace.scratch` is what
the scratch is there for, and is not warned about. If your kind means to
publish, go through `ctx.agent.prWorkflow` / `issueWorkflow`, which build their
own branch-specific worktrees and own the push.

### Units the engine cannot see

Quarantine's skip half is a GitHub label filter, so a unit with no `github`
target used to have nowhere to receive the marker and nothing to stop it being
re-picked forever. It now has both, in memory: the engine counts a unit's
whole-unit timeouts under `(kind, ref)` and, at the same threshold the label
path uses (`maxUnproductiveRuns`, K=3 by default), puts the ref in that kind's
`ctx.quarantined`.

```ts
select: (gathered, ctx) => {
  const workable = gathered.threads.filter(
    (thread) => !ctx.inFlight.has(thread.ref) && !ctx.quarantined.has(thread.ref),
  );
  ...
}
```

Offering one anyway is not fatal: the engine refuses the pick at admission, logs
it, and does not ask your kind again that pass — so ignoring the set stalls your
kind on its poison unit rather than spending a run budget on it every pass.

Three things end an in-memory quarantine, and only three:

- **The unit's `revision` changes.** A later pick of the same ref carrying a
  different `revision` is the content having advanced, so the engine forgets
  the count and admits it. Set the field and re-offer the unit when it moves.
- **The unit gains a `github` target.** The count is dropped and the label path
  owns the write half from then on, starting from zero — nothing is seeded from
  memory, so no comment ever claims timeouts an issue cannot show. The skip half
  for such a unit stays yours: filter `phoebe:quarantined` in `select`, as the
  built-ins do.
- **The process ends.** The count is memory-only and never written to disk, so a
  relaunch costs up to K run budgets on a genuinely wedged unit and keeps
  everything under `state/` re-derivable.

Terminal states that are not the engine's business — a person owns this now,
sent back, waiting on the reporter — stay yours, recorded where the unit lives
and expressed to the engine as a `skipped` reason from `select`; the engine's own
vocabulary is only success, failure and quarantine. That is the [handover
pattern](#patterns-for-a-kind-that-shares-a-repo), and why the pipelines map
[settled it kind-owned](pipelines.md#units-the-engine-cannot-see).

### Reporting

`report.noun` names your units in the idle report; skip reasons returned from
`select` are free strings rendered verbatim as
`"<count> <noun> skipped (<reason>)"`. When your kind had units and selected
none, the engine renders `"<total> <noun> but none workable this cycle."` —
supply `report.idle` to override that line. `report.describe(unit)` is the
one-line name used in logs and `--dry-run` output.

The report as a whole prints only when what it renders differs from the previous
pass — first idle pass after activity, and again whenever the skip set changes.
A pipeline polling every few seconds would otherwise repeat one paragraph until
it buried everything worth reading; a work pipeline at 300 s prints what it always
printed.

### Names, prompts, and tuning

- **Names** are lowercase `[a-z][a-z0-9-]*`, at most 32 characters, and
  `custom` is reserved. A declaration under a built-in name is not a collision
  but a **replacement** (#465): the module takes the shipped definition's slot,
  and its definition must name itself after the key.
- **`promptFile` resolves against the runtime root**, exactly like the
  built-ins' prompts, and joins the boot-time existence check when the kind is
  scheduled. Note the wart: _module_ paths in a kind declaration resolve
  against the config file's directory, prompt paths against the runtime root —
  in a `configDir` deployment those differ.
- **`model` / `effort` defaults** on the definition sit at the repo-defaults
  rung of the resolution ladder: per-kind env → the kind's tuning knobs (a built-in's block, or the knobs on
  a custom kind's `{ module, ... }` wrapper) → global env → definition
  defaults → repo defaults. Like a providerless block,
  definition defaults stay silent when an env flip moves the run off the
  default provider.
- **`stepUps`** gives the runs that follow a bad run of the same unit their own
  provider, model or effort
  ([`configuration.md`](configuration.md#step-ups-stronger-settings-on-a-retry)).
  An inline definition sets it here. A `stepUps` in the kind's config block
  replaces the definition's list.
- **`preReview`** has a second agent run read the commits before `issueWorkflow`
  opens the pull request ([Pre-review](#pre-review-before-the-pull-request)). It
  needs `unitKey: "issue"`. An inline definition sets it here, and a `preReview` in
  the kind's config block replaces it.
- **`runTimeoutMs` is per kind.** The whole-unit wall-clock budget is settable
  on the kind's tuning block, not only on the tenant. A ninety-second triage
  pass and a forty-five-minute implementation run share a pipeline without either
  wearing the other's deadline. Ladder and env overrides:
  [`configuration.md`](configuration.md#per-work-kind-overrides).
- **Editing a kind module requires a restart**: the reconcile watch fingerprints
  the config file only, so it does not see kind-module edits.

### Patterns for a kind that shares a repo

Five things a kind wants to do that the engine deliberately does not do for it.
Each was named by the pipelines validation pass
([`pipelines.md`](pipelines.md#the-intake-example-end-to-end)); all five are
yours to implement, and all five are one-liners once you know they are yours.

- **Draft handback.** To get structured output out of an agent, have it write a
  kind-local draft file and read the file back. The engine knows nothing about
  it, which is the point: no new channel, and no schema the framework has to
  version. `ctx.workspace.scratch` is where the file goes.
- **Handover.** A unit a person now owns is recorded where the unit lives, as a
  marker reaction or a board field or a line in the issue body, and reaches the
  engine only as a `skipped` reason from `select`. The engine stores no
  handovers; its vocabulary is success, failure and quarantine.
- **Label partitioning.** Two kinds over one repository stay out of each other's
  way by selecting on disjoint label sets. That is kind duty, not engine duty:
  nothing stops two kinds from claiming one issue except the labels they agree
  to filter on. It is how a triage kind and `issues` coexist.
- **The quarantine filter is yours.** The label path is the _write_ half: the
  engine applies `phoebe:quarantined` and the escalation comment. The skip
  half belongs to `select`, which must filter both the label (for GitHub units)
  and [`ctx.quarantined`](#units-the-engine-cannot-see) (for units without a
  `github` target). Every built-in does it in one line.
- **A factory kind checks its own prompts.** A definition needing prompt files
  beyond `promptFile` should verify they exist in its factory and throw. The
  factory runs during enumeration, so the throw fails that tenant's pipeline list
  loudly at the right moment, rather than surfacing as a missing file mid-unit
  weeks later.

### Which events wake a kind: `wakeEvents`

With a [webhook relay](remote.md#github-webhooks-through-an-outbound-relay) set
up, a GitHub event can wake a pipeline before its poll interval runs out.
`wakeEvents` lists the events that matter to your kind, spelled as GitHub's
`X-GitHub-Event` header spells them:

```ts
wakeEvents: ["issues", "issue_comment"],
```

Set `wakeEvents: []` for a kind that runs on its own schedule or reads something
other than GitHub. Leave the field out and every event for the repository wakes
the pipeline. A pipeline wakes on an event any of its scheduled kinds names, so
one kind without `wakeEvents` makes the whole pipeline wake on everything. A
`pausable` kind should name `issue_comment`, because people answer its questions
in comments. The repository's webhook has to send an event before it can wake
anything.

### Declared keys: `requiredEnv` and `agentEnv`

A kind that reads a credential out of `ctx.env` says which one. `requiredEnv`
names the keys the kind's own code reads; `agentEnv`, empty unless you set it,
is the subset its agent children also see. The values still live in the
tenant's one `.env` — there is no per-pipeline secret file and no per-pipeline
config field.

Declaring a key buys three things:

- **A boot check.** Every key a scheduled kind declares must be present and
  non-blank when the pipeline's engine child starts. A missing one fails the
  boot naming the kind and the key, the way a missing prompt file does. Only
  that pipeline dies; its siblings boot. A kind you switch on later against a key
  nobody added stays off with a logged error instead of taking the pipeline down.
- **Scope.** The supervisor takes every key a _sibling_ pipeline declared and this
  one did not out of this pipeline's child env. An intake pipeline's Slack token
  never reaches the work pipeline's child, and a key nobody declares reaches
  every pipeline exactly as before. `phoebe doctor` reports a scheduled kind whose
  declared key is missing as a tenant finding.
- **A narrower relaunch.** The `.env` reconcile digest is computed per pipeline over
  the keys that pipeline would actually hold, so rotating the Slack token relaunches
  the intake pipeline alone. Rotating an undeclared key still relaunches every pipeline
  of the tenant.

Declared keys are stripped from `installCommand`'s env and from prompt `!`
expansions, always — a consumer's install script has no business with a
credential a kind asked for, and until this landed every `.env` value reached
the target repo's install hooks. The agent hop is the one place that reopens,
per kind, for `agentEnv` only, because that is where a credential meets a
prompt.

Some keys cannot be declared at all: `GH_TOKEN`, `PHOEBE_GH_LOGIN`, the four
git identity variables, anything under `PHOEBE_*` or `GH_APP_*`, and any value
of `providerEnv`. The engine mints, leases or sets those, and letting a
declaration move them would let one kind take the token away from a sibling
pipeline. Naming one is a validation error, as is an `agentEnv` key your
`requiredEnv` does not list.

`agentEnv` never reaches a GitHub token. The agent child gets no `GH_TOKEN` or
`GITHUB_TOKEN`: it reads and writes GitHub through unit tools, and the engine
pushes for it. A kind whose prompt still runs `gh` sets
`legacyAgentGitHubToken: true` on its definition, which hands that kind's agents
`GH_TOKEN` and nothing else. The tenant-wide config field of the same name does
it for every kind
([`configuration.md`](configuration.md#agent-github-access-legacyagentgithubtoken)).
Prefer `mcpTools` below: a unit tool acts on one unit, and a token acts on the
whole repo.

### Unit tools: `mcpTools`

Each pipeline process hosts one MCP server on `127.0.0.1`, and every agent run
talks to it with a bearer token of its own. The server binds each token to one run's
unit: the repository, the issue or PR number, the kind and the pipeline. A tool never
takes those as arguments, so an agent cannot point one at another ticket. When the run
exits, its token stops working. See
[ADR 0008](adr/0008-unit-tools-are-served-over-loopback-http-from-the-engine.md).

Every run gets the shared tools its target allows:

| Tool            | Target      | What it does                                                                                              |
| --------------- | ----------- | --------------------------------------------------------------------------------------------------------- |
| `get_unit`      | any         | Repository, pipeline, kind and ref, plus the issue or PR's title, state, labels and body                  |
| `get_thread`    | issue or PR | The comments, oldest first                                                                                |
| `list_checks`   | PR          | Check runs on the PR's head commit                                                                        |
| `get_check_log` | PR          | One check run's log, by an id `list_checks` gave                                                          |
| `mark_blocked`  | issue       | Posts the reason with the blocked marker. The engine labels the ticket `phoebe:blocked` once the run ends |

The built-in kinds and `dependencies` add write tools of their own. Each one acts only
on the unit's issue or PR, or on a new issue in the same repository, and the agent no longer needs
`gh` or `git push` for these writes. The engine pushes after every run. For `issues`,
`dependencies` and `research` it opens the PR as well.

| Kind           | Tools                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `issues`       | `set_pr_description`, `mark_blocked_by`, `comment_on_unit`                                           |
| `dependencies` | `set_pr_description`, `comment_on_unit`                                                              |
| `research`     | `resolve_research`, `mark_blocked_by`, `comment_on_unit`                                             |
| `reviews`      | `list_review_threads`, `reply_to_review_thread`, `resolve_review_thread`, `finish_review`            |
| `checks`       | `retitle_pr`, `add_pr_label`, `rerun_failed_check`, `file_baseline_failure_issue`, `comment_on_unit` |
| `conflicts`    | `comment_on_unit`, `file_baseline_failure_issue`                                                     |

During a [pre-review](#pre-review-before-the-pull-request) the reviewer gets
`get_unit`, `get_thread` and `report_objections`, and nothing else. The run that
answers it gets the kind's tools and `answer_objections`, without `ask_human`,
`mark_blocked` and `mark_blocked_by`.

What each tool refuses, whatever the agent asks:

- `add_pr_label` refuses Phoebe's control labels: `readyLabel`, `processingLabel`,
  `researchLabel`, `prOptOutLabel`, `mergedLabel`, `featureLabel`, and anything
  under `phoebe:`, `wayfinder:` or `vouch:`. No tool removes a label.
- `set_pr_description` refuses a body whose closing keywords name any issue but the
  unit's own, a tour note that does the same, and a tour of more than 8 stops. It
  records the title, the body, the [review tour](#the-review-tour) and the labels and
  writes nothing. The engine uses them when it opens or updates the PR. It refuses the
  same labels `add_pr_label` does.
- `mark_blocked_by` and `resolve_research` edit an issue body by compare-and-swap.
  They read the body, read it again just before writing, write only if nothing moved,
  and read once more to confirm the edit stuck. A try that loses a race starts over,
  up to three times. GitHub has no conditional write, so this narrows the race rather
  than closing it.
- `resolve_research` refuses a map without the `wayfinder:map` label. It posts the
  answer, appends a pointer under the map's `## Decisions so far`, and only then closes
  the ticket. With `committed_doc` it leaves the ticket for the PR to close. A failed
  map write leaves the ticket open.
- `reply_to_review_thread` and `resolve_review_thread` act only on a thread of the
  unit's PR. `list_review_threads` fetches every page.
- `rerun_failed_check` reruns only a workflow run on the PR's head commit, and each
  workflow run only once per unit. A call that GitHub did not accept does not count.
  It needs `Actions: write`. When GitHub refuses for lack of it, the tool says that
  nothing was re-run and gives the workflow run's URL, and the agent asks a person on
  the PR to re-run the failed jobs.
- `file_baseline_failure_issue` opens at most one issue per unit, with no labels.
- A comment, reply or body carrying a `<!-- phoebe… -->` marker is refused. Those
  markers are the engine's to write.

The server logs each refusal on the unit's lines as `[mcp] <tool> refused: <reason>`.

A kind adds its own unit tools with `mcpTools`, on the definition for every run or on
`ctx.agent.run({ mcpTools })` for one call. A tool is plain JSON Schema and a handler,
with no validation library to import:

```ts
mcpTools: [
  {
    name: "post_digest",
    description: "Post the digest to the team channel.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    timeoutMs: 30_000,
    async handler(args, ctx) {
      await postToSlack(ctx.env.SLACK_BOT_TOKEN, String(args.text), ctx.signal);
      return "posted";
    },
  },
],
```

The handler runs in the engine, so `ctx.env` holds the kind's `requiredEnv` tokens
and the agent never sees them. `ctx` also carries the bound `repo`, `pipeline`,
`kind`, `ref` and `target`, the `ctx.github` helpers `run` has, a `signal` that fires
at the deadline, and `log`. The server checks the arguments against `type`, `required`, `properties`, `items`, `enum`
and `additionalProperties: false` before it calls the handler. It ignores any other
keyword. The handler returns text, or
[pauses the unit](#pausing-on-the-kinds-own-question). A thrown error reaches the
agent as a failed call carrying the error's message.

The rules the engine holds every tool to:

- A name is lowercase letters, digits and `_`, starts with a letter, and cannot reuse
  a shared tool's name or another of the kind's. A bad definition fails validation at
  boot, and a bad `ctx.agent.run` tool fails the unit before its agent starts.
- A response is text only and stops at 32 KiB. Logs keep their tail.
- Shared reads time out after 30 s, check logs after 60 s, and writes after 45 s. A
  custom tool's `timeoutMs` defaults to 45 s and cannot pass 60 s, where the CLIs
  give up on a call.
- Each call is logged on the unit's lines as `[mcp] <tool> <arguments>`, with
  secret-looking keys and token-shaped values redacted.

Claude Code and Codex run under strict MCP config, so a repository's own `.mcp.json`
or `.codex/` servers do not load beside Phoebe's. If Claude reports at startup that
the Phoebe server did not connect, the engine stops the run and treats it as a setup
failure. The claim is released and nothing counts toward quarantine. Cursor support
is experimental. Cursor runs under a temporary `HOME` that holds Phoebe's
`.cursor/mcp.json`, and the run's log warns when the repository has its own.
Pi runs with a new config folder that holds Phoebe's `mcp.json` and nothing else, and
with `--no-approve`, so a repository's `.pi/mcp.json` does not load beside it.
OpenCode gets Phoebe's server when its session opens, and loads the servers in the
repository's own OpenCode config beside it. Antigravity gets Phoebe's server when its
session opens too. Nobody has recorded whether it also loads a repository's own
`mcp_config.json` there. Grok gets Phoebe's server when its session opens, and does
not load a repository's own servers, because Phoebe does not trust the folder.

Typed tool outcomes win over the old markers. When `mark_blocked` ran, the engine
parks the ticket without scanning comments. When it did not, the engine still reads
`<!-- phoebe-blocked -->`, so a custom prompt that writes the marker keeps working.
In the same way, `finish_review` wins over the summary headings the `reviews` kind
otherwise looks for, and `set_pr_description` over the engine's stock PR title and
body. A custom prompt that has the agent open its own PR keeps working too: the
engine finds the open PR and follows up on it.
`sentry`, `observer`, `skill-updates` and `doc-updates` keep handing their results back through
files in `scratch/`.

### Pausing on the kind's own question

A tool's handler can pause its unit on a question for a person, as `ask_human` does.
It returns a `pause` instead of text:

```ts
mcpTools: [
  {
    name: "propose_plan",
    description: "Propose the tickets to file. A person approves them first.",
    inputSchema: {
      type: "object",
      properties: { tickets: { type: "array", items: { type: "string" } } },
      required: ["tickets"],
    },
    handler(args) {
      const tickets = args.tickets as string[];
      return {
        pause: {
          question: "File these tickets?",
          context: tickets.map((title) => `- ${title}`).join("\n"),
          choices: ["File them", "Change the plan"],
          data: { tickets },
        },
      };
    },
  },
],
```

`question`, `context`, `choices` (at most five) and `allowFreeform` are the arguments
`ask_human` takes. `data` is the kind's own. The engine keeps it with the paused unit
on the data volume, and it must be plain JSON.

The result is an ordinary pause, with the comment, the `phoebe:paused` label, the
limits and the ways to answer in
[`configuration.md`](configuration.md#questions-for-a-person-paused-units). It counts
toward `maxQuestionsPerUnit` together with the unit's `ask_human` questions. The run
stops as soon as the handler returns. A tool can pause only where `ask_human` is
offered: the kind is pausable, the provider can resume a session, and the engine is not
running `--run-once`. In any other run the call fails, and the agent reads which of
those was missing.

By default the answer goes to the agent, on its saved session. If the kind
declares `onAnswer`, the engine calls that first:

```ts
async onAnswer(unit, { data, choice }, ctx) {
  if (choice !== "File them") return { outcome: "resume" };
  const { tickets } = data as { tickets: string[] };
  const marker = `planned-from-${unit.github.id}`;
  const linked = new Set(ctx.github.listSubIssues(unit.github.id).map((i) => i.number));
  const filed = new Map(ctx.github.listIssuesMentioning(marker).map((i) => [i.title, i.number]));
  for (const title of tickets) {
    const number =
      filed.get(title) ??
      ctx.github.createIssue({ title, body: `Part of #${unit.github.id}.\n\n${marker}` });
    if (!linked.has(number)) ctx.github.addSubIssue(unit.github.id, number);
  }
  return { outcome: "settled", summary: `${tickets.length} tickets filed` };
},
```

The second argument has four fields:

- `data` is what the tool kept, unchanged.
- `tool` is the name of the tool that paused.
- `answer` has the `text`, who gave it in `by`, and `answeredAt`. When the person picked
  a choice by its number, `text` opens with `Choice <n>: <choice>` and a blank line, and
  the reply as they wrote it follows.
- `choice` is the choice they picked, when the reply was its number or its text and
  nothing else. For any other reply it is `null`, including one that goes on after the
  number ("1, but rename the second ticket"). Resume the agent for those, or read
  `answer.text`.

`ctx` is the one `fetch` gets, with a `signal` that fires when the unit's `runTimeoutMs`
runs out.

The handler runs in the engine and returns one of two outcomes:

- `{ outcome: "settled", summary }` ends the unit as completed, with `summary` in its
  history record. No agent resumes, and the paused state and its checkpoint are dropped.
  Take the unit out of your own queue before you return, or `select` offers it again.
- `{ outcome: "resume" }` resumes the saved session with the answer.

If the handler throws, runs out of time or returns anything else, the unit is recorded
as failed and the answer stays where it is. The next pass calls the handler again with
the same answer. After `maxUnproductiveRuns` failures in a row the engine labels the
issue or PR `phoebe:blocked`, comments the last error there and drops the paused work.

So a handler can run more than once for one answer. It also runs again if the engine
stopped partway through it, or if it returned `resume` and the resumed run could not get
its worktree. Have it check what it already did. The example puts a marker in each
ticket's body and looks for it before it files, so a retry after a failed `addSubIssue`
links the ticket it already filed instead of filing a second one. Search can lag a new
issue by a few seconds, but a retry comes a pass later, by which time the issue shows.

An answer to an `ask_human` question always goes to the agent, never to `onAnswer`.

### The edges are edges

Everything the responder sketch named as missing has landed. The design record is
[`docs/research/slack-responder-sketch.md`](research/slack-responder-sketch.md).

**Landed: kind-registered agent tools.** `mcpTools`
[above](#unit-tools-mcptools) lets a kind give its agent runs unit tools that the
engine serves and binds to the running unit. The handler keeps the kind's
credentials, so the agent never sees them.

**Landed: kind-declared credentials.** `requiredEnv` and `agentEnv`
[above](#declared-keys-requiredenv-and-agentenv) are the sketch's kind-scoped
hole in the agent allowlist, opt-in per key, with the subtractive pipeline scrub the
pipelines map added on top so a sibling pipeline's secret never reaches yours
([`pipelines.md` → Credentials per
pipeline](pipelines.md#credentials-per-pipeline)).

**Landed: the workspace modes**, in both halves. `"scratch"` is the sketch's
plain-directory mode under a name that admits there is still a directory, and
`"readonly"` is the worktree half, where the don't-push contract turned out to be
a detached checkout plus a warning rather than a promise or a guard. See [The
don't-push contract](#the-dont-push-contract).

**Never absent: non-GitHub work sources.** They were always possible by
construction, since your `fetch` may call anything reachable and `ctx` owes it no
HTTP convenience. What was missing was everything around one: a unit that is not a
GitHub object had no way to be quarantined, no way to say its content had moved,
and no separate cadence to run on. All three arrived with pipelines. A Slack
thread is a unit with a `revision` and no `github` target, on a pipeline with its own
`pollIntervalMs`, holding a Slack token no other pipeline can see. The worked example
is [`pipelines.md` → The intake example](pipelines.md#the-intake-example-end-to-end).

One seam is named and not built: the **wake seam**, a pipeline-scoped, payload-free
nudge that would let a pipeline start work the moment its source has some, instead of
at the next poll. Fixed in the design, unimplemented in the engine.
