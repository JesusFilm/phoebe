---
"phoebe-agent": minor
---

A new tenant setting, `clearErrorsOnStart` (`PHOEBE_CLEAR_ERRORS_ON_START`), clears each pipeline's last error and last timeout from its `status.json` when the engine starts in the container. A start on the host, `--dry-run` and `--run-once` leave both in place. Without it, an error stays on the deployment report until the pipeline completes a unit, so a pipeline with nothing to do keeps showing a fixed failure as a warning. With it, any pipeline error or timeout warning came from the current run. Spend warning limits and doctor warnings are unchanged. The setting is off by default, so nothing changes until you turn it on. It is per tenant: set it in the tenant's config or its own `.env`, since a workspace's root `.env` does not reach the tenants for this setting. The engine logs one line for each pipeline it clears, and unit history is untouched.
