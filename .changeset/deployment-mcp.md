---
"phoebe-agent": minor
---

A deployment with a `remote` block now serves MCP at `/mcp`, so an agent client on your tailnet can read what the factory is doing, answer a paused unit and wake a pipeline. The endpoint takes the same bearer tokens and scopes as the deployment API. A `read` session is offered `get_report`, `query_history` and `list_paused`. An `operate` session is also offered `answer_paused`, `cancel_paused`, `wake` and `observe`. Each tool returns what its API route returns.

`phoebe pair --mcp --label <name>` makes a 30-day session for an agent client and prints the endpoint, the token and an MCP server entry to paste. Add `--operate` for the changing tools. The session has the new device type `agent` in the devices list and `phoebe sessions`. When an answer or a cancel comes through one, the comment on the issue or pull request says so and names the session's label. The descriptor gains `mcp`, the endpoint's path, and the doctor `remote` check names its URL. `REMOTE_PROTOCOL` stays at 1. See `docs/remote.md`.
