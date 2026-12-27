---
"phoebe-agent": minor
---

A new opt-in catalog kind, `flaky-tests`, finds tests that fail on and off in GitHub Actions and files one ticket per test file. Declare it with `path: "phoebe-agent/kinds/flaky-tests"`. Once a day it reads the failed jobs of the last 14 days. A test file is a suspect when a job that failed on it passed on a re-run, or when its tests failed on three or more branches. An agent then looks for the cause of up to three suspects per scan. The ticket has the failing tests, the counts, links to the runs, and the cause and the change when the agent found them. The kind needs no permission beyond `Actions: read`, never starts a re-run, and gives its agents no GitHub token.

The kind takes `every`, `lookback`, `minBranches`, `maxTickets`, `label`, `triagedLabel`, `applyReadyLabel` (default `false`) and `logsPromptFile`. For custom kinds, `ctx.github` gains `workflowRuns`, `workflowJobs`, `jobLog` and `openIssuesNaming`.
