---
"phoebe-agent": minor
---

A tenant with a `container` block can now schedule the `sentry` catalog kind. The kind reads and writes its files through the execution backend, and its agent no longer gets a GitHub token. To look for an issue a person already filed about the same error, the agent calls a new unit tool, `search_open_issues`, and the engine runs the search.

If you copied the `sentry` prompt to edit it, your copy still tells the agent to run `gh issue list`, which now fails. Change that step to call `search_open_issues`.
