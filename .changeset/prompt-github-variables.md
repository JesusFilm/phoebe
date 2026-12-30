---
"phoebe-agent": minor
---

The shipped prompts no longer call `gh`. The engine reads the issue or pull request itself and offers it as prompt variables: `{{ISSUE_JSON}}`, `{{PR_JSON}}`, `{{RECENT_PHOEBE_PRS}}`, `{{WAYFINDER_MAPS}}` and `{{DEPENDENCY_MARKER}}`. `docs/configuration.md` lists the `gh` call each one replaces. The engine reads only the variables a prompt names.

Your own prompts keep working. Their `` !`…` `` blocks still get `GH_TOKEN`, so a block that calls `gh` runs as before. A block that names one of the new variables is refused, because the shell would run text from the issue. The checks and reviews prompts now also show the pull request's merge state.

An issue or pull request title can no longer pass itself off as a shell block of the prompt by carrying the control character the renderer marks blocks with.

The new shipped prompts need an engine with this change. If you copy them into a deployment whose `engine` ref is older, rendering fails with "Prompt placeholder has no value".
