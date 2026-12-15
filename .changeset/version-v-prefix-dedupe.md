---
"phoebe-agent": patch
---

Dependency filing now treats `v26.14.0` and `26.14.0` as one version. When one source spells a version with a leading `v` and another leaves it off, the two candidates merge, copies under different managers share one bundle, and a row already proposed or vetoed under the other spelling is held. Before this, Renovate's `nodenv` and the agent's `node-version` each filed an issue for the same `.node-version` bump. Issue bodies and PRs keep each source's spelling.
