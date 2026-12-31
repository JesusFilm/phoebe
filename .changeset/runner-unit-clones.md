---
"phoebe-agent": patch
---

The runner, the process that will carry out a tenant's unit work in that tenant's own container, now keeps a copy of the repository and gives each unit a clone that borrows from it. Units cannot write to the copy. The engine fetches a unit's branch back into its own hub and pushes to GitHub from there. A clone with uncommitted files, or with commits that are not on GitHub, is reported and kept. The unit's file calls now work on the runner too. Nothing starts a runner yet, and a tenant that sets `container` still starts no units, so nothing changes for an operator.
