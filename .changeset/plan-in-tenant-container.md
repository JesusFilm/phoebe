---
"phoebe-agent": minor
---

A tenant with a `container` block can now schedule the `plan` catalog kind. The engine no longer refuses to start with it, and `phoebe doctor` no longer reports it under `container-kinds`. Such a tenant still starts no units, because nothing can run them in its container yet. A tenant without the block sees no change.
