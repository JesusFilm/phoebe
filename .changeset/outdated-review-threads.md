---
"phoebe-agent": patch
---

Phoebe now starts a `reviews` run when the only new review comments on a PR are on outdated threads. Before, a later commit or a merge of `main` could mark a thread outdated before Phoebe answered it, and the comment then waited until someone commented on current code. Resolved threads still start no run. An outdated thread that a run leaves open starts another run only when someone comments again.

After you upgrade, Phoebe may start a `reviews` run on an open PR with an unresolved, outdated thread that has a comment newer than its last `reviews` run.
