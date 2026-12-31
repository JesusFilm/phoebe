---
"phoebe-agent": minor
---

`observer`, `doc-updates` and `skill-updates` can now commit their changes in a tenant's own container. Nothing starts such a container yet, and a tenant that sets `container` still starts no units. The checkout there is a clone in the container. The engine fetches the commit into its own copy of the repository and pushes from there, so no GitHub token reaches the clone.

**Custom kinds that use `ctx.execution.openCheckout()`: move to `ctx.agent.withCheckout(work)`.** `openCheckout` and the `WorkKindCheckout` type are gone. They were only ever in engine versions between releases. `openCheckout`'s `push({ branch, expected })` is now `push(branch, { expected })`.

`withCheckout` changes in these ways:

- `work` also gets `scratch`, an empty folder that is removed with the checkout. Files for the checkout's commands and agents go there, because in a tenant's own container they cannot read `ctx.workspace.scratch`.
- `push` rejects once the unit's budget has run out.
- When a unit is stopped, its checkout is removed even if `work` never ends.
