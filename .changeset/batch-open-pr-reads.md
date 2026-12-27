---
"phoebe-agent": patch
---

Phoebe finishes a poll cycle sooner when pull requests are open. One GitHub query now reads the merge state, comments and review threads of up to 25 pull requests. Before, each pull request took a separate `gh` call for each of these. A custom kind that loops over `ctx.github.openPrs()` in `fetch` gets the same saving with no change. If the query fails, Phoebe logs a warning and reads the pull requests one by one, as before.
