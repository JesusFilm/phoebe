---
"phoebe-agent": minor
---

Each pipeline now runs an MCP server on `127.0.0.1`, and every agent run reaches it with a bearer token of its own in `PHOEBE_MCP_TOKEN`. The token stops working when the run exits. The server binds each run to its unit's repository and issue or PR, so its tools take no repository or ticket number. Every run gets `get_unit`. Issue and PR units add `get_thread`, PR units add `list_checks` and `get_check_log`, and issue units add `mark_blocked`.

Claude Code now runs with `--strict-mcp-config`, and Codex with `--ignore-user-config`, so a repository's own MCP servers no longer load under Phoebe. If Claude reports that Phoebe's server did not connect, the engine stops the run, releases the claim, and counts nothing toward quarantine. Cursor runs under a temporary `HOME` that holds Phoebe's `.cursor/mcp.json`. The run's log warns when the repository has its own.

When an agent calls `mark_blocked`, the engine labels the ticket `phoebe:blocked` without reading its comments. A run that writes `<!-- phoebe-blocked -->` is still parked as before. Custom kinds can add their own tools with `mcpTools` on the definition or on `ctx.agent.run`, using plain JSON Schema. See `docs/work-kinds.md`.
