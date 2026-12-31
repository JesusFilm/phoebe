---
"phoebe-agent": minor
---

The `observer` kind now runs its git, its files and its agents through the execution backend, so a tenant with a `container` block can schedule it. The engine still pushes each proposal. The observer's agents no longer get `GH_TOKEN`. They read issues and pull requests with a new unit tool, `read_issue_or_pr`, which returns the comments, reviews and review threads too.

Custom kinds get `ctx.agent.withCheckout(work)`. It hands `work` a fresh checkout of the default branch and a `push(branch)` that the engine carries out, for a kind that commits a change itself.
