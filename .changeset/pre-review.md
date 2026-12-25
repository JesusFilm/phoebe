---
"phoebe-agent": minor
---

A kind that opens a pull request from an issue can have a second agent run read the unit's commits before the pull request opens. Set `preReview: true` in the kind's block to run it on the kind's own provider and model, or name a `provider`, `model`, `effort` or `promptFile` for it. The reviewer gets a session of its own, reads only, and reports bugs, misses against the issue and broken `AGENTS.md` rules as objections. The implementer then runs once more to fix or reject each one. A `Pre-review` section at the end of the pull request body shows the result, with every rejected or unanswered objection in full.

Both runs share the unit's `runTimeoutMs` and count toward spend limits. A pre-review that fails or runs out of time never stops the pull request from opening. `preReview` is off by default, and `conflicts`, `checks` and `reviews` refuse it. The provider-key check covers the provider it names.
