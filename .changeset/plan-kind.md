---
"phoebe-agent": minor
---

A new opt-in catalog kind, `plan`, turns a spec issue into tickets once a person approves them. Declare it with `path: "phoebe-agent/kinds/plan"` and label a spec `phoebe:plan`. The agent reads the repository and proposes the tickets and their blocking order in a comment on the spec, with each ticket's full body folded below the list. Reply `1` or `Approve` and the engine creates exactly those tickets with no further agent run, as native sub-issues of the spec, each with its `Blocked by #N` lines and native blocking edges. Any other reply goes back to the agent, which revises the plan and proposes again.

The kind takes `label`, `maxTickets` (default 12) and `applyReadyLabel` (default `false`). It needs a provider that can resume a session, so a `plan` kind that resolves to `cursor` fails `phoebe pipelines` and the pipeline's boot.

A question that goes past `maxQuestionsPerUnit` now keeps the line breaks of its context in the comment that parks the unit. A custom kind's `ctx` has `dryRun` set under `--dry-run`.
