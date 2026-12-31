---
"phoebe-agent": patch
---

An agent that works in a tenant's own container will reach the credential proxy and Phoebe's unit tools through loopback ports of its own, which close when it exits. The engine carries each call over its connection to the runner and picks where the call goes. If the credential proxy issues no token, such a run fails and never gets the real provider key. Nothing starts a runner yet, so nothing changes for an operator.
