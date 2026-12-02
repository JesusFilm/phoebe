---
"phoebe-agent": patch
---

The dependency detectors now file one ticket for a package that moves to the same version in several places. Before, a version pinned in two files, such as `packageManager` in `package.json` and an `ARG` in a Dockerfile, got one ticket per manager. When two sources named the same Dockerfile line under different managers, it got a third. Each PR then moved one copy and left the others behind. The copies now share one bundle, keyed under the manager with the most candidates. A row that one scan reports under another manager is still held by the open ticket that already lists it.
