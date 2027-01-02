# phoebe-agent

## 0.20.0

### Minor Changes

- 30e1670: Setup now asks for **Actions: Read and write**, where it used to ask for Read-only. The `checks` kind re-runs the failed jobs of a check that looks flaky, and GitHub refuses that to a token with read access. The console's token link, the App manifest, the permission tables and the scaffolded `.env.example` all ask for write.
  
  Nothing changes on an existing token or App until you change it:
  
  - **Fine-grained token:** edit it on GitHub and set Actions to Read and write. An org-owned token may need an org owner's approval.
  - **GitHub App:** set Actions to Read and write in the App's settings, then have each installation approve the change. An installation that has not approved it keeps working with read access.
  
  Write access also lets the token cancel runs, delete logs and start manual workflows. GitHub has no narrower permission for re-runs. You can stay on Read-only and lose only the flaky re-runs. The token check in the console and `scripts/verify-tenant-token.mjs` pass such a token, `--check` included, with a note that flaky re-runs are off. In `--json`, that grant's `state` is `limited`.
  
  When GitHub refuses a re-run for lack of permission, `rerun_failed_check` now says that nothing was re-run and gives the URL of the workflow run. A call GitHub did not accept no longer uses up the one re-run per workflow run. The shipped `checks` prompt tells the agent to call the tool first, comment once it has the answer, and ask a person to re-run the jobs when the token cannot. If you override `checks-prompt.md`, copy step 7 from the shipped one.
