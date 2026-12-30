---
"phoebe-agent": minor
---

Git in a unit's checkout now runs through the execution backend, as the install command and the agent already do. That covers pre-review snapshots, paused-unit checkpoints, catch-up merges, commit counts and co-author trailers. A git hook or filter in the checkout no longer sees the GitHub App key, provider API keys or keys a kind declares.

If you wrote a custom kind that calls `ctx.agent.cleanMerge(...)`, add `await`: it now returns a promise. Without it, a comparison such as `=== "pushed"` is always false.
