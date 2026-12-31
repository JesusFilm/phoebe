---
"phoebe-agent": minor
---

A tenant with a `container` block can now schedule `skill-updates`. The kind works on its checkout and scratch folder through the execution backend, without a GitHub token. The engine still fetches the upstream skills and pushes the branch. The checkout has moved from the unit's scratch folder to `worktrees/checkouts/`. The pull requests are the same as before.

Custom kinds get `ctx.execution.openCheckout()`, for a kind that commits and opens its pull request itself. It returns a checkout of the default branch and a `push` that the engine carries out with its own token.

The git command that records a checkout's branch and commit after each agent run no longer gets the GitHub token.
