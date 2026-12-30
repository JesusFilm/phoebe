---
"phoebe-agent": patch
---

The engine now reads and writes a unit's files through the execution backend: an agent's MCP config, the folder its sessions are kept in, and the check for a repository's own `.cursor/mcp.json`. The backend refuses any path outside the unit's own folders, and any link that leads out of them. The repository's own `commitlint` starts through the backend too, and no longer holds up other units while it checks a title. Nothing changes for an operator.
