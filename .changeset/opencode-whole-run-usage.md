---
"phoebe-agent": patch
---

Unit history and telemetry now hold the token counts of a whole OpenCode run. They held the counts of its last model call and marked them complete. After each run, Phoebe reads the session's tokens, cost, model calls and models from `opencode export`. If the export fails or takes more than 10 seconds, the record keeps what OpenCode sent during the run and is marked incomplete. A run that used OpenCode's `task` tool is marked incomplete too, because the export leaves out what the subagent used. Bench runs and the bench judge read usage the same way. Records already written are not corrected.

Two changes affect other providers. An Antigravity run that called a tool is marked incomplete, because nobody has recorded whether its token counts cover the whole run. A resumed Claude Code or Codex run is marked incomplete when the usage saved at its pause was incomplete.
