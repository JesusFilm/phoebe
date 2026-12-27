---
"phoebe-agent": patch
---

Phoebe's own processes start faster and use less memory. The bootstrapper now runs `phoebe boot` and each engine process with Node's compile cache, kept in `compile-cache/` under `PHOEBE_ENGINE_DIR`. The cache does not apply to agents or to your install command. The bootstrapper in the image starts these processes, so raise `PHOEBE_AGENT_VERSION` and rebuild the image to get this.
