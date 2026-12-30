---
"phoebe-agent": minor
---

`dependency-updates` and `dependency-security` now start package managers and read manifests through the execution backend. A manifest that is a link out of the checkout is no longer read. Renovate still runs in the engine, but in a checkout and scratch folder of its own, where it used to share both with the detection agent. A scan with the `renovate` source therefore checks the default branch out twice while it runs.

Custom kinds get two new members on the context `run` receives. `ctx.execution` starts processes and reads files where the unit's work runs, and `ctx.engineWorkspace` is a checkout and scratch folder that belong to the engine.
