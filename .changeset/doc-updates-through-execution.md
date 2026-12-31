---
"phoebe-agent": minor
---

The `doc-updates` kind now runs its git, its files and its agent through the execution backend, so a tenant with a `container` block can schedule it. The engine still pushes the corrections, and the kind's git no longer gets `GH_TOKEN`, so it no longer downloads Git LFS files. A pipeline that schedules only `doc-updates` now makes the origin hub, the clone that the kind needs. Before, its runs failed unless another pipeline of the tenant had made one.

Custom kinds get `ctx.agent.withCheckout(work)`, for a kind that commits a change itself. It hands `work` a fresh checkout of the default branch, or of the `branch` you name. The checkout has a `fetch(branches)` and a `push(branch)` that the engine carries out. `push` replaces what the branch held. With `fastForward: true` it is refused instead when the branch has commits the checkout lacks.
