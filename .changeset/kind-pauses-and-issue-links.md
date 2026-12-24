---
"phoebe-agent": minor
---

A custom work kind can now pause its unit on its own question and act on the answer. A handler in the kind's `mcpTools` returns `{ pause: { question, choices, data } }`, and the engine posts the question, labels the issue or PR and waits as it does for `ask_human`. If the kind declares `onAnswer`, the engine calls it with the answer, the chosen choice and the kept `data` before any agent resumes. The handler either settles the unit with no agent run or resumes the saved session. A handler that throws is called again on the next pass, and after `maxUnproductiveRuns` failures in a row the issue or PR is parked as `phoebe:blocked` with the error. Pauses from `ask_human` work as before.

`ctx.github` gains `addSubIssue`, `listSubIssues` and `addBlockedBy`, which write and read native sub-issue links and blocking edges in the tenant's repository. Tool handlers now get `ctx.github` too.
