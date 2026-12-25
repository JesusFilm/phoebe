---
"phoebe-agent": minor
---

A tenant can now have every pull request Phoebe opens graded low, medium or high risk. Add a `risk` block with `high` and `low` lists of glob patterns, and `lowMaxLines` (200 by default). A pull request is high when it touches one `high` path. It is low when every path is under `low` and the diff is small enough. Otherwise it is medium. The grade shows as a `phoebe:risk-low`, `phoebe:risk-medium` or `phoebe:risk-high` label, which the engine creates when it is missing. A line at the end of the body names the rule that decided it and the commit graded. The engine grades again each time Phoebe pushes. No agent tool can set the grade.

A pull request from the `dependencies` kind is graded on the size of its version updates instead of its manifests and lockfiles. A pre-review that did not finish, or left a rejected or unanswered objection, turns a low grade into medium. With no `risk` block nothing changes. A kind of your own that pushes with git directly can call `ctx.agent.regradePr(prNumber)`.
