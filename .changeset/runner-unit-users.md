---
"phoebe-agent": patch
---

The runner, the process that will carry out a tenant's unit work in that tenant's own container, now gives each open unit its own Linux user. A unit cannot read another unit's home, temporary folder or environment, or the runner's key. A file that a unit puts in a shared folder such as `/tmp` keeps the permissions the unit gives it. Stopping a unit also stops a child that started its own session. Homes and package caches stay between units, and the providers' folders in them are emptied. Nothing starts a runner yet, and a tenant that sets `container` still starts no units, so nothing changes for an operator.
