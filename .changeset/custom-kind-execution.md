---
"phoebe-agent": minor
---

A custom kind's `run` can now start a command with `ctx.execution.run(...)`, and read, write, list and remove its unit's files with `ctx.execution.files`. Both go through the execution backend, as the agent and the install command already do. A command started this way gets no GitHub token, provider key or declared key unless the kind names it in `env`. `prWorkflow` now waits for a `beforeAgent` that returns a promise.

A kind declares that it uses these calls with `usesExecutionBackend: true` on its definition. A tenant without a `container` block needs no change. For a tenant with one, the engine refuses to start while it schedules a custom or catalog kind that does not declare it, or one whose definition sets `legacyAgentGitHubToken`. The message says what to change, and `phoebe doctor` reports the same under `container-kinds`. Of the catalog kinds, only `dependencies` can run for such a tenant so far.