- edf0ce9: Phoebe can run units on Antigravity, Google's agent CLI. Set `defaultProvider`, a kind's `provider` or `PHOEBE_AGENT` to `antigravity`, and install its CLI with `phoebe init --providers antigravity` or the companion's **Add** button. The default model is `gemini-3.1-pro`, and the key is a Gemini API key in `GEMINI_API_KEY`.
  
  Antigravity has not yet run a full unit in a container with a real key. It signs in with a Gemini API key only, and it does not check the key at sign-in, so a bad key shows as a failed first run. Its units cannot pause to ask a person a question. [Configuration](https://github.com/JesusFilm/phoebe/blob/main/docs/configuration.md#antigravity) covers the rest.
  
  If your `container/compose.yml` is older than this release, add `GEMINI_API_KEY` to its `environment:` before you switch.
  
  One change affects deployments that do not use Antigravity. `GEMINI_API_KEY` is now a provider key, so the repository's install and prompt commands no longer see it, and a custom kind that declares it in `requiredEnv` fails at boot. Give a Gemini key that a kind or a command needs another name.
- 0b26971: The `bench` kind now measures a pull request's changes to `AGENTS.md` and skills. Every trial gets its side's `AGENTS.md` files, `.agents/skills/`, `.claude/skills/` and `skills-lock.json`: the default branch's for `main`, the PR head's for `pr`. They go in as one commit on top of the fixture's base. The trial's diff stats and patch leave that commit out, and so does the patch the judge reads. A PR that changes only those files now gets a bench instead of the "nothing to measure" comment. The comment names the files that differ and says when the PR is behind the default branch on them.
  
  Two things change for existing suites. Each fixture's baseline runs with the default branch's copy of these files, so a fixture whose checks read them can become unstable. Bench does not replay a fixture whose merged PR changed them, and the comment lists it. `phoebe bench report` prints the commit each contender's files came from, saved as `guidanceSha`. `phoebe bench run` and the bench config are unchanged.
  
  Observer PRs that edit `AGENTS.md` or a skill now carry the same hint to add the `phoebe:bench` label that prompt and config PRs do.
- 87c95e8: The `bench` kind can now bench the engine's default model when a release changes it. Set `benchNewDefault: true` (or `PHOEBE_BENCH_BENCH_NEW_DEFAULT=true`), and a new engine default for the `issues` provider starts one bench of that model against the model `issues` ran on before. The kind files the comparison as an issue in your repository, with no label, and says how to keep or change the model.
  
  The option is off by default, and labelled PRs are still benched first. The first cycle with it on only records the current models, so turn it on before the release you want measured. The kind benches each pair of models once. The change stays pending through a restart, a spend hold or a failed bench until its issue is filed.
- 0fac763: A bench the `bench` kind runs now counts in unit history and spend limits. Its unit record holds every agent run its trials and its judge made, so `phoebe history`, the console, the 24-hour and 7-day summaries and the spend ceilings include its tokens and cost. Limits are weighed when the record is written, so a bench in flight finishes and can take the spend past a ceiling. A held bench pipeline leaves the `phoebe:bench` label on, and the bench runs once the hold lifts. A bench that fails or outruns its budget is recorded with the runs of the trials that had finished. If the engine process ends mid-bench, that spend is not counted. `phoebe bench run` from the shell stays uncounted.
  
  A bench that fails after a trial with an agent run in it is recorded now counts toward `maxUnproductiveRuns`. At the limit the PR is labelled `phoebe:quarantined`, and the `bench` kind leaves PRs with that label out of its listing, so they never use up its 100-PR limit.
  
  A custom kind that starts an agent itself can add the run to its unit's record with `ctx.agent.recordRun(run)`.
- a7462bd: Git in a unit's checkout now runs through the execution backend, as the install command and the agent already do. That covers pre-review snapshots, paused-unit checkpoints, catch-up merges, commit counts and co-author trailers. A git hook or filter in the checkout no longer sees the GitHub App key, provider API keys or keys a kind declares.
  
  If you wrote a custom kind that calls `ctx.agent.cleanMerge(...)`, add `await`: it now returns a promise. Without it, a comparison such as `=== "pushed"` is always false.
- 9e7003b: Phoebe's Claude models move to Opus 5.6 and Sonnet 5.6. The shipped `defaultModels.claude` is now `claude-sonnet-5-6` (was `claude-sonnet-5-5`), and the `sentry` kind's default is `claude-opus-5-6` (was `claude-opus-5-5`), still at `high` effort. A consumer that names a model for a kind (on its block, or with `PHOEBE_<KIND>_MODEL` or `PHOEBE_MODEL`) keeps that model. Setting only `defaultModels.claude` does not hold `sentry` back: the kind's own default outranks it, so `sentry` moves to `claude-opus-5-6` unless its block or the environment names another model. The engine repo's own configs move to `claude-opus-5-6` and `claude-sonnet-5-6` with every effort setting unchanged.
  
  Both models need Claude Code 2.1.354 or newer, so the container template `phoebe init` scaffolds now pins `2.1.355`, up from `2.1.337`, and so does the engine repo's own image. An existing `container/Dockerfile` is left alone: to run the 5.6 models there, change `ARG CLAUDE_CODE_VERSION` to `2.1.355` (or any version from `2.1.354` on) and rebuild the image.
- 27b8a36: A new tenant setting, `clearErrorsOnStart` (`PHOEBE_CLEAR_ERRORS_ON_START`), clears each pipeline's last error and last timeout from its `status.json` when the engine starts in the container. A start on the host, `--dry-run` and `--run-once` leave both in place. Without it, an error stays on the deployment report until the pipeline completes a unit, so a pipeline with nothing to do keeps showing a fixed failure as a warning. With it, any pipeline error or timeout warning came from the current run. Spend warning limits and doctor warnings are unchanged. The setting is off by default, so nothing changes until you turn it on. It is per tenant: set it in the tenant's config or its own `.env`, since a workspace's root `.env` does not reach the tenants for this setting. The engine logs one line for each pipeline it clears, and unit history is untouched.
- 6958c1a: The companion now starts, stops and shows the containers of tenants that set `container`. The block is still not ready for general use.
  
  - **Start and stop.** They run the same code as `phoebe start` and `phoebe stop`, so a start in the companion also builds those tenants' images. On an install in WSL the companion starts only the deployment. It names the tenants whose containers you have to start with `phoebe start` in a terminal of that distro.
  - **An unavailable container.** The tenant's page and the deployment's Overview show the reason, the fix and how long the container has been down. On a local install, a button runs the start or restart that the fix needs.
  - **One alert per tenant.** The new `container-down` alert appears once the container has been unavailable for 5 minutes, and clears when it is back. A failed `phoebe doctor` check does not add a second one.
  - **No provider sign-in.** Units in such a container do not read a login file. When Claude Code there has no key it accepts, the companion says which key to set as a secret and offers no sign-in.
- 1fe95bb: The companion's console has a Needs input inbox for paused units, at `#/paused`. An inbox icon at the foot of the rail, beside the gear and the chart icon, shows an amber count of the paused units across every local install and paired remote. Clicking the icon lists every paused unit, the one whose question lapses first at the top. Chips along the top filter the list by deployment. The pane beside the list shows the selected unit's question, its context and a link to the issue or PR. The keys `1` to `5` pick a choice. Ctrl+Enter or Cmd+Enter sends an answer of your own. Cancelling takes two clicks. Answering opens the next paused unit. A question someone already answered on GitHub leaves the list, and a banner links to that reply. A remote paired with `read` scope can be read but not answered. Clicking a `needs-input` notification opens the inbox on its paused unit. The desktop bridge gains `installs.paused`, `installs.answerPaused` and `installs.cancelPaused`, which run `phoebe paused`, `phoebe answer` and `phoebe cancel-paused` with `--json` in the install's container.
- bed90ff: Agent children no longer get a GitHub token. `GH_TOKEN` and `GITHUB_TOKEN` stay out of the agent's environment, even when a kind's `agentEnv` names them. The agent works GitHub through the unit tools on the engine's MCP server, and the engine pushes for it. The `` !`…` `` expansions in a prompt template still get `GH_TOKEN`, because the engine runs them before the agent starts.
  
  The hub clone no longer holds a credential. Its remote URL is the bare `https://github.com/<owner>/<repo>.git`. The engine hands its own `git fetch`, `git push` and `git ls-remote` the token one command at a time, as an `http.extraheader` passed through `GIT_CONFIG_*` variables. On its next start, the engine rewrites any remote URL in an existing clone that embeds a token and logs the config keys it changed. A pipeline whose kinds all use `workspace: "scratch"` never touches the clone, so it does not run this rewrite. A `repoUrl` that embeds a token is cloned and compared without it.
  
  If a prompt override still tells the agent to run `gh` or `git push`, those commands now fail. Move the override to the unit tools the shipped prompt names, or set `legacyAgentGitHubToken: true` in the tenant's `phoebe.config.ts` to give every agent `GH_TOKEN` again. `phoebe doctor` warns on every tenant that sets it. A work-kind definition can set the same field to give only its own agents the token.
  
  Before a conflict fix starts, the engine fetches every ref the merge order needs: each merged blocker PR's head into `refs/phoebe/blockers/<n>`, and the base into `origin/<base>`. The shipped conflict prompt merges those refs and no longer fetches. A conflict-prompt override that runs `git fetch origin pull/<n>/head` or `git fetch origin <base>` fails on a private repository. Change it to `git merge refs/phoebe/blockers/<n>` and `git merge origin/<base>`.
- 872b9ce: Claude and Codex agents no longer hold their provider key. The bootstrapper now runs a credential proxy on `127.0.0.1` and keeps the key in memory. Before each run, the engine asks it for a token that works for that one run, and the agent gets that token in place of its key, with its base URL pointed at the proxy. The proxy accepts a call only when the token is live, the path is `/v1/messages`, `/v1/responses` or `/v1/models`, and no spend hold covers the pipeline. It then sends the call upstream with the real key, through `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` when the tenant sets one. The token stops working when the run exits or is killed.
  
  These cases run as before, with the credential in the agent's reach: a Claude `~/.claude/.credentials.json` login, a Codex `~/.codex/auth.json` login, Cursor, and an engine with no bootstrapper. The engine and `phoebe doctor` now also accept `~/.codex/auth.json` as a Codex sign-in. A new `credential-isolation` doctor check reports each provider as `proxied`, `direct-file-login` or `direct-env`, and warns on the direct ones. `docs/trust.md` describes the proxy and the same-uid boundary that it does not close.
- e9c2a7a: A custom kind's `run` can now start a command with `ctx.execution.run(...)`, and read, write, list and remove its unit's files with `ctx.execution.files`. Both go through the execution backend, as the agent and the install command already do. A command started this way gets no GitHub token, provider key or declared key unless the kind names it in `env`. `prWorkflow` now waits for a `beforeAgent` that returns a promise.
  
  A kind declares that it uses these calls with `usesExecutionBackend: true` on its definition. A tenant without a `container` block needs no change. For a tenant with one, the engine refuses to start while it schedules a custom or catalog kind that does not declare it, or one whose definition sets `legacyAgentGitHubToken`. The message says what to change, and `phoebe doctor` reports the same under `container-kinds`.
- f3516ef: Agents of the `dependencies` catalog kind no longer get a GitHub token. The agent commits, then calls `set_pr_description`. The engine pushes and opens the pull request with the ticket's dependency marker in its body, then comments on the ticket. When every bump is dropped, or the repository is not affected by an advisory, the agent parks the ticket with `mark_blocked`. A tenant with a `container` block can now schedule the kind.
  
  `set_pr_description` takes an optional `labels` list, which the engine adds to the pull request. The shipped `dependencies` prompt uses it when a repository asks for a label such as `skip-changeset` in place of a changeset.
  
  If your own `dependencies` prompt still tells the agent to run `gh` or `git push`, those commands now fail. Move it to the unit tools the shipped prompt names, or set `legacyAgentGitHubToken: true` in `phoebe.config.ts` until you have.
- 0a762ba: A tenant with a `container` block can now schedule `dependency-updates` and `dependency-security`. The engine no longer refuses to start with them, and `phoebe doctor` no longer reports them under `container-kinds`. Their detection agent's two JSON files now go through the execution backend, as their package managers and manifests already do. If the agent leaves a link out of the unit's folders in place of its results file, Phoebe no longer follows it, and that source fails for the scan. Renovate still runs in the engine's container.
- cd427f3: `dependency-updates` and `dependency-security` now start package managers and read manifests through the execution backend. A manifest that is a link out of the checkout is no longer read. Renovate still runs in the engine, but in a checkout and scratch folder of its own, where it used to share both with the detection agent. A scan with the `renovate` source therefore checks the default branch out twice while it runs.
  
  Custom kinds get two new members on the context `run` receives. `ctx.execution` starts processes and reads files where the unit's work runs, and `ctx.engineWorkspace` is a checkout and scratch folder that belong to the engine.
- a53c05e: A deployment with a `remote` block now serves MCP at `/mcp`, so an agent client on your tailnet can read what the factory is doing, answer a paused unit and wake a pipeline. The endpoint takes the same bearer tokens and scopes as the deployment API. A `read` session is offered `get_report`, `query_history` and `list_paused`. An `operate` session is also offered `answer_paused`, `cancel_paused`, `wake` and `observe`. Each tool returns what its API route returns.
  
  `phoebe pair --mcp --label <name>` makes a 30-day session for an agent client and prints the endpoint, the token and an MCP server entry to paste. Add `--operate` for the changing tools. The session has the new device type `agent` in the devices list and `phoebe sessions`. When an answer or a cancel comes through one, the comment on the issue or pull request says so and names the session's label. The descriptor gains `mcp`, the endpoint's path, and the doctor `remote` check names its URL. `REMOTE_PROTOCOL` stays at 1. See `docs/remote.md`.
- cc89762: A tenant's `container` block can now name a `devcontainer.json` in place of a Dockerfile: `container: { devcontainer: ".devcontainer/devcontainer.json" }`. `phoebe start` builds it with the official Dev Containers CLI, version 0.93.0, which it runs with `npx`.
  
  - **What it uses.** `image`, `build`, `features` and `containerEnv`. A change to the file, its Dockerfile or its lock file builds the image again.
  - **What it ignores.** None of the file's commands run. Each build lists the fields that had no effect, apart from those only an editor reads.
  - **What it refuses.** `build.options`, `dockerComposeFile` and paths outside the repository. The message names the field and the fix.
  - **Your variables.** The CLI gets only the variables that Docker needs, and `${localEnv:NAME}` reads as empty, so a repository cannot copy your tokens into an image.
  
  Units in a tenant's own container now also get the variables that the image sets with `ENV`. Before, they got only its `PATH`.
- 2f7cc77: A new opt-in catalog kind, `doc-updates`, corrects docs that merged code has made false. Declare it with `path: "phoebe-agent/kinds/doc-updates"`. Once per `every` (default `"7d"`) it reads what merged into the default branch since its last run and opens one pull request with the corrections. The body names the merge and the code behind each one. An edit without that proof is reverted, and so is any edit outside the covered files. The kind never merges, and closing its pull request unmerged turns the corrections down.
  
  By default it covers every `AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, `GLOSSARY-MAP.md`, `CONTEXT.md` and `README.md`, and the Markdown files directly in `docs/`. Set `paths` to choose others. ADRs, vendored skills, changelogs and changesets are never edited. A written rule that merged code breaks is not changed. It is listed in the pull request under "Needs a decision". The other options are `lookback` (`"14d"`), `maxMerges` (`50`) and `labels`.
- 8a56ddf: The `doc-updates` kind now runs its git, its files and its agent through the execution backend, so a tenant with a `container` block can schedule it. The engine still pushes the corrections, and the kind's git no longer gets `GH_TOKEN`, so it no longer downloads Git LFS files. A pipeline that schedules only `doc-updates` now makes the origin hub, the clone that the kind needs. Before, its runs failed unless another pipeline of the tenant had made one.
  
  Custom kinds get `ctx.agent.withCheckout(work)`, for a kind that commits a change itself. It hands `work` a fresh checkout of the default branch, or of the `branch` you name. The checkout has a `fetch(branches)` and a `push(branch)` that the engine carries out. `push` replaces what the branch held. With `fastForward: true` it is refused instead when the branch has commits the checkout lacks.
- 61a51b2: Each pipeline now runs an MCP server on `127.0.0.1`, and every agent run reaches it with a bearer token of its own in `PHOEBE_MCP_TOKEN`. The token stops working when the run exits. The server binds each run to its unit's repository and issue or PR, so its tools take no repository or ticket number. Every run gets `get_unit`. Issue and PR units add `get_thread`, PR units add `list_checks` and `get_check_log`, and issue units add `mark_blocked`.
  
  Claude Code now runs with `--strict-mcp-config`, and Codex with `--ignore-user-config`, so a repository's own MCP servers no longer load under Phoebe. If Claude reports that Phoebe's server did not connect, the engine stops the run, releases the claim, and counts nothing toward quarantine. Cursor runs under a temporary `HOME` that holds Phoebe's `.cursor/mcp.json`. The run's log warns when the repository has its own.
  
  When an agent calls `mark_blocked`, the engine labels the ticket `phoebe:blocked` without reading its comments. A run that writes `<!-- phoebe-blocked -->` is still parked as before. Custom kinds can add their own tools with `mcpTools` on the definition or on `ctx.agent.run`, using plain JSON Schema. See `docs/work-kinds.md`.
- a6d2dfb: A new opt-in catalog kind, `flaky-tests`, finds tests that fail on and off in GitHub Actions and files one ticket per test file. Declare it with `path: "phoebe-agent/kinds/flaky-tests"`. Once a day it reads the failed jobs of the last 14 days. A test file is a suspect when a job that failed on it passed on a re-run, or when its tests failed on three or more branches. An agent then looks for the cause of up to three suspects per scan. The ticket has the failing tests, the counts, links to the runs, and the cause and the change when the agent found them. The kind needs no permission beyond `Actions: read`, never starts a re-run, and gives its agents no GitHub token.
  
  The kind takes `every`, `lookback`, `minBranches`, `maxTickets`, `label`, `triagedLabel`, `applyReadyLabel` (default `false`) and `logsPromptFile`. For custom kinds, `ctx.github` gains `workflowRuns`, `workflowJobs`, `jobLog` and `openIssuesNaming`.
- 01777f3: Phoebe no longer refuses the `flaky-tests` kind for a tenant with a `container` block, and `phoebe doctor` no longer reports it under `container-kinds`. Units of such a tenant still do not start. The kind now reads and writes its unit's files, and lists the files of the checkout, through the execution backend. A tenant without the block gets the same results as before.
- a93e965: GitHub events can now wake pipelines within seconds, and the container still opens no port. Add `wake: { githubRelay: {} }` to the root config and put `PHOEBE_WEBHOOK_RELAY_URL` and `PHOEBE_WEBHOOK_SECRET` in the root `.env`. `urlEnv` and `secretEnv` name other variables. The bootstrapper dials the relay's HTTPS event stream and checks each delivery's `X-Hub-Signature-256` against the secret in constant time. It drops and counts any delivery whose signature is missing or wrong. It reads two envelopes: the byte-exact `{ headers, rawBodyBase64 }` first, then Smee.io's. From a verified delivery it reads `X-GitHub-Event` and `repository.full_name` and discards the rest. It then sends a paced `webhook` wake to each running pipeline on that repository whose kinds the event concerns. A custom kind wakes on every event. A dropped stream is redialled after 1 s, doubling up to 60 s, and `pollIntervalMs` keeps running throughout. Neither variable reaches an engine or agent child. With the block set, `phoebe doctor` adds a `wake` check covering the secret, the URL, the stream's state and rejected deliveries. `docs/remote.md` describes the outbound-only boundary and includes a reference Cloudflare Worker relay. The scaffolded `compose.yml` and `.env.example` carry the two variables.
- 204415d: Phoebe can run units on Grok, xAI's agent CLI, on a Grok subscription. Set `defaultProvider`, a kind's `provider` or `PHOEBE_AGENT` to `grok`, and install its CLI with `phoebe init --providers grok` or the companion's **Add** button. The default model is `grok-4.7`. A person signs in once with `grok login --device-code`, and a named volume at `/home/phoebe/.grok` keeps the sign-in when the container is recreated. [Configuration](https://github.com/JesusFilm/phoebe/blob/main/docs/configuration.md#grok) has the steps.
  
  Grok has not yet run a full unit in a container, and nobody has tested a real `XAI_API_KEY`. The agent can read the login file, refresh token included.
  
  If your `container/compose.yml` is older than this release and you want to use a key, add `XAI_API_KEY` to its `environment:`.
  
  One change affects deployments that do not use Grok. `XAI_API_KEY` is now a provider key, so the repository's install and prompt commands no longer see it, and a custom kind that declares it can fail at boot. Give an xAI key that a kind or a command needs another name.
- bdfe988: Phoebe now reports when memory runs out in a tenant's own container. This applies only to a tenant that sets `container`, which is not ready for general use yet.
  
  - **An agent that was killed for memory** makes its unit `lost`. The unit starts again from scratch, and the third loss in a row quarantines it. The unit's record and the quarantine comment name the container's memory limit.
  - **A command that was killed for memory** leaves a note on the unit's record. `memoryKills` in `units.jsonl` has the number of processes that were killed while the unit was running, and `phoebe history` shows `(memory ran out)` after the outcome.
  
  A process that Phoebe stops itself is never reported this way. Run `phoebe start` after you upgrade, so that the tenant's container gets the runner that counts these kills.
- 3991a2a: A custom work kind can now pause its unit on its own question and act on the answer. A handler in the kind's `mcpTools` returns `{ pause: { question, choices, data } }`, and the engine posts the question, labels the issue or PR and waits as it does for `ask_human`. If the kind declares `onAnswer`, the engine calls it with the answer, the chosen choice and the kept `data` before any agent resumes. The handler either settles the unit with no agent run or resumes the saved session. A handler that throws is called again on the next pass, and after `maxUnproductiveRuns` failures in a row the issue or PR is parked as `phoebe:blocked` with the error. Pauses from `ask_human` work as before.
  
  `ctx.github` gains `addSubIssue`, `listSubIssues` and `addBlockedBy`, which write and read native sub-issue links and blocking edges in the tenant's repository. Tool handlers now get `ctx.github` too.
- cb5ea9d: A work kind can use a stronger model on a retry. `stepUps` in a kind's block lists the provider, model and effort for the runs that follow an unproductive, failed or timed-out run of the same unit: the first entry after one bad run, the second after two, and the last for every run past the end. The comment that counts a bad run names the next run's settings when they change, and the unit record holds the entry's number in `stepUp`. The provider-key check covers every provider the entries name. `phoebe doctor` warns about an entry that quarantine keeps from ever running, and about fields a per-kind environment name silences.
  
  A paused unit now resumes on the provider, model and effort it paused on, even when the config changed while it waited.
- 695267d: A work kind can now say which GitHub events wake its pipeline. Set `wakeEvents` on the definition, for example `["issues", "issue_comment"]`, or `[]` to keep the kind on its poll interval. The kinds Phoebe ships all set it: `sentry`, `observer`, `flaky-tests`, `doc-updates`, `skill-updates`, `dependency-updates` and `dependency-security` no longer wake on any event, `dependencies` and `plan` wake on `issues` and `issue_comment`, and `bench` wakes on `pull_request`. Before this, each of them woke on every event for its repository, so a busy repository could wake a Sentry pipeline once per `wake.minIntervalMs`. The built-in kinds wake on the same events as before. A custom kind without `wakeEvents` still wakes on every event. The filter needs both the bootstrapper and the engine from this release; with either one older, pipelines wake as they did.
- bc8e757: A tenant can have Phoebe send an HTTP `POST` to a URL when a unit needs a person. Add a `notice` block to the config and set `PHOEBE_NOTICE_URL`. Phoebe then sends one notice when a unit pauses on a question, when it puts `phoebe:blocked` on an issue or pull request, and when it quarantines a unit. The JSON body names the unit and links Phoebe's comment. It carries the question, or the reason in the words of that comment. `events` picks which of the three to send, and `urlEnv` and `secretEnv` rename the two variables.
  
  With `PHOEBE_NOTICE_SECRET` set, each request has an `X-Phoebe-Signature-256` header in the scheme GitHub signs webhooks with. The URL has to be `https`. Phoebe tries up to three times on a network error, a `429` or a `5xx`, beside its other work, and a receiver that is down changes nothing about a unit. Neither value appears in a log, in `phoebe config` or in the deployment report, and `phoebe secret set` takes both. A solo deployment that would rather keep them in its `.env` needs the two variables forwarded in `container/compose.yml`, which `phoebe init` now does for a new one.
  
  `phoebe notice test` sends one sample notice and prints the status that came back. `phoebe doctor` fails when the block is there and the URL cannot be used. With no `notice` block nothing changes.
- 6758c07: The `observer` kind has a new `bench` option, off by default. With `bench: true`, the observer adds the `phoebe:bench` label to each PR proposal it opens, and the PR body says that the observer requested a bench. It creates the label when the repository has none. If it cannot add the label, it comments on the PR asking a person to add it. The option is refused when no pipeline declares the `bench` kind and when the observer's `mode` is `"issues"`. One observer run can start up to `maxProposals` benches, so set a spend ceiling on the bench pipeline before you turn it on.
  
  The observer also no longer flags a unit that was abandoned on one of its own PR proposals, such as a bench cut off by an engine restart.
- e159577: The `observer` kind now runs its git, its files and its agents through the execution backend, so a tenant with a `container` block can schedule it. The engine still pushes each proposal. The observer's agents no longer get `GH_TOKEN`. They read issues and pull requests with a new unit tool, `read_issue_or_pr`, which returns the comments, reviews and review threads too.
  
  Custom kinds get `ctx.agent.withCheckout(work)`. It hands `work` a fresh checkout of the default branch and a `push(branch)` that the engine carries out, for a kind that commits a change itself.
- d32f782: `observer`, `doc-updates` and `skill-updates` can now commit their changes in a tenant's own container. The checkout there is a clone in the container. The engine fetches the commit into its own copy of the repository and pushes from there, so no GitHub token reaches the clone.
  
  **Custom kinds that use `ctx.execution.openCheckout()`: move to `ctx.agent.withCheckout(work)`.** `openCheckout` and the `WorkKindCheckout` type are gone. They were only ever in engine versions between releases. `openCheckout`'s `push({ branch, expected })` is now `push(branch, { expected })`.
  
  `withCheckout` changes in these ways:
  
  - `work` also gets `scratch`, an empty folder that is removed with the checkout. Files for the checkout's commands and agents go there, because in a tenant's own container they cannot read `ctx.workspace.scratch`.
  - `push` rejects once the unit's budget has run out.
  - When a unit is stopped, its checkout is removed even if `work` never ends.
- eaf03e9: Phoebe can run units on OpenCode. Set `defaultProvider`, a kind's `provider` or `PHOEBE_AGENT` to `opencode`, and install its CLI with `phoebe init --providers opencode` or the companion's **Add** button. The default model is `anthropic/claude-sonnet-5-6` on `ANTHROPIC_API_KEY`. For another vendor's model, set `defaultModels.opencode` and name that vendor's key variable in `providerEnv.opencode`. OpenCode has not yet run a full unit in a container with a real key; [the docs](https://github.com/JesusFilm/phoebe/blob/main/docs/configuration.md#opencode) list what to know before you use it.
  
  Phoebe talks to OpenCode over the Agent Client Protocol, through a client that adds no dependency and that later providers can share.
  
  Two changes affect deployments that do not use OpenCode:
  
  - OpenTelemetry's `gen_ai.provider.name` is read from a model named `vendor/model` before the provider's own name.
  - `ANTHROPIC_API_KEY` is now held back even when `providerEnv.claude` names another variable, because `providerEnv.opencode` and `providerEnv.pi` default to it. The repository's install and prompt commands no longer see it. A custom kind that declares it in `requiredEnv` or `agentEnv` stops the pipeline from booting. Point both at another name to get the old behaviour back.
- e723ef3: A unit in a tenant's own container can now pause on a question and resume once a person answers. Nothing starts such a container yet, and a tenant that sets `container` still starts no units.
  
  The paused work goes to a private ref in the engine's clone of the repository. The agent's session goes to a file next to the paused unit's state. Both survive a rebuilt container. The answer resumes the session in a new clone.
  
  A fresh run with the question, the answer and a summary of the work takes over in these cases:
  
  - The session cannot be copied out of the container or back into it. Copying needs `tar` in the tenant's image.
  - The session is larger than 128 MB.
  - The tenant added or removed its `container` block while the unit was paused.
  
  If the paused work cannot be saved, the unit fails and its clone stays in the container.
- 4179cc4: A paused unit now asks its question on GitHub, and a reply there answers it. When a unit on an issue or PR pauses, the engine labels it `phoebe:paused` and posts the question as a comment, with the context, numbered choices, the question count and when it expires. Each pass reads the thread: the first comment after the question from an owner, member or collaborator of the repository, or from a handle in the new `pauseAnswerAuthors` setting, takes the label off and resumes the unit with that reply ahead of new work. Comments from anyone else, from bots or from Phoebe itself are logged and passed over. Closing the issue or PR, or removing `phoebe:paused` by hand, drops the paused work without resuming it.
- 3c5c50e: Paused units can be listed, answered and cancelled from the shell and from a paired device. `GET /api/paused` (`read` scope) and `phoebe paused` list every unit waiting for an answer across tenants and pipelines: its `questionId`, tenant, pipeline, kind, issue or PR with title and URL, question, context, choices, when it was asked and when it lapses, and which question it is out of `maxQuestionsPerUnit`. `POST /api/paused/:id/answer` with `{ text }` and `phoebe answer <questionId> <text>` answer one; `POST /api/paused/:id/cancel` and `phoebe cancel-paused <questionId>` drop one. Both routes need the `operate` scope. The pipeline that owns the unit checks the issue or PR for an earlier reply before it records an answer. If one is there, that reply wins, and the route answers 409 with the reply in `winner`. Otherwise the answer is recorded, a comment ending in `<!-- phoebe-paused-answered id=<questionId> -->` records it on GitHub, and `phoebe:paused` comes off. Either way the pipeline is woken with source `answer` and resumes the unit at once. A cancel takes `phoebe:paused` off, comments that the question was withdrawn, and deletes the paused state and its checkpoint ref. Each cell of `state/deployment.json` gains `paused: { count, oldestAskedAt, newestAskedAt }`, and a new informational `needs-input` alert condition is raised when a unit pauses and cleared when none waits. `REMOTE_PROTOCOL` stays at 1.
- 152f375: Agent runs can now stop to ask a person a question and pick up where they left off once it is answered. A run of the `issues`, `research`, `reviews` or `dependencies` kind on Claude Code or Codex gets an `ask_human` tool. When the agent calls it, the engine stops the run, commits the worktree to a private `refs/phoebe/paused/...` ref, saves the question and the provider session under `state/<pipeline>/`, takes `processing` off the issue and frees the slot. An answered unit resumes before new work, on its saved session, with its worktree restored and a note when the base branch moved. If the session cannot be resumed, a fresh run gets the question, the answer and the work so far. A unit that asks more than `maxQuestionsPerUnit` (default 3) questions, or waits longer than `maxPauseAge` (default `7d`), is parked as `phoebe:blocked`. Unit history records the paused segment with the new `paused` outcome, and a resumed run's usage no longer counts the spend from before the pause. While a unit waits, no kind starts new work on its issue or PR, or on an open PR from the paused issue's branch, and a PR labelled `phoebe:blocked` drops out of the conflicts, checks and reviews kinds until the label comes off. `ask_human` refuses the call while a submodule holds work the checkpoint cannot save. Pausable Claude Code runs keep `~/.claude`, so the login and `settings.json` stay the ones every run uses; only the pipeline's transcripts move to the data volume. Set `pausable: false` in a kind's block to turn it off. Answering over GitHub comments and the deployment API comes in a later release.
- b92a8ae: Phoebe can run a unit on Pi. Set `defaultProvider: "pi"`, `provider: "pi"` on a kind, or `PHOEBE_AGENT=pi`, and install the CLI with `phoebe init --providers pi` or the companion's **Add** button. The default model is `anthropic/claude-sonnet-5-6` on `ANTHROPIC_API_KEY`. For another vendor's model, name that vendor's key variable in `providerEnv.pi`.
  
  A Pi run gets the unit tools, resumes a paused session, takes its effort as `--thinking`, and records tokens, cost and turns. A repository's `.pi/` folder is not loaded, and its `AGENTS.md` is. The real key sits in the agent's environment, as Cursor's does. Pi has not yet run a full unit in a container.
- 5d1bf05: `phoebe wake [--tenant <owner/repo>] [--pipeline <name>]` and `POST /api/wake` make pipelines start their next pass now instead of when the poll interval runs out. The route needs the `operate` scope and takes `{ tenant?, pipeline? }`. The bootstrapper sends each running target a `{ type: "wake" }` message over IPC. The message carries no work, and the pass reads GitHub as a timed pass would. A wake that lands mid-pass starts one more pass right after, however many arrive. Both doors answer `{ outcome, targets, detail? }`. `woken` names the pipelines sent a wake. `noop` means a fleet stop, a spend ceiling or `disabled` keeps the targets idle; the wake leaves each of these in place. `refused` means the tenant or pipeline is not on the deployment, and the route answers it with 400. `phoebe status` and each cell of `state/deployment.json` show the last wake and its source, as `lastWakeAt` and `lastWakeSource`. A new root-only `wake` block sets `debounceMs`, default 3000, and `minIntervalMs`, default 5000, for wakes from GitHub events, which no receiver sends yet; operator wakes skip both. `pollIntervalMs` is unchanged and stays the fallback. `REMOTE_PROTOCOL` stays at 1, and a deployment from before the route answers 404.
- a3c608d: A tenant with a `container` block can now schedule the `plan` catalog kind. The engine no longer refuses to start with it, and `phoebe doctor` no longer reports it under `container-kinds`. Such a tenant still starts no units, because nothing can run them in its container yet. A tenant without the block sees no change.
- 78a0045: A new opt-in catalog kind, `plan`, turns a spec issue into tickets once a person approves them. Declare it with `path: "phoebe-agent/kinds/plan"` and label a spec `phoebe:plan`. The agent reads the repository and proposes the tickets and their blocking order in a comment on the spec, with each ticket's full body folded below the list. Reply `1` or `Approve` and the engine creates exactly those tickets with no further agent run, as native sub-issues of the spec, each with its `Blocked by #N` lines and native blocking edges. Any other reply goes back to the agent, which revises the plan and proposes again.
  
  The kind takes `label`, `maxTickets` (default 12) and `applyReadyLabel` (default `false`). It needs a provider that can resume a session, so a `plan` kind that resolves to `cursor` fails `phoebe pipelines` and the pipeline's boot.
  
  A question that goes past `maxQuestionsPerUnit` now keeps the line breaks of its context in the comment that parks the unit. A custom kind's `ctx` has `dryRun` set under `--dry-run`.
- 7d8493f: Phoebe now titles its PRs by the target repository's own title rule instead of always writing `Phoebe: …`. It reads the rule from the default branch: a commitlint config, a semantic-PR-title workflow, a dangerfile that lints `pr.title`, a Conventional Commits rule in `AGENTS.md`, `CLAUDE.md` or a contributing guide, and, when none of those exists, the last 20 merged PR titles. A repository with no rule keeps `Phoebe: …` titles.
  
  Under a Conventional Commits rule, the `issues`, `dependencies` and `checks` prompts get the rule as the new `{{PR_TITLE_RULES}}` placeholder, with the commitlint command that checks a title when the repository has a commitlint config. A `requireScope` input or a `scope-empty` rule makes the prompts ask for a scope. Titles the engine writes follow the rule: `fix(deps)` or `chore(deps)` for dependency bundles, `chore(skills)` for skill updates, `chore(phoebe)` for observer proposals, and `feat` for a feature's integration PR. After an issue run, with or without new commits, the engine checks the PR's title, with the checkout's commitlint when it is installed, and rewrites one that fails.
  
  A pipeline that schedules a janitor kind now runs a title sweep each pass. It retitles any open Phoebe PR whose title breaks the rule and changes nothing else, so PRs opened before this release get fixed titles too. Commit subjects keep the `Phoebe:` prefix unless the repository lints commits in CI. The new `{{COMMIT_RULES}}` and `{{COMMIT_PREFIX}}` placeholders carry that choice into the prompts. The prompts now list recent Phoebe PRs by branch prefix rather than grepping commit messages for `Phoebe`.
  
  `ctx.origin` gains `titleConvention()`, the GitHub client gains `prTitle`, `retitlePr`, `listOwnOpenPrs` and `recentMergedPrTitles`, and the origin hub gains `filesAt(ref)`. A prompt override that uses none of the new placeholders still renders.
- dfcd5ff: A kind that opens a pull request from an issue can have a second agent run read the unit's commits before the pull request opens. Set `preReview: true` in the kind's block to run it on the kind's own provider and model, or name a `provider`, `model`, `effort` or `promptFile` for it. The reviewer gets a session of its own, reads only, and reports bugs, misses against the issue and broken `AGENTS.md` rules as objections. The implementer then runs once more to fix or reject each one. A `Pre-review` section at the end of the pull request body shows the result, with every rejected or unanswered objection in full.
  
  Both runs share the unit's `runTimeoutMs` and count toward spend limits. A pre-review that fails or runs out of time never stops the pull request from opening. `preReview` is off by default, and `conflicts`, `checks` and `reviews` refuse it. The provider-key check covers the provider it names.
- 2748ed6: The shipped prompts no longer call `gh`. The engine reads the issue or pull request itself and offers it as prompt variables: `{{ISSUE_JSON}}`, `{{PR_JSON}}`, `{{RECENT_PHOEBE_PRS}}`, `{{WAYFINDER_MAPS}}` and `{{DEPENDENCY_MARKER}}`. `docs/configuration.md` lists the `gh` call each one replaces. The engine reads only the variables a prompt names.
  
  Your own prompts keep working. Their `` !`…` `` blocks still get `GH_TOKEN`, so a block that calls `gh` runs as before. A block that names one of the new variables is refused, because the shell would run text from the issue. The checks and reviews prompts now also show the pull request's merge state.
  
  An issue or pull request title can no longer pass itself off as a shell block of the prompt by carrying the control character the renderer marks blocks with.
  
  The new shipped prompts need an engine with this change. If you copy them into a deployment whose `engine` ref is older, rendering fails with "Prompt placeholder has no value".
- 0eaef87: When a tenant's own container goes down, the engine now reconnects by itself and puts the units that were cut off back in the queue. This applies only to a tenant that sets `container`, which is not ready for general use yet.
  
  While the container is down:
  
  - The tenant starts no units and holds no slots, so other tenants can use them. Stale labels are still cleared.
  - The engine tries to connect again at least every 30 seconds.
  - A paused unit that gets its answer waits for the container.
  
  A unit that was cut off loses its processing label right away. It starts from scratch when the container is back, and Phoebe deletes the clone that the cut-off run left. The first two losses in a row count toward nothing. The third quarantines the unit, with a comment that says the container went down each time. The count survives an engine restart.
  
  Unit history has a new outcome for these runs, `lost`. `phoebe history --outcome lost` lists them, and OpenTelemetry export marks them as errors.
- 9bbe627: `phoebe start` now replaces a tenant's own container when its image or settings changed, without cutting off the units in it. Before, it left the old container running and asked for `phoebe stop` and `phoebe start`. This applies only to a tenant that sets `container`, which is not ready for general use yet.
  
  - **Replacing.** `phoebe start` builds the new image first. The tenant then starts no new units, and its running ones get up to an hour to finish. Other tenants keep working. `phoebe start` waits until the new container is up. If you interrupt it, run it again.
  - **Out of date.** Until then, units keep using the old image. `phoebe status` and `phoebe doctor` now say so when the Dockerfile, the `devcontainer.json` or its lock file changed on the default branch.
  
  After this upgrade, upgrade the installed Phoebe too and run `phoebe start` once. The engine refuses containers that an older Phoebe built, so their tenants start no units until then.
- 97b19ba: A pull request from the `issues` kind can now include a review tour. It lists the places to read first, each linked to its file and line with a note on what was decided there. `set_pr_description` takes an optional `tour` of up to 8 stops, and the shipped `issues` prompt asks for one. The engine links the stops at the commit it pushed and names that commit in the `Review tour` section. It drops a stop on a file the pull request does not change, or on a line the file does not have, and logs why.
  
  A later description on the same issue replaces the section, or removes it when it has no tour. A prompt you have overridden keeps working and produces no section until it asks for a `tour`.
- d1535d1: A tenant can now have every pull request Phoebe opens graded low, medium or high risk. Add a `risk` block with `high` and `low` lists of glob patterns, and `lowMaxLines` (200 by default). A pull request is high when it touches one `high` path. It is low when every path is under `low` and the diff is small enough. Otherwise it is medium. The grade shows as a `phoebe:risk-low`, `phoebe:risk-medium` or `phoebe:risk-high` label, which the engine creates when it is missing. A line at the end of the body names the rule that decided it and the commit graded. The engine grades again each time Phoebe pushes. No agent tool can set the grade.
  
  A pull request from the `dependencies` kind is graded on the size of its version updates instead of its manifests and lockfiles. A pre-review that did not finish, or left a rejected or unanswered objection, turns a low grade into medium. With no `risk` block nothing changes. A kind of your own that pushes with git directly can call `ctx.agent.regradePr(prNumber)`.
- 3327e91: A tenant with a `container` block can now schedule the `sentry` catalog kind. The kind reads and writes its files through the execution backend, and its agent no longer gets a GitHub token. To look for an issue a person already filed about the same error, the agent calls a new unit tool, `search_open_issues`, and the engine runs the search.
  
  If you copied the `sentry` prompt to edit it, your copy still tells the agent to run `gh issue list`, which now fails. Change that step to call `search_open_issues`.
- e8ed89d: A tenant with a `container` block can now schedule `skill-updates`. The kind works on its checkout and scratch folder through the execution backend, without a GitHub token. The engine still fetches the upstream skills and pushes the branch. The checkout has moved from the unit's scratch folder to `worktrees/readonly/`. The pull requests are the same as before.
  
  The git command that records a checkout's branch and commit after each agent run no longer gets the GitHub token.
- becc239: The root config can limit the memory and CPUs of tenants' own containers with `deployment.containers`. `memory` and `cpus` apply to every tenant, and `tenants` sets other limits for one tenant by its directory. There is no default. Swap is off for a container with a memory limit.
  
  - **Only the root config counts.** In a workspace, a tenant's own config cannot set or raise its limits.
  - **Limits in `phoebe doctor`.** A new `container-limits` check shows each tenant's limits beside the most units it can run at once. It warns when there is no memory limit. Run it on the host to see how much disk the tenant uses as well.
  - **Renovate's memory in `phoebe doctor`.** A new `renovate-memory` check warns when a tenant uses the Renovate source and the deployment's container has less than 4 GiB. Renovate runs in that container, so `deployment.containers` does not limit it.
  
  To change the limits of a container that is running, change the root config and run `phoebe start`. It replaces the container once its units have finished, or after an hour.
- d4ee24d: A tenant's config now accepts a `container` block with `dockerfile`, `target` and `group`. It is not ready for use. Nothing can run units in a tenant's own container yet, so a tenant that sets the block starts no units. The engine logs that, and `phoebe doctor` warns about it. A tenant without the block runs as before.
  
  Phoebe refuses the block beside `legacyAgentGitHubToken`, when the `deployment` block sets its own start and stop commands, and when a provider the tenant uses has no key or token. `phoebe boot` also refuses to start the tenant on an engine that does not support the setting, so its units never run in the shared container. Upgrade the installed Phoebe before you set `container`, because an older one does not check the engine. `phoebe bench select` and `phoebe bench run` refuse such a tenant too.
- 61d9e2e: `phoebe start` and `phoebe stop` now start and stop a container for each tenant that sets `container`, and that tenant's units run in it. A deployment where no tenant sets it works as before. The block is still not ready for general use, and `phoebe doctor` warns about it.
  
  - **Versions.** These containers need Docker Engine 28.0 and Docker Compose 5.6.0. `phoebe start` refuses an older one before it starts anything.
  - **The first tenant.** A deployment that is running has to restart once, with `phoebe stop` and then `phoebe start`. Phoebe says so. To add a later tenant, run `phoebe start` again. Nothing else restarts.
  - **Isolation.** Each tenant's container has its own volume and its own two networks. Tenants cannot reach each other. An engine gets only the key to its own tenant's container.
  - **Removing the block.** The next `phoebe start` removes the container, with any unit still in it, and keeps the volume.
  - **New files.** `phoebe start` writes `container/compose.tenants.yml`, which holds no secret values, and adds `PHOEBE_CONTAINER_SECRET` to the deployment's `.env`. It adds both files to `.gitignore` and leaves `compose.yml` alone.
  
  Start these deployments with `phoebe start`, not `docker compose up -d`.
  
  The provider CLIs that Phoebe adds to a tenant's image are now on the `PATH` of the units in it.
- 34c56ae: `phoebe start` now builds an image for each tenant that sets `container`. It downloads the tenant's default branch into a temporary folder, builds the Dockerfile from there, and adds the runner and the provider CLIs from the deployment's image. It never uses your checkout or another branch. A later start builds the image again when it is missing, or when its Dockerfile, the deployment's image or the installed Phoebe changed. `--build` always builds it. If one tenant's build fails, the deployment and the other tenants are not affected. The command names the failure and exits with 1.
  
  The runner now refuses to start in an image without git, `bash` or CA certificates, and on a system it does not support, such as Alpine. It says what to install.
  
  `container` is still not ready for use. Nothing runs the image yet, and a tenant that sets the block starts no units.
- cb007a2: The built-in kinds now give their agents write tools on the engine's MCP server, each bound to the unit's issue or PR. `issues` gets `set_pr_description`, `mark_blocked_by` and `comment_on_unit`. `research` gets `resolve_research`, `mark_blocked_by` and `comment_on_unit`. `reviews` gets `list_review_threads`, `reply_to_review_thread`, `resolve_review_thread` and `finish_review`. `checks` gets `retitle_pr`, `add_pr_label`, `rerun_failed_check`, `file_baseline_failure_issue` and `comment_on_unit`. `conflicts` gets `comment_on_unit` and `file_baseline_failure_issue`.
  
  The tools enforce their own limits. `add_pr_label` refuses Phoebe's control labels. `resolve_research` writes only to an issue labelled `wayfinder:map`, and re-reads the map before and after its edit so it does not overwrite another session's change. `file_baseline_failure_issue` opens one issue per unit. `rerun_failed_check` reruns each workflow run once per unit.
  
  The shipped `issues`, `research`, `reviews`, `checks` and `conflicts` prompts now tell the agent to commit and call these tools instead of running `gh` or `git push`. The engine pushes after the run. For an issue, it opens the PR with the title and body from `set_pr_description` and comments `Addressed by Phoebe: #<pr>` on the issue. For a PR that is already open, it rewrites the PR's title and body to them. `finish_review` takes the place of the summary headings. A prompt you have overridden keeps working: the engine still reads the old markers and headings, and still follows up on a PR the agent opened itself.
- 8646230: The engine can now work a whole unit in a tenant's own container, from picking an issue to opening its pull request. Nothing starts such a container yet, and a tenant that sets `container` still starts no units.
  
  **Custom kinds that use `ctx.agent.prWorkflow`: write `await push()`.** The `push` that `onResult` gets now returns a promise. In the engine's own container a failed push still throws at once, so a kind that does not await it works as before. In a tenant's own container only an awaited push can fail the unit.
  
  For a tenant with a `container` block, the engine at startup and `phoebe doctor` now refuse a Claude key that the credential proxy cannot carry, and say how to fix it. `providerEnv.claude` has to name `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`. A gateway that only `~/.claude/settings.json` names has to be in the tenant's `.env` as `ANTHROPIC_BASE_URL`.
  
  What a unit gets in a tenant's own container:
  
  - No command gets a GitHub token. A prompt shell block that calls `gh` fails, and the message names the prompt variable to use, such as `{{ISSUE_JSON}}`.
  - `PATH`, `HOME` and the temporary folder come from that container.
  - The `ctx.workspace.dir` of a `worktree` kind throws an error that says it does not work there yet.
- f68ee3b: `phoebe status` and `phoebe doctor` now say why a tenant's own container cannot be used, and how to fix it. This applies only to a tenant that sets `container`, which is not ready for general use yet.
  
  There are five reasons: not answering, keeps restarting, key does not match, runner is too old, and image is missing something. The deployment report has the same reason, the fix and the time the container went down, in `fleet.tenants[].container`.
  
  - **On the host, both commands also ask Docker.** `phoebe status` says whether the container is missing, stopped, frozen, out of memory, restarting or not on its network. `phoebe doctor` tells a missing network link apart from a stopped container.
  - **`phoebe status --check` exits 1** when such a container cannot be used. `phoebe doctor` fails on it in a new `container-state` check.
  - **A container whose image lacks git, `bash`, CA certificates or the configured `group` stays up** and tells the engine what is missing. Before, it restarted over and over. `phoebe start` still reports it and exits with 1.
  
  For every tenant, the `credential-isolation` check of `phoebe doctor` now names the providers that hold their key in the agent's environment.

### Patch Changes

- 0897622: An agent that works in a tenant's own container will reach the credential proxy and Phoebe's unit tools through loopback ports of its own, which close when it exits. The engine carries each call over its connection to the runner and picks where the call goes. If the credential proxy issues no token, such a run fails and never gets the real provider key. Nothing starts a runner yet, so nothing changes for an operator.
- 63a6dc1: A new GitHub App token no longer relaunches pipelines. In a workspace, the bootstrapper used to drain and relaunch every pipeline of every App tenant about every 50 minutes, each time it minted new installation tokens. A running pipeline now gets the new token through its credential lease, at the top of each poll and again before each unit, once the unit has its slot. It used to ask before it waited for the slot, so a long wait could outlast the token.
  
  The token lasts at least as long as the run timeout plus a margin when the timeout is 48 minutes or less, so it no longer expires before a run pushes. All pipelines of a tenant share one token. When a mint fails, the pipeline starts no unit that cycle and asks again on the next one.
  
  Tenants with their own `GH_TOKEN` are unaffected. To get this change, update both the installed `phoebe-agent` package, because the bootstrapper mints the tokens, and `engine.ref`, because the engine asks for the lease after the slot wait. `phoebe upgrade <version> --both` moves both ([Upgrading](https://github.com/JesusFilm/phoebe/blob/main/docs/upgrading.md#upgrading)).
  
  App tenants need an engine at `v0.7.0` or later. Older engines have no credential lease, and nothing relaunches them for a new token any more, so their GitHub calls fail once the first token expires. Move `engine.ref` forward before taking this package.
- 296aaa0: The companion no longer deletes a wrapper script that an image puts at `/usr/local/bin/claude`, `codex`, `agent` or `cursor-agent`. Before, a live apply in the companion replaced that command with a symlink to the new version. Now the apply replaces the command only when it is a symlink or missing. When it is a regular file, the apply stops before it installs anything. The companion then shows the error line, which names the file and says to change the version in the image. A stock image, where npm puts a symlink there, applies as before.
- eacdbfd: Update the vendored `@babel/parser` bundle to v8.1.5
- 1abd0ad: Update the vendored `@babel/parser` bundle to v8.1.9
- a495f5c: Update the console's `@base-ui/react` to 1.10.0
- 16fa996: Phoebe finishes a poll cycle sooner when pull requests are open. One GitHub query now reads the merge state, comments and review threads of up to 25 pull requests. Before, each pull request took a separate `gh` call for each of these. A custom kind that loops over `ctx.github.openPrs()` in `fetch` gets the same saving with no change. If the query fails, Phoebe logs a warning and reads the pull requests one by one, as before.
- f0e2a55: Bench trials, baselines and judge runs now go through the same execution backend as Phoebe's other units, with the same results. When one ends, Phoebe kills anything its install, gates or agent left running, as it already does for a unit.
- 2251c43: The container template `phoebe init` scaffolds now pins Claude Code to `2.1.337`, up from `2.1.332`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG CLAUDE_CODE_VERSION` to `2.1.337` and rebuild the image.
- 7f5eb8d: The container template `phoebe init` scaffolds now pins Claude Code to `2.1.358`, up from `2.1.355`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG CLAUDE_CODE_VERSION` to `2.1.358` and rebuild the image.
- e316dbf: The container Dockerfile that `phoebe init` scaffolds now sets Claude Code's native binary to `0711` after installing it. Recent Claude Code releases install a native binary at `bin/claude.exe` with mode `0755`, instead of running on the image's `node`. Because that binary was readable, another process running under the same uid could read the agent's `/proc/<pid>/environ` and copy its provider key. Execute-only is the same protection Cursor's `node` and Codex's binary already get. If a release moves the binary, the build now fails. Existing images get the change when you copy the new Claude block from the template into your Dockerfile.
- 8cb3f58: A pipeline's `lastError` in `status.json` now clears when the pipeline completes a unit. Until now it stayed until the next failure replaced it, so the console kept warning about failures the pipeline had recovered from days earlier. A failed or quarantined unit still sets `lastError`, and the snapshot now also records when it happened as `lastErrorAt`. The console warning shows how long ago that was. A snapshot written by an older engine still loads, with no time on its error. The unit log and `phoebe history` still keep every failure.
- 6e581ec: The container template `phoebe init` scaffolds now pins Codex to `0.180.0`, up from `0.172.0`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG CODEX_VERSION` to `0.180.0` and rebuild the image.
- 4ddb84f: Codex agents can sign in with an API key again. `providerEnv.codex` now defaults to `CODEX_API_KEY`, which is the only key variable Codex reads; it never read the old default, `OPENAI_KEY`. A Codex agent now gets its key as `CODEX_API_KEY` whichever variable `providerEnv.codex` names. A deployment that only sets `OPENAI_KEY` keeps working: when `CODEX_API_KEY` is unset, Phoebe reads `OPENAI_KEY` instead, and `phoebe doctor`'s `provider-key` check asks you to rename it. New scaffolds write `CODEX_API_KEY=` into `.env.example`, and the compose file passes both names through.
- 7a1b81c: The console's problems list has a copy button. One click puts every problem in the list on the clipboard as plain text, under a line naming the workspace or tenant, with each problem's level and every line of its text. The button turns into a check mark for a moment once the copy lands.
- bb1b1fb: Three gaps left by the credential-free agent (#1140) are closed.
  
  - A provider key that names a GitHub token variable, such as `providerEnv.codex: "GITHUB_TOKEN"`, no longer hands that token to the agent. Before, it reached the agent under the configured name and, for Codex, as `CODEX_API_KEY` too. Setting `legacyAgentGitHubToken` still gives the agent `GH_TOKEN` and nothing else.
  - At startup, a clone whose remote URLs can't be read now stops the engine with an error. Before, the engine took an unreadable config for a clean one and went on with whatever credential the URL might still hold. A clone with no remotes is still fine.
  - `phoebe bench select` and `phoebe bench run` now give the tenant's GitHub token to the hub clone and to the fetches they run in it. An App deployment mints one first. Without this, a private repo's hub could not be cloned or fetched once its remote URL lost the embedded token. A tenant with no credential still reads a public repo anonymously.
- f64713f: On Windows, `phoebe start` now passes `ProgramFiles` to the Dev Containers CLI when it builds a tenant's `devcontainer.json`. Docker for Windows looks there for Buildx. Without the variable it could not find Buildx and used its deprecated legacy builder.
- a6b8d4c: Phoebe's own processes start faster and use less memory. The bootstrapper now runs `phoebe boot` and each engine process with Node's compile cache, kept in `compile-cache/` under `PHOEBE_ENGINE_DIR`. The cache does not apply to agents or to your install command. The bootstrapper in the image starts these processes, so raise `PHOEBE_AGENT_VERSION` and rebuild the image to get this.
- 74e7c6b: Engine children exit on their own again after a drain. Since 0.19.0 the manual-run inbox and the spend hold each left a `message` listener on the IPC channel, and that listener kept the child running after its loop returned. Boot then waited out its full drain grace and sent SIGKILL, so a container stop took an hour and ended in exit 137, and an in-process fleet relaunch could stall the same way. The engine now removes both listeners when its loop returns.
  
  Boot's drain grace is now 55 minutes, 5 minutes under the 1h `stop_grace_period` in the scaffolded compose file. If a child still fails to exit, boot kills it and winds down before Docker kills the container.
- 2391d84: A PR unit whose run fails after its agent ran now counts toward `maxUnproductiveRuns`, as a timeout does. Before, a `checks`, `conflicts` or `reviews` run whose push was rejected wrote no watermark and was picked again on every pass. Each repeat cost a full install and agent run and could add another agent comment to the PR. Each failure now posts a counter comment on the PR. At the limit the engine labels the PR `phoebe:quarantined` and logs that it will not be retried until a new commit moves its head or someone removes the label. A unit with no GitHub target is counted in memory. A claimed issue is still counted once, as an unproductive run, and a failure before any agent ran is still not counted.
- 837ff78: A `fast-exit` crash report now says why the engine child died. The bootstrapper keeps the last 40 lines (at most 8 KiB) of each engine child's `stderr` until the child has run for 60 seconds. When a child exits non-zero before then, the report's message ends with the line that names the cause, `extra.stderr` holds the tail, and Sentry groups the event by that line, so different startup failures open different issues. Secrets the bootstrapper holds, including each tenant's `.env` and secret store, are replaced with `[redacted]` before sending, tenant paths and the tenant's slug become `<tenant>`, and the mounted config directory becomes `<config>`.
- 7e33719: Update the console fonts `@fontsource-variable/geist-mono` and `@fontsource-variable/inter` to 5.3.1
- 3ac6fb1: Update the console font `@fontsource-variable/inter` to 5.3.2
- 4d70258: The container template `phoebe init` scaffolds now pins Grok to `1.0.122`, up from `1.0.121`. An existing `container/Dockerfile` is left alone. To pick the new version up, copy `GROK_VERSION`, `GROK_SHA256_X64` and `GROK_SHA256_ARM64` from the template together and rebuild the image.
- fa1e115: Prompt `!` commands now run without blocking the engine, so they can be interrupted. Ctrl-C during `phoebe bench run` stops a running prompt command right away: the in-flight trial tree is removed, a partial report is written, and the command exits 130. A unit's run deadline now stops a hung prompt command too, and no later `!` block in that prompt starts. A command that ignores SIGTERM is killed with SIGKILL two seconds later. The 600-second timeout, the command output, and each caller's environment are unchanged.
- 58c3620: The companion app now ships js-yaml 4.3.3, which limits string length when it converts array keys to strings. This prevents a possible denial of service.
- b93e6c9: The install command, the prompt's shell blocks and every agent run of a unit now start through one interface, the execution backend. The only backend so far runs them in Phoebe's own container, as before, so nothing changes for an operator.
- 7f9f8af: A unit in a tenant's own container can no longer get the tenant's other units killed by removing its memory mark. This applies only to a tenant that sets `container`, which is not ready for general use yet.
  
  When memory runs out, the kernel kills the commands that units run before it kills the runner, because Phoebe marks those commands. A command could remove its mark and then use up the memory, and the kernel killed the other units first and sometimes restarted the container. The mark is now locked, and a command has it as soon as it starts.
  
  The container gets one more privilege for this, `SYS_RESOURCE`. Units do not have it. Run `phoebe start` after you upgrade, which replaces the tenants' containers. Until then a unit can still remove its mark.
- 420f28c: Update the console's `lucide-react` to 1.94.0
- b1a8f2f: Update the console's `lucide-react` to 1.95.0
- 6fe825b: Update the console's `lucide-react` to 1.96.0
- 6176f06: A dependency scan no longer files an update again when its pull request merges while the scan runs. `dependency-updates` and `dependency-security` now drop each row that such a pull request applied, and the log names the row and the pull request. An update that merged before the scan started and was then reverted is still proposed.
- 773a675: Phoebe now keeps its agent providers in one table, exported from `phoebe-agent/contracts/agent-providers` as `AGENT_PROVIDERS`: each provider's name, command, label, telemetry vendor name and default key variable. The engine, the console and the companion read it. `claude`, `cursor` and `codex` behave as before.
- 215ab8b: Unit history and telemetry now hold the token counts of a whole OpenCode run. They held the counts of its last model call and marked them complete. After each run, Phoebe reads the session's tokens, cost, model calls and models from `opencode export`. If the export fails or takes more than 10 seconds, the record keeps what OpenCode sent during the run and is marked incomplete. A run that used OpenCode's `task` tool is marked incomplete too, because the export leaves out what the subagent used. Bench runs and the bench judge read usage the same way. Records already written are not corrected.
  
  Two changes affect other providers. An Antigravity run that called a tool is marked incomplete, because nobody has recorded whether its token counts cover the whole run. A resumed Claude Code or Codex run is marked incomplete when the usage saved at its pause was incomplete.
- 6f00c8c: Phoebe now starts a `reviews` run when the only new review comments on a PR are on outdated threads. Before, a later commit or a merge of `main` could mark a thread outdated before Phoebe answered it, and the comment then waited until someone commented on current code. Resolved threads still start no run. An outdated thread that a run leaves open starts another run only when someone comments again.
  
  After you upgrade, Phoebe may start a `reviews` run on an open PR with an unresolved, outdated thread that has a comment newer than its last `reviews` run.
- 152f375: `phoebe config set` now accepts a work kind's `pausable` setting, a second `ask_human` call in one batch is refused, and a custom `ask_human` tool is only rejected when the built-in is offered.
- 6d895ee: Two fixes for paused units. A unit whose `ask_human` question was accepted just before its run deadline used to be recorded as `timed-out`, with a quarantine strike, and its question and uncommitted work were thrown away. Now the deadline waits up to 45 seconds for the agent to exit and the checkpoint to be written, and the unit is recorded as `paused`. An agent that is stopped but never closes its output is given up on 10 seconds after the stop.
  
  A resumed unit no longer runs twice when its paused-state file can't be deleted after the run. The engine marks the answered state as taken before the resumed run starts, never resumes a state with that mark, and retries the delete on each later pass until it succeeds.
- 5ab7a6b: The native dependency source now also proposes the newest release that has cleared the maturity wait, on the current major and on the newest major when that is a move. A package that releases more often than its wait, such as pnpm, used to get no update at all, because its newest release was always still ageing.
- 5ea83b2: Phoebe running as a GitHub App now recognises its own comments. GitHub writes the App's login as `slug[bot]` over REST, `slug` over GraphQL and `app/slug` in `gh` listings, and the engine compared them as if they were one form. It therefore took its own comments for someone else's, so a ticket that kept ending without a PR was never quarantined, and a run's blocked marker was never read. A PR's review replies from the App also counted as new review activity. Every author login the engine reads is now in the REST form, but only when GitHub marks the author as a bot, so a person whose username equals the App's slug is still a person. A custom kind that reads `authorLogin` from `ctx.github` sees `slug[bot]` for a bot too. With a personal access token Phoebe recognises its own comments as before. The one change there is that a bot's review replies on its own PR no longer count as new review activity.
  
  A unit whose thread refuses comments is now quarantined after one bad run. GitHub refuses comments on a locked conversation and on an issue that has reached 2500 comments. The run count is kept in the comments, so until now such a ticket could never be quarantined and was worked without end. Someone has to remove `phoebe:quarantined` by hand to bring it back. An automatic release now also checks that the escalation comment is newer than the label, so a comment left from an earlier quarantine no longer lifts a later one.
  
  The stranded-unit sweep no longer counts a run that was already counted when its unit settled, so `maxUnproductiveRuns` of 3 again means three runs.
- 3ed9713: A workspace deployment no longer reports a failed reconcile poll to Sentry as a launch error. When `git ls-remote` fails during a poll (DNS, a timeout, a 5xx), the supervisor now logs one warning that ends in "Ignoring." and checks again on the next poll, as solo deployments already did. A failed engine relaunch is still reported.
- 1f00409: The container template `phoebe init` scaffolds now pins Renovate to `44.264.1`, up from `44.263.5`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG RENOVATE_VERSION` in the `renovate-build` stage to `44.264.1`.
- f317bdb: Phoebe now contains the runner, the process that will carry out a tenant's unit work in that tenant's own container, and the engine's side of the connection to it. The connection is HTTP/2 over TLS 1.3 with a key both sides share. Nothing starts a runner yet, and a tenant that sets `container` still starts no units, so nothing changes for an operator.
- dc9a214: The runner, the process that will carry out a tenant's unit work in that tenant's own container, now keeps a copy of the repository and gives each unit a clone that borrows from it. Units cannot write to the copy. The engine fetches a unit's branch back into its own hub and pushes to GitHub from there. A clone with uncommitted files, or with commits that are not on GitHub, is reported and kept. The unit's file calls now work on the runner too. Nothing starts a runner yet, and a tenant that sets `container` still starts no units, so nothing changes for an operator.
- 1067b21: The runner, the process that will carry out a tenant's unit work in that tenant's own container, now gives each open unit its own Linux user. A unit cannot read another unit's home, temporary folder or environment, or the runner's key. A file that a unit puts in a shared folder such as `/tmp` keeps the permissions the unit gives it. Stopping a unit also stops a child that started its own session. Homes and package caches stay between units, and the providers' folders in them are emptied. Nothing starts a runner yet, and a tenant that sets `container` still starts no units, so nothing changes for an operator.
- a7d2dcc: `dependency-updates`, `dependency-security` and `skill-updates` no longer scan again each time their pipeline restarts. Each kind now saves the time of its last scan in the pipeline's state directory, in `state/<pipeline>/<kind>.json`, and waits out the rest of `every` after a restart. A failed scan still counts. A scan that a restart stopped partway runs again.
  
  `skill-updates` also saves the updates it has found and not finished. After a restart it drops a saved update if the lock has moved off the version it was planned from, or if a closed PR has vetoed its ref. And `dependency-security` saves the issues it will close if the next scan agrees.
  
  After a restart, a changed `every` applies at once, measured from the saved time. Other changed options on these kinds now wait for the next scan, because the restart no longer starts one. To scan at once, delete the kind's file and restart the pipeline.
- 2e87a74: Update simple-icons to 16.39.0
- 626412d: Update simple-icons to 16.41.0
- 6e4d91a: A dependency scan now gives each skill in `skills-lock.json` one package name, its entry's `source`. Before, the agent sometimes answered with the entry's key and sometimes with its source, so Phoebe filed an issue and opened a PR under each name. Skills from one source that move to the same commit are now one row. An open issue that lists a skill under its key still holds it, and a closed, unmerged one still vetoes that target.
  
  If `ignore` or `grouping.groups` names a skill by its key, change the pattern to the skill's source, such as `pbakaus/impeccable`.
- f9ed894: Stopping a run now also stops the processes it started. Before, a timeout or a pause signalled only the agent, and an install that ran out of time left its children behind. The agent still gets SIGTERM and five seconds to save its session, then everything it started is killed. When a unit ends, Phoebe also kills anything its install, prompt blocks or agents left running, so a background process no longer survives into the next unit. A process that starts its own session, for example through `setsid`, still escapes.
- ac4b907: Update tailwind-merge to 3.7.3
- 5bc7b12: The engine now reads and writes a unit's files through the execution backend: an agent's MCP config, the folder its sessions are kept in, and the check for a repository's own `.cursor/mcp.json`. The backend refuses any path outside the unit's own folders, and any link that leads out of them. The repository's own `commitlint` starts through the backend too, and no longer holds up other units while it checks a title. Nothing changes for an operator.
- b805af3: Dependency filing now treats `v26.14.0` and `26.14.0` as one version. When one source spells a version with a leading `v` and another leaves it off, the two candidates merge, copies under different managers share one bundle, and a row already proposed or vetoed under the other spelling is held. Before this, Renovate's `nodenv` and the agent's `node-version` each filed an issue for the same `.node-version` bump. Issue bodies and PRs keep each source's spelling.
- eceecfe: A pipeline that uses up GitHub's rate limit now waits instead of exiting. It tries again just after the limit resets, or after one poll interval if that is sooner, and units already running carry on. Before, the pipeline exited and was restarted over and over until the reset. The `dependency-updates` scan also stops reading issue comments at the first rate-limit error. It used to try every remaining issue.

## 0.19.1

### Patch Changes

- 4204106: The container template `phoebe init` scaffolds now pins Codex to `0.172.0`, up from `0.169.0`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG CODEX_VERSION` to `0.172.0` and rebuild the image.
- a03cbd9: The dependency detectors now file one ticket for a package that moves to the same version in several places. Before, a version pinned in two files, such as `packageManager` in `package.json` and an `ARG` in a Dockerfile, got one ticket per manager. When two sources named the same Dockerfile line under different managers, it got a third. Each PR then moved one copy and left the others behind. The copies now share one bundle, keyed under the manager with the most candidates. A row that one scan reports under another manager is still held by the open ticket that already lists it.
- 09098b0: A unit that fails before its agent starts no longer counts toward quarantine, and a pipeline whose units fail three times in a row across at least two tickets or PRs admits no new unit for 5 minutes, doubling up to 60 minutes until a unit completes. A fault every ticket shares, such as DNS failing in the container, no longer quarantines the whole queue.
- f530b08: An issue kind (`issues`, `research`, `dependencies`) that picks up an issue whose PR is still open now starts from the PR branch's head on origin. Before, it reset the branch to the default branch, so the agent worked without the PR's commits. If the agent then committed, the force-with-lease push replaced the PR's commits. New commits are counted, and get the co-author trailer, from the PR head, so the PR's earlier commits are left as they are.
- af19704: `phoebe-agent/contracts/alerts` and `phoebe-agent/contracts/spend` are new package exports. They give a bundled reader the alert edge rule and the spend texts from the files that define them. In a fleet, the line `phoebe boot` logs before it relaunches a crash-looping engine now gives the wait the supervisor actually uses.
- 927f394: The `checks`, `conflicts` and `reviews` kinds now always start their worktree at the PR branch's tip on origin. Before, they checked out the hub clone's local branch when it existed. An issue kind that picked the same issue up again could reset that local branch to the default branch, and the next PR run then worked on the default branch and tried to push its commits onto the PR. The push was rejected as non-fast-forward. The catch-up merge uses the same worktree path and gets the same fix.
- a03cbd9: The comment Phoebe posts after a run that ended without a PR, or after a timeout, now says so, with the count toward quarantine, for example "Phoebe's run on this ticket ended without a PR, 1 of 3 in a row before quarantine." Before, the comment held only the hidden counter marker, so GitHub showed it as an empty comment.

## 0.19.0

### Minor Changes

- 8b04113: A unit whose pipeline process died before it settled now shows up in the unit history. When the next process boots and drops that unit from `status.json`, it appends an `abandoned` record to `units.jsonl` with the unit's provider, model and effort, `settledAt: null`, `durationMs: null` and no agent runs. To make that possible, each unit in `status.json`'s `currentUnits` now carries `provider`, `model` and `effort` from the moment it starts. A snapshot written by an older engine reads them as `null`.
- fa3e6dd: `phoebe bench` now runs a baseline for each fixture. A baseline checks out the merged PR's head in a fresh tree and runs `installCommand`, `checkCommand` and `testCommand` there with no agent, under the same environment and limits as a trial's gates. `bench select` runs it before pinning a fixture. It skips a fixture whose merged PR fails, with a reason such as `its merged PR no longer passes: test exited 1`. Each fixture it keeps records `baselinePassedAt`. `--no-baseline` pins without running the gates. `bench run` runs every fixture's baseline again before the first trial. A fixture that fails is unstable for that run, and none of its trials run. `BenchReport` gains `baselines` (each fixture's baseline gates) and `unstable` (issue, PR, failing gate, exit code and `baselinePassedAt`). `planned` and every pass rate leave unstable fixtures out, and the table ends with a line naming them. `BenchSuite` and `BenchReport` stay at `v: 1`. A run in which every fixture is unstable now exits 1 with `no stable fixture: nothing to compare`. The docs now say that "offline" means cut off from GitHub, and that trials keep outbound network.
- f2fd6ab: `phoebe bench run` now compares named contenders. Pass `--bench-config <file>` with a JSON file that lists contenders by name. Each contender can set `provider`, `model`, `effort` and `promptFile`, and the tenant's `issues` settings fill in whatever it leaves out. A `promptFile` can be anywhere in the deployment directory, so you can try a prompt before installing it. `repeat` (default 1) replays each fixture and contender pair that many times, and `--concurrency` (default 1) runs that many trials at once. When the run ends, bench prints one row per contender: trials, no-change count, check and test pass rates, median duration and tokens, and API cost and subscription estimate in separate columns, with a dash where the provider reported nothing. `--json` prints the `BenchReport` (`v: 1`, exported from `phoebe-agent/contracts`) instead, and `report.json` holds the same JSON. `phoebe bench report <runId>` prints a saved run's report again. The exit code is 0 whenever every trial ran, whatever the scores. A bad suite or bench config, a missing prompt file, or a contender whose provider key is unset stops the run before any trial starts.
- cb50e69: `phoebe bench run` can now judge each trial against the PR that actually merged. Add `"judge": { "provider": "claude", "model": "<model>" }` to the bench config. After each trial that made commits, one judge run reads the issue, the merged PR's diff and the trial's patch in a scratch directory with no repository and no GitHub credential. It answers `better`, `equivalent`, `worse` or `wrong` with a short rationale. Each trial line gets a `judgement` with the verdict and the judge's usage, kept out of the contender's `agentRuns`. The report adds a count per verdict for each contender, and a line for the judge's own tokens and cost, which never appear in a contender's cost columns. Without `judge`, nothing changes. A judge whose provider key is unset stops the run before any trial starts.
- 58c6256: New opt-in catalog kind, `bench` (`path: "phoebe-agent/kinds/bench"`). Declare it in a pipeline of its own with one slot. When a person adds the `phoebe:bench` label to an open PR, the kind replays the deployment's suite with two contenders through the same `runBench` that `phoebe bench run` uses. `main` has the default branch's `issues` prompt, provider, model and effort, and `pr` has the PR head's. Prompts are read as text through git. Each side's settings come from evaluating that commit's governing config in a child process whose environment holds no GitHub credential and no provider key, and only the resolved settings come back, as JSON. The kind posts a new comment with both contenders side by side: test pass rate, no-change count, median tokens, median cost, and judge verdicts when a judge is set. The comment also lists unstable fixtures and gives the total cost, and it notes when the PR changes `AGENTS.md` or skills, which bench does not measure yet. Then the kind removes the label. A deployment with no suite gets a comment with the `phoebe bench select` command, and a PR that changes nothing bench can measure gets a comment saying so. Neither runs a bench. An interrupted bench keeps its label and runs again. Options: `suite` (required), `maxFixtures` (default 10, the newest), `repeat` (default 1) and `judge`, catalogued as `PHOEBE_BENCH_SUITE`, `PHOEBE_BENCH_MAX_FIXTURES`, `PHOEBE_BENCH_REPEAT`, `PHOEBE_BENCH_JUDGE_PROVIDER` and `PHOEBE_BENCH_JUDGE_MODEL`. The kind starts no agent of its own, so its unit records carry no agent runs, and its trials stay in `bench/<runId>/`. The GitHub client gains `listLabeledPrs` and `removeUnitLabel`. An observer PR proposal that edits `prompts/` or the governing config now says in its body that the `phoebe:bench` label measures it. The observer never adds the label. The docs describe the kind, give a by-hand recipe for a two-contender bench config, and explain why no CI workflow template ships.
- 094af56: Add `phoebe bench run <suite>`, which replays every fixture in a suite once with the tenant's own `issues` settings, offline. Each trial gets a repository at `baseSha` with no remote, a HOME of its own, and no `GH_TOKEN` or `GH_APP_*`. The `gh` on its PATH returns the issue from the suite and records writes such as `gh pr create` as "would have" without contacting GitHub. Bench runs `installCommand`, the agent, then `checkCommand` and `testCommand` itself, and stops at the first failure. A trial with no commits is "no change" and skips the check and test gates. Results go to `bench/<runId>/` in the tenant's data directory: the config the run used, `trials.jsonl` (unit records with `pipeline: "bench"` plus gate results, diff stats and "would have" writes), one patch per trial with commits, and `report.json`. Nothing goes into a pipeline's `units.jsonl`. Only the last 10 runs are kept. A failed or timed-out trial is recorded and the run moves on. Ctrl-C drops the trial in progress and writes a partial report marked `interrupted: true`.
- 0dc7f99: Add `phoebe bench select`, the first verb of the offline replay benchmark. It builds a suite of fixtures from issues Phoebe already solved and prints it as JSON on stdout. Name the issues with `--issues 12,34`, or query merged PRs on `phoebe/issue-<n>` branches with `--since` and `--limit`. A fixture needs one PR, merged into the default branch, with a single git author. Feature-branch issues, stacked PRs, PRs with commits from more than one author, and issues blocked mid-way are skipped, each with its reason. Each fixture pins the issue's title, body and the comments posted before the PR opened, the PR's head and merge commits, and `baseSha`, which is computed in the hub clone. On the host the verb runs in a one-off container from the deployment's image. `--tenant` picks the tenant in a workspace. The verb reads GitHub and never writes to it.
- d810414: The console has a stats button beside the settings gear at the foot of the rail. It is the gear's size and shows a chart icon. Rest the pointer on it for half a second and a card opens with totals across every deployment the console knows: API spend, the subscription estimate, units, and units that did not complete, over the last 24 hours or 7 days, with one line per deployment. The card stays open while the pointer moves onto it and closes 300 ms after the pointer leaves both. Clicking the button opens the fleet stats page at `#/stats`. The page has tiles for the same four figures, a chart of units per day, tables by deployment and by model, and the five most expensive units. Each of those units opens the History tab's drawer. Choosing an install on the rail leaves the page. The totals come from each deployment's report summary. A deployment whose report has no summary is listed as too old and left out of the totals rather than counted as zero. A folder that is also paired counts once. The units per day, the model table and the most expensive units come from each deployment's history, read when the page opens, up to 1,000 units per deployment. API spend and the subscription estimate are shown side by side and never added together.
- 17a5f0f: The console's overview tab opens with a card for the last 7 days: units, units a day, cost, and how many did not complete. The card reads the report's history summary. Under it, "Needs a look" lists up to six units from the week that did not complete. Each one opens the unit drawer, and a link opens the History tab. On the pipelines tab each row shows its last 7 days and opens into a 24-hour and 7-day breakdown, with the first pipeline open. A pipeline whose units reported no cost reads "tokens only".
- 2aa905a: The console has a History tab on every deployment page, local and remote. It lists unit records newest first, with filters for pipeline, work kind, outcome and model. Each filter sends a new history query rather than narrowing the page already loaded, and **Show more** loads the next page. Clicking a row opens a drawer with the unit's outcome, age and cost, its provider, model, effort, duration and tokens, a link to its issue or PR on GitHub, and its agent runs, with `partial` on a run whose usage is incomplete. API spend shows in dollars. A subscription estimate shows in dollars with a muted "est.". A unit with no reported cost shows a muted dash. Each has a tooltip saying which it is. A deployment too old to serve history says so instead of showing an empty table. On a local install the companion runs `phoebe history --json` in the container, through a new `installs.history` call on the desktop bridge. A remote is read through `GET /api/history`.
- e6bf2a8: The console's History tab has a **Run observer** button when a tenant on the deployment declares the observer kind, one per tenant when several do. It opens a small confirm with the lookback filled in as `14d`, and confirming starts a run: on a local install the companion runs `phoebe observe` in the container, through a new `installs.observe` call on the desktop bridge, and on a remote the console calls `POST /api/observe`. The deployment's reason for a refusal shows under the button. While a run is in flight the button is disabled, and its tooltip gives the start time. When the run settles the tab reads its page again, and the drawer links each `#N` in a unit's summary to that issue or PR. A deployment from before manual observer runs says it is too old to run the observer.
- 7d2ae3b: Unit records now hold the usage Cursor and Codex runs report, in the same fields as Claude. A Cursor run records its input, output, cache and reasoning tokens, its model calls as turns, and its duration. It takes them from the total on the `result` line, or from the per-call `usage` lines when the total is missing. A Codex run records the tokens from `turn.completed`, with cached tokens taken out of `inputTokens` so that the field means uncached input for every provider. Neither CLI reports a cost, so `costUsd` and `costBasis` stay `null`. When a run's budget kills it, a Cursor run keeps the per-call usage written before the kill, marked `usageComplete: false`. A killed Codex run has no usage left to keep, so its usage is `null`. Tool calls are counted for both providers, capped at 32 names like Claude's.
- 2906c6d: You can now export unit history as CSV or JSON Lines. `phoebe history --export csv|jsonl` walks every page and writes each unit the filters match to stdout. The History tab in the console has an **Export** button with the same two formats. It fetches every page under the active filters, including the ones not loaded yet, shows progress, then says how many units it saved. The CSV has one row per unit, with tokens summed across its agent runs. API cost and estimated cost sit in separate columns and are never added together. JSON Lines is one full `HistoryRecord` per line. `phoebe-agent/contracts` now exports the mapping as `historyExportHead`, `historyExportLines`, `HISTORY_CSV_COLUMNS` and `HISTORY_EXPORT_FORMATS`, with `HISTORY_MAX_LIMIT`, so the CLI and the console write the same files. `--json` still prints one page.
- 79e9072: The deployment report now carries a unit history summary for every pipeline and for the fleet: units by outcome, API spend and the subscription estimate as separate totals, token sums, units without cost and units with partial usage, over the last 24 hours and the last 7 days, stamped `asOf`. The bootstrapper recomputes it at boot, when a pipeline settles a unit, and hourly. `phoebe status` prints one history line for the deployment, and `--verbose` adds one under each pipeline. `phoebe status --check` is unchanged, and neither `DEPLOYMENT_SCHEMA` nor `REMOTE_PROTOCOL` moves.
- 569f6bc: `phoebe observe [--tenant <owner/repo>] [--lookback <period>]` and `POST /api/observe` (scope `operate`) start an observer run now. The verb drops an ask that the bootstrapper answers within a second or two. The bootstrapper passes the ask to the observer's pipeline over IPC, which ends that pipeline's idle wait, so the run starts on its next pass whether or not `every` is set or due. `--lookback` applies to that run only. `--tenant` is needed only when more than one tenant declares the observer. The bootstrapper refuses with a reason, and queues nothing, when the fleet is stopped, when the tenant does not declare the observer, or when a run is already in flight for that tenant. That refusal gives the time the run started. `phoebe pipelines` now lists each pipeline's scheduled `kinds`, which is how the bootstrapper finds the observer's pipeline. `REMOTE_PROTOCOL` stays at 1, and a deployment from before the route answers 404.
- b0e9dac: The observer's grouping run has a new prompt. It names each finding's cause in one sentence and cites the units or review comments that show it. It treats bot review threads and a lone slow merge as weak evidence, makes one finding per cause, and reuses an earlier proposal's key only when that proposal's fix would also fix the new units. A problem whose fix merged after the units that showed it is left out. The prompt no longer allows a finding on one unit.
  
  Code now drops any finding whose units ran on fewer than two distinct issues or PRs, and logs each one it drops. A unit on a PR counts as the issue that PR was opened for. `proposals.json` gives each earlier proposal its `title` and `problem`, the first paragraph of what it said keeps going wrong. A comment that adds units to an open proposal opens with the finding's cause.
  
  `findings.json` takes an optional `omitted` list of `{ cause, fixedBy, units }` for the problems the run left out as already fixed. Nothing is filed from it. The run's summary, the `detail` of its unit record, ends with each entry's cause and the ref that fixed it. An `omitted` that is not a list fails the run, and a malformed entry is dropped. `MentioningIssue` and `MentioningPr` now carry `title`.
  
  The observer has no model default of its own. `pipelines.<name>.kinds.observer.{provider, model, effort}` sets the provider, model and effort of its grouping and edit runs, and the tenant's default applies when the block names none. The observer docs now say so.
- ab96706: New catalog kind `observer` (`path: "phoebe-agent/kinds/observer"`), declared in a pipeline of its own. With `every` set, it runs once per `every` after its last completed run. It reads that run from its own unit history on disk, so a restart does not cause an extra run. Each run reads the unit history of every other pipeline in the tenant over `lookback` (14 days by default) and flags units that failed, timed out, were abandoned or were quarantined. One read-only agent run groups the flagged units into findings. Each finding has a category (`ticket`, `convention`, `factory` or `engine`) and a target. The kind files each finding as an issue labelled `phoebe:observer`, never the ready label, with the marker `<!-- phoebe-observer finding=<category>:<target> -->`. When an issue with the same key is open, the kind comments on it with the units the issue does not list yet. A key whose last issue was closed as not planned, or closed any other way short of completed, in the last 90 days is skipped. A key whose last issue was completed is filed again as a regression. A run files at most `maxProposals` new issues (3 by default). `mode` takes only `"issues"` for now, and `"pr"` fails registration. A kind's `run` may now resolve with `{ summary }`, and the engine stores that line as the `detail` of the unit's record. The observer's summary looks like `2 proposals filed (#41, #42), 1 folded into #38, 1 skipped; coverage work 14d, intake 9d`.
- b28ae25: The `observer` kind gains PR mode, and `mode: "pr"` is now the default. A `convention` or `factory` finding gets one agent run that edits a fresh worktree of the default branch. Code then checks every path the edit changed. An observer PR may change `AGENTS.md`, `prompts/**`, `phoebe.config.ts`, and files inside skill directories under `.agents/skills/` that `skills-lock.json` does not list. When every path passes, the kind commits the edit, pushes it to `<branchPrefix>observer/…`, and opens a PR labelled `phoebe:observer` with the finding marker. Any other path, a vendored skill included, turns the proposal into an issue that names the paths, and nothing is pushed. A fix to a prompt or config that the repository does not track at that path becomes an issue carrying the suggested diff. When those files are missing from the repository, the kind first copies the live ones from the runtime root into the worktree, so the diff applies where they live. `ticket` and `engine` findings stay issues. Dedupe now reads PR proposals too: a merged PR counts as completed, and one closed unmerged counts as turned down. `mode: "issues"` keeps the old behaviour. The GitHub client gains `createPullRequest`, which returns the new PR's number, and `listPrsMentioning` hits now carry `closedAt`.
- 8f91a33: The `observer` kind now flags units by what became of their pull requests, as well as by their records. Once a PR has merged or closed, each unit that worked it can earn these flags: `changes-requested`, `review-threads`, `outside-commits`, `closed-unmerged`, `reverted`, `actions-failed` and `slow-merge`. `outside-commits` means another git identity pushed a content commit after Phoebe's first. `slow-merge` means the PR took more than seven days to merge. A record with no PR number is matched to its PR by branch. Reverts are found from the revert PR or from the revert commit on the default branch. Units on an observer proposal are never flagged. For 20 PRs the reads come to about four GraphQL queries plus one Actions REST call per settled PR. `statusCheckRollup` is not read.
- a76aad9: Phoebe can now forward unit records to your own OpenTelemetry collector as OTLP traces. To turn it on, set `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` in the deployment's `.env`, and put the collector's credential in `OTEL_EXPORTER_OTLP_HEADERS`. `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` are honoured. The scaffolded `container/compose.yml` passes all of them through. An existing deployment needs those lines added to its own compose file. There is no config field, and no agent ever gets an `OTEL_*` variable.
  
  The bootstrapper sends one trace per new unit record, observer units included, over OTLP/HTTP JSON. It never sends bench trials or older records. Each trace has a `unit <kind>` root span and one `invoke_agent <kind>` span per agent run, with `gen_ai.*` and `phoebe.*` attributes. A unit's `detail` and `branch` are never sent. The `gen_ai.*` names follow semantic-conventions-genai v0.1.0, and the scope's schema URL is pinned to `https://opentelemetry.io/schemas/semconv-genai-dev/0.1.0-dev`.
  
  A send that gets 429, 502, 503 or 504, or loses its connection, is retried once. Anything else is dropped, and nothing is queued on disk. The deployment report's `bootstrapper.telemetry` counts traces sent and dropped, with the last error and the time of the last send. The console shows a warning when sends keep failing. `phoebe doctor` has a new `telemetry` check that says whether forwarding is on and where it sends, and warns when `*_PROTOCOL` asks for `grpc` or `http/protobuf`, which Phoebe does not speak.
  
  The engine's unit record IPC message now carries the record. A bootstrapper with an older engine forwards nothing.
- 7273d23: Spend limits now show wherever you look. A warning limit reached puts a warning badge on the console rail and a `spend warning:` line under the pipeline in `phoebe status`, and sends one `spend-warning` alert. Work goes on. A ceiling holding puts an error badge on the rail and a `spend ceiling:` line that reads "held until about <time>", and sends a `spend-ceiling` alert. `phoebe status --check` exits 1 for as long as the hold lasts. The overview's 7-day card and the fleet stats page list each configured limit next to the figure it is weighed against, along with when any hold should lift. There is no resume button. A config edit lifts a ceiling early. The deployment report carries every limit on each cell, in `cell.spend.limits`.
- a4915f6: Spend limits. A `spend` block on the tenant or on `pipelines.<name>` sets a `warn` and a `ceiling`, each with optional `usd24h`, `usd7d`, `tokens24h` and `tokens7d`. `usd` counts API spend only, so a subscription estimate never trips it; `tokens` counts input plus output tokens. When a ceiling is reached, the bootstrapper holds admission on the pipelines it covers until the rolling window falls back under it or the ceiling is raised. Units already running finish, and a held observer refuses manual runs. The deployment report carries each cell's hold and the warning limits it has reached.
- 75155c5: Add `phoebe history` and `GET /api/history` for reading unit records. Both run the same query and return the same `HistoryPage`: `records` newest first, a `summary` of everything the filters matched, `nextBefore` for the next page, and `retained`, the oldest record each pipeline still holds. The filters are cell (`--tenant` and `--pipeline` on the CLI), kind, outcome, provider, model and since. A page holds 50 records by default and at most 200; a larger limit is cut to 200. The CLI prints a table whose cost column marks subscription estimates with "est." and shows "—" when no cost was reported. `--json` prints the page. The route needs a session with `read` scope. A history line with a record version the reader does not know is skipped.
- 1819320: Each pipeline now keeps a unit history in `state/<pipeline>/units.jsonl`. A unit that completes, fails or times out appends one record. The record names the provider, model and effort the unit ran on, its timing, its engine commit, and each agent run's prompt hash. For Claude it also holds the tokens, cost, turns, stop reason, models and tool calls the CLI reported. The cost is marked `subscription-estimate` under a subscription credential and `api` under an API key. A run its budget killed keeps the usage that survived, marked `usageComplete: false`. Past 1 MiB the file is renamed over `units.1.jsonl` and a new one started. A failed write is logged and never fails the unit.
- 2043db6: A unit that ends with its issue still claimed and no pull request no longer reads as `completed` in the unit history. The engine now settles an issue-keyed unit's claim as soon as the unit ends, instead of waiting for the stranded-unit sweep on the next pass. It re-arms the issue, posts the timeout marker, and quarantines on the K-th run, the same as the sweep does. The unit's record carries the result: a run that returned normally is recorded with the new outcome `unproductive`, and whichever record's run reached K has `quarantined: true`, whether that run was unproductive, failed or timed out. The sweep still covers claims that a crash or restart left behind.
  
  The observer flags `unproductive` units. `phoebe history` accepts `--outcome unproductive` and shows the count in its footer. `phoebe status` counts these units among the ones that did not complete, and so does the console, which also gives them their own chip and a "Quarantined" row in a pipeline's breakdown. Records keep `v: 1`. A reader older than this release counts an `unproductive` record under no outcome rather than skipping it. A quarantine comment from the stranded-unit sweep now names the ticket's own kind, so a research ticket reads `research` rather than `issues`.

### Patch Changes

- fa3e6dd: `phoebe bench run` now rejects a suite file that lists two fixtures for one issue.
- b4169bc: The container template `phoebe init` scaffolds now pins Claude Code to `2.1.332`, up from `2.1.287`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG CLAUDE_CODE_VERSION` to `2.1.332` and rebuild the image.
- 7e51c39: Update cursor-agent to 2026.11.22-e9042b2. `phoebe init` now scaffolds a container Dockerfile pinned to that release, with new SHA-256 digests for the linux/x64 and linux/arm64 tarballs.
- bcbff72: The hub clone's fetch now runs `git fetch --prune origin`, so it drops the remote-tracking ref of every branch origin deleted. Before, a merged PR's branch kept its old ref in the clone. A skill update or observer proposal that reused the branch name built its push lease from that SHA, and git rejected every push as `stale info`. The lease now names the SHA origin holds, or is empty when the branch is gone, and the push creates the branch again. Pruning removes only refs under `refs/remotes/origin/`. Local branches and worktrees stay. Reading the head of a branch that is not on origin now throws `BranchNotOnOriginError`. A PR workflow whose branch is gone from origin, before or after its agent runs, logs that the PR was merged or closed and stops without pushing.
- 77d6f74: The observer no longer fails with `ENOBUFS` on a PR branch with more than about 58 GitHub Actions runs. The branch's runs are now trimmed to the four fields the observer reads (name, head SHA, conclusion, created time) before they leave `gh`, so a full page of 100 runs is about 13 KB instead of about 1.8 MB. Every captured `gh` read can also return up to 256 MiB now, up from Node's 1 MiB default, so full pages of search hits, comments and GraphQL results with long bodies fit as well.
- 9dbbea7: Crash reports no longer carry credentials. A failed engine `git` command quotes its URL, and that URL embeds `GH_TOKEN` as `x-access-token:<token>@github.com`. The crash reporter used to send that text to Sentry unchanged, and the `sentry` kind then filed it as a public GitHub issue. Now every string in a report has secret shapes removed (token prefixes, credentials in URLs, bearer headers, `KEY=value`), along with any secret value in the reporting process's env. The `sentry` kind strips the same shapes from the issue title, body and duplicate comment before filing, which covers reports from engines older than this fix. The boot log's error lines get the same treatment, and the log redactor now removes a URL's whole `user:password@` rather than only a learned value inside it.
- f84cfb2: The container template `phoebe init` scaffolds now pins Renovate to `44.263.5`, up from `44.210.0`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG RENOVATE_VERSION` in the `renovate-build` stage to `44.263.5`.

## 0.18.0

### Minor Changes

- a385c39: `minSeverity` on `dependency-security` and `dependency-updates` now takes `{ prod, dev }` as well as one severity, and the default for development dependencies moves from `high` to `critical`. A high on a dev dependency is no longer filed as a security issue; on a direct dependency its fix goes out with the daily pass and skips the maturity wait. A dev high on a transitive package, or on a direct dependency with no fix released, is filed by neither kind. Set `minSeverity: "high"` to keep the old behaviour.
- 1c353e9: `dependency-security` no longer files a tracking issue for a transitive package whose advisories have no fix released, unless one of them is critical. Nobody could act on those. A direct dependency, a critical, and a package whose route is not known are tracked as before, and a transitive package is filed once its fix ships. Tracking issues already open for transitive highs are left as they are, so close them by hand.
- 3ff0dbd: The engine now refuses to boot a pipeline whose provider has no key, and `phoebe doctor` reports the same per tenant in a new `provider-key` check. The key is the env var `providerEnv` names for that provider. Before, an unset key reached the agent as nothing, and every unit died on `Not logged in` while boot and doctor both looked healthy. Both checks work out each scheduled kind's provider the way the engine does, so a kind block's `provider` and a `PHOEBE_AGENT` override count. A Claude login at `~/.claude/.credentials.json` stands in for the key. Neither check tests whether a key works, and doctor never prints one.
- 4161580: `dependency-security` now closes an open routed issue it no longer plans. Before, such an issue kept the routing label and its slot in `prConcurrentLimit`, and the `dependencies` kind could still claim it with nothing to do. The scan rewrites the body to list no rows, comments with the reason for each package, and closes it. The emptied body vetoes nothing, so a row that needs a fix again is filed as a new issue.
  
  This happens when the fix landed outside the issue's own PR, when every advisory is under `minSeverity` after you raised it, and when only a transitive package with no fix released is left. Those three wait for a second scan in a row to agree, and only count on a scan where every source finished and answered in full. An issue with a run or a PR in flight is left alone, and so is one without the routing label.
  
  If you raise `minSeverity`, or took the `dev: "critical"` default, expect open issues that fall under it to close on the second scan in a row whose sources all answer in full. A scan with a failed source, a failed audit, or a package manager or audit tool that is not installed does not count, and the log says how many issues are waiting on it.
  
  Switching to `transitive: "individual"` with a bundle issue open no longer strands it. The next scan closes the bundle and files its rows per package, unless a run or a PR is in flight on it, in which case it waits for that to end.
- ca412cb: `dependency-security` now takes `prConcurrentLimit`, default `5`, and stops filing routed issues once that many of its own bundles are open. It used to file every one at once, which on a repository with a backlog meant twenty pull requests against one lockfile. A bundle with a critical advisory is still filed whatever the count, tracking issues hold no slot, and the bundles `dependency-updates` has open are not counted. Set `prConcurrentLimit: 0` to file everything as before.
- 35810d1: A `dependency-security` ticket that needs a manifest fix now ends in a verdict. Before it bumps a parent or adds an override, the `dependencies` kind checks whether the repository is exposed to the advisory. "Not affected" has to name the vulnerable function or input, the dependency that reaches the package, and why that path never sees attacker-controlled input or never runs outside a build. Phoebe then closes the issue as not planned when no advisory on it is critical, and leaves a critical parked for a maintainer. A dismissal has no expiry: it lifts on a new advisory or a reopen, and nothing re-checks it if your code changes. If you override `prompts/dependencies-prompt.md`, copy "The verdict" section into your copy to get this.
- d5ae755: New catalog kind `skill-updates` (`path: "phoebe-agent/kinds/skill-updates"`). It opens a PR when a skill source in `skills-lock.json` has a newer ref, one PR per source on a stable branch. A tag-pinned source moves to the newest tag on its major first and takes each later major in its own PR. A SHA-pinned source moves to the newest commit that is at least `minAge` old (3 days by default). The engine does the sync itself with git and the lock's hash recipe, and never runs the `skills` CLI or calls skills.sh. An agent pass then fixes repo-local references the bump broke and writes the summary. Anything it changes under a vendored path is put back before the push. A diff with lines that read like prompt injection opens as a draft with a "Review before merging" section. Skills added or removed upstream are listed in the PR and left for a person to vendor or delete. Closing the PR unmerged vetoes that ref, and a newer one is still proposed. The kind never merges. Options are `every`, `minAge`, `ignore`, `lockPath` and `labels`, and docs/work-kinds.md has the details.
- e11032b: `dependency-security` now files a manager's transitive fixes as one issue, "Security fixes for transitive packages", in place of one issue per package. The `dependencies` kind makes lockfile fixes only on it. A row the lockfile cannot bring to its fixed version is dropped with a new `(needs override)` tag and filed again as its own issue, where a parent bump or an override is allowed. Direct dependencies and criticals keep one issue per package. Set `transitive: "individual"` to keep the old shape. If you override `prompts/dependencies-prompt.md`, copy the new lockfile-only paragraph and the `(needs override)` tag into your copy, or the bundle's rows will be fixed with overrides.

### Patch Changes

- 9b2f4c1: The issues prompt now covers a ticket whose work is already on the default branch, as when someone fixed it by hand and the PR never said `Fixes #N`. The agent comments with the commit or PR that did it and what it checked, and ends the comment with the `<!-- phoebe-blocked -->` line, so the ticket is parked under `phoebe:blocked` after one run for a person to close. Before, such a run left no comment, read as a crash, and repeated until quarantine. If you keep your own copy of `prompts/issues-prompt.md`, copy the new rule across from the shipped prompt.
- b6e0a56: Update the vendored `@babel/parser` bundle to v8.1.3
- 88e95d4: `dependency-security`: a row a closed issue vetoes, or an open issue already proposes, no longer takes room in a transitive bundle whose body is full. The rows after it move up. Before, a full bundle whose leading rows were all vetoed filed nothing on every scan, and the rows left out never came in. It takes a body over 60,000 characters to matter, which is several hundred rows.
- e11032b: A dropped bump is now read correctly when its reason quotes a scoped package, as in ``- `tar@7.5.4`: `@scope/parent` pins it``. Before, the entry was misread, so the bump was neither filed on its own nor counted as a failure.
- 7731fce: `dependency-updates` and `dependency-security`: a scan that refreshes a ticket parked under `phoebe:blocked` now lifts the label before it saves the new body. Before, the body was saved first. If the label then failed to come off, the next scan saw nothing to refresh and the ticket stayed parked until a person removed the label. A refresh whose label will not lift now waits for the next scan, which tries both again.
- dc6fa52: `skill-updates`: a lock entry whose `ref` is a commit SHA no longer fails its scan. The kind read that SHA as a branch name and tried to clone a branch that does not exist. It now treats the SHA as the pin, follows the default branch, and moves the `ref` along with `commit` when it syncs.
- 599265c: Update tailwind-merge to 3.7.1

## 0.17.0

### Minor Changes

- 700d8dd: `claude` is now the default provider. It used to be `cursor`, so a config that never set `defaultProvider` has been running Cursor, and its image installs Cursor's CLI and nothing else. `phoebe upgrade` writes `defaultProvider: "cursor"` into such a config, and its migration report says it did, so the deployment keeps the agent it has. If you move `engine.ref` by hand instead, run `phoebe migrate` from the new engine, or add `defaultProvider: "cursor"` yourself. A config that already names a provider is left alone.
  
  `phoebe init` now asks which agent CLIs the image installs: any of `claude`, `cursor` and `codex`, with `claude` picked by default. `--providers claude,cursor` answers it without a terminal, and with neither `init` installs `claude`. The scaffolded Dockerfile gets a pinned install block for each provider you pick and none for the others. Cursor's block keeps its per-architecture sha256 digests, and Codex's makes its native binary execute-only, as Cursor's `node` already is. The scaffolded config names `claude` when you pick it, else the first provider you list. `init --tenant` writes `defaultProvider` too, naming a provider the workspace root's Dockerfile installs, or `claude` when there is none to read. The companion adds a provider by copying the same block out of the shipped template, and lists Claude first. docs/configuration.md → "Adding a provider after init" covers adding one by hand.
- b1ee84a: Add the `dependencies` catalog kind, the implementer for dependency tickets. Declare it with `path: "phoebe-agent/kinds/dependencies-work"`. It works issues labelled `phoebe:dependencies` (the `label` option changes that) with its own prompt, `prompts/dependencies-prompt.md`. The agent applies the bumps the issue lists, fixes what they break, drops any package that still fails under a `## Dropped` heading, and opens the PR. The kind never adds the ready label, so it can run in its own pipeline beside `issues`. When the engine opens the PR, the body now ends with the issue's dependency marker.
- 088a2fe: Add the `dependency-security` catalog kind, the hourly detector for severe dependency advisories. Declare it with `path: "phoebe-agent/kinds/dependency-security"`. It runs the native and agent sources by default, and its native pass skips deps.dev. It reads the rows, one OSV batch and the package managers' audits. Every advisory at or above `minSeverity` (default `high`) is filed, one issue per package. With a fix released, the issue targets that fix exactly and carries `dependencies`, `security` and the `phoebe:dependencies` routing label. With no fix yet, it is a tracking issue with `dependencies` and `security` only. The pass that finds a fix rewrites the tracking issue and adds the routing label. Each row says whether the package is direct or transitive, and a transitive one is fixed with a parent bump or a package-manager override. Candidates gain an optional `via` field naming the direct dependencies a package is reached through. The pnpm, npm and yarn classic rows fill it from their audits' paths. The `dependencies` prompt now explains how to handle a transitive row.
- bc919cc: Add the `dependency-updates` catalog kind, the daily detector that files dependency tickets for the `dependencies` kind to work. Declare it with `path: "phoebe-agent/kinds/dependency-updates"`. Once per `every` window (a day by default) it runs the native, agent and Renovate sources at once, each under its own deadline, and builds from whatever finished. It drops ignored packages and releases still inside their maturity wait, groups the rest, and files one issue per bundle with the `dependencies` and `phoebe:dependencies` labels. A marker in each issue keeps the next scan from filing the same bundle twice, a closed issue vetoes its bundle until a version or an advisory moves, and new issues stop once five bundles are open. The GitHub client gains `listPrsMentioning` and `updateIssueBody`, search hits from `listIssuesMentioning` now carry their labels, and `ctx.agent.run` takes an optional `signal` that stops the agent before the run deadline does.
- e88fdb3: The container template `phoebe init` scaffolds now installs Renovate, pinned to `44.210.0` by `ARG RENOVATE_VERSION`. The dependency kinds will run it as one of their sources. Renovate is built in a `node:26-bookworm` stage so its `re2` engine compiles against bookworm's glibc, and it adds about 460 MB to the image. An existing `container/Dockerfile` is left alone. To pick the install up, copy the new `renovate-build` stage and the `COPY` and `ln` lines after the bootstrapper install from a fresh `phoebe init`. On a repo the size of `JesusFilm/core` a run uses about 3 GiB of memory, so a container limit under 4 GiB will kill it.
  
  The engine side is the Renovate source in `kinds/dependencies/sources/renovate.ts`. It runs Renovate over the read-only checkout on the local platform at `--dry-run=lookup`, with nothing from the engine's environment except `PATH` and `HOME`, under a 20-minute timeout, and reads the report file into candidates. A non-zero exit, a timeout, a missing or unreadable report, or an error in the report comes back as a failed source and a log line. Nothing is thrown.
- b534980: A work kind's definition can now declare `unitKey: "issue" | "pr" | "none"`, and the tracker sweeps read it in place of the five built-in names. A custom or catalog kind that declares `"issue"`, with its queue label in `unitLabel`, gets the stranded-unit, quarantine, stale-stack and feature-close sweeps that `issues` and `research` get. One that declares `"pr"` gets the PR half of the quarantine sweep. Leaving the field out means `"none"`, which is what every custom kind got before, so no existing custom kind changes behaviour until it opts in.
  
  The stranded-unit sweep now decides which kind owns a claimed ticket by the queue label the ticket wears, so an issue kind can run in a pipeline of its own without either pipeline re-arming the other's tickets. One built-in behaviour changes with it. A claimed ticket that wears no queue label, because someone removed `readyLabel` while it was claimed, is now left claimed rather than re-armed with `readyLabel` put back, and a re-arm no longer adds any label.
- 7ae2023: Setup asks for **Workflows: Read and write** as a sixth GitHub grant. The companion's "Create a token on GitHub" link ticks it, the App manifest requests it, and the token check and `scripts/verify-tenant-token.mjs` report it beside the other five. Without it GitHub refuses any push that changes a file under `.github/workflows/`, which Phoebe hits when it catches a PR branch up with a base that carries a workflow change. A token or App installation created before this needs the grant added by hand: onboarding §2 and `github-app-mode.md` §3 say where.

### Patch Changes

- ad4977b: The agent child now inherits `COREPACK_HOME` when the container sets it. Without it, the agent's `pnpm` or `yarn` ignored the corepack cache the engine's install used and fell back to `~/.cache/node/corepack`, a second cache the agent's own user could write. If your image prepares a root-owned corepack cache, the agent now runs from that cache too. If you don't set `COREPACK_HOME`, nothing changes.
- dea3d74: Scanning the same commit twice now plans the same dependency bundles. Before, the agent source could call a Dockerfile pin `prod` in one scan and `dev` in the next, or a patch a `minor`. Each answer put the bump under a different bundle key, so one bump could end up in two open issues and get the wrong maturity wait. Three changes fix that:
  
  - The engine now works out the size of each move from the two versions and ignores what the agent wrote. A move between two image digests or two commit SHAs is a `digest` update.
  - A pin in a Dockerfile, a compose file, a CI workflow or a script is always `prod`. For a manifest that does split dev from prod, the agent reports the section the package is declared in. The detection prompt no longer asks for `updateType`, so if you override `dependency-detect-prompt.md`, drop that key from your copy. A copy that still writes it keeps working; the value is ignored.
  - Before filing, a row that an open issue under another bundle key already lists, at the same workspace and target, is held back. A bundle left with no rows files nothing, and the log names the issue that has the row, for example `dockerfile:relation:renovate: held back renovate@44.239.1 (already proposed in #850).` A row carrying an advisory the open issue does not list still files. `dependency-security` follows the same rule.
- dce4bcb: Update the vendored `@babel/parser` bundle to v8.1.0
- 6902dde: Update the vendored `@babel/parser` bundle to v8.1.2
- 1bd6904: An `issues` or `research` run that stops because a person has to act no longer gets re-run until quarantine. Before, the stranded-unit sweep saw a claim with no PR, dropped the claim, and the ticket went back in the queue. It took two more full agent runs and a quarantine comment blaming an "unproductive" unit before anyone looked at the question the first run had asked.
  
  The shipped prompts now have the agent end that comment with a `<!-- phoebe-blocked -->` line. When the sweep finds the line in one of Phoebe's own comments, it swaps `processingLabel` for a new `phoebe:blocked` label, creating the label if the repo doesn't have it yet. It posts a comment saying how to hand the ticket back and counts no unproductive run. Selection skips the label, and the idle line counts these tickets as `waiting on a human`. Remove the label to put the ticket back in the queue. Runs the agent expects a retry to fix, like a flaky test or a service that is down, leave the line out and are handled as before.
  
  If you vendor the `issues` or `research` prompt, copy in the new "blocked for any other reason" rule. Without it your agent never writes the line, and those runs behave the way they did before. A custom issue kind that wants the same handling has to skip `phoebe:blocked` in its own `select`.
- 1cd2167: The dependency detectors no longer file the `phoebe-agent` pin in a Dockerfile (`ARG PHOEBE_AGENT_VERSION`). That pin has to move with the engine ref, and `phoebe upgrade --both` moves the two together, while a dependency PR moved it alone. `dependency-updates` and `dependency-security` each take a new option, `bootstrapperPin`. It defaults to `"skip"`; set it to `"propose"` to have the pin filed like any other dependency.
- 9367d83: The companion's bearer vault now uses Electron's async `safeStorage` calls, so launching no longer prints the two `safeStorage` deprecation warnings. Left alone, a future Electron that drops the sync calls would crash the first time the vault read a saved bearer. The remote arm waits for the keyring to answer before it serves anything, and when the keyring says `remote-bearers.bin` was encrypted under an older key, the vault writes it back under the current one.
- 7b9d06a: The companion window drops the native titlebar and, on Windows and Linux, Electron's stock File / Edit / View / Window / Help menu bar. The console's own top row is the titlebar now: drag the rail's brand or the route line to move the window, and the system's own window buttons sit over it, traffic lights on the left on macOS and minimise, maximise and close on the right elsewhere, in the console's light or dark colours. macOS keeps a small menu in the system bar, so Cmd+C, Cmd+V and Cmd+Q work as before. On Windows and Linux the keys the stock menu carried still work without it: zoom, F11 for full screen, Ctrl+Q on Linux, and reload and devtools in a checkout. A packaged app no longer reloads or opens devtools from the keyboard.
- 3d7c41b: Update cursor-agent to 2026.11.13-eacade1. `phoebe init` now scaffolds a container Dockerfile pinned to that release, with new SHA-256 digests for the linux/x64 and linux/arm64 tarballs.
- e33635f: A dependency ticket whose bumps all drop is now parked under `phoebe:blocked` instead of being re-run until quarantine. With every bump dropped the implementer opens no PR, so the stranded sweep used to re-arm the ticket and burn `maxUnproductiveRuns` runs, and the detector never saw the failure. The `dependencies` prompt now has the agent put the `## Dropped` section in its issue comment and end it with the `<!-- phoebe-blocked -->` line. `dependency-updates` reads that comment as well as PR bodies, so a retry that fails counts as the second failure and stops being filed. The agent tags a bump the package manager refused only for its release age as `(too new)`. That bump counts no failure, and a later scan that still plans a ticket parked only for that reason lifts the label itself, at most once per scan.
- 7dcad31: `phoebe init` now scaffolds the dependency kinds as a commented `pipelines` block in `phoebe.config.ts`, with a note in each `.env.example` that they need no credential. The scaffolded `compose.yml` says the Renovate source needs a container memory limit of at least 4 GiB on a large repo. `docs/configuration.md` lists every option of `dependency-updates`, `dependency-security` and `dependencies` with its default.
- eb38ede: `dependency-updates` no longer files a bump for an override entry. That covers `overrides` in `package.json` or `pnpm-workspace.yaml`, `pnpm.overrides`, and yarn `resolutions`. An override holds a transitive package where its dependents need it, often at a security fix. Proposing that package's newest release would carry those dependents past the range they declare, as when a js-yaml 4.3.2 fix override became a 5.x upgrade under packages declaring `^4.1.0`. The scan log now says how many override entries it skipped. `dependency-security` still moves an override, to the fix an advisory names. The Renovate source marks these entries with a new optional `override` field on the candidate.
- 07813aa: A dependency issue closed without a merged PR now vetoes each row it listed, not the bundle's fingerprint. Before, a person who closed "Update 2 npm dependencies (dev:all)" got the same two bumps back as soon as a third package joined the bundle, because the new package changed the fingerprint. Now a row stays out of every bundle until that package's target moves or it picks up an advisory the closed issue did not list, and the rest of the bundle files without it. A bundle with every row vetoed files nothing. The scan log names each row it held back and the issue that vetoed it, for example `npm:dev:all: held back electron@45.3.2 (vetoed by #855).` `dependency-security` follows the same rule.
- a1724ce: `phoebe doctor` now checks `declared-env` for a workspace tenant whose root `phoebe.config.ts` is a pointer (`{ configDir: ".phoebe" }`). It reads the governing config the pointer names, the same file boot runs the tenant on. Before this the check always came back `unknown` for those tenants. When the check still can't be evaluated, the `unknown` line now carries the first line of the error that stopped it.
- 6be53a1: Update electron-updater to 6.8.12
- 1abb990: The companion app now ships js-yaml 4.3.2, which fixes two high-severity advisories (GHSA-2883-xcg3-v3hh, GHSA-5p4m-2wfm-xmqj) in the copy electron-updater bundles.
- da0e86d: Update dependency lucide-react to v1.66.0
- 339d1d0: Update dependency lucide-react to v1.67.0
- 76acaf6: Update dependency lucide-react to v1.68.0
- b1f68d7: Update dependency lucide-react to v1.69.0
- c37888d: Update dependency lucide-react to v1.70.0
- 543e552: Update dependency lucide-react to v1.71.0
- eb0a233: Update dependency lucide-react to v1.72.0
- 1d39ce0: The engine copy that the bootstrapper materializes now includes `kinds/`. Without it, anything running from that copy could not load a catalog kind such as `phoebe-agent/kinds/sentry`, so doctor reported `declared-env` as `unknown` for every tenant that scheduled one. A copy already on disk for the same version that lacks a part the package ships is copied again on the next start, so it picks up `kinds/` without waiting for another release.
- 9d3efb0: A `Blocked by` line that names a merged pull request now counts as done. GitHub numbers issues and pull requests from one sequence, so a PR's number is an easy thing to write on that line. The engine only accepted an issue closed as completed, and GitHub reports a merged PR as `MERGED`, so the ticket waited forever. A PR that is still open, or was closed without merging, still blocks.
- 5b75e22: Update phoebe-agent to 0.16.0
- 01054ac: Quarantine now works in a repo that has no `phoebe:quarantined` label. Before, adding the label failed with "not found", so a unit that kept producing nothing went back into the queue on every pass and never stopped using agent time. Phoebe now creates the label the first time it needs it, the same way it already did for `processingLabel` and `mergedLabel`. `phoebe doctor`'s labels check also lists `phoebe:quarantined`, so a repo missing it shows up there.
- 0795ca3: chore(deps): update dependency simple-icons to v16.37.0
- 44e032d: Fix twelve problems in the shipped `checks`, `conflicts`, `research`, `reviews` and `issues` prompts, all found when CodeRabbit reviewed tenants' vendored copies.
  
  - `checks` now gets the PR's base as `{{BASE_BRANCH}}` and runs its baseline check there, not on the default branch. A test that is red on `main` but green on a feature branch is now the PR's to fix. Both `checks` and `conflicts` run the targets that actually failed on the baseline. Re-running an `nx affected`-style gate on a clean checkout selects nothing and passes, which tells you nothing.
  - The `checks` flaky path passes the run ID to `gh run rerun`. Without one, `gh` refuses to run without a TTY.
  - When the host stops on a conflicted blocker merge, `conflicts` now commits it and runs the rest of the merge order before verifying. Before, it could push with the base merge never run.
  - `research` commits a doc only after the gate passes, writes the map pointer before closing the ticket, re-checks the map body before overwriting it, and treats a missing map as a blocker. It no longer closes a ticket no map indexes.
  - `reviews` fetches threads with `gh api graphql --paginate`, so a failed page fails the fetch instead of passing for the last one. It no longer needs `jq`, which the container image does not ship. It also judges unresolved outdated threads against the current code instead of skipping them. A stuck run now posts `## Review feedback not handled` (`{{REVIEWS_FAILURE_HEADING}}`), and the engine records that run as failed, even if it pushed something first.
  - In `issues` and `research`, a blocked run also adds the native GitHub issue dependency when the repo's wayfinder skill tracks blockers that way.
  
  Tenants that vendor the prompts should copy the new versions in. An older override still renders, since every placeholder it uses still has a value.

## 0.16.0

### Minor Changes

- 2a3bc31: The companion registers a GitHub App for a workspace from its setup steps, through GitHub's manifest flow: a browser tab posts the App's name and the five permissions, GitHub shows one page to confirm, and the App's id and private key come back into the deployment .env as GH_APP_ID and GH_APP_PRIVATE_KEY, with a link to install it on the repositories. A solo install is offered the same below its token field. The desktop bridge gains `github.createApp`. docs/github-app-mode.md now names the env vars the bootstrapper reads.
- d02f179: The companion sets up the machine it runs on. When Docker is missing or not running it opens on a setup page that shows the command it would run, installs Docker Desktop through winget or Homebrew or the distro's package manager under pkexec, or starts a Docker that is installed but stopped, and streams the output onto the page. Nothing runs without a click. The home page and the install tab link there while Docker stays unready. The desktop bridge gains a `bootstrap` namespace and `environmentChanges`.
- 442fb0d: The companion walks a fresh install through its setup. An install that is not initialised or has no .env opens on four numbered steps: initialise, give Phoebe access to the repository, give it an agent to run, start. The GitHub step opens GitHub's fine-grained token page with the five grants ticked and the owner and lifetime filled in, checks the pasted token against the repository with the non-mutating probes, and saves it as GH_TOKEN. The agent step asks for the provider's key by the name the config uses. The desktop bridge gains `github.verifyToken`.
- c0b1f22: A deployment can be reached from the companion over Tailscale, paired with a one-time code. A `remote` block on the root config picks the arm: a `tailscale/tailscale` sidecar beside the container, or the machine's own Tailscale serving a loopback port. `phoebe init` scaffolds the two Compose overlays and Serve's config, `phoebe start` adds the arm's overlay and reconciles Serve on the host arm, and the bootstrapper serves an open descriptor and a bearer-only `/api` with the report, an event stream, config edits, secrets and doctor runs. `phoebe pair` mints the code as root through a file drop; `phoebe sessions` lists and revokes the 30-day sessions the deployment keeps on its volume. The companion's rail lists machines, with a section per remote host, a deployment reachable two ways shown once per route, an add-remote modal that takes the pairing link, a devices panel, and pairing from the install tab. `docs/remote.md` is the whole of it. The companion opens a remote's console from its row, fed by `GET /api/logs`. The bootstrapper keeps its last lines in memory, pipes its children through so it sees theirs, and redacts every secret it has held and every token shape it knows before a line leaves the deployment. The remote page's overview carries Stop and Start for the fleet over `POST /api/fleet/stop` and `/api/fleet/start`. Every pipeline drains and the hold persists in `state/fleet-stop.json`, with the container and the API up so Start can undo it. The report's `bootstrapper.stopped` says who asked and when. The remote page's Session card carries Pair again, which takes a new code's scopes and ends the old session on the deployment, and Remove, which asks first and then drops the row and ends the session. A remote's rail row is drawn as a local row is, with the host's mark, the fleet's pause and start as its shortcuts when the session has `operate`, and a workspace's tenants under a chevron, each opening the console on that tenant's lines.

### Patch Changes

- 1add35d: The companion now looks for a newer build of itself every four hours while it is open, and the settings page gains a Check for updates button and a row saying where the update stands. A download still waits for a click; once it lands, a dialog offers a restart now or an install on the next quit. The desktop bridge's `updates` namespace gains `check`.
- b6a9dee: On the setup page, Start Docker and Install Docker spin from the click until Docker answers, and the page clears itself to home the moment it does. The sentences about permission prompts, Docker Desktop's start-up time and "waiting for Docker to answer" are gone. When Docker still has not answered after two minutes the button comes back with a line saying what to check, and the page keeps asking on its own every fifteen seconds while it is open. A bootstrap exit now goes out a second time with `settled` once that wait ends.
- df2445a: Update `lucide-react` in the console to 1.61.0.
- bec32a5: Update dependency lucide-react to v1.62.0
- 6125d76: Update dependency lucide-react to v1.63.0
- 2114a26: Phoebe has an icon: an olive sprig, light mint on teal, drawn in the same hand as the wheat ear in JesusFilm/youtube-studio. The companion shows it in the dock, taskbar, installer and window on all three platforms instead of Electron's atom, and the console tab carries it as a favicon.
- c70b968: Phoebe is described as a software factory rather than an AFK coding agent. The package description, `phoebe --help` banner, README, glossary and docs change wording; nothing about what the engine does changes.
- 0c78713: A right-click on an install or a tenant in the companion's rail now offers Open folder and Open in terminal. The first opens the folder in the file manager, the second starts a shell in it: a console window on Windows, Terminal on macOS, and on Linux the terminal `$TERMINAL` names, or the first of the usual ones that is installed. A WSL install's shell opens inside its distro, at the path the distro knows. The desktop bridge's menu request gains a `folder` kind and two choices to go with it.
- 1c280bc: Update dependency simple-icons to v16.36.0
- 1094685: Update dependency electron-updater to v6.8.11

## 0.15.0

### Minor Changes

- 1861686: A repository that runs as a workspace tenant and as its own deployment can keep one `phoebe.config.ts` instead of two. Put the config in the asset directory and leave a pointer at the root, a `phoebe.config.ts` that declares `configDir` and no `repoSlug`. When `<configDir>/phoebe.config.ts` exists, that file governs the tenant: the bootstrapper reads its `repoSlug`, `gitIdentity` and pipelines, reconciles on it, and runs the engine child on it. `phoebe config`, `phoebe config set`, `phoebe secret` and `phoebe pipelines` run in the tenant's directory follow the pointer, and `phoebe --run-once` from there names the directory to run from. A root that declares its own `repoSlug` still governs itself, so a tenant with two whole configs runs on the same file after the upgrade as before it. See `docs/configuration.md`, "One config for a repo deployed two ways".
- 5d0ad4c: `prScope` now takes a list of branch prefixes beside `"phoebe"` and `"all"`, and each of the `conflicts`, `checks` and `reviews` kinds can carry its own. `prScope: ["renovate/"]` on the `checks` block alone is how a dependency bot's red PRs get fixed up without letting the other two janitors near them; `[]` admits nothing. The draft rule still calls a branch Phoebe's own by `branchPrefix` alone, env overrides stay enum-only (`PHOEBE_PR_SCOPE`, `PHOEBE_<KIND>_PR_SCOPE`), and every existing config value means what it did. The console offers the list as a third choice on the pull-request-scope row, and `phoebe config set` takes a JSON array for it.

### Patch Changes

- b3d3506: An agent's own output now names the pipeline that spawned it: the bracket is `[<owner>/<repo>:<pipeline>:<command>]`, and `[<owner>/<repo>:<pipeline>:<command>:stderr]` on the error stream. Since a tenant runs one engine process per pipeline, two pipelines on the same provider used to pour their agent output into one stream with nothing on the line to tell them apart — the engine's own lines gained the pipeline segment for that reason and the agent's were left out. The missing `phoebe:` prefix still marks a line as the agent's rather than the loop's. A host log collector matching the slug as a prefix keeps working; one pinned to the exact `[<owner>/<repo>:<command>]` string does not.
- dafefe0: Update `@base-ui/react` in the console to 1.9.0.
- 0c6b656: The checks prompt clears a documented policy gate itself: it writes the missing file or applies the label the repo's docs call for, instead of leaving a comment asking a maintainer to.
- cda28b9: The companion follows a pointer config. A workspace child whose root `phoebe.config.ts` only declares `configDir` now shows the config in that directory on its gear, takes its slug from it on the rail, and saves a field into it, where each used to read and write the pointer. "Run it on its own too" moves the tenant's config into `.phoebe/` and leaves a pointer at the root, so the folder ends up with one config for the workspace and the new deployment. It used to copy the top-level settings into a second file, which had no pipelines or kind tuning and drifted from the first edit. The move is refused, and the copy made instead, for a config that names files relative to itself, a config already in `.phoebe/`, a `configDir` naming another folder, or a workspace above on an older `phoebe-agent` than the companion.
- d712e59: The console has a clear button: it hides what you have read on the tab you are on, and leaves Docker holding the lines.
- 31d3eec: Every line a pipeline writes now opens with the deployment's name: `[<deployment>:<owner>/<repo>:<pipeline>]`, where the name is the one the bootstrapper already computes for the console (the solo tenant's `repoSlug`, or the workspace root's directory name). The agent's lines share that bracket. They used to carry their own `[<owner>/<repo>:<pipeline>:<provider>]`, and now they add the unit and then `[<provider>]`, or `[<provider>:stderr]`, at the end. So a solo deployment writes `[JesusFilm/phoebe:JesusFilm/phoebe:work][issues issue:88][claude] …`.
  
  In the console a pipeline is one tab again. The agent's lines sit with the engine's, and the `phoebe:work:claude` tab is gone. Host log collectors need a look. One keyed on `[phoebe:` stops matching unless the deployment happens to be called `phoebe`. One keyed on the engine bracket now catches the agent's lines too. One pinned to the old `[<owner>/<repo>:<pipeline>:<command>]` agent bracket stops matching.
- 69da29a: Moving the engine ref from the companion froze the window. `upgrade` runs the incoming checkout's migrations by spawning `process.execPath` on its CLI, and inside the companion that binary is Electron, which opened the engine's TypeScript as an app while the window waited on it. The companion now fetches the checkout and runs its `phoebe migrate` as a streamed child of the run, as Node, with its lines in the cli tab and a cancel that reaches it. For the engine, `runUpgrade`'s `runMigrations` seam may now return a promise.
- 10083df: Update `lucide-react` in the console to 0.577.0.
- 3a20166: Update dependency lucide-react to v1
- a9093aa: Bump the pinned pnpm toolchain to 11.28.6.
- 047aa48: Fixes for the `prScope` prefix lists. A `PHOEBE_<KIND>_PR_SCOPE` set to anything but `phoebe` or `all` now stops the engine at startup with an error naming the variable, the way `PHOEBE_PR_SCOPE` already did. It used to be skipped without a word while `phoebe config` reported it as the value in effect. A list entry holding whitespace, like `"  "` or `" renovate/"`, is now refused, because it could never match a branch. `phoebe config set` and the console write a list as `["a", "b"]` rather than `["a","b"]`. Retyping a list with different spacing no longer turns Save on. When `branchPrefix` is computed, a fresh prefixes box now opens empty instead of on `phoebe/`. The docs now warn that a list leaving out your `branchPrefix` takes Phoebe's own PRs away from that kind.
- 51b03fa: Update dependency simple-icons to v16.35.0
- e6a92df: A pipeline no longer reads `wedged? unit past its budget` forever after its engine is killed mid-unit. A starting engine now drops the units and the slot wait its `status.json` inherited from the process before it, and logs each unit it drops.

## 0.14.0

### Minor Changes

- 73eeca5: The console has a settings page of its own, at `#/settings`, behind a gear pinned to the foot of the rail the way T3 Code keeps its settings behind the gear at the foot of its sidebar. It holds what is the operator's and about this window: the console theme, with a sample of log lines drawn in whichever theme is picked; the desktop notifications switch, which leaves the top bar; and what this companion runs on, the Docker it found, its version, its platform and its WSL distros. The theme picker leaves the console's header for it. A deployment's own settings stay where they were, behind the gear on its rail entry. A plain browser gets the page too, saying the settings are the companion's.
- 6685383: The Claude models Phoebe runs move to the current generation. The shipped `defaultModels.claude` is `claude-sonnet-5-5` (was `claude-sonnet-4-6`), and the `sentry` kind's most-capable default is `claude-opus-5-5` (was `claude-opus-5`), still at `high` effort. A consumer that names its own `defaultModels.claude` or a kind `model` is unaffected. The engine repo's own configs move to `claude-opus-5-5` / `claude-sonnet-5-5` the opus kinds keep `high`, and `reviews` runs sonnet-5.5 at `medium` rather than the `low` floor, since Sonnet 5.5 at `low` tends to skip the check that exercises a change.
- 73eeca5: The companion ships, and an installed one keeps itself up to date.

  Every `phoebe-agent@x.y.z` release now carries the app. A packaging stage runs
  after `changeset publish` on three runners and attaches the artifacts to the
  GitHub Release at the tag the publish just pushed: mac arm64 as a dmg and a zip,
  win x64 as an NSIS installer, linux x64 as an AppImage. One human trigger, merging
  the version PR, releases npm and the app together — there is no second version to
  track and no separate cadence. Self-build stays what it was: `vp run -r build`,
  then `vp run package` in `apps/desktop`, which is the same script CI runs.

  All three ship unsigned this effort. The docs carry the Gatekeeper workaround, and
  the app's own updater is off on macOS, because Squirrel.Mac refuses to install an
  unsigned bundle. When a certificate lands, that clause flips and nothing else
  moves.

  Updates are `electron-updater`, and they are deliberately unhurried: one check
  shortly after launch, no poll, no download without a click, and the install waits
  for the app to quit unless you ask for a restart. A tool that drives Docker on
  your machine does not swap itself out while you are watching. Only the stable feed
  exists — there is no nightly channel.

  The build you are offered is the newest stable release. There is no downgrade.

  When there is something to do about a new build, the rail says so in one line, and
  that line is the only place an update is ever mentioned.

- 73eeca5: The companion has a window. `apps/desktop` is a new Electron app whose renderer is
  the console bundle, loaded from disk over a privileged `phoebe://console/` scheme
  rather than over `file:` or a second local listener.

  It holds main and preload and nothing else. No UI lives in the desktop package.
  The console learns it is in the companion by finding the bridge the preload
  exposes, and by nothing else. No build flag, no second bundle, no user-agent
  sniff.

  With nothing installed, the window is one rail with a "This machine" group that
  says it is empty. Local installs and the host verbs fill it in later tickets.

  The app is private and carries no version of its own, reading the root package's
  version at build time. It reads no `.env`, and Electron is pinned. `pnpm run ready`
  builds it, so a broken main or preload fails the gate instead of waiting for
  someone to package the app. Building needs no Electron binary, so the agent
  container never downloads one.

- 73eeca5: A config opens as a form. The config tab lists the settings a file can carry, one row each with its own Save: a text box, a number box, or a choice for the settings with a closed set of values, drawn by the console so the list follows its theme rather than the OS. A text setting with values worth offering, the model, the effort, the default branch, opens a list of them and takes whatever is typed. Each row is named for a person, Repository rather than `repoSlug`, with the path beside it and a sentence on what the setting decides; an unset row shows what applies without it. A value the file computes is shown as written and left alone. The file's text, and the form that names a path by hand, are the second view, behind a Form and File switch. Which rows a form has depends on whose config it is. A workspace root has the deployment's few: the engine, the fleet, shown and locked with the reason, and reporting. Where the engine comes from is a choice, its repository and its ref are boxes that offer values and take any, and saving the ref runs `upgrade` on the engine, so the new ref's migrations run with the move. Each tenant has its own repository's settings, on a page of its own: the workspace's config tab lists its tenants, each row the way in, and every child on the rail carries a gear that goes to the same page. The page names the workspace it belongs to and has the way back. A solo install's one config has both, under a heading each. A config that will not parse opens on the file.

  The companion reads the settings off the config's source, never by loading it, and hands them over beside the text as `configFields`.

  A folder that is a workspace child, a tenant config and no deployment of its own, is no longer offered init over the top of it. Adding one opens its install tab on the offer to run it on its own too: `init --solo` into `.phoebe/` under the folder, the tenant's settings carried onto the new config, the tenant entry pointed at that folder for its `.env` and prompts, and a root `.env` copied down. The folder stays a tenant. Forget now asks first, on every install.

  A form no longer goes stale after a save. A run that ends, and coming back to the window, both read the install again, so a row shows the value that landed and the next edit is checked against the file as it now is.

  `config set` takes a list of closed leaves a caller on the same disk may write by exact path. The companion opens `engine.source` and `engine.repo` with it; `engine.ref` stays closed to `config set` on every arm.

  The rail says what each tenant is doing at a glance. A row's mark breathes while a unit is in flight, a tenant with every pipeline switched off is struck through and reads disabled, and a tenant with something wrong carries two small counts, errors and warnings, with each one named on hover: a hold and its reason, a wedged or crash-looping pipeline, a failing doctor check, a missing `.env`, a pipeline's last error, a doctor warning. The workspace's own line sums them: how many tenants, how many working, how many disabled, and the same two counts across the fleet, so a closed workspace still shows that something under it needs a look.

  The companion notices a tenant `.env` the container cannot read, and can fix it. A workspace's container runs as an unprivileged user, so a `.env` at mode `0600` is one it cannot open. The tenant then starts with no credentials and reports a missing GitHub token or App key, which points at the wrong thing. The companion now asks the host about each tenant's `.env` on every read of a workspace (inside the distro for a WSL folder). A locked-out tenant shows an error on its rail row and on the workspace's summary line, whether the workspace is running or not. The tenant's page opens on the cause, with a button that gives the container's user read access to that one file by ACL, or by `chmod o+r` on a machine with no ACL tools, and says which it did.

  The companion shows which AI harness each install runs, and can move it. The harness is the agent CLI a provider spawns (Cursor's `agent`, Claude Code, Codex), and the container has whichever version `container/Dockerfile` installed when the image was built. An **AI harness** section on the install tab lists each one the Dockerfile installs with three versions side by side: what the Dockerfile pins, what the running container answers `--version` with, and the newest published. Opening the section reads the file and asks the container. **Check for updates** is the only thing that asks the network: the npm registry for Claude Code and Codex, and Cursor's installer script, read and never run, for the build it names. Each row has a version field and a button that pins that version in the Dockerfile. It rewrites the `ARG` or the `npm install -g` spec that is already there, gives an unpinned install a pin, and adds a pinned install for a provider the Dockerfile lacks. Cursor's pin moves with its two sha256 digests, which the companion computes by fetching both architectures' tarballs. Moving a pin never rebuilds anything. A pin the container has not caught up with is flagged, and **Rebuild and restart** drains the install and starts it with a build as two ordinary runs. A tenant's page shows the harness its own provider runs and moves the workspace's pin, since the container is shared. A tenant whose provider has no CLI in the container gets a warning on its rail row.

  The console's header says what is working and what is wrong. A pipeline with a unit in flight shows in the header as a lit chip naming the pipeline and the work it is on (`phoebe:work issue 497`), and pressing it opens that pipeline's tab. The tab itself pulses while its pipeline is working, as does the agent's tab under the same tenant. Errors and warnings show as two counts in the header, in the theme's red and yellow, and pressing them lists each one under the tabs: a held tenant, a wedged or crash-looping pipeline, a failing doctor check, a `.env` the container cannot read, a pipeline's last error. A tab carries the counts for its own pipeline. Opened from a workspace child, the header speaks for that tenant alone.

  Phoebe's own versions can be moved from the install tab. A **Phoebe** section above the AI harness lists the launcher (the `phoebe-agent` package the image installs) and the engine (the ref the config names). The launcher shows what the Dockerfile pins, what the running container has, and the newest published; the engine shows its ref and, on a release tag, the newest release. Each has a field and a button that starts a real `upgrade` run for that half, so the engine's migrations run with the move and a refusal explains itself in the run's output. A launcher pin the container has not caught up with is flagged **needs rebuild**, with the same **Rebuild and restart**. `upgrade` run from the companion no longer needs `npm` on the companion's PATH to find the newest launcher: the companion asks the registry itself and hands `upgrade` the answer.

  The companion can check for agent updates by itself, and says so in one line. A new **Check for updates automatically** setting, off by default, has the companion read every install shortly after launch and every six hours, asking npm and Cursor what is newest once for all of them. It never updates anything by itself. When an install is behind, an alert floats over the foot of the page, shaped like T3 Code's and taking no room from the console under it: one line with an icon, a title and one action. It reads "Update available for jesusfilm" with what would move beside it, or "Update available for 3 installs", and the title opens the list, each install with its own **Update** and **Review**. Pressing **Update** turns the line into the update itself, a spinner and the step it is on, then "updated" for a moment; a failure reads "Could not update" with a **Retry**. Dismissing it is remembered for exactly what was on offer, so a newer version is a new line. The rail counts the updates beside each install, and a desktop notification says so once per set when notifications are on.

  An update now reaches a running container without a rebuild, and without touching a unit in flight. After a harness pin moves, the pinned version is installed inside the running container beside the one it has, and the command is switched to it in a single rename. A unit already running keeps the files it started on, and the next unit spawned gets the new version. Cursor's tarball is fetched for the container's architecture and checked against the digest the Dockerfile pins. The AI harness section does this after every **Update** on a running install, and offers **Apply to the running container** for a pin the container has not caught up with, beside the rebuild. Phoebe's own launcher and engine are listed in the alert and are not moved from it, because that upgrade runs migrations; **Review** opens the install's page where it is started.

  A verb's output is read in the console, under a new **cli** tab. The install tab used to print what `start`, `stop`, `upgrade`, `doctor` and a config edit wrote in an Output box of its own. Those lines now go to the console, beside the container's tabs: `cli` appears once a verb has run, shows `$ phoebe <verb>` and its lines in the console's theme with stderr in the stderr colour, pulses while the verb runs, carries an error count when it exited non-zero, and ends on a status line with the outcome and a Cancel where the verb can be cancelled. Runs the console has watched stay above the current one, so a restart's stop is still there under its start. A verb started while the console is open brings the tab forward, and the rail's shortcuts open the console on it. The install tab keeps a **Last run** line with the verb, how it ended, what it decided, and a button that opens its output in the console.

  The companion notices a container that runs as root. Claude Code refuses to run unattended under uid 0, and the engine always asks it to, so a root container fails every unit on the claude provider with one line in a log: `--dangerously-skip-permissions cannot be used with root/sudo privileges`. A container gets there by being started from an image built before the Dockerfile dropped to an unprivileged user; `start` does not rebuild an image that is already there, however old, and a freshly scaffolded install reuses another install's stale image when they share the default `phoebe-runtime:latest` tag. The harness check now asks who the container runs as, or who its image would run as when it is stopped, and compares that with the Dockerfile's last `USER`. A root container is an error on the install's rail entry and in the console's header where a config runs claude, a warning where none does, and the install's page opens on it with **Rebuild and restart**. Each install is read once per state it is in, with nothing asked of the network, so the badge is there without opening its page.

  The companion notices volumes the container cannot write, and can hand them over. This is the other half of leaving a root image behind: Docker gives a named volume its owner once, when it creates it, so the volumes a root container made are still root's after the rebuild, and the unprivileged container exits on its first write with `EACCES: permission denied, mkdir '/data/engine/…'`. The harness check asks what the container's user cannot write under `/data`: in the exec it already makes for a running container, and in a one-off container for a stopped install that has been started before. An unwritable volume is an error on the rail and in the console's header, and the install's page opens on it with **Give them to the container's user**, which runs the `chown` that `docs/upgrading.md` gives as the one-time step, as root, in a one-off container with the install's own volumes mounted. Nothing in the volumes is removed.

  Any AI harness can be added, removed or configured from the install tab. The AI harness section now lists all three, Cursor's agent, Claude Code and Codex, installed or not. **Add** writes a pinned install into the Dockerfile: the npm line for Claude Code and Codex, and for Cursor the scaffold's whole block, tarball, digest check and execute-only node included, with the digests fetched first. With nothing typed, Add and Update take the newest version, looking it up if it has not been. **Remove** takes a harness out of the Dockerfile after a confirmation that names the tenants running on it; the container keeps the CLI until the image is rebuilt, and a config still naming the provider shows the rail's warning. Under the list, **What runs on it** sets the provider, model and effort of a solo install's config, saved as the config form saves them; a workspace lists each tenant's provider with a way to its page, where its config form has those rows.

  The companion notices a tool a config's commands need and the container lacks. The engine runs a tenant's install, check, test and ready commands inside the container, so a command that starts with `vp`, `pnpm`, `yarn` or `bun` the image does not have fails every unit with `sh: vp: not found`. The check now reads the first word of those four commands in each config, what the Dockerfile installs, and what is on the container's PATH. A tool the Dockerfile does not install is an error on the rail and in the console's header, and the install's page offers **Add vp to the Dockerfile**, which writes the install (`npm install -g vite-plus`, `corepack enable` for pnpm and yarn, `npm install -g bun`) beside the other global installs; a tool the Dockerfile installs but the image predates offers the rebuild.

  The console has a right-click menu. Electron draws none by itself, so a right-click did nothing. On the console's lines the OS menu offers **Copy** for the selection, **Copy line** for the line under the pointer, **Copy all lines**, and **Select all**; on a field it offers the OS's own cut, copy, paste and select all; on any other selected text it offers Copy.

  The companion notices when Claude Code is not signed in, and offers the sign-in. The claude provider runs under a subscription token or an API key, and when the token is missing, has expired, or the subscription behind it has lapsed, every unit fails with one line in the log: `Not logged in · Please run /login`. The check now reads the container's log tail for Claude Code's own refusals, per tenant, and clears one that a later line shows it got past. A refusal is an error on the rail and in the console's header, and the install's page opens on it: **Sign in to Claude** opens a terminal on this machine running `claude setup-token`, Claude Code's own sign-in, and a field takes the token it prints and sets it as `CLAUDE_CODE_OAUTH_TOKEN` through `secret set`, for the tenant that needs it. A lapsed subscription is said as such, since a new token does not renew it. The scaffold's compose file now passes `CLAUDE_CODE_OAUTH_TOKEN` into the container, as the dogfood's always has; without that line a token in `.env` never arrived.

- 73eeca5: `phoebe config set`: a field patch into the root config (#536).

  - **One verb, one field, in place.** `phoebe config set <path> <value>` changes a single leaf of the root `phoebe.config.ts`. The path is the one `phoebe config` printed; the value reads as JSON when it is JSON and as a plain string otherwise. The file is parsed and one literal is replaced, so your comments, key order and formatting survive byte for byte.
  - **The deployment directory stays `:ro`.** A new single-file mount in the scaffolded compose makes the root config, and only the root config, writable — over the same read-only directory mount everything else keeps. Writes land on the same inode, never through a rename, because a rename would break a file bind mount.
  - **Validated before anything is written.** The bootstrapper spawns the _materialized_ checkout's `config set --validate`, so the patch is checked by the loader the deployment is actually running. A value the config rejects is a message and an untouched disk.
  - **Refusals name what is somebody else's.** The fleet declaration, the engine pin, the `deployment` block, a work kind's declaration, derived `paths`, a leaf a `PHOEBE_*` variable already sets, and a value in the file that is not a plain literal. Each refusal says which of those it is, and every one of them prints the exact edit to make by hand.
  - **Optimistic concurrency, no merge.** An edit carries the `sha256:` the deployment report showed it; a file that moved in between is refused with both hashes rather than overwritten.
  - **Idempotent by edit id.** Applied edits are recorded in `state/config-edits.json` on the data volume, so a redelivered id returns its original receipt instead of writing twice. The record rolls off whole the moment an operator edits or commits the file themselves.
  - **A write reconciles at once.** The writer breaks the reconcile poll's wait, so the fleet drains onto the new config immediately instead of up to an interval later; the report's reconcile section gains `lastEditId`, tying a reconcile back to the edit that caused it.
  - **In a workspace, only the root is editable.** Tenant configs live in their own checkouts and stay shell-side: a refusal names the checkout rather than reaching into it.
  - `EditReceipt` and `ConfigEdit` are exported from `phoebe-agent/contracts`.

- 73eeca5: The console, the log display a local install opens on, has colour themes, and the operator picks one. A select on the console's header offers System, which is Phoebe's own light or dark by the OS, and ten terminal schemes at their published values: Phoebe light and dark, Solarized light and dark, Nord, Gruvbox dark, Dracula, Catppuccin mocha, One dark, Tokyo night and Monokai. A theme is what a terminal's is, a background, a foreground and the sixteen ANSI colours, and the lines are drawn on it: the engine's tags coloured by role, the bootstrapper's, a pipeline's, the unit it is on, an agent's and stderr, and any ANSI colour an agent's own output carries shown in the palette rather than as codes. The choice lives in `companion.json` under `preferences.consoleTheme`; an id from a newer console reads as System in an older one. The app around the console keeps following the OS as it did.
- 73eeca5: The console is set up for Coss UI, the shadcn-style component set on Base UI that T3 Code builds from: the shadcn CLI against `components.json` with the `@coss` registry, Tailwind 4 through its Vite plugin, the Coss theme's variables and fonts, and Lucide for icons. Tailwind's preflight is left out so the console's own stylesheet keeps the browser defaults it was written against, and the theme's `dark` class follows the OS the way the console's colours already do. The first components in use are the rail's shortcut buttons and their spinner; the rest are added one at a time, as something needs them.
- 73eeca5: The companion notifies. Local installs raise for `wedged`, `crash-looping` and `doctor-fail`, with main running the pure edge rule from `src/contracts/alerts.ts` over each local read. The first read of an install seeds its state without notifying, so relaunching onto a fleet that was already wedged does not re-fire everything.

  Each notification is tagged `<install>:<condition>`, so a clear replaces its raise in place. They are silent, suppressed while the window is focused, and clicking one brings the window forward on that install's page. The dock or taskbar badge counts local installs in a raised condition, subjects rather than edges, and zero clears it. No tray item and no login item.

  One preference, "desktop notifications", in the companion's `userData` beside the install list. Default on.

  `phoebe-agent/contracts` gains `LocalAlertEvent`, and the desktop bridge grows `installs.alerts`.

- 73eeca5: Effective config and the `phoebe config` verb (#531).

  - **A new read-only verb.** `phoebe config` prints every setting this deployment runs on, each with its value and where that value came from — the ladder resolved, not restated. `--json` emits the same object for a script or a console. Nothing is hidden: defaults print, and each pipeline's kinds print the values they will actually use, inherited ones included.
  - **Six sources, one word each.** A leaf says `default`, `file`, `alias` (a permanent older name like `PHOEBE_AGENT`), `overlay` (a `PHOEBE_*` variable), `derived` (computed from another setting), or `inherited` from a shallower path. There is no `toggle`: after #530 there is one precedence rule, so env is one source and reads the same way everywhere.
  - **What lost rides along.** Every leaf lists the values it beat, so "why isn't my config file value taking effect" is answered on the line above rather than reconstructed. That includes the provider-mismatch guard, which silences a kind block speaking for a different provider — until now it fired invisibly.
  - **Bootstrapper-only fields are in the view**, tagged `reader: "bootstrapper"`: `engine`, `workspace`, `configDir`, `gitIdentity`, `reporting`, and the `deployment` block. An inline work-kind definition renders as a summary string marked `opaque`, since its `fetch` and `run` do not survive JSON.
  - **A separate `env` section reports presence and location, never a value** — `GH_TOKEN`, each provider key, the App key, and every key a work kind declared, each as `{ present, from }` where `from` is `tenantEnv`, `rootEnv` or `process`. Confirming a secret arrived no longer means printing it.
  - **Top-level `warnings`** index the deprecated aliases a tenant is using, so a console need not walk the tree to find them.
  - **Per-tenant failure.** Run against a workspace root and every tenant reports; one whose config will not load is a single row carrying its error, and the exit code turns non-zero only when no tenant loaded at all.
  - The leaf type lives in `phoebe-agent/contracts`, so a console can name a source without loading the engine.

- 73eeca5: The bootstrapper now runs `phoebe doctor` itself, and the deployment report
  carries what it found. A run happens when the fleet comes up, after a reconcile
  lands, on request, and every six hours (jittered per deployment). One run happens
  at a time: a trigger arriving mid-run joins it and receives that run's result,
  and a trigger arriving mid-reconcile waits for the relaunch, then runs once
  against the engine that is actually running. `state/deployment.json` gains a
  `doctor` section holding the last report, the trigger that produced it, when it
  was taken, a marker while a run is in flight, and the last attempt that produced
  nothing. `DoctorReport` now lives in `phoebe-agent/contracts`, so a console can
  render one without importing the engine.

  Those runs are spawned as a child process and handed the installation tokens the
  supervisor already holds for its tenants, so `repo`, `labels` and
  `stray-members` are real checks on an App-arm deployment instead of "not probed".

  Every doctor run, manual ones included, now answers within five minutes. A check
  that has not finished by then reports `unknown` with "deadline passed", and the
  rest of the report still lands. One unreachable tenant costs you that tenant's
  answers rather than the whole report. The bootstrapper kills its own doctor child
  thirty seconds past that as a backstop; the last completed report stays in the
  deployment report with its age, and the failed attempt is recorded beside it.

- 73eeca5: Add the `phoebe-agent/contracts` subpath export: the pure-TypeScript types shared
  by anything reading a deployment from outside the engine. A guard test walks
  everything the subpath imports and fails on a Node built-in or a value import of
  engine code, so the contracts stay loadable in a browser bundle. `StopOutcome` is
  the first type to move there, re-exported from `src/stop.ts` unchanged.
- 73eeca5: A running local install shows its container's output in a pane beside its page. "Logs" on the install's tab row opens it: `docker compose logs --follow` on the phoebe service, the last 200 lines then live, streamed over the bridge and kept to 2000 lines. The pane stays pinned to the newest line until you scroll up to read, follows again when the container comes back, and says why when the stream ends. A WSL install's logs are followed inside its distro, like every other Docker call for one.
- 73eeca5: The companion drives local installs: the desktop bridge carries the install list, the Docker check and the verb runs, and the console grows a "This machine" group and an install tab.

  `phoebe-agent/contracts` gains the types both sides read — `LocalInstall`, `VerbRun`, `VerbRunRequest`, `CompanionEnvironment`, `MAX_RUN_LINES` and `CANCELLABLE_VERBS` — beside the `DesktopBridge` interface they hang off. Nothing in the package's own CLI behaviour changes.

  Two engine-side changes come with it, both so the host verbs survive being bundled into another process: `resolvePackageResource` moves out of `src/init.ts` into `src/package-resource.ts`, and migration m001 reads its shipped prompt when it applies rather than when its module loads.

- 73eeca5: A local install shows its deployment's tabs, with nothing listening. The companion's main process watches the install's container through `docker compose events` and, while it is up, execs `phoebe status --json` every 15 seconds. What it emits is a `report` event, which the overview, pipelines, doctor, secrets and config tabs render.

  `phoebe-agent/contracts` gains `LocalReportEvent`, `InstallDirectoryFacts` and `StoredReport`. The desktop bridge grows `installs.reports` and `installs.refresh` beside them.

  A stopped install shows config, read from the file, and a pointer to the install tab; the other four say they need a running container, and the last report the window is still holding is not drawn. A refresh on a stopped install answers with the directory's facts and no report.

- 73eeca5: Edits and secrets on a local install run against this machine. `config set` and `secret set` join the host verbs as verb runs, so the companion starts one, watches its lines, and reads a typed outcome at the exit like any other.

  `config set` carries the fingerprint the window was shown. An edit composed against a config a terminal has since changed is refused `stale` with the exact manual edit to make. `runConfigSet` in `src/config-set.ts` is the verb behind both, with no argv and no stdout in it; the edit ledger is now optional, because the ledger answers a redelivered edit and a write on this machine has no delivery to repeat.

  `secret set` takes `{ tenant, key, value }` as an in-memory run argument. The value is held for the run, is in no file the companion writes, and is echoed in no `run:line`. Two writers take it, chosen by what is there to write to: a running install's value goes through the container into the tenant secret store, and a stopped or freshly initialised one's goes into the deployment `.env` beside the config — which is where the first `GH_TOKEN` is typed. The outcome says which, because the two are not the same place.

  `phoebe-agent/contracts` gains `SecretSetOutcome` and `SecretWriter`, and `HostVerb` gains the two write verbs with their outcomes. No envelope is built, and both forms in the console say where the value went.

- 73eeca5: The install page's logs moved from a pane beside the page to a drawer along its bottom, the shape T3 Code's terminal drawer is. It opens from the terminal icon on the page's title row or with Ctrl+` (Cmd+` on a Mac), drags taller or shorter by its top edge between a floor and three quarters of the window, and remembers its height and whether it was open across launches. Its strip carries a tab per pipeline that has spoken, read off the tag the engine puts on every line, beside all and the bootstrapper, so one pipeline's work, or one agent's output, can be read on its own; a button pins the view back to the newest line after you scroll up to read. The stream behind it is unchanged.
- 73eeca5: Every host verb can now be called in-process: `init`, `start`, `stop`, `upgrade`,
  `migrate`, `doctor`. Each one is a `run<Verb>(opts)` that takes its seams as
  arguments, writes progress through an injected io rather than `process.stdout`,
  and returns a typed outcome. The `run<Verb>Cli` wrappers keep argv parsing,
  printing and exit codes, so nothing a terminal sees has changed. The outcome
  types moved to `phoebe-agent/contracts` as a closed union, re-exported from the
  modules that held them. `runUpgrade` no longer prompts for a target or sets an
  exit code of its own. A refused half comes back as an outcome instead.
- 73eeca5: The bootstrapper now keeps a deployment report: one fixed-size file on the data
  volume, `state/deployment.json`, saying what the whole deployment is doing right
  now. It carries the deployment's identity, the running engine SHA with the
  crash-loop record and reconcile state, each supervised child's liveness and last
  exit, the slot cap, and one entry per (tenant × pipeline) cell with that
  pipeline's raw `status.json` and its derived state. The type lives in
  `phoebe-agent/contracts`; the file is replaced atomically and rewritten only when
  something in it moves.

  Supervised engines report each completed loop pass and each `status.json` write
  over the IPC channel they already had. That pass clock widens `wedged?`: as well
  as a unit past its run budget plus a poll interval, a pipeline is wedged when it
  has completed no pass in three poll intervals while not waiting for a slot — the
  case an idle-looking engine with a stopped loop used to hide in. Derivation
  happens once, in the deployment, so a reader of the file renders it and computes
  nothing. No on-disk logs are added.

- 73eeca5: A local install's own settings, at the top of its install tab: the display name the rail shows, and the folder it points at. The name is a label kept in `companion.json` beside the folder, empty meaning the folder's own name as before. Changing the location opens the folder picker, inside WSL for a WSL install, and re-points the same entry at what was picked: the date it was added and its name come along, nothing is moved on disk, and the new folder is read as it stands. A folder already on the rail is refused. The bridge gains `installs.update` for both.
- 73eeca5: `phoebe status` answers "is it alive, and what is it doing" in one verb, from one
  source. It reads the deployment report (`state/deployment.json`) and renders it
  top to bottom in priority order. First the bootstrapper line, carrying the engine
  ref, the commit actually running, a quarantine or reconcile in progress, the slot
  cap and the report's age. Then the
  fleet, two lines per pipeline: what the supervised process is doing, and what the
  pipeline itself is doing. Then doctor in one line. Run it on the host and it
  drives the deployment's Compose file and execs itself inside the container, the
  way `start` and `stop` already do, passing flags and exit code through.

  `--verbose` inlines doctor's table. `--json` prints the report file byte for
  byte. `--check` exits 1 when something needs a look: a wedged pipeline, a
  crash-looping one, a failing doctor check, a held tenant, no bootstrapper, or no
  report. Nothing in the view is computed twice. Every state and verdict is the one
  the bootstrapper already derived, which is what stops the CLI and a console
  disagreeing about a pipeline.

  A missing or old report is stated as a fact. With `phoebe boot` not running, the
  view opens with "bootstrapper not running; last report N ago" and prints the
  report beneath it. With no file at all it says that instead. There is no
  staleness threshold and no invented state.

  `phoebe list` is now a deprecated alias for that fleet section, with a one-line
  notice, and goes away at the next major. Two things it used to print go with it:
  the `N of M declared tenant(s)` header and the `undeclared:` footer. Neither has
  a home in the deployment report yet. `phoebe pipelines`, `phoebe doctor` and
  `phoebe purge` are unchanged.

- 73eeca5: The console's rail reads more like T3 Code's project list. Every entry carries the mark of the host it runs on, Windows, macOS or Linux, with WSL as Linux too, and a settings gear at its edge that opens the install tab. A workspace root opens out: a chevron before its name lists the children under it, found the way the bootstrapper finds them, each with a mark and a word read off the latest report (working, waiting, idle, held, wedged, or not in the fleet), and a child opens the workspace's pipelines tab.

  The bootstrapper also says where it runs in the report's identity, read off the kernel it sees, so a WSL2 kernel is `wsl`, a LinuxKit kernel is a Mac, and any other is Linux.

  The console is what the rail opens. Picking a local install lands on its container output, full height, with one tab per pipeline, the way picking a project in T3 Code lands on its terminal; the logs drawer along the tabbed page's bottom is gone. The gear, on the rail and on the console's header, opens the tabbed page, and the page's title row has the way back. A workspace child opens the console on a tab of its own lines.

- 73eeca5: The deployment report now carries every tenant's effective config. Section
  `config` of `state/deployment.json` holds the same annotated object
  `phoebe config --json` prints, each setting with its value and the source that
  supplied it, so `phoebe status --json` and the console can show a
  tenant's settings without asking the deployment a second question. The text
  `phoebe status` leaves it out.

  The running engine computes each row, per tenant, the way the bootstrapper
  already asks it for a tenant's pipelines. So the report says what the engine
  believes rather than what the bootstrapper would guess, and a relaunch onto a
  different commit re-reads it. A tenant that is held, or whose file will not load,
  carries its error instead of the resolution it had before it broke. A tenant is
  re-asked only when its `phoebe.config.ts` or its `.env` moves, so a steady fleet
  spawns nothing.

  The section also carries a content hash of the root `phoebe.config.ts` it was
  derived from, which is what a config edit checks itself against before
  writing. And it is written to a byte budget, so a workspace with far more tenants
  than any Phoebe runs today produces a report that stops growing instead of one
  that does not. The tenants left out are counted in `config.omitted`.

- 73eeca5: The settings catalogue: one precedence rule for env and file (#530).

  - **One rule.** Every `PHOEBE_*` name is now one entry in a single catalogue (`src/settings-catalogue.ts`) holding its config path, its derived env name and its permanent aliases. The rule is: env beats file at a path, and a more specific path beats what it would inherit. The old split between an "overlay" and a list of "runtime toggles" is gone — it was never two rules, only one read from two places. The readers, `phoebe --help` and the configuration reference are all generated from the catalogue, and a test fails the build on any `PHOEBE_*` name in the tree that is neither catalogued nor declared a fact about where Phoebe runs (`PHOEBE_ENGINE_DIR`, `PHOEBE_DATA_DIR`).
  - **Permanent aliases, no removal date.** `PHOEBE_AGENT` → `PHOEBE_DEFAULT_PROVIDER`, `PHOEBE_<KIND>_AGENT` → `PHOEBE_<KIND>_PROVIDER`, `PHOEBE_MAX_CONCURRENT_AGENTS` → `PHOEBE_DEPLOYMENT_SLOT_CAP`, `PHOEBE_SLOT_FLOOR_BUDGET` → `PHOEBE_DEPLOYMENT_SLOT_FLOOR_BUDGET`, `PHOEBE_RECONCILE_INTERVAL_MS` → `PHOEBE_DEPLOYMENT_RECONCILE_INTERVAL_MS`. The old names live in `.env` files, which no Phoebe command can edit, so they keep working with no end date. Set both and the canonical name wins. No migration, and no config field was renamed.
  - **New `model` and `effort` config fields**, meaning "for the active provider" — the leaves `PHOEBE_MODEL` and `PHOEBE_EFFORT` have always set, now sayable in the config file too, above `defaultModels` / `defaultEfforts` and below a kind's own block.
  - **Three host knobs on the `deployment` block**: `slotCap`, `slotFloorBudget` and `reconcileIntervalMs`, all optional and each beaten by its env name. A block carrying only knobs is valid and leaves compose driving start and stop; `startCommand` and `stopCommand` remain required together whenever either is named.
  - **Two knobs now reach a fleet's engine children** that the supervisor's allowlist had missed: `PHOEBE_MAX_UNPRODUCTIVE_RUNS` (only its deprecated alias passed before) and `PHOEBE_<KIND>_RUN_TIMEOUT_MS`. The allowlist is derived from the catalogue, so it can no longer fall behind it.
  - A custom work kind whose derived env names would collide with a catalogued name — a kind called `default`, deriving `PHOEBE_DEFAULT_PROVIDER` — is now a boot error naming both claimants.

- 73eeca5: A local install's rail entry carries shortcuts. A stopped install shows a play icon; a running one shows pause, stop and restart. Pause is `stop` as it drains, the unit in flight finishing and no new one starting; stop is `stop --now`; restart is a drain and then a start. Each opens the install's page and starts the same run the install tab does, so the output lands there as always. While any run is in flight on an install, its shortcuts give way to a spinner until the run ends, on runs started from the page too. The icons are Lucide's, the set T3 Code draws from, which brings `lucide-react` into the console.
- 73eeca5: A tenant's secrets can now be set without editing a `.env`. `phoebe secret set
<KEY>` reads the value from stdin and writes it to that tenant's **secret
  store**, `<data>/<owner>/<repo>/state/secrets.json` at mode `0600`, with `phoebe
secret ls` for presence and `phoebe secret clear` to hand the key back to the
  file. The value is never an argument, never logged, and never printed back.
  `ls`, `phoebe config` and the deployment report all report presence and
  provenance, nothing else.

  The store is the tier above the tenant's `.env`, and neither reader lets a
  collision pass quietly. `phoebe config`'s `env` section flags the key
  `shadowed`, and `phoebe doctor` gains a per-tenant `secret-store` check that
  warns and names it. Clearing an entry drops it, so the `.env` or ambient value
  governs again. There is no tombstone, because revoking a secret means rotating
  it.

  What may be set is derived from the tenant's own config: every `requiredEnv` key
  its scheduled work kinds declare, plus `GH_TOKEN`, plus the names in
  `providerEnv`. Write a custom kind and its key is settable the same day. The
  GitHub App credentials are refused at every scope, so the store stays tenant
  scope only and the masked deployment env-file keeps the guarantee it had.

  Delivery reuses the two paths that already existed. The credential lease re-reads
  the store on every request, so a `GH_TOKEN` rotation lands in a running child in
  place. Every other key counts toward the reconcile digest, so setting one
  relaunches the children that would hold it, in solo too, where the store is the
  only channel a secret has. A successful set then runs `phoebe doctor`, which is
  what says the key is where the child will look for it. `--no-doctor` skips that.

  `docs/trust.md` records the cost. The store holds plaintext at rest in the same
  place, with the same readers, as the tenant `.env` it sits above. It joins the
  accepted residual rather than widening it.

- 73eeca5: The console is two panes and nothing above them, the way T3 Code is. The top bar is gone: the brand now heads the rail and is the way home, and the right pane opens with a line saying where the console is, This machine › jesusfilm › Console, or Settings. The rail scrolls on its own and the pane's top line stays put while the page under it scrolls.
- 73eeca5: The companion takes a folder inside a WSL distro as a local install. On a machine with WSL the home page offers "Add a WSL folder" beside "Add a folder": the same picker, opened at `\\wsl.localhost\` where the distros are, because the Windows picker will not take a typed path and keeps that root under a "Linux" node at the foot of its tree. The config, the Dockerfile pin and the `.env` are read and written through that path like any other folder's. Docker is the difference: Compose run from Windows would resolve the deployment's bind mounts to UNC paths Docker Desktop cannot mount, and the containers are the distro's own. So every `docker` the companion spawns for such an install — the `ps` behind the rail, the `status --json` read, the events stream, start and stop, `secret set` into the container, pairing's `up -d` — now runs inside the distro through `wsl.exe --exec`, with each path translated to the one the distro knows. The rail and the install tab name the distro, and this machine's own Docker check is not held against it.

  A repository that is a workspace child at its root and a standalone deployment in `.phoebe/` beside it is now a local install too. The companion used to read the root config, call the folder a workspace child and offer nothing; it now drives the deployment in `.phoebe/`, reading its config, its `.env` and its Dockerfile pin from there, and the install page says so. The rail's "+ add" goes to the home page, where the ways to add sit side by side.

### Patch Changes

- 3d40dea: Document the Claude Code CLI version floor. The CLI rejects a model released after it with a `does not support this model` error, and the unit ends with `Agent exited with code 1`; the current models (`claude-opus-5-5`, `claude-sonnet-5-5`, the latter the shipped `defaultModels.claude`) need CLI 2.1.280 or newer. `docs/claude-subscription-auth.md` now says so beside the install step, and notes that an unpinned `npm install -g @anthropic-ai/claude-code` stays frozen at the version the image was built with until a `docker compose build --no-cache`. The engine repo's own dogfood image pin moves to 2.1.287.
- 73eeca5: The companion opens again. `init` read the root `package.json` through `new URL("../package.json", import.meta.url)` at module load, and the bundler turned that into a `data:` URL that `readFileSync` refuses, so main threw before the window appeared. The read is now lazy and goes through the bundler-safe path helper, and the companion hands `init` its own version rather than looking for a manifest beside the bundle.
- 73eeca5: One docs home for the console and the companion (#562).

  `docs/console.md` covers the companion, what each of the console's pages shows,
  alerting, and the part that stays at a shell on purpose. `operating.md`,
  `configuration.md` and `trust.md` point at it rather than growing a second copy.

  - Every noun the console introduced to `CONTEXT.md` carries an avoid-list.
  - The findings behind the design land under `docs/research/`: how T3 Code
    packages its clients, and what youtube-studio's app guidelines require.
  - The doctor report has one contract file rather than two copies of the same
    type.

- 73eeca5: A stopped install's page no longer opens with a line saying nothing is running and config is the only tab with anything in it. The tabs that need a container are greyed and say so on hover, the start shortcut is on the rail, and the install tab is one click away; the sentence was noise on every stopped install.

  A WSL install's install tab no longer carries a Docker section: the paragraph saying Docker is asked inside the distro through wsl.exe said nothing the rail and the verbs do not already say when it matters.

  A workspace's config tab has a config space per tenant under the root's: each child's `phoebe.config.ts` as its folder holds it, with the same one-field edit form pointed at it. The desktop reads the children's configs beside the root's on every read, and a `config set` may name a child by its folder; a folder outside the install, or one with no config, is refused before anything is read.

- 73eeca5: The repo becomes a pnpm workspace so the apps that ship beside the engine have
  somewhere to live. `phoebe-agent` stays at the root and packs the same files it
  did before; `apps/*` is empty until the desktop console lands. The root `ready`
  gate now ends in `vp run -r build`.
- 73eeca5: The companion's tabs no longer sit on "Reading this install's report…" for a running container that cannot answer. The read loop now reads the deployment report file inside the container through `sh` rather than execing `phoebe status --json`, which prints the same bytes but needs `phoebe` on the container's PATH; a container that runs the engine from a mounted checkout, as this repo's own `.phoebe/` does, has none. And when a read does fail, the tabs say why: a container whose phoebe-agent predates the report is named as such, with the upgrade as the remedy.

## 0.13.2

### Patch Changes

- c244969: The `sentry` kind's `environments` option takes an empty list, which turns the environment filter off. Before, the list had to name at least one environment, and the default is `["production"]`: Sentry answers 404 for an environment name the organisation has never seen, so a project whose events carry no environment, or another name, failed every scan with no value that would fix it. The default is unchanged.

## 0.13.1

### Patch Changes

- 68a8487: Recognise current `gh`'s `'<label>' not found` error so a missing `merged-to-feature` (or `processing`) label is created on first use instead of failing the landed-member write.
- c80ccba: Research record: how T3 Code reaches remote machines (docs/research/t3-code-remote-relay.md, issue #498). Read from the `pingdotgg/t3code` source and its shipped docs at commit `e16b8b05`. T3 Connect's relay is a control plane only: a Cloudflare Worker with Postgres that links environments to a Clerk account, provisions a Cloudflare Tunnel per environment, brokers a one-time bootstrap credential and delivers push, and never carries application traffic. The environment binds loopback and spawns `cloudflared tunnel run`, so the dial-out goes to Cloudflare's edge and clients reach the tunnel hostname directly over Effect RPC on a JSON WebSocket at `/ws`. The note records the four routes to a T3 environment, the transport and session semantics (5-minute socket ticket, 30-day session, a 3s/4s/8s/16s reconnect ladder with one retry owner, credential refresh that does not drop the socket), the split between Clerk cloud identity and environment pairing grants, and the mint exchange that keeps the relay from ever holding an environment session. It closes with which parts transfer to Phoebe's relay and which do not: the dial-out shape, one retry owner, a per-deployment signing key and nonce-bound signed requests transfer; the pure control-plane split does not, because Phoebe's deployments have no public hostname, so its relay must also be the data path.

## 0.13.0

### Minor Changes

- 9d2e2f3: The `sentry` catalog kind and a crash reporter for Phoebe's own faults (#469).

  - **Catalog kinds.** A kind module path under `phoebe-agent/` resolves against the engine checkout instead of the config's directory, and a kind factory now receives the block's options as its second argument. A catalog kind ships in the engine but registers only when a tenant declares it.
  - **`sentry`.** Declare `pipelines.intake.kinds.sentry` with `path: "phoebe-agent/kinds/sentry"`, `org` and the numeric `project`; add `SENTRY_AUTH_TOKEN` (scope `event:read`) to the tenant `.env`. Each cycle it lists the project's unresolved groups inside a window and above an event floor, skips the ones already on the tracker through an HTML marker read back by one search, and triages the loudest new one with a read-only agent run that writes a draft to scratch. The kind files the issue from the draft: symptom block from Sentry, cause, change and test from the agent, `sentry` plus `triaged` (or the ready label under `applyReadyLabel`) for a ready verdict, and a new "Regression of #N" issue when a fixed group is seen again. GlitchTip is supported through `collector: "glitchtip"`.
  - **`reporting`.** A block beside `engine` sends Phoebe's own install and upgrade faults (a failed engine clone, a fast-exiting engine child, a crash-loop quarantine, `upgrade`/`migrate`/`init`/`doctor` throwing) to the maintainers' Sentry project (`maintainers: true`), your own (`dsn`), or both; `includeRef` gates the tenant slug. Nothing is sent until you turn it on: `phoebe init` asks once on a terminal, `phoebe upgrade` asks once for a config with no block. The work loop never reports, and there is no SDK dependency.

## 0.12.1

### Patch Changes

- 6065b09: `phoebe upgrade` can now insert a missing `engine` block into a config written as `defineConfig({ ... });` (#479). The insert branch only recognised a top-level object closed by a column-0 `};`, which is the shape the templates scaffold — a `defineConfig` config, the documented modern form and the one this repo's own root config uses, closes with `});` and always fell through to the "apply the edit yourself" advisory instead.

  Both closings now count, and the strictness is unchanged: exactly one closing of exactly one shape, or the upgrade refuses. A file carrying both is as ambiguous as one carrying two of either.

- c2f0398: `phoebe upgrade` no longer refuses a config whose only `engine` is a word in a comment (#478). The guard that catches an engine bound in a shape the rewriter cannot read tested the raw file for the bare word `engine`, so a config with no `engine` field at all — but with prose about the engine in its comments, which the scaffolded template ships — was told "`engine` is present but not a plain `engine: { ... }` block", naming a field its owner could not find.

  The guard now looks for `engine` in a property position (`engine:`, `"engine":`, `["engine"]:`), with comments blanked out first. A quoted or computed key still refuses rather than letting `upgrade` insert a second block; prose stays prose.

- 9994052: `createLabel` runs through the captured `gh` executor so a concurrent
  create's "already exists" error is recoverable, and `phoebe doctor` reads
  each workspace tenant's `PHOEBE_*` overlay from that tenant's `.env` rather
  than the doctor process's own environment.
- 3a14412: A **landed member** — an open feature member wearing `mergedLabel`, its own PR already merged into the feature branch — is now finished work as far as the engine is concerned (#485). Selection skips it, the unresolved-blocker report never names it, and the stranded-unit sweep leaves it untouched instead of reading it as a claim that died before producing a PR and re-arming it. `readyLabel` stays on it; that label is the human's.

  On a quiet cycle the issue producer's idle line stops folding landed members into the misleading `(blocked or waiting on blocker PR)` fallback. It counts them apart and names the feature they wait on — `(2 in progress, 5 landed on feature #400)` — one phrase per feature, blockers still named first.

  Nothing applies `mergedLabel` yet, so this changes no live behaviour on its own. It lands first on purpose: skipping a label nobody wears is harmless, and it means the sweep that starts applying it can never hand a finished member back out.

- 10a3666: Something now applies `mergedLabel` (#486). When a member PR merges into its feature branch, the feature-closes sweep marks the member in the same pass that appends its `Closes` line to the integration PR body. `mergedLabel` goes on, then `processingLabel` comes off. One sweep owns both writes, so the label and the line cannot drift apart.

  Add first, remove second. A write that fails between the two leaves the member wearing both labels, which every reader treats as landed. The other order would leave it wearing neither, and that is finished work handed back out. `readyLabel` is untouched; that one is the human's.

  So a done-but-open member stops looking stuck in `processing`. It reads as landed, waiting on the integration PR, and the queue's idle line counts it that way. A member already wearing the label is skipped, so later cycles write nothing. A feature whose integration PR is no longer open is never read at all, which is why nothing has to clear the label when the feature merges.

- ae13b31: Docs: the feature-member lifecycle now reads end to end (#489). `feature-branches.md` is the canonical home — it says where a landed member is visible (its label, the idle line's `3 landed on feature #400`, `phoebe doctor`, never `phoebe list`), and it names the **stray member**: an open member still wearing a Phoebe label under a feature that has ended, the four ways one arises, the `stray-members` check's two repair hints, and the fact that a lifecycle label on a closed issue is archaeology rather than a bug.

  `operating.md` keeps the levers and points at that account: the `processingLabel` section now says each automatic re-arm counts as an unproductive run and `maxUnproductiveRuns` of them quarantines the issue, the unit-hang paragraph cross-references it, the `featureLabel` section says what a member wears between the two merges, and the cancel row of the quick reference ends in `phoebe doctor`. The unit-hang paragraph also stops naming the deprecated `PHOEBE_MAX_UNIT_TIMEOUTS`.

- b665fcd: New config field `mergedLabel`, default `merged-to-feature`, names the label a **landed member** wears — a feature member whose own PR has merged into the feature branch and now waits on the integration PR (#449). It sits in the same family as `processingLabel`: plain, lowercase, overridable in the config file or through `PHOEBE_MERGED_LABEL`, and created by the engine the first time it needs it, so a repo that has never heard of the label needs no setup. `phoebe doctor`'s `labels` check lists it beside ready, processing and opt-out, and names the `gh label create` fix when it is missing.

  The add-then-heal write that creates a missing label now lives in one place (`src/labels.ts`) and carries a description per label role, so the landed-member label is not created wearing "Phoebe is working this issue". Nothing applies the label yet — that is the sweep's job, in a later change.

- 536adc1: A pipeline no longer sleeps out a poll interval behind a slot that is already free (#456). The engine wakes its loop when an in-flight unit settles, but that only reached wakers registered at that instant, and the loop sits inside the registration window for part of each pass. A unit finishing while a sibling admission was parked in `slotClient.acquire()` fired into an empty waker set, so the next wait — the idle one in particular — slept a full interval before reconsidering admission.

  The settle now latches when nobody is listening, and the next wait consumes the latch and returns at once. Consuming clears it, so the worst case is one extra pass and the loop cannot spin. This closes the part of the settle-vs-poll race #422 left open; the added latency was bounded at one idle poll and never a hang.

- 1b82950: Research record: the Sentry read a poll loop needs (docs/research/sentry-read-surface.md, issue #470). Read from Sentry's API reference, its published OpenAPI document and the `getsentry/sentry` source: three calls do the whole loop (org issues list, latest event, external issue link), the group detail call is skippable because the event carries the release; `event:read` covers the read side and `event:write` the link; the list gives count, first/last seen, level and culprit but never a release; frames arrive camelCased with `pre_context`/`context_line`/`post_context` folded into one `[[lineNo, text]]` array; `llmFormat=markdown` renders the whole event for a prompt. Rate limits are undocumented but 20/s per org in the source, so not a design constraint. The Sentry App external issue is the only watermark a machine token can write, and it reads back free in `annotations`. GlitchTip serves the same paths and frame shape (four named divergences); Bugsink deliberately does not, and needs its own adapter.
- 351ad57: `phoebe doctor` gains a per-tenant `stray-members` check. When a feature ends — its integration PR merged or closed, or its parent issue closed — routing stops seeing the members underneath it, so whichever of `readyLabel`, `researchLabel`, `processingLabel` or `mergedLabel` a member was wearing at that moment stays on it, and nothing is coming to take it off. The check names each one with its feature and the one repair Phoebe deliberately does not make: close it when the integration PR merged, and when the feature was cancelled either close it or strip the label, which routes it back onto the default branch as an ordinary ticket. Report-only, warn and never fail, like `stale-state`, and the exit code stays 0.

  The membership walk now reports the feature parent's own state (`resolveFeatureMembership`) rather than folding a retired feature into "no feature", so a stray can be told from an issue that never belonged to a feature at all. `resolveFeature` and everything that routes through it are unchanged. The cost is one tracker query per watched label plus the issue graph above whatever those return, paid when you run doctor and never per cycle.

## 0.12.0

### Minor Changes

- 124b3db: Custom work kinds flatten into their `kinds` block (#465). The reserved `custom` sub-block is retired: a `kinds` (or deprecated top-level `workKinds`) key naming a built-in is that kind's tuning block, and any other key declares a tenant-authored kind — three arms: an inline definition, a module path string, or one flat `{ path, ...knobs, ...options }` block. Declaration and tuning share one key: the block carries the six tuning knobs (`provider`, `model`, `effort`, `promptFile`, `runTimeoutMs`, `disabled`) beside `path`, and **every other root field is the kind's options**, passed through unvalidated as `ctx.options` — the `options` wrapper is retired (a leftover one is a config error pointing at the migration), and `path` plus the knob names are reserved words a kind's options cannot use. The string arm graduates to the block when it needs tuning or options; an inline definition's knobs live on the definition itself, as they always did.

  Every kind entry is now the same knob block, with `path` as one more knob — including the built-ins. Declaring `path` on a built-in's block (or the path-string sugar, `issues: "./kinds/my-issues.ts"`) replaces its shipped definition with the tenant's module, loaded and validated exactly like a custom kind's; the definition must name itself after the key, the tuning knobs keep applying to whatever lands under the name, and the block's extra root fields become the replacement's `ctx.options` (an extra field without `path` is a config error — the shipped built-ins never read options). This retires the "overriding built-ins is not supported" restriction from #350.

  This is a breaking config change with a migration: `phoebe migrate` gains m006 (`flatten-custom-kinds`), which byte-moves each `custom.<name>` entry up one level — under `workKinds` and under every `pipelines.<name>.kinds` — drops the emptied block, renames each entry's `module` to `path`, and unwraps its `options` into the block root. (The old spellings are tombstones: a leftover `module` or `options` key errors at load pointing at the migration.) A config that also tunes a custom kind through a sibling block is refused with the manual instruction, since folding those knobs into the wrapper is a value edit. m006 is ordered before m005 on purpose: m005's verify resolves the config with the current engine, which now rejects a leftover `custom` block outright with an error pointing at the flattening.

  The typo net the reserved key used to provide survives: an object under an unknown kind name that is neither a `{ path }` block nor an inline definition (no `fetch`/`select`/`run`) is rejected at validation, naming the legal kinds and the three declaration arms.

- 4b08aa1: Units the engine cannot see now have a skip half (#424). A unit with no `github` target had nowhere to receive the `phoebe:quarantined` label, so the timeouts the engine already counted for it in memory were written and never read: nothing stopped a wedged unit being re-picked every pass, forever. The count now has a consumer.

  **`ctx.quarantined`**, a sibling to `ctx.inFlight`: this kind's refs whose in-memory timeout count reached the threshold (`maxUnproductiveRuns`, K=3 by default). Filter it in `select` the way you filter `inFlight`. A kind that offers one anyway has the pick refused at admission and is not asked again that pass, so ignoring the set stalls that kind on its poison unit rather than spending a run budget on it every pass. Built-in kinds never appear in it — their units carry `github` and take the label path.

  **`revision` on the unit shape**, optional: what "the content advanced" means for a unit the engine cannot see — a Slack thread's newest message `ts`, a row version, any string that changes when the unit does. The engine records it beside the count and forgets the count when a later pick of the same ref carries a different one, which is how a unit gets out of an in-memory quarantine. Set no `revision` and the count lives for the process's life. It is memory-only either way: a relaunch costs up to K run budgets on a genuinely wedged unit, and nothing under `state/` stops being re-derivable.

  **A ref that gains a `github` target mid-count** drops its in-memory entry and starts the label path from zero — nothing is seeded from memory, so no comment claims timeouts an issue cannot show. The skip half for such a unit is the kind's own label filter, as it already is for the built-ins.

  **The idle report prints only when it changes** — the first idle pass after activity, and again whenever the skip set moves. A pipeline polling every few seconds was otherwise repeating one paragraph until it buried everything worth reading; a work pipeline at 300 s prints what it always printed. The in-memory drop renders there like any other skip: `N <noun> skipped (quarantined in memory)`.

- 4b08aa1: `phoebe list` prints one line per pipeline (#427). A tenant is several pipelines now, and one engine-state column read from one status file could only ever describe one of them. The tenant row keeps what is true of the whole tenant — path, slug, the config/env/data flags, the credential arm, its hold reason, `(disabled)` — and beneath it every pipeline gets an indented line of its own. The implicit `work` pipeline prints like any other; there is no collapsed form.

  **The pipeline set is the supervisor's.** `list` calls the same enumeration the supervisor spawns from, in its own process, so the two cannot disagree about what a tenant runs. A `state/<name>/` directory no enumerated pipeline produces lists as `(stale)` with a legend line — the pipeline analogue of an `undeclared` tenant, reported and never acted on. A held tenant is one whose config could not be read, so there is no pipeline set to ask for: beneath its held reason, `list` shows the snapshots that are on disk and marks each `(from disk)`.

  **States, from each pipeline's own snapshot and nothing else**: `no status`, `working k/N <units>` (`N` is the pipeline's declared `concurrency`), `waiting for slot`, `idle`, and `wedged? <age>` beside a working pipeline whose oldest unit has been running longer than its own `runBudgetMs` plus one poll interval. `wedged?` is a question — `list` reads files, not processes — and it is the only staleness claim made anywhere: an idle pipeline is never wedged however old it is, and pipelines are never weighed against each other. `phoebe doctor` gains no wedged check.

  **Solo lists its one tenant.** `phoebe list` in a solo deployment prints `[phoebe] 1 tenant (solo):`, the root's row, and its pipeline lines, instead of `No tenants`. That message now means what it says: nothing is declared here at all.

  **`--json`**: every tenant gains `pipelines: [{ name, disabled, source, state, units, updatedAt, wedged }]` and loses the tenant-level `status` field — a reader that wants one pipeline's snapshot names the pipeline. `--check` is unchanged and still structural: exit 1 only on held declared tenants, whatever the pipeline lines say.

- 4b08aa1: Per-unit isolation under concurrency (#423): the caveat on `concurrency` is gone. Two units of one pipeline can now hold worktrees, scratch directories and read-only trees at the same time without touching each other's, and the log says which unit every line came from.

  **The worktree lease is per unit.** Its owner widens from `<pipeline>` to `<pipeline>#<kind>:<ref>`, so a unit finding a tree held by a sibling unit of its own pipeline skips the cycle rather than tearing the tree down — the same treatment a tree held by another pipeline already got, with the skip line naming the holder. The boot-time lease break still reads the pipeline segment alone, so a pipeline keeps clearing its own leases after a kill and never anyone else's. A lease skip now waits a poll interval instead of waking the loop, since the holder will be minutes rather than microseconds.

  **`scratch/<kind>` and `worktrees/readonly/<kind>` gain a ref segment.** A ref is a kind's own string and nothing in the engine parses one, so it is percent-encoded into the path — everything outside `[A-Za-z0-9._-]`, `%` included, which keeps the mapping injective and stops a ref from naming a directory that is not its own. `issue:88` becomes `issue%3A88`. Materialization is still lazy, and cleanup still removes only what was materialized.

  **Every workspace handle carries a `scratch` directory beside its git shape.** A `readonly` kind now has both a reading room and somewhere to write its drafts, in the same run, and both go with the unit. `workspace` still names only the git shape, which leaves `workspace: "scratch"` reading a little oddly — "no git shape, plus the scratch every kind now has", with `dir` and `scratch` the same directory. The mode is not renamed; nothing a kind declares today changes.

  **Git and install output is attributed.** The calls that inherited the engine's stdout now pipe, and every line is stamped `[phoebe:<slug>:<pipeline>][<kind> <ref>]` — the shape `ctx.log` already used. Install output still streams as it is produced; git's arrives when the command ends. The agent bracket gains the unit too: `[owner/repo:claude][issues issue:88]`. A host parser matching agent lines on `[owner/repo:<provider>]` should match it as a prefix.

- 4b08aa1: Per-pipeline credentials: `requiredEnv`, `agentEnv`, and the subtractive pipeline scrub (#425). A work kind can now declare the env keys its code reads. `requiredEnv` names them; `agentEnv`, empty unless set, is the subset the kind's agent children also see — the one kind-scoped hole in the otherwise fixed agent allowlist. Values still live in the tenant's one `.env`; there is no per-pipeline secret file and no new config field.

  Declaring a key scopes it. The `pipelines` enumerator now returns an `env` per pipeline — the union of `requiredEnv` over the kinds that pipeline schedules — and the supervisor builds each child's env subtractively: a pipeline loses every key a sibling pipeline declared and it did not. An intake pipeline's Slack token no longer reaches the work pipeline's child. Keys nobody declares flow to every pipeline exactly as before, and a tenant that declares nothing gets a byte-for-byte unchanged child env. Solo applies the same subtraction to the env its child inherits.

  Declared keys are stripped from `installCommand`'s env and from prompt `!` expansions unconditionally, which closes a pre-existing leak of every `.env` value into the target repo's install hooks.

  Every declared key of a pipeline's scheduled kinds is boot-checked for presence and non-blankness. A missing one fails that pipeline's child at startup naming the kind and the key, in the same posture as the prompt-file check; sibling pipelines boot. A kind switched on later against a key nobody set stays off with a logged error rather than taking the pipeline down. `phoebe doctor` reports the same shortfall as a tenant finding.

  Reserved keys cannot be declared: `GH_TOKEN`, `PHOEBE_GH_LOGIN`, the four git identity variables, anything under `PHOEBE_*` or `GH_APP_*`, and any value of `providerEnv`. So is an `agentEnv` key the kind's `requiredEnv` does not list.

  The `.env` reconcile digest is now computed per pipeline over the keys that pipeline would actually hold, so rotating a declared key relaunches only the pipelines that can see it; rotating an undeclared key still relaunches every pipeline of the tenant. The GitHub credential is untouched — leased per pipeline, cached per tenant, minted with the full grant.

- 4b08aa1: What a pipeline owns on disk (#418): the runtime half of the pipelines model, so two engine processes can work one tenant without fighting over its clone, its worktrees, or its status file.

  **The stdout tag gained a third segment.** Every engine line is now `[phoebe:<owner>/<repo>:<pipeline>]`, including the implicit `work` pipeline's — one grammar, not two. **A host log parser matching the exact old `[phoebe:<owner>/<repo>]` string must become a prefix match**, or it stops matching. The bootstrapper's own `[phoebe]` lines are unchanged.

  **The status snapshot moved to `state/<pipeline>/status.json`**, exclusively owned by one process, and carries a `pipeline` field. It holds a single `currentUnit`, so two processes sharing one file would blank each other's on every event. `phoebe list` reads the `work` pipeline's snapshot for its existing tenant-level status line. An existing `state/status.json` is not migrated: the pipeline rewrites its own on the first unit event, and the stale file is inert. There is a new `skipped` unit event, for a unit deferred to another pipeline's lease.

  **The four tracker sweeps are scoped to the kinds their pipeline schedules.** The stranded-unit sweep partitions issue by issue, on the research label, so a pipeline can never re-arm a ticket another pipeline has an agent on. The quarantine sweep lists issues only from a pipeline with an issue producer and PRs only from a pipeline with a janitor. The stale-stack and feature-closes sweeps, both of which maintain what the issue producers create, run only from a pipeline that schedules one. A pipeline scheduling none of a sweep's kinds runs it empty. Exactly-once coverage across pipelines, with no leader election.

  **The origin clone is conditional and lock-guarded.** A pipeline clones only when one of its kinds declares a `worktree` or `readonly` workspace — a pipeline of `scratch` kinds never clones and never touches git. On a fresh tenant the first clone is serialized by a `mkdir`-style lock under the tenant's `state/`; the second process waits, then finds the clone already there. The lock is clone-only and is broken with a log line if its holder dies. Fetch and worktree administration share the clone unlocked, on git's own ref locking and the existing fetch backoff.

  **Worktrees are leased.** `prepareWorktree` takes `git worktree lock` with reason `pipeline=<name> pid=<n>` and drops it on teardown; `pid=` is diagnostic. `removeWorktree` now propagates git's refusal on a locked tree instead of falling back to a recursive delete, which could take a sibling's live tree out from under a running agent — the fallback survives only for an unlocked leftover directory. A pipeline breaks its own leases at boot, unconditionally and never another's, since a lease outlives the process that took it. A unit whose tree another pipeline leases is skipped for the cycle with a logged reason rather than failed.

- 4b08aa1: The `pipelines` block and `--pipeline` pipeline selection (#415). A tenant config can now declare named pipelines of work, like `pipelines: { work: { order: ["checks"], concurrency: 2 }, intake: { pollIntervalMs: 15_000 } }`, each with six knobs: `order`, `kinds`, `concurrency` (1), `pollIntervalMs` (300000), `disabled` (false) and `priority` (0). Names reuse the custom-kind charset, so `#` is excluded. `work` is the reserved default pipeline and exists whether or not a config declares it. The block is tenant-only; a workspace root carrying it is a config error. Unlike `engine`, `workspace` and `deployment`, it survives into the resolved config, because the pipeline enumerator and the cross-pipeline partition check both need to see every pipeline at once.

  `pipelines.work` is the new home of work-kind config. `order` replaces `workOrder`, `kinds` replaces `workKinds`, and a kind's prompt path moved onto its own tuning block as `kinds.<name>.promptFile`. The three top-level fields keep working as deprecated aliases, resolved as `pipelines.work.*` with one warning at load, but declaring both an alias and its replacement is an error rather than a merge. Tuning blocks also gained `runTimeoutMs`, resolved on the familiar ladder (`PHOEBE_<KIND>_RUN_TIMEOUT_MS`, then the block, then `PHOEBE_RUN_TIMEOUT_MS`, then the tenant field), and a pipeline's declared `pollIntervalMs` now outranks `PHOEBE_POLL_INTERVAL_MS`.

  `--pipeline <name>` selects the pipeline on the engine child's argv. It defaults to `work` and resolves into the flat fields every existing module already reads, so no consumer was rewritten. An unknown name exits before any GitHub call. `--run-once` and `--dry-run` take the flag too.

  One behaviour changed with the move: **`order` is priority, not membership.** Named kinds are polled first, in sequence, and every other kind the pipeline owns follows in declaration order. Omitting a kind no longer disables it; `kinds.<name>.disabled: true` is now the only off-switch. A config whose `workOrder` already listed every kind, including the shipped default, behaves exactly as before. The work-order validator keeps rejecting an unknown name and stops rejecting an empty array.

- 4b08aa1: The `pipelines` enumerator and the bootstrapper's capability probe (#417). `phoebe pipelines --config <tenant config>` prints one JSON object describing the pipelines a tenant declares: for each, its `name`, the hot `disabled` and `priority` knobs, `concurrency`, whether the pipeline's kinds want the tenant's git clone (any kind declaring a `worktree` or `readonly` workspace), and an opaque per-pipeline `fingerprint`. It is the seam the supervisor will spawn from, so the bootstrapper never learns to read the `pipelines` block itself — which would pin what a supervisor understands to the installed launcher version and force an npm release per knob.

  The fingerprint is the pipeline's own cold config, hashed, with `disabled` and `priority` stripped at every nesting level: both are hot, so a digest that moved with them would relaunch a pipeline the supervisor meant to adjust in place. Changing a pipeline's cadence moves that pipeline's fingerprint and no other. Custom kind modules load during enumeration, so a factory kind that checks its own prompt files and throws fails the enumeration rather than surfacing a spawn later.

  `phoebe boot` probes a materialized engine checkout once for whether it supports enumeration at all (`pipelines --probe`) and says so in its startup line. A checkout without the subcommand means every tenant runs one implicit `work` pipeline and enumeration never runs — byte for byte today's behaviour, so an existing deployment migrates as a no-op. On a checkout that does support it, enumeration runs per tenant and only when that tenant's config stat fingerprint moves; a failure is a tenant-level fault, never a fleet one. Nothing spawns from the pipelines yet.

- 4b08aa1: `phoebe migrate` now moves `workOrder`, `workKinds` and `promptFiles` into the `pipelines.work` block a tenant config declares its work in since #415 (issue #419). The move is a byte-range splice: each field's source range is lifted into the new block — comments inside it travel with it — and every byte outside the ranges it touches is left alone. Each `promptFiles.<key>` folds onto the kind that reads it, spending the odd singular spellings on the way (`issue` → `issues.promptFile`, `conflict` → `conflicts.promptFile`). A field whose value is computed or holds a spread is reported `manual` with the edit to make by hand, and the config is left untouched. The migrated file is then loaded and its resolved work order, kind tuning and prompt paths compared against what the file resolved to before, so a move that would quietly change what a tenant runs reverts instead of landing.

  Two followers of the move: `phoebe init` scaffolds prompt files from the built-in kinds' own default paths, so a fresh config carries no `promptFiles` block at all, and `phoebe doctor`'s prompt-drift check reads `pipelines.work.kinds.issues.promptFile` before the deprecated alias. The old fields keep working either way. Migrate as part of an engine-ref flip rather than ahead of one: an older engine has never heard of `pipelines` and would read a migrated config as a tenant that declares no work. See docs/upgrading.md.

- 080a88a: A read-only workspace mode for work kinds (#397): `workspace: "readonly"` is the third member of the workspace union, so `ctx.workspace` in a kind's `run` is now `{ mode: "worktree" | "scratch" | "readonly", dir }`. A readonly workspace is the same worktree the `worktree` arm prepares, detached at `origin/<defaultBranch>` and living at `/data/repos/<owner>/<repo>/worktrees/readonly/<kind>`. That gives a kind repo context with no branch to commit onto, nothing created or moved in the clone, and a bare `git push` that fails for want of a refspec. It is materialized on first read of `ctx.workspace.dir` and removed with the unit, the same laziness the other two arms have.

  The don't-push contract is that shape rather than a guard. A kind holds `ctx.env` and is trusted as the tenant, so the mode covers accident, not intent. The engine's one check runs at the unit boundary: a readonly tree left dirty or carrying commits is warned about as it is discarded, so work with nowhere to go is not lost silently. The unit still succeeds. `OriginHub` gains `addWorktreeDetached` and `dirtyFileCount`.

- 4b08aa1: Rolling top-up (#422): a pipeline's `concurrency` now does something. The loop keeps an in-flight set capped at the pipeline's declared number, and each pass wakes on whichever comes first — a unit settling or the poll interval. A pass with a free slot gathers once and admits up to `concurrency − inflight` units; a pass with none skips the gather and still runs the sweeps. At concurrency 1, which is still the default, this is the serial loop it has always been, with one named exception: a failed unit is reconsidered immediately instead of sleeping out a poll interval first.

  **`select` may now be called more than once per cycle.** The walk goes depth-first by `order`, so priority still means priority: the first kind is asked until it runs out before the next is asked at all. `ctx` gains `inFlight`, a read-only set of that kind's refs currently running, including the ones admitted earlier in the same pass. **A kind honouring it can fill several slots; a kind ignoring it offers a running ref again, the engine drops the repeat and stops asking that kind this pass** — so the cost of ignoring it is one unit at a time, never two agents on one unit. Custom kinds need no change to keep working.

  **Two units never share a GitHub object.** A unit whose `github` target is already in flight is refused at admission. A unit that declares no target gets no exclusion, and says so in the log.

  **All four tracker sweeps skip units this pipeline is running**, on top of the per-pipeline kind filter. That closes a live bug concurrency exposes: the stranded-unit sweep re-arms any issue wearing the processing label with no PR yet, which is exactly a running `issues` unit between its claim and its first push. Note that the sweeps now also run on a pass that admits nothing, so a long unit no longer holds tracker repairs behind it — a pipeline with a slow kind will make more `gh` calls per unit than it used to.

  **The credential lease is pipeline-scoped**: one live lease per process, refreshed in place, checked at admission ahead of the slot request. A failed refresh blocks new admissions and leaves the token cell alone, so units already running finish on the credential they were handed.

  **`status.json` holds `currentUnits[]` instead of `currentUnit`.** Each entry carries `startedAt` and the per-kind `runBudgetMs`, and the snapshot gains `waitingForSlot` for a pass parked on the broker. A snapshot written by an older engine is read back on the new shape, so an upgrade across a retained state dir needs no migration; `phoebe list` names every running unit.

  Per-unit worktree and stdio isolation is a separate ticket. Until it lands, two `worktree` kinds in one pipeline at concurrency 2 can still collide over a workspace — raise the number for pipelines whose units cannot share a tree.

- 107ee25: Plain-directory workspaces for work kinds (#358): `workspace: "scratch"` is the second member of the workspace union, and `ctx.workspace` in a kind's `run` is now `{ mode: "worktree" | "scratch", dir }`. A scratch workspace is one empty directory — no clone, no branch, no git state — for kinds that only need somewhere to write files. It is created on first read of `ctx.workspace.dir` and removed with the unit, the same laziness the worktree arm has, and lives at `/data/repos/<owner>/<repo>/scratch/<kind>`, cleared before each run so a directory left by a killed run is never inherited. `PathsConfig` gains the derived `scratchDir`. The reference kind in `examples/custom-kind/` runs on the new mode: it posts a comment and never needed a checkout, and its prompt now passes `gh` an explicit `-R`.
- 4b08aa1: Stale-state sweep and the doctor `stale-state` check (#426). Deleting a pipeline, renaming one, or retiring a work kind used to leave disk with no owner: `state/<pipeline>/` and its snapshot, `scratch/<kind>` and `readonly/<kind>` trees, and worktrees locked by a lease whose pipeline no longer existed and which nothing was allowed to break. A new one-shot engine command, `phoebe sweep-state`, reclaims them, and `phoebe boot` invokes it per tenant at two moments and never on a timer: at facility boot before any pipeline spawns, and after a pipeline-set change once the pipelines it took down have drained.

  Orphanhood is a stateless diff of disk against the pipeline enumeration, re-derived every sweep. State is orphaned only when its pipeline name — or, for kind-keyed state, its kind — is absent from the enumeration, so a `disabled` pipeline is still enumerated and its state is stopped rather than orphaned, a rename is a delete plus a create, a kind that moved between pipelines keeps its scratch, and an enumeration that fails skips the sweep entirely instead of reading unknown as "everything is orphaned".

  Deletion is tiered. Leases, orphaned state directories, unowned scratch and read-only trees, and clean worktrees are reclaimed. A worktree that is dirty, or that holds commits `origin` has not seen, is never auto-deleted — it is reported with its exact path and a one-line reclaim hint. Worktrees are classified by the lease rather than by name: locked by a live pipeline is untouchable, orphan-locked or unlocked is a candidate, which makes the sweep the second thing allowed to break a worktree lease after a pipeline breaking its own at boot.

  The sweep is never load-bearing: per-item failures continue, and a whole sweep that fails is one log line while the pipelines spawn as if it had never run. `phoebe doctor` gains a per-tenant `stale-state` check — its first look at the repos data directory — reporting orphans by tier including the worktrees the sweep refused, always warn and never fail.

- 4b08aa1: Supervisor pipelines: the `(tenant × pipeline)` matrix (#420). `phoebe boot` now supervises one engine child per pipeline rather than one per tenant. A pipeline is keyed `<tenant config dir>#<pipeline>`, and that id is also the concurrency broker's owner id and the credential lease's, so a pipeline reclaims its own slots and its own token when it dies. Each child is spawned with its own `--pipeline`. A tenant declaring `work` and `intake` therefore runs two children under distinct broker owners; a tenant declaring nothing runs one `work` pipeline, which is the one-child-per-tenant fleet unchanged.

  Pipelines are re-read when a tenant's config or `.env` fingerprint moves, and the diff decides what happens: a new pipeline spawns, a vanished pipeline drains, and an existing pipeline relaunches only when its own cold config moved — so editing `intake.pollIntervalMs` touches nothing but the intake child. A fingerprint move that no pipeline accounts for is by elimination tenant-wide (a `gitIdentity`, a `repoSlug`, an edited `.env`) and relaunches every pipeline of that tenant. An engine upgrade drains the fleet, materializes once, and re-enumerates every tenant before respawning; the pre-upgrade pipeline list is never reused.

  An enumeration that fails holds the tenant: nothing drains, the reason is warned once per poll, and the next poll tries again. At first boot a held tenant contributes no pipelines rather than a `work` pipeline against a config already known to be bad.

  **The universality rule.** A pipeline's death alone is no longer fatal. The container comes down only when every supervised pipeline is crash-looping at once, and a fast crash counts toward the engine crash-loop guard only when every pipeline that ran that commit has fast-crashed on it — so one broken tenant cannot quarantine a commit the rest of the fleet is running happily. A solo deployment has one pipeline, so its exit status, its backoff and the guard's threshold are exactly what they were. Workspace deployments gain both halves: their runs now feed the crash-loop guard, and a wholly crash-looping fleet exits instead of respawning forever.

  On an engine checkout with no `pipelines` subcommand every tenant still boots exactly one `work` pipeline, spawned without the `--pipeline` flag that engine would die on. Boot lines name a pipeline as `<slug>:<pipeline>`.

- 4b08aa1: The slot broker learns to schedule pipelines (#421). Its cap is no longer a constant 1: it derives `max(concurrency)` across the live pipelines, so a tenant writing `pipelines.work.concurrency: 3` gets 3 instead of a silent 1, while every pipeline at the default still derives today's 1. `PHOEBE_MAX_CONCURRENT_AGENTS` replaces the derived number, winning even when it is lower, and a pipeline declaring more than the cap queues for it rather than being rewritten to fit — boot prints the cap, where it came from, and any such pipeline on one line. The number is recomputed only on a reconcile that reshapes pipelines, because a granted slot cannot be recalled.

  Two mechanisms answer the two shapes of starvation. A pipeline holding no slot with work waiting may hold one over the cap, bounded fleet-wide by `PHOEBE_SLOT_FLOOR_BUDGET` (default 1, `0` for a hard ceiling), so one 45-minute unit elsewhere cannot stall an intake pipeline for 45 minutes; a release gives the over-cap slot back before a regular one, and nothing is handed to a waiter while the cap is breached, so the breach never rolls forward. And `priority` now orders the queue: tenants take turns, a tenant's own pipelines are served highest-first with ties keeping their place, and the same ordering allocates the floor budget. Waiters are sorted when a slot is granted rather than when they queue, which is what makes `priority` hot — the supervisor re-reads it and a pipeline already waiting is reordered without relaunching anything.

  Grants are fungible on the wire. A pipeline may have several acquires outstanding, the supervisor answers each with the same untagged message, and the engine-side client resolves its own FIFO; a broker disconnect now rejects every one of them, so the pipeline stops admitting work and drains what is running. The wire format is unchanged.

### Patch Changes

- bef17a7: The slot broker's cross-tenant fairness rule now says what the code does (#458). #421 described it as round-robin over tenants; what ships is oldest-waiter-first, which matches rotation only while each tenant has at most one waiter queued. Rolling top-up ends that assumption, since one pipeline can queue several units in a single pass, and a tenant holding the two oldest waiters is then served for both before a tenant that asked later.

  That stands as the rule, with no rotation cursor added. A queue position is earned by asking early, `priority` never reaches past its own tenant, and the pipeline at the back of a long queue is moved by the slot floor, which grants a pipeline holding no slot at all one over the cap however long the queue is. Scheduling behaviour is unchanged; `pipelines.md`, `configuration.md`, `operating.md`, `workspace.md` and the broker's own module doc now state the rule, and two broker tests pin it.

- 3c46bc5: The feature-branch arm now survives its first live use. Three faults, one PR: the captured `gh` executor dropped the `input` option, so every `gh api --input -` write (feature-branch creation and native stacking) posted an empty body and drew a 422; the branch-creation catch read any 422 as "reference already exists", hiding that; and GitHub refuses a pull request whose head and base share a commit, so the draft integration PR could never open on a branch cut straight from the default branch. `createFeatureBranch` now probes for the branch, and when it is absent seeds it with one empty commit on the default branch's tree before opening the draft PR. Stdin is forwarded on both executor paths, and only "Reference already exists" is treated as the idempotent success.
- f2c34eb: The feature-closes sweep now treats a `Closes #N` line anywhere in the integration PR body as already said, not just one between the `phoebe:closes` markers, and reads a line a hand edit left trailing blanks on. Integration PR #430 carried three lines below the block — for stacked members #418, #422 and #423, whose PRs merged into the blocker branch `phoebe/issue-415` rather than the feature branch, so the sweep never saw them. Phoebe's own lines have always landed inside the markers and now have a test saying so; what could go wrong was the sweep later attributing one of those members and writing a second line for an issue the body already closed. `docs/feature-branches.md` notes both the stacked-member blind spot and the new rule.
- 9d84d85: Research record: how hatsu turns Slack into issues (docs/research/hatsu-slack-intake.md, issue #405). Read directly from JesusFilm/hatsu at a321d77: Socket Mode means no inbound ingress; push-to-wake, pull-to-read with events never trusted as content; two separately scoped Slack apps plus an app-level `connections:write` token; "runs constantly" is two systemd-supervised processes with only an optional 60 s silence sweep; dedup by re-derived state (no cursor, no seen-set) and idempotent effects; issue shaping is LLM work behind a ticket contract. Plus the Slack-platform limits any phoebe intake inherits (10 sockets/app, socket refreshes, 30k events/hour, HTTP's 3 s ack and disable-on-failure rules).
- 4b08aa1: One supervision loop and one slot broker for solo and workspace (#416). Solo deployments used to run a dedicated single-child loop with their own broker beside the fleet's; both arms now run on `superviseFleet`, with solo as a one-tenant fleet, and `phoebe boot` creates exactly one broker per container. Nothing an operator sees changes: a solo engine exit still ends the container with its own status, a solo fast crash still feeds the crash-loop guard on the same threshold, and the drain is verbatim — SIGTERM to every child in parallel, exit raced against the grace ceiling, SIGKILL on timeout.

  The two semantics that genuinely differed are now injected policy on the shared loop rather than a second code path: a `PipelineExitPolicy` says what a pipeline dying on its own means for the container, and `onRunEnd`/`onRunTick` carry the guard's bookkeeping. The arm still decides discovery and whether the child inherits the supervisor's ambient env; it no longer decides which loop runs. Groundwork for pipelines (#400), where the loop supervises a flat tenant × pipeline matrix.

- 4b08aa1: `docs/pipelines.md` is the home of the pipelines model (issue #428). It opens with who the page is for, then takes one section per design decision: what a pipeline is, declaring one and which of the six knobs cost a relaunch, supervision and the universality rule, units in flight, the two ceilings on concurrency, what a pipeline owns on disk, credentials per pipeline, the stale-state sweep, reading `phoebe list`, units the engine cannot see, and the intake example the framework was validated against — Slack-to-issues and AFK bug triage — walked end to end with the wake seam named and the connectors marked out of scope.

  Every other doc keeps the seam it already owns and gains a pointer. `configuration.md` stays the sole home of the six-knob field table; `work-kinds.md`'s intro and poll loop are now explicitly the view from inside one pipeline, and its kind-contract additions gain a patterns section covering draft handback, handover, label partitioning, the kind-owned quarantine filter, and self-checking factory prompts. `CONTEXT.md` gains Pipeline, Admission, In-flight set, Worktree lease, Declared key, Wedged, Stale and the engine log tag, and corrects Fleet, Engine, Work order, Cycle, Work unit and Drain for a world where a tenant is a matrix of pipelines rather than one loop.

- 31d3e99: Pipeline drains driven by a reconcile now race their graces together instead of one after another. The container-stop and engine-relaunch paths already fan out through `drainAll`, but the pipeline axis awaited `drain(record)` a pipeline at a time, so removing or relaunching N pipelines in one poll could serialize N drain graces — an hour each by default — with the stale-state sweep and every respawn waiting behind the sum. The drains a poll asks for are collected and joined with `Promise.all`; the sweep and the respawns still sit behind that join, because both are only sound once every pipeline the reconcile takes down is down.
- 57486ca: `--config`/`-c` and `--pipeline` now parse the same way in every subcommand (#460). Between them the two flags had seven hand-written copies, and the copies had drifted: `phoebe --pipeline --dry-run` read `--dry-run` as the pipeline name, where the engine's own `parsePipelineName` rejected it, and `--config --json` did the same to `--json` under `phoebe`, `phoebe upgrade` and `phoebe migrate`. The stricter reading wins everywhere — the next flag was never the value, and swallowing it dropped the flag that was actually typed — so a `-`-prefixed word is now refused, as is a `--config=` with nothing after it. One implementation, in `src/cli-flags.ts`; the parsers keep their own argv loops and their own unknown-argument errors.
- 070cd59: Solo boot lines name their pipeline (#457). #420 asked every `[phoebe] boot:` line to name a pipeline `<slug>:<pipeline>`, and only the workspace arm delivered it: solo's spawn failure read `engine failed to spawn`, and a solo pipeline dying produced no line at all.

  Both arms now report a spawn failure and a child exit through the same two functions, so neither can drift from the other or go quiet. Solo also takes its label from the `repoSlug` its root config declares — in solo that config _is_ the tenant's — instead of the null slug discovery leaves it with, so its lines read `acme/widget:work` rather than `/etc/phoebe:work`. That covers the slot-floor and cap lines too, which were already labelled and already degrading to the path. A config with no usable `repoSlug` keeps the path label; nothing about that field turns into a boot failure.

  Solo wires no `onPipelineChange`: its tenant fingerprint is a constant, so the pipeline matrix never reshapes mid-run and the handler would have nothing to report.

## 0.11.0

### Minor Changes

- f043d30: `conflicts` and `checks` now catch a PR up with its **own base** rather than always the default branch (#392). Every merge either kind runs — the agent-free `cleanMerge`, the tree `prWorkflow` primes for the agent, and the `conflict` prompt's instructions — read the base off `mergeInfo`, which now carries `baseRefName`. For an ordinary PR and for a feature's integration PR that is still the default branch, so nothing changes. For a feature **member**, whose base is `<branchPrefix>feature-<M>`, it is the feature branch — and that is the merge GitHub was reporting a conflict against all along. Merging the default branch there resolved a different merge, left the reported conflict in place, and grew the member's diff by however far `main` had moved. The `conflict` prompt names the base through a new `{{BASE_BRANCH}}` placeholder; it defaults to the default branch, so a tenant prompt override written against `{{DEFAULT_BRANCH}}` still renders unchanged.
- e603568: `phoebe doctor` gains two per-tenant checks: `labels` verifies that `readyLabel`, `processingLabel`, and `prOptOutLabel` exist in the repo (naming the missing ones and the exact `gh label create` fix for each); `prompt-drift` warns when a vendored issues prompt lacks the blocker-recording rule, so operators learn before their agents quarantine blocked issues instead of parking them.
- de82bf6: Engine applies `config.processingLabel` to the GitHub issue before handing it to the agent, and `selectIssue` / `unresolvedBlockerNumbers` filter out issues already carrying that label so a unit in flight is invisible to selection.
- ba55755: Feature base arm (#379): unblocked members of a live feature are routed onto `origin/<branchPrefix>feature-<M>` instead of the default branch, and their PRs target that branch. The first member creates the feature branch (idempotent on 422) and a draft integration PR via the GitHub REST API; subsequent members reuse both. `PHOEBE_BASE` and stacked routing bypass the arm. `IssueGraphNode` and `Feature` now carry a `title` field so the integration PR is named after the parent issue without an extra API call.
- d8b1ae8: `conflicts` now keeps a live feature branch current with the default branch (#382). A feature branch is long-lived by construction, so `main` moves under it — and a branch that has merely fallen behind conflicts with nothing yet, which means no mergeability read would ever nominate it. The kind therefore selects a feature's integration PR on distance from the default branch instead, then works it down the path it already had: the agent-free clean merge, the `conflict` prompt when that dirties, the `prHead` + `mainHead` watermark when neither resolves it. A caught-up branch is zero commits behind, so it drops out the moment the merge lands. `featureBranchCatchUp: false` retires the catch-up tenant-wide; `ready-for-human` on one integration PR takes that feature out of scope on its own. `reviews`, meanwhile, never selects an integration PR at all: review activity there is a human reviewing the whole feature, and answering it would be Phoebe reviewing the human's review of Phoebe.
- 8c9f0de: Two config fields for the feature-branch arm (#341): `featureLabel` (default `phoebe:feature`, env `PHOEBE_FEATURE_LABEL`) is the opt-in label a parent issue wears to put its children on one branch, and `featureBranchCatchUp` (default `true`, env `PHOEBE_FEATURE_BRANCH_CATCH_UP`) governs whether the `conflicts` kind keeps a live feature branch current with the default branch. Both are additive with behaviour-preserving defaults, and the env overlay gains boolean support — validated as `true`/`false` so a typo cannot silently switch a janitor off.
- 91cfa9b: Each cycle, Phoebe now maintains a delimited `Closes #N` block in a feature's integration PR body, one line per member PR that has merged into the feature branch. GitHub honours closing keywords only on a PR bound for the default branch, so this is what makes merging the integration PR close the whole set of member issues at once — at the moment the work reaches the default branch, not while it sits on a branch. The sweep only ever appends, so a human's own prose in that body survives it.
- 9e929bd: Feature membership resolution for the feature-branch arm (#341): given an issue, the engine can now name the live feature it belongs to. The walk climbs GitHub's native sub-issue parent chain to the nearest ancestor wearing `featureLabel`, falling back per hop to a hand-authored `Part of #M` in the body (configurable as `partOfPattern`, env `PHOEBE_PART_OF_PATTERN`), and names the branch `<branchPrefix>feature-<M>`. A feature stops resolving once its integration PR is merged or closed, or its parent issue closes, so stragglers become ordinary tickets again and a late one never resurrects a merged branch. Reads are memoized per cycle — siblings share one walk — and a failed read leaves that issue unaffiliated rather than ending the cycle. Nothing routes on the answer yet; that is the base arm itself.
- 50b5216: The janitors now see feature-branch members (#341). Each cycle's PR listing covers the default branch as before, plus the branch of every live feature — one `gh pr list` per feature, all of it through the same scope filter. A member PR with red CI, a conflict, or unresolved review feedback is picked up like any other PR, where before it was invisible: nothing merges a member PR that nobody fixes, so the whole feature stalled in silence. A feature retires when its integration PR merges or closes, and `prOptOutLabel` on that PR now takes the feature's members out of scope with it, which is what makes the label the per-feature opt-out the config docs promise.
- cf76f20: Stack inside a feature, wait across its boundary (#383): base resolution now reads the feature membership of the blocker as well as the issue. Two members of one feature stack as before, with the stack floored on the feature branch instead of the default branch, and the member's resolution carries its feature. A dependency that crosses the boundary — a member blocked by an outsider, or an outsider blocked by a member — is skipped until the blocker's work reaches the branch the dependent is built on; the idle log names it. When the Stacks API cannot express the stack, a member's PR keeps its base rather than being retargeted onto the default branch, which would take the work off the feature branch; the ⛓️ banner names the branch an early merge would pollute. The stale-stack sweep retargets a member back onto its feature branch for the same reason.
- 140bdbc: Each cycle sweeps open issues that carry `processingLabel` but have no open or merged Phoebe PR. The sweep removes the stale claim and puts the issue back in the queue, so a killed or crashed run cannot strand an issue indefinitely.
- bacab7b: The stranded-unit sweep now owns the unproductive-run counter for issue-shaped units, applying `phoebe:quarantined` after K runs that produce no PR — not just timeouts. `recordUnitTimeout` narrows to PR-shaped units (conflicts, checks, reviews), eliminating the double-count that existed when an issue both timed out and was found stranded. The escalation comment for quarantined issues now says "N consecutive runs produced no PR" instead of claiming a timeout. `maxUnitTimeouts` is renamed `maxUnproductiveRuns` (config field and `PHOEBE_MAX_UNPRODUCTIVE_RUNS` env var); the old names work as deprecated aliases and a `phoebe migrate` step rewrites them.

### Patch Changes

- 925957d: `docs/feature-branches.md` documents the whole feature-branch arm in one place (#384): when a group of tickets earns its own integration branch and when direct-to-main or a stacked PR is still the right answer, the `phoebe:feature` opt-in that only a human applies, how membership is inherited through GitHub's sub-issue link (with `Part of #M` as the hand-authoring fallback, and research children riding the branch like any other member), the branch and draft integration PR Phoebe creates, the merges it never makes, why a member PR's `Closes #N` fires on nothing and how the integration PR body closes the set instead, what the janitors do with members and with the integration PR, and how a feature retires or is cancelled. `preparing-work.md` points at it as the third thing a map can produce, `work-kinds.md` as the third base-resolution arm, and `operating.md` carries the label and the cancel lever.

## 0.10.0

### Minor Changes

- e9fbafa: Modular work kinds (map #303): a work kind is now one self-contained definition object — name, prompt, eligibility, reporting, and a `fetch`/`select`/`run` triple — registered in a single registry the engine walks. The five built-ins are re-expressed on the contract, and a tenant can author its own kinds under `workKinds.custom.<name>` (inline, a module path, or `{ module, options }`), which the engine treats identically to built-ins: `workOrder`, `workKinds` tuning blocks, `PHOEBE_<KIND>_*` env vars, quarantine, slots, deadlines, and the prompt-existence check all apply uniformly (the run deadline bounds the agent spawn, not arbitrary kind code — a kind times out its own waits). Kind modules use type-only imports from `phoebe-agent` (`satisfies WorkKindDefinition`); everything a kind can do arrives on `ctx`. Work units are now opaque with a structural `ref` (`pr:123` / `issue:88`) — unit event lines and `phoebe list` show `conflicts pr:123` where they used to show `conflicts #123`. See `docs/work-kinds.md` → "Writing your own kind" and `examples/custom-kind/`. The scratch workspace `ctx.workspace.dir` is prepared on first read, so a kind that builds its own worktrees pays nothing for one it never uses.
- 23d889b: Bound a work kind's `run` under the whole-unit deadline (#359): the run budget now races against the entire `definition.run`, not just the agent spawn. A custom kind that hangs outside `ctx.agent.*` — an unbounded fetch, a poll loop, a `while (true)` — now triggers `RunTimeoutError`, releases its concurrency slot, and reaches the quarantine accounting path exactly like a built-in timeout. `WorkKindRunCtx` gains `signal: AbortSignal`, which fires when the budget expires; cooperative kinds pass it to async operations or poll `signal.aborted` to stop early. Each `ctx.agent.*` helper automatically passes the signal to the agent subprocess, so the child process is killed on expiry wherever in `run` the call sits.
- cf96006: The engine's credentials no longer ride into toolchain spawns. `installCommand` runs in a worktree that may sit at a PR branch head, where the branch's install hooks execute as the engine's child — its environment now drops `GH_TOKEN`, `GH_APP_ID`/`GH_APP_PRIVATE_KEY`, and every configured provider API key while still inheriting the operator's toolchain env whole (registry tokens, proxies, `NODE_OPTIONS`). The prompt `` !`cmd` `` expansions keep `GH_TOKEN` — the shipped templates open with `gh` calls — but likewise stop seeing provider keys. An install that needs GitHub auth of its own (private git dependencies, GitHub Packages) must bring a dedicated token; the engine's minted credential is not it. `docs/trust.md` gains "The config is code": loading the config or a custom kind module is executing it, why an unmerged PR can't smuggle a kind in, and what `prScope` actually bounds.

### Patch Changes

- e8ad7b3: Fix migrate post-apply validation falsely reverting workspace-root migrations.

  `validateUserConfig` now skips the five tenant-field checks (`repoSlug`, `repoUrl`, `installCommand`, `checkCommand`, `testCommand`) when a `workspace` block is present. A workspace-root config carries that block instead of those fields by design, so demanding them was always wrong. The root preexisting-invalid probe is fixed as a consequence.

- 29cec29: Design record: the Slack bug-channel responder sketch (docs/research/slack-responder-sketch.md). A paper exercise against the modular work-kinds contract (map #303) that names the v1 extension points — workspace `none`/`readonly`, kind-declared credentials, non-GitHub work sources, and the agent tool surface — and feeds one amendment back into the contract: work units gain an optional structural `github` target so the engine's timeout/quarantine write path survives opaque units without parsing refs.
- 55f8886: Fix stale-stack sweep to retarget every orphaned stack member, not only the PR whose blocker completed (#360): the GitHub stacks `unstack` endpoint dissolves the whole stack, leaving all other members with stale Phoebe-branch bases. The sweep now falls through to `retargetPr` when `unstackPr` reports `not-in-stack`, so a PR whose stack was dissolved earlier in the same cycle (or in a prior one) still gets moved onto the default branch when its blocker has completed.

## 0.9.0

### Minor Changes

- 15c20b3: Add a stale-stack sweep that unblocks a natively stacked PR when its blocker issue closes as completed without merging a Phoebe PR. The sweep detects the dead stack layer each cycle, calls the GitHub Stacks unstack endpoint, and retargets the dependent PR onto the default branch.
- 2ee8825: Upgrade TypeScript from 5.x to 7.0.2, the stable native Go compiler. The typecheck CI gate now runs the Go-based `tsc`, which is ~10× faster than the old compiler. No source changes were needed — `erasableSyntaxOnly`, which the codebase already enforced, is exactly what TypeScript 7 assumes. `vite-plus` is bumped to `0.3.0` alongside it, as that release adds TypeScript 7 to the peer-dependency range.

### Patch Changes

- dac8c9b: Warn at boot when the resolved login differs from the author on Phoebe's own newest unit-marker comment. A token swap, GitHub App identity change, or misconfigured `PHOEBE_GH_LOGIN` makes every marker Phoebe posts read as foreign activity, silently resetting the quarantine counter every rotation so quarantine never fires. The cross-check is best-effort — a lookup failure logs and boot continues. The mismatch decision is a pure function (`loginMismatchWarning`) with direct unit tests covering match, mismatch, no marker history, and deleted author.
- b43ee63: Retry transient GitHub failures with backoff instead of failing the cycle. Captured `gh` calls that die with a 5xx or a network-level error (connection reset, TLS timeout, the GraphQL server-error catch-all) now retry twice, 2s then 8s, before the error propagates; rate-limit and permission failures still fail immediately, since a few seconds of waiting can't fix either. `git fetch origin` retries on any failure — a fetch is idempotent, and a GitHub 504 mid-negotiation used to cost a whole cycle or an engine restart. Writes with inherited stdio (comments, labels, `pr create`) are deliberately not retried: there is no captured stderr to classify, and a blind re-send after an ambiguous failure could double-post.
- 6a1af83: Base resolution and comment templates now use `config.defaultBranch` instead of hardcoded `origin/main`.
- 4bbf508: `workKinds` blocks can now set `effort: null` to suppress the effort flag for that kind even when `defaultEfforts` names one for the active provider. Previously the only escape from a global effort default was to drop `defaultEfforts` entirely and repeat the setting in every other block — an impossible tradeoff when one kind runs a model that has no effort knob (e.g. `claude-haiku-4-5`). A per-kind env var (`PHOEBE_<KIND>_EFFORT`) still wins over the null clear.

## 0.8.2

### Patch Changes

- 333b201: `phoebe upgrade` now runs the _target_ checkout's migrations, not the current pin's. `upgradeEngineHalf` handed `runMigrations` the config's existing engine source verbatim, so the materialize step fetched the old ref and spawned _its_ `phoebe migrate` — the upgrade gate was exercising the code being upgraded away from. Any deployment pinned to a ref whose migrate cannot load (v0.7.x–v0.8.0's parameter property under strip-only stripping) was stuck: every upgrade re-ran the broken old migrate and refused the flip, no matter how fixed the target release was.

## 0.8.1

### Patch Changes

- 61f24eb: Replaces the constructor parameter property in `ConfigRefusal` with an explicit field so `phoebe migrate` loads under Node's strip-only type stripping. Parameter properties are the one TypeScript construct in the codebase strip-only mode rejects, and `config-handle.ts` sits on the migrate import path — so every `phoebe upgrade` failed its migration gate with "TypeScript parameter property is not supported in strip-only mode" and refused to flip `engine.ref`.
- 462b07e: Corrects the documented mechanism behind the `chmod 0711` node guard: the kernel makes an exec of an unreadable binary non-dumpable (`would_dump()` in `fs/exec.c`), not `AT_SECURE`, which stays `0` for a plain unprivileged exec. Verified against the shipped image — the same-uid environ read really is denied. `trust.md` now also states the residual the old text omitted: readable helpers (`git`, `gh`, shells) spawned with secrets in their environment run dumpable, so the guard narrows in-memory exposure to those helper windows rather than eliminating it.

## 0.8.0

### Minor Changes

- 7f8f1f6: `phoebe upgrade --cli` and `--both` now rewrite the `ARG PHOEBE_AGENT_VERSION` pin in `container/Dockerfile` for container deployments and print the `docker build` command to apply it. `npm install -g` on the host does nothing to the baked image, so the pin has to change in the Dockerfile. `--check` and `--json` report the Dockerfile pin as the effective CLI version (`cli.source: "dockerfile"`). Unpinned Dockerfiles and host deployments are unchanged.
- b2baac5: `phoebe doctor` now checks the launcher version against `phoebe.minBootstrap`. A launcher below the engine's declared floor deadlocks the deployment — boot throws on startup and no work runs. Doctor names both versions, explains the situation plainly, and gives the one-line fix. No floor declared means the check does not apply.
- e1bb94f: Engines can now declare a minimum bootstrapper version via `phoebe.minBootstrap` in their `package.json`. Boot reads the field after checkout and throws immediately if the running launcher falls below the floor, naming both versions and the steps to fix it. Engines whose `package.json` is absent, unparseable, or missing the field keep working with any launcher.
- c488285: Stacked work rides GitHub's native stacked pull requests (#311). A PR opened
  for an issue blocked by an open blocker PR now targets the blocker's branch and
  is added to the blocker's stack — created when the blocker has none — so merge
  ordering, post-merge rebase, and retargeting are GitHub's job instead of a
  ⛓️ do-not-merge banner and a lazy catch-up merge.

  The agent's own `gh pr create` (issues prompt, step 7) targets the same base
  via a new `{{PR_BASE}}` placeholder, so both creation routes produce the
  stack's shape. A blocker buried under another open layer is not joined —
  `/add` appends to the top, which would stack the PR on a sibling it does not
  build on — and falls back instead.

  The Stacks API is a public preview, so unavailability is an outcome rather
  than an error: when the PR cannot be stacked, the ⛓️ do-not-merge banner is
  posted as a comment (once) and the PR is retargeted onto the default branch,
  which is the flow as it was. The PR body's strong warning became a neutral
  "stacked on" note either way, because the body is written before the outcome
  is known.

- d9684bc: New `workKinds` config field (#300): each work kind can carry its own `provider`, `model`, and `effort`, falling back to the repo-level defaults when unset, plus per-kind env variants of the runtime trio (`PHOEBE_<KIND>_AGENT` / `_MODEL` / `_EFFORT`). Each knob resolves independently — per-kind env → per-kind config → global env → repo defaults — and a provider-mismatch guard keeps a block's `model`/`effort` silent when the run's effective provider differs from the one the block speaks for. Unknown kind keys, provider values, and knob names are boot-time config errors.

### Patch Changes

- d36116d: Adds migration m003: lifts the bootstrapper version pin in `container/Dockerfile` from a hardcoded install line to a named `ARG PHOEBE_AGENT_VERSION`, making it overridable at build time with `--build-arg` and reachable by bump automation without a regex over prose.
- 856dd71: Credential lease requests now time out after 60 seconds. A supervisor that connects but never responds no longer stalls its tenant indefinitely — the affected cycle is skipped and normal polling resumes.
- 5f63082: Adds the `WorkSource`/`CycleRecord` seam design record (`docs/research/cycle-record-seam.md`):
  motivating defect (#290), five-to-three representation count, failure contract, and origin-hub
  collaborator. `CONTEXT.md` gains **Work source** and **Cycle record** glossary entries;
  `docs/research/engine-runtime-seam.md` notes that its "No WorkSource reshape" non-goal is now
  superseded by the new record.
- 9b98cae: Extracts all cycle-gather logic from `src/main.ts` into `src/cycle-work-source.ts`
  (`WorkSource` / `CycleRecord`) and wires `workSource.gatherCycle(fetchKinds)` into
  `createEngine`'s run loop. The only behaviour change: issue bodies are now fetched through
  a single cycle-scoped read-through cache (`Map<number, string>` local to each `gatherCycle`
  call) instead of per-kind maps merged after the fact — fixing the duplicate-fetch bug (#290)
  so the same body is never requested twice in one cycle regardless of how many kinds reference
  the same PR.
- bea02f7: The post-stamp push after `appendTrailerToCommits` now uses `--force-with-lease`. The rebase that stamps co-author trailers rewrites every SHA, so the plain push that followed was always rejected as non-fast-forward — the co-author credit was silently lost. The lease still surfaces any concurrent writer rather than silently overwriting them.
- 57178b7: Replaces the `KINDS` registry object in `src/main.ts` with a `switch` on `picked.kind`, letting the compiler narrow each branch to the concrete payload type and eliminating five unchecked casts. No behaviour change.
- efa94c6: Issue bodies survive every work order. A cycle gathers issue bodies per work
  kind and merges them into one map, which the stack selectors then read to tell a
  real conflict or a real CI failure from an expected divergence. The `conflicts`
  kind assigned that map where `checks` and `reviews` merged into it, so any
  `workOrder` fetching conflicts second discarded every body gathered before it.

  A body the selectors cannot find reads as "not stacked", so the effect was a
  pull request stacked on an open blocker being worked instead of left alone —
  its divergence from the base branch treated as something to fix. The shipped
  default order hides this, because conflicts fetches first into a map that is
  empty anyway; only a reordered `workOrder` reaches it.

  Every kind that gathers issue bodies now merges, and the map is a `const` so
  assigning over it is a compile error rather than a silent loss.

- deab09f: Correct the PAT rate-limit model in github-app-mode.md. Fine-grained PATs share
  their owner's 5,000 req/hr budget rather than each carrying an independent
  allowance. The App arm's GraphQL budget scales to 12,500 points/hr for standard
  installations (REST also 12,500 req/hr) and 10,000 points/hr for Enterprise
  Cloud (REST 15,000 req/hr), making it the better choice for multi-tenant fleets.

## 0.7.1

### Patch Changes

- 2caa78e: A comment with no author is nobody's, not Phoebe's (#282). GitHub reports a
  deleted account as a null comment author, and every login the engine read
  coerced that to `""` — which is also what an unresolved Phoebe login used to be.
  The two "missing"s were the same value, so a ghost's comment could compare equal
  to "Phoebe posted this", and the timeout counter's reset-on-activity signal was
  lost with it.

  A missing author is now `null`, which is nobody's login and can never equal
  anyone's, and there is no placeholder Phoebe login at all: `resolvePhoebeLogin`
  resolves one wherever a comparison needs it, so `""` never reaches a comparison
  from either side. The one place two nullable logins do meet — skipping a PR
  author's own review comments — guards explicitly, so a ghost reviewer's comment
  on a ghost-authored PR is still the review feedback it plainly is, rather than
  being silently attributed to the PR's author and never worked.

- caa6ec1: The idle-cycle report now follows this tenant's `workOrder` (#282). Selection and
  the report were two separate walks over the work kinds — the loop asking
  `selectFirstWorkUnit`, and the reporter re-walking them in a hardcoded order of
  its own — so on any `workOrder` other than the hardcoded one they could name
  different kinds. An operator could be told "3 ready-for-agent issue(s) but none
  workable" about a cycle whose first kind was `conflicts` and whose conflicting
  PRs were never mentioned.

  `selectFirstWorkUnit` now returns the unit it picked together with a record of
  what each kind it walked passed over and why, and the report renders that record.
  There is one walk, so the report can only describe the cycle that actually
  happened. The lines themselves are unchanged; their order now matches
  `workOrder`, and a kind the walk never reached is no longer reported on.

## 0.7.0

### Minor Changes

- e23cbd0: Credit the issue author on Phoebe's commits (#198). On the issue-to-PR path
  (`issues` and `research` units) the engine now appends
  `Co-authored-by: <login> <id>+<login>@users.noreply.github.com` — the issue's
  author — to every commit it pushes for that unit, so the human who filed the
  ticket gets contribution-graph credit for the work it produced. The trailer is
  applied by the engine after the agent runs and before the push (a message-only
  rewrite of the unit's own commits), so operator prompt overrides need no change.

  Policy, decided here: it applies to every issue Phoebe works — applying
  `readyLabel` is already a maintainer's deliberate act — and never to the janitor
  kinds (`conflicts` / `checks` / `reviews`), which have no single requester. Bots
  and deleted accounts are never credited. Credit is best-effort: a failed author
  lookup, a merge commit in the range, or a failed rewrite leaves the commits
  exactly as the agent made them and logs why.

  New config field `creditIssueAuthor` (default `true`). Set it to `false` on a
  repo where a drive-by reporter's name on agent-written code would read as
  misattribution rather than credit. The opt-out is the operator's only — there
  is deliberately no per-issue or per-author switch.

- b988d95: New bootstrapper-only config block `deployment` (#260, #261) for deployments
  that do not run under Phoebe's Compose driver — Podman, a systemd unit, a
  remote host, anything with its own start/stop incantation:

  ```ts
  deployment: {
    startCommand: "podman compose -f container/compose.yml up -d",
    stopCommand: "podman compose -f container/compose.yml down",
    stopNowCommand: "podman compose -f container/compose.yml down -t 1", // optional
  }
  ```

  When the block is present, `phoebe start` runs `startCommand` and `phoebe stop`
  runs `stopCommand` (`--now` runs `stopNowCommand`, falling back to
  `stopCommand`) via `/bin/sh` with inherited stdio, and skips the docker-on-PATH
  check, Compose discovery, settle wait, and killed-mid-run detection that belong
  to the Compose path. `--build` warns and is a no-op. `startCommand` and
  `stopCommand` must be declared together; a half-declared block or a blank
  `stopNowCommand` is a config error. Like `engine` / `workspace` / `configDir`,
  `resolveConfig` drops the block — the engine never sees it.

  **Nothing changes when the block is absent** — `phoebe start` / `phoebe stop`
  drive `container/compose.yml` exactly as in 0.6.0.

- b988d95: New config field `disabled` (default `false`) — the human off-switch for a
  tenant (#202). Set `disabled: true` in a repo's `phoebe.config.ts` and its
  engine stops dispatching work at the top of the next poll: a run already in
  flight finishes, nothing new starts, and any quarantined work units are
  cleared so the tenant comes back clean when re-enabled. The child keeps
  running (so re-enabling is a config edit, not a restart), and `phoebe list`
  shows a `(disabled)` suffix (`disabled: boolean` in `--json`) while
  `phoebe doctor` reports it as an informational `ok` check.
- 52eaec2: New bootstrapper-only config field `gitIdentity` (#199): a repo declares how its
  commits are attributed — `gitIdentity: { name, email }` in `phoebe.config.ts` —
  instead of every deployment that adopts it restating the four `GIT_AUTHOR_*` /
  `GIT_COMMITTER_*` vars in a `.env`. A name and an email are not secrets and are
  repo-scoped, which is exactly the class of fact `phoebe.config.ts` is for.

  **The precedence ladder, decided here** (the objection #161 raised when it
  declined the field). Later wins: the supervisor's deployment-global `GIT_*` <
  the `app` arm's bot fallback < `gitIdentity` < the tenant's own `.env`. The
  config field outranks anything said deployment-wide and is outranked by anything
  said about that tenant specifically, per variable. Nothing moves for existing
  deployments: a `.env` that sets an identity today still wins, and a repo that
  declares nothing gets a byte-for-byte unchanged child env. In solo there is no
  deployment-global rung — the container env _is_ the single tenant's env-file, so
  it wins and the field fills the gaps; where it does, boot logs a line naming the
  vars it overrode, so a declaration cannot go quietly inert.

  Both halves are required — #161 established the email must be exact for
  GitHub's commit→account linkage, so a name-only field would look like it worked
  and attribute nothing — and the pair sets all four vars; author and committer
  are not separately expressible. A malformed value fails the tenant
  (skip-and-warn in a fleet, a hard boot error in solo) rather than silently
  falling back to the deployment's identity.

  Read by the bootstrapper only, like `engine` / `workspace` / `configDir`:
  `resolveConfig` drops it and the engine sees only the env vars the supervisor
  sets from it. Editing the field relaunches that tenant's child with the new
  identity at the next work-unit boundary, no container restart.

- b988d95: GitHub App mode: a deployment can now authenticate to GitHub as an installed
  GitHub App instead of carrying a fine-grained PAT per tenant (#155). Set
  `GH_APP_ID` and `GH_APP_PRIVATE_KEY` (base64-encoded PEM) in the
  deployment `.env` and leave a tenant's `GH_TOKEN` blank; the supervisor mints a
  short-lived installation token for that tenant's repo — narrowed to that one
  repository and the five onboarding permissions — and hands it to the engine
  child. Tokens are refreshed before expiry and re-delivered at the next
  work-unit boundary; a mint failure puts that tenant on hold without touching
  its siblings. The App's private key never reaches an agent process, and in a
  fleet never reaches an engine child; a solo engine child holds it by design,
  since it mints its own token. See
  `docs/github-app-mode.md` for registration, cost, and the per-tenant rate-limit
  budget.

  Every tenant resolves to one of two **credential arms** — `pat` (its own
  `GH_TOKEN`) or `app` — and mixed fleets are supported. The arm is now visible
  across the CLI: `phoebe boot` logs a per-arm tally, `phoebe list` shows an
  `arm:` column (also in `--json`), `phoebe doctor` checks each tenant by its arm
  (an App-arm tenant with no `GH_TOKEN` is healthy, not broken; the arm is only
  determinable inside the container, so an unverifiable check reports `unknown`
  and never fails `--check`), and `scripts/verify-tenant-token.mjs` verifies App
  installations by their granted permissions.

  Along the way, solo deployments gain what fleets already had: the engine child
  runs on an IPC channel with a slot broker, so `PHOEBE_MAX_CONCURRENT_AGENTS`
  now has its documented meaning in solo (default cap 1 — no behaviour change
  unless you raise it), and the engine leases its credential over that channel at
  the top of each poll instead of reading a fixed env var.

  **Nothing changes for existing PAT deployments.** A tenant with a `GH_TOKEN`
  never mints; the PAT arm remains the recommended solo default and is not
  deprecated. App mode is new in this release and has not yet been run in
  Phoebe's own dogfood deployment — treat it accordingly. Existing deployments that want the App arm need the two new
  variables in the deployment `.env` — see `docs/github-app-mode.md` §7 for the
  migration and `docs/configuration.md` for the variable reference.

- b988d95: New verb `phoebe migrate`, and `phoebe upgrade` runs migrations for you (#177).
  A **deployment migration** is a small, idempotent, engine-owned reshaping of
  the files a deployment carries — a prompt file the engine now expects, a work
  kind that should be in `workOrder` — so that moving to a newer engine no longer
  depends on an operator reading the changelog and editing by hand.

  - `phoebe migrate` walks the deployment (solo root, or workspace root plus
    every tenant), applies each registered migration that detects as applicable,
    and prints per-directory verdicts (`migrated` · `up-to-date` · `manual` ·
    `failed` · `reverted` · `skipped` · `invalid`) with the paths it wrote so
    you can review and commit them. Writes are staged and flushed only after a
    migration succeeds, create-if-absent files are written no-clobber, and a
    failure mid-flush or in post-apply validation reverts what was written.
    Dirty tenant trees are skipped, not overwritten.
  - `phoebe migrate --check` previews the walk with every write suppressed and
    exits 1 when anything is pending, for scripted pipelines.
  - `phoebe migrate --json` (with or without `--check`) emits a stable,
    additive-only envelope — documented in `docs/upgrading.md`.
  - `phoebe upgrade` now materialises the **target** checkout and runs _its_
    `migrate` before flipping `engine.ref`, so new code migrates old artifacts and
    a failed migration aborts the upgrade with the pin untouched. `upgrade
--check` is unchanged.

  **What changes for existing deployments.** `phoebe upgrade` may now leave
  uncommitted, reviewable edits in your deployment repos (a scaffolded prompt
  file, a `workOrder` entry) — review and commit them; nothing is pushed for you.
  A migration that fails aborts the upgrade with `engine.ref` untouched. This
  runs only for `engine.source: "github"` deployments: a `source: "local"`
  deployment does not go through the materialise-and-migrate step and must run
  `phoebe migrate` by hand after moving its checkout.

  Two migrations ship in this release: scaffold a missing
  `prompts/research-prompt.md`, and append `"research"` to `workOrder` where it
  is absent. Both are no-ops on a deployment that already has them.

  Config edits are made by a parser-based substrate (a vendored `@babel/parser`
  bundle, MIT) that splices only the bytes it changes and refuses — rather than
  guesses — on config shapes it cannot edit safely (spread, shorthand,
  computed keys, non-literal values, and so on); a refusal reports `manual` with
  the reason. `docs/migrations.md` covers writing migrations, the supported
  config forms, and the closed refusal set.

### Patch Changes

- b988d95: Agent log lines now carry the repo slug in a multi-tenant container:
  `[owner/repo:provider]` (and `[owner/repo:provider:stderr]`) instead of the
  bare `[provider]`, so interleaved agent output is attributable to a tenant.
  `docs/operating.md` is corrected to describe the actual `[<slug>:<command>]`
  prefix shape.
- a25a428: A blocker issue closed as **completed** now satisfies the block (#219). Blocker
  resolution used to ask only "is there a PR on `<branchPrefix>issue-<N>`?", so
  work that landed outside the prefix — a human's `wheat/issue-497`, another
  tool's branch — was indistinguishable from work nobody had started, and every
  dependent issue was skipped forever. `resolveWorktreeBase` gains a third arm
  after the open- and merged-PR arms: `CLOSED`/`COMPLETED` blocker → base
  `origin/main`, unstacked. `NOT_PLANNED` deliberately does not count; an
  abandoned blocker leaves the dependent on unbuilt ground.

  The `gh issue view` behind it is lazy — it fires only when both PR lookups come
  back empty, so every blocker with a Phoebe PR keeps the two calls per cycle it
  costs today and only a blocker Phoebe cannot see pays a third. A failure on it
  is caught the way `buildBlockerStates` already catches blocker-state failures
  (warn, treat as unsatisfied, retry next cycle).

  The idle line also names the blockers now — `3 ready-for-agent issue(s) but none
workable this cycle (waiting on blockers #497, #498)` — instead of a bare count
  that read the same whether the wait was legitimate or a permanent stall.

- b988d95: A GitHub rate-limit 403 is now reported as one, not as a permission failure
  (#201). Failed `gh` calls are classified from their stderr — `rate limit` vs
  `Resource not accessible by …` — and a rate-limit hit is rethrown as
  `GitHub rate limit exhausted (graphql|core) — resets at <time>`, with the reset
  time fetched from `/rate_limit` (which does not count against the primary
  quota). Operators reading
  the log can now tell "wait" from "fix the token".
- eec9021: Mask the deployment env-file inside the container so tenant engine children
  cannot read the deployment `GH_TOKEN` off disk.

  The deployment root is mounted read-only at `/etc/phoebe`, which includes the
  `.env` Compose uses as its `--env-file` input. Every tenant engine child (same
  uid 10001) could `cat /etc/phoebe/.env` and recover the credential, defeating
  the deny-by-default env allowlist in `bootstrap/engine-child-env.ts`.

  Fix: add `- /dev/null:/etc/phoebe/.env:ro` to `container/compose.yml`. Compose
  reads the real file before the container starts; inside the container the path
  resolves to empty. The dogfood compose (`/.phoebe/container/compose.yml`) gets
  the equivalent mask at `/opt/phoebe-engine/.phoebe/.env`.

  - `docs/trust.md`: clarify the deployment env-file is not part of the accepted
    at-rest residual — only sibling tenant `.env` files remain readable.
  - `docs/upgrading.md`: add a one-time step for existing deployments to add the
    mount by hand and restart.

- b988d95: Rotate a tenant's PAT without a relaunch (#205). Editing only `GH_TOKEN` in a
  tenant's `.env` no longer drains and respawns that tenant's engine child: the
  supervisor answers each credential lease with the token as it currently is on
  disk, and the engine picks it up at its next poll. Every other `.env` value
  still triggers the relaunch (they are frozen into the child's env at spawn).
  Removing or blanking `GH_TOKEN` also relaunches, so an absent token cannot
  linger in a running child.
- 95cc93c: Teach `phoebe start` / `phoebe stop` at the three sites where the long compose
  incantations lived.

  - `phoebe upgrade --cli` now tells operators to run `phoebe start --build` instead
    of the raw `docker compose --env-file ../.env build && docker compose --env-file
../.env up -d` pair.
  - `docs/upgrading.md` leads with `phoebe start [--build]` / `phoebe stop` for
    image rebuilds, the one-time chown step, and the multi-tenant clean-break
    upgrade. Raw compose is kept as a documented fallback with the `--env-file`
    explanation intact.
  - The `container/compose.yml` template header teaches `phoebe start`,
    `phoebe stop`, and `phoebe start --build` as the primary lifecycle commands.

- b988d95: Fewer GitHub calls per poll cycle (#200). The open-PR list is fetched once per
  cycle and shared by the `conflicts`, `checks`, and `reviews` kinds, and each
  PR's merge-info is fetched once (with the existing `UNKNOWN`-mergeability retry)
  instead of once per kind. Behaviour is unchanged; a fleet's per-tenant API
  budget stretches further, which matters most under App-installation rate
  limits.
- 4349cc9: Make the supervisor non-dumpable in the consumer image — chmod 0711 the system node.

  `templates/container/Dockerfile` now applies `chmod 0711 "$(command -v node)"` unconditionally,
  matching the dogfood image's long-standing deviation. The supervisor (`phoebe boot`) and every
  engine child run on this system node; without the execute-only bit, those long-lived processes
  holding `GH_TOKEN` stayed dumpable and a same-uid sibling could read `/proc/<pid>/environ`. The
  dogfood has run exactly this in production — evidence it does not break the shebang shims or
  execute-only ELF loading.

  `docs/trust.md` updated: the "what is isolated" list now names both the vendored cursor node
  (protecting the agent process) and the system node (protecting the supervisor and engine
  children), so the full non-dumpable set is documented.

  `docs/upgrading.md` adds a one-time image-rebuild note for existing deployments that predate
  this change.

## 0.6.0

### Minor Changes

- 1de2e41: Reasoning effort is now configurable per provider. `defaultEfforts` sits beside
  `defaultModels` in `phoebe.config.ts` and is merged the same key-by-key way, so
  `defaultEfforts: { claude: "low" }` sets a level without restating the rest;
  `PHOEBE_EFFORT` overrides the active provider's entry for one run.

  Only the `claude` provider maps it today — to `--effort`, one of `low`,
  `medium`, `high`, `xhigh`, `max`. `cursor` and `codex` have no equivalent knob
  and ignore it.

  **Nothing changes for existing deployments.** The default is empty rather than a
  level, so a provider with no entry is invoked with no effort flag at all and
  keeps its CLI's own default — the behaviour before this change.

- 08048b2: `phoebe start [--build]` brings the deployment container up detached from the
  host. It reuses the Compose discovery and injectable command runner from
  `phoebe stop` (#186), does not rebuild an existing image unless `--build` is
  passed, confirms the container stayed up after a short settle wait, and returns
  to the prompt pointing at how to follow the logs.
- b104f8e: `phoebe stop [--now]` drains and stops the deployment container from the host.
  It resolves `container/compose.yml` from the current directory (no upward walk),
  passes the deployment `.env` only when present, blocks for up to the fleet
  supervisor's 1h drain grace (or 1s with `--now`), streams Compose progress, and
  warns loudly when the container was SIGKILLed mid-run. Shared Compose discovery
  and an injectable command runner land here for `phoebe start` (#187) to reuse.

### Patch Changes

- 78227a3: The scaffolded `container/compose.yml` now sets `stop_grace_period: 1h` so
  `docker compose stop` gives the engine its full drain window (finish the work
  unit in flight, start no new one) instead of Compose's 10-second default, which
  was SIGKILLing mid-run. The value matches the fleet supervisor's
  `DEFAULT_DRAIN_TIMEOUT_MS`.

  **Existing deployments are not updated automatically** — `phoebe init` skips
  files you already have. Add this under the `phoebe` service in your
  consumer-owned `container/compose.yml`, then recreate:

  ```yaml
  stop_grace_period: 1h
  ```

  ```bash
  docker compose --env-file ../.env up -d --force-recreate
  ```

- 703445d: Corepack's download confirmation can no longer hang a work unit. The `pnpm` and
  `yarn` shims `corepack enable` installs default `COREPACK_ENABLE_DOWNLOAD_PROMPT`
  to `1`, so the first use of a version Corepack has not cached yet asks "Do you
  want to continue? [Y/n]" — and blocks on stdin whenever it is a TTY and `CI` is
  unset, which is exactly the case for a deployment started with `docker compose
run`. The engine spawns `installCommand` with inherited stdio, so that question
  reached a terminal with no operator watching it and the unit stalled at install
  rather than failing; the run-timeout deadline cannot interrupt a blocked
  `execSync`, so it stalled indefinitely. `installCommand` and the prompt `!`
  expansions now default the variable to `0`, which answers the confirmation
  without changing what gets downloaded — the version still comes from the repo's
  own `packageManager` field. An operator who sets the variable themselves keeps
  their value. (The expansions were never at risk of hanging — `execSync`'s default
  stdio gives them a piped stdin — but they would still have logged Corepack's
  download notice, and both spawns now build their env the same way.)

  This removes the need for a consumer image to set it: the fix holds for any image
  whose toolchain runs through Corepack, not just those that thought to add the
  `ENV` line.

## 0.5.2

### Patch Changes

- 21f7cf7: Two CLI guards against misleading errors: an unknown bare subcommand is now rejected with the installed version and the `pnpm dlx phoebe-agent@latest upgrade` hint (instead of falling through to the engine-run path and dying in config validation), and the engine-run path refuses a workspace-root config with "run from a tenant directory, or `phoebe boot`" (instead of the five-required-fields error about tenant fields a root never carries).

## 0.5.1

### Patch Changes

- 204aa3e: Quarantine now has two working exits. The auto-un-stick sweep is wired into the
  poll cycle: each cycle Phoebe checks every unit still labelled
  `phoebe:quarantined` and removes the label when the unit's content has advanced
  past the baseline its escalation comment recorded — a PR's head SHA, or a
  fingerprint of the issue body. Issue baselines are that fingerprint rather than
  `updatedAt`, which GitHub bumps on any comment, label, or reaction (including
  Phoebe's own quarantine writes) and which would therefore have cleared every
  quarantine on the first sweep. Both exits — the sweep and a hand-removed label —
  now reset the timeout counter, so a released unit gets a fresh
  `maxUnitTimeouts` allowance instead of re-quarantining on its next timeout. A
  `phoebe:quarantined` label applied by a human is never auto-removed: the sweep
  only acts on a quarantine of its own that is still in force, and ignores the
  baseline of one it has already lifted.

## 0.5.0

### Minor Changes

- 808b24f: New operator commands: `phoebe upgrade` advances the pinned engine ref (a
  strict-literal, in-place rewrite of `engine.ref` in the deployment-root
  `phoebe.config.ts` — refs validated before the pin moves, rollback command
  printed) and/or the npm CLI, with `--check [--json]` as a scriptable
  behind-detector; `phoebe doctor [--json]` reports deployment health (cli and
  engine versions, config, repo reachability, crash-loop quarantine state,
  supervisor liveness) and sweeps every tenant's token and repo reachability.

## 0.4.0

### Minor Changes

- c7a741a: Remove the nested (`repos/<owner>/<repo>/`) layout; **solo and workspace are the
  only supported layouts** (#169). Nested was never used in a real deployment, and
  workspace mode covers every fleet case it was meant to — and better, since
  children are self-configured repos rather than config dirs the operator
  hand-assembles.

  Breaking, with no deprecation window:

  - The surviving single-repo layout is renamed **`flat` → `solo`** everywhere —
    `InitProfile`, the discovery `mode` discriminant, help text, log lines, and
    docs — so code, docs, and `examples/` share one vocabulary.
  - `phoebe init` gains an explicit `--solo` flag alongside `--workspace` /
    `--tenant`. Default behaviour is unchanged: no flag ⇒ solo.
  - `phoebe add-repo` and `phoebe remove-repo` are **deleted** — both were
    nested-only. Workspace children are scaffolded by `phoebe init --tenant`, and
    registering or unregistering one is an edit to the deployment-root config the
    operator owns.
  - `--repo <owner/repo>` is **deleted**, along with the config-selection ladder it
    drove. It existed only to pick a nested tenant's config. So that it fails loudly
    rather than surviving as a no-op alias, engine mode now **rejects any
    unrecognised flag** instead of forwarding it — the engine reads its flags with
    `argv.includes(...)`, so a forwarded unknown flag was silently dropped and a
    typo like `--dry-runn` would run the opposite of what was asked. `--run-once`,
    `--dry-run`, `--config`/`-c`, and `--help`/`-h` are unchanged.
  - `phoebe list` and `phoebe purge` survive minus their nested arms. `list`
    enumerates workspace children and reports no tenants in solo; `purge` now
    refuses whenever a live config still claims the slug — including a _held_
    child, whose engine may still be running — and its advice names no removed
    verb.
  - A deployment root that still carries a `repos/` directory **fails boot** with
    `nested \`repos/\` layout was removed in 0.4.0; use workspace mode`. That guard
    is an error message, not a mode: without it such a tree would fall through to
    solo and die on a misleading "missing required field".
  - `examples/nested/` is retired; `examples/` ships solo and workspace.

  `/data/repos/<owner>/<repo>/` is untouched — that is the runtime data layout for
  every tenant, unrelated to the removed config-side `repos/`.

## 0.3.2

### Patch Changes

- c66e9f1: Validate `promptFiles` at engine startup (#164). Prompt loading was fail-at-use:
  a tenant whose runtime root was missing one prompt kind booted clean, polled
  happily, and only died when the first work unit of that kind was dispatched —
  which for a rare kind meant weeks later, one failed unit at a time. The engine
  now checks, before it starts, every entry the tenant's `workOrder` can actually
  dispatch, and refuses to run with a single error naming the tenant and every
  missing kind with its resolved path. A kind you dropped from `workOrder` needs no
  prompt file — it was never going to be loaded.

  Being a loadable file is the whole rule — a regular file, since a directory would
  pass an existence check and then throw `EISDIR` at dispatch — so a `promptFiles`
  key may point outside the runtime root. That is what a `configDir` tenant wants:
  `issue: "../prompts/issues-prompt.md"` reaches the prompts at the repo root
  instead of keeping a second copy under `<configDir>/prompts/` that silently
  misses every prompt improvement merged afterward.

## 0.3.1

### Patch Changes

- 2b2723e: Add `workspace: { tenants: [...] }` (#128) — the field shape, ordering, and
  validation for declaring a workspace fleet in the root config instead of walking
  the tree for it. A `workspace` block now declares exactly one of two discovery
  arms: `depth` (walk, unchanged and still the default) or `tenants` (an ordered
  list of directory paths). Declared order is authoritative, so it is spawn,
  `phoebe list`, and warn order rather than the walk's emergent slug sort.

  Entries are normalized (`"./widget/"` → `widget`); absolute and `..` paths are
  deliberately supported so a root may supervise repos outside the workspace
  checkout. Fatal at load: an entry that is or contains the workspace root, a
  duplicate after normalization, a tenant nested inside another tenant, a glob, or
  declaring both arms at once. An empty list is a valid zero-tenant fleet.

  One validator in `bootstrap/workspace-source.ts` backs both the bootstrapper and
  `resolveConfig`, so the two entry points cannot drift, and `WorkspaceField` is a
  union — declaring both arms fails to compile as well as to validate.

  Discovery for a declared fleet is not wired yet: a config using `tenants` is
  validated and then refused at boot rather than silently falling back to a walk.

## 0.3.0

### Minor Changes

- 0591258: Add a bootstrapper-only `configDir` field (#98) so a fleet tenant can point at a
  single asset directory instead of duplicating `.env`/`prompts/` at the repo
  root. `configDir: ".phoebe"` makes the supervisor read the tenant's `.env` from
  `<dir>/.phoebe/.env` and run its engine child with cwd `<dir>/.phoebe/` (so
  relative `promptFiles` resolve there), while `phoebe.config.ts` stays at the
  tenant root for discovery. Honored for workspace children and nested `repos/`
  tenants; malformed values are held like a bad `repoSlug`. Default `"."` keeps
  the co-located path byte-for-byte unchanged. Like `engine`/`workspace` it is
  validated then dropped by `resolveConfig` — the engine never reads it.

## 0.2.0

### Minor Changes

- 8bbfa25: Multi-tenant Phoebe: run one container that supervises many repos (map #57). A
  single deployment can now discover a fleet of tenants from
  `/etc/phoebe/repos/<owner>/<repo>/` — each with its own `phoebe.config.ts` and
  `.env` — and run one supervised engine child per tenant behind a global
  concurrency cap, per-tenant `[phoebe:<slug>]` log tagging, per-tenant
  `state/<slug>/status.json`, and `phoebe list`. Env-scrub isolation hands each
  child only its own secrets. The flat single-tenant layout still works
  unchanged; nested discovery is additive.
- 8bbfa25: Wire the poison-unit quarantine write path into the engine (#75/#80). A unit of
  work that repeatedly fails is now quarantined rather than retried indefinitely,
  keeping a poison ticket from stalling the fleet.
- 8bbfa25: Workspace discovery mode (map #81): run `phoebe` at the root of a workspace
  whose child repos are linked as submodules, each carrying its own in-tree
  Phoebe install (config + gitignored `.env`). Phoebe walks the tree, reads each
  child's config, and feeds the same tenant abstraction as multi-tenant mode —
  one supervised engine child per tenant, still cloning each repo privately (the
  local checkout is a discovery + config source only). A `workspace: { depth }`
  block in the root `phoebe.config.ts` selects the mode. Highlights:

  - Discover and supervise a fleet from the submodule tree, reconciling on every
    poll as children come and go.
  - Child `repoSlug` stays authoritative; the submodule `origin` is a best-effort
    cross-check, and duplicate slug/origin across the fleet is a fatal boot abort.
  - `phoebe list` and per-tenant status surface workspace tenants.
  - Two new scaffolder profiles: `phoebe init --workspace` (root) and
    `phoebe init --tenant` (child, prefilling `repoSlug`/`repoUrl` from the
    child's `origin`).
  - Topology docs and an operator runbook for the workspace layout.

### Patch Changes

- 8bbfa25: Bound `superviseFleet.drain` with a SIGKILL escalation (#79). Draining the fleet
  on shutdown no longer hangs indefinitely on a child that ignores SIGTERM — the
  supervisor escalates to SIGKILL after a bounded grace period.
- 8bbfa25: Let the conflict-resolution agent drop relocated or superseded hunks (#89)
  instead of forcing every hunk to apply, so a rebase whose changes have moved or
  already landed upstream resolves cleanly.
- 8bbfa25: Fix two container-boot blockers surfaced by dogfooding: the Corepack download
  prompt hanging boot, and the agent child's `0711` permissions preventing it from
  running.

## 0.1.1

### Patch Changes

- 9b8cb25: Authenticate git against private repos at boot. When `GH_TOKEN` is set,
  `phoebe boot` runs `gh auth setup-git --hostname github.com` once before
  supervising the engine, so `ensureClone`, engine fetch/push, and the agent
  child's own `git push`/`fetch` all authenticate via a live credential helper
  — no token is written to disk.
- bcbeefb: Stop two Phoebe instances on one host from sharing each other's clone. The
  scaffolded compose file lives in a directory named `container`, so Compose
  derived the same project name — and therefore the same "private" `/data/repo`,
  `/data/state`, … volumes — for every repo on the machine. `ensureClone` then
  adopted whatever clone was already there, so an instance could silently run its
  git work against the wrong repo while its `gh` calls used its own `repoSlug`.

  - The scaffold compose file now sets an explicit, overridable project name
    (`name: ${COMPOSE_PROJECT_NAME:-phoebe}`); `.env.example` documents setting
    `COMPOSE_PROJECT_NAME` uniquely per repo when sharing a host.
  - `ensureClone` now verifies an existing clone's `origin` matches the configured
    `repoUrl` and fails loudly on a mismatch instead of adopting a foreign clone.

## 0.1.0

### Minor Changes

- f185f7f: Run buildless on Node 24. The engine (`src/`) and the published bootstrapper now
  run from raw `.ts` via native type-stripping — no `dist/` build, no
  `tsconfig.build.json`; `tsc --noEmit` stays for typecheck only, and the package
  requires Node >= 24.

  Node 24 refuses to type-strip files under `node_modules`, so the two files Node
  resolves there — the `bin` and the `defineConfig` import entry — are a dumb JS
  launcher (`bootstrap/bin.mjs`) and a one-line runtime shim (`bootstrap/index.mjs`).
  The launcher copies the package out of `node_modules` (default under the OS temp
  dir, override with `PHOEBE_ENGINE_DIR`) and execs the real, still-TypeScript
  bootstrapper (`bootstrap/cli.ts`) from there. Consumer-facing behavior is
  unchanged — same `phoebe` / `phoebe-agent` commands, same `defineConfig` import —
  only the Node floor moved to 24.

- d76833c: `phoebe boot` now guards against a bad engine ref. Tracking a branch means
  eventually tracking it onto a commit that will not boot; after three consecutive
  fast crashes (a non-zero exit inside 60s) boot quarantines that commit and
  materializes the last engine SHA that ran healthily instead, keeping the
  container serving until the tracked ref moves past the bad commit — at which
  point the quarantine lapses and reconcile resumes normally.

  A run is judged three ways — healthy, crash, or inconclusive — so that a run boot
  itself ended (a reconcile drain, a container stop) moves nothing, and a commit
  that outlives the healthy window is banked as last-good while it is still
  running. The record (last-good SHA, quarantined SHA, crash count) is JSON in
  `paths.stateDir`, so a quarantine survives the container restart a crash-looping
  engine causes; an unwritable state dir is a warning, not a failure. The guard is
  inert unless the engine ref is a moving branch — a `local` mount has no commit to
  pin, and a pinned SHA or tag means the operator chose that exact commit — and
  inert until some commit has proven itself, so a first boot onto a broken ref
  still fails loudly.

- 2db8640: The engine's self-update machinery is gone, and `phoebe init` scaffolds the
  bootstrapper model. With `phoebe boot` owning engine updates, the engine no
  longer diffs its own code on every cycle and exits for a supervisor re-exec:
  `selfUpdatePaths` is removed from the config, and the shell `supervisor.sh` the
  scaffold used to write is removed with it.

  **The engine version moved out of the image and into the config.** It is now
  `engine: { source: "github", ref }` in `phoebe.config.ts`, and `PHOEBE_VERSION`
  is gone from the scaffolded compose and `.env`. Editing `ref` upgrades a running
  deployment: within one reconcile interval boot drains the engine at a work-unit
  boundary and relaunches it on the new commit — no image rebuild, no container
  restart. A tag or SHA pins exactly; a branch follows its tip, guarded by the
  crash-loop fallback.

  **If you already scaffolded a runtime** (nothing is published yet, so this
  breaks no released version), migrate it:

  - `selfUpdatePaths` is no longer a config field. Remove it — an unknown field is
    a type error.
  - Your `phoebe.config.ts` must import **nothing at runtime**. Replace
    `import { defineConfig } from "phoebe-agent"` with
    `import type { PhoebeUserConfig } from "phoebe-agent"` and a plain default
    export. Boot loads the config from the container mount, where no
    `node_modules` is reachable, so a value import fails to resolve.
  - Add an `engine` field (it defaults to `{ source: "github", ref: "main" }` —
    pin it) and set `PHOEBE_ENGINE_DIR` at a persistent volume so engine checkouts
    survive a restart.
  - Re-scaffold `container/`: the Dockerfile's `ENTRYPOINT` is now
    `["/usr/bin/tini", "--", "phoebe", "boot"]`, `compose.yml` describes the
    long-lived container directly, and `compose.daemon.yml` is replaced by a
    dev-only `compose.local.yml` for running an engine checkout from your host.

- c303d65: First public release of the `phoebe-agent` CLI: the configurable AFK coding-agent
  engine, distributed as a pinned CLI with `phoebe init` scaffolding and container
  templates. Installable via `npx phoebe-agent`.

### Patch Changes

- 8327a35: Introduce nominal (branded) types for git SHAs, branch refs, and PR numbers
  (`Sha`, `BranchRef`, `PrNumber`) with `asSha` / `asBranchRef` / `asPrNumber`
  constructors applied at the `gh`/config trust boundary. These were previously
  bare `string` / `number` that could pass each other's parameter slot silently.
  Internal-only hardening — no consumer-facing API or runtime behaviour change.
