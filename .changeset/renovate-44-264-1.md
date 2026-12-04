---
"phoebe-agent": patch
---

The container template `phoebe init` scaffolds now pins Renovate to `44.264.1`, up from `44.263.5`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG RENOVATE_VERSION` in the `renovate-build` stage to `44.264.1`.
