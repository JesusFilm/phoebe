---
"phoebe-agent": minor
---

A tenant with a `container` block can now schedule `dependency-updates` and `dependency-security`. The engine no longer refuses to start with them, and `phoebe doctor` no longer reports them under `container-kinds`. Their detection agent's two JSON files now go through the execution backend, as their package managers and manifests already do. If the agent leaves a link out of the unit's folders in place of its results file, Phoebe no longer follows it, and that source fails for the scan. Renovate still runs in the engine's container.
