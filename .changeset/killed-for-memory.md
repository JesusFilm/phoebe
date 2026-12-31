---
"phoebe-agent": minor
---

Phoebe now reports when memory runs out in a tenant's own container. This applies only to a tenant that sets `container`, which is not ready for general use yet.

- **An agent that was killed for memory** makes its unit `lost`. The unit starts again from scratch, and the third loss in a row quarantines it. The unit's record and the quarantine comment name the container's memory limit.
- **A command that was killed for memory** leaves a note on the unit's record. `memoryKills` in `units.jsonl` has the number of processes that were killed while the unit was running, and `phoebe history` shows `(memory ran out)` after the outcome.

A process that Phoebe stops itself is never reported this way. Run `phoebe start` after you upgrade, so that the tenant's container gets the runner that counts these kills.
