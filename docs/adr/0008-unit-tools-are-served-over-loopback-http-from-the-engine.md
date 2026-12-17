# Unit tools are served over loopback HTTP from the engine

Agents used to reach GitHub by running `gh` with the engine's token and to report
outcomes by writing marker comments such as `<!-- phoebe-blocked -->`. Now each
pipeline process hosts one MCP server and serves typed unit tools to its agent runs
(#1115, #1136). The server speaks Streamable HTTP, is built on `node:http` with no
dependency, and binds `127.0.0.1` on a port the OS picks. Each agent run gets a
random bearer token in `PHOEBE_MCP_TOKEN`. The server answers `401` to any other
token and revokes the run's token as soon as the run exits.

The token is all an agent presents. The repository, the issue or PR number, the kind
and the pipeline belong to the session the engine opened for that token. No tool takes
them as arguments, so an agent cannot point a tool at another ticket. Handlers run in
the engine, which is why they can use credentials the agent never sees.

## Considered options

- **A stdio server per run.** The CLI starts it as a child of the agent, so it
  inherits the agent's environment. Under Claude Code that is the whole environment.
  A stdio server could only hold a secret the agent lacks by reading it from a file
  the agent can also read (#1111).
- **A Unix domain socket.** Claude Code, Codex and Cursor all refuse a `unix://`
  server URL. A socket would need a stdio-to-socket shim, which brings back the
  environment problem above.
- **One server per run.** Every run would pay a listen and a port, and the CLIs
  would gain nothing: they see one URL and one token either way.

## Consequences

- Each CLI is held to Phoebe's server alone. Claude gets
  `--strict-mcp-config --mcp-config <file>`, and the engine stops the run as a setup
  failure, never counted toward quarantine, if `system/init` does not report the
  server connected. Codex gets `--ignore-user-config` and `-c mcp_servers.phoebe.*`
  with `required = true`. Cursor has no such flag and runs under a temporary `HOME`
  holding `.cursor/mcp.json`, with a warning when the repository ships its own.
- No CLI can pause on an MCP call in print mode, so a lifecycle tool such as
  `mark_blocked` records its outcome and asks the agent to end its turn. The engine
  acts on the outcome after the run exits. When a lifecycle tool ran, its outcome
  decides. The legacy markers are read only when it did not, so custom prompts that
  still write them keep working.
- Responses are text only, capped at 32 KiB, and logs keep their tail. Every call
  has a deadline: 30 s to read, 60 s to fetch a log, 45 s to write.
