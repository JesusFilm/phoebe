---
"phoebe-agent": patch
---

Prompt `!` commands now run without blocking the engine, so they can be interrupted. Ctrl-C during `phoebe bench run` stops a running prompt command right away: the in-flight trial tree is removed, a partial report is written, and the command exits 130. A unit's run deadline now stops a hung prompt command too, and no later `!` block in that prompt starts. A command that ignores SIGTERM is killed with SIGKILL two seconds later. The 600-second timeout, the command output, and each caller's environment are unchanged.
