---
"phoebe-agent": patch
---

Phoebe now keeps its agent providers in one table, exported from `phoebe-agent/contracts/agent-providers` as `AGENT_PROVIDERS`: each provider's name, command, label, telemetry vendor name and default key variable. The engine, the console and the companion read it. `claude`, `cursor` and `codex` behave as before.
