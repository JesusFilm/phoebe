---
"phoebe-agent": minor
---

A new tenant setting, `clearErrorsOnStart` (`PHOEBE_CLEAR_ERRORS_ON_START`), clears each pipeline's last error and last timeout from its `status.json` when the engine starts in the container. A start on the host, `--dry-run` and `--run-once` leave both in place. Without it, a failure from days ago stays on the deployment report, and the console keeps showing it as a warning until a later failure replaces it. With it, every warning the console shows came from the current run. The setting is off by default, so nothing changes until you turn it on. A workspace can set it once in the root `.env`. The engine logs one line for each pipeline it clears, and unit history is untouched.
