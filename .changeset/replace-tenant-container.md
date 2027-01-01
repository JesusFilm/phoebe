---
"phoebe-agent": minor
---

`phoebe start` now replaces a tenant's own container when its image or settings changed, without cutting off the units in it. Before, it left the old container running and asked for `phoebe stop` and `phoebe start`. This applies only to a tenant that sets `container`, which is not ready for general use yet.

- **Replacing.** `phoebe start` builds the new image first. The tenant then starts no new units, and its running ones get up to an hour to finish. Other tenants keep working. `phoebe start` waits until the new container is up. If you interrupt it, run it again.
- **Out of date.** Until then, units keep using the old image. `phoebe status` and `phoebe doctor` now say so when the Dockerfile, the `devcontainer.json` or its lock file changed on the default branch.

After this upgrade, upgrade the installed Phoebe too and run `phoebe start` once. The engine refuses containers that an older Phoebe built, so their tenants start no units until then.
