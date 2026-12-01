---
"phoebe-agent": patch
---

The `checks`, `conflicts` and `reviews` kinds now always start their worktree at the PR branch's tip on origin. Before, they checked out the hub clone's local branch when it existed. An issue kind that picked the same issue up again could reset that local branch to the default branch, and the next PR run then worked on the default branch and tried to push its commits onto the PR. The push was rejected as non-fast-forward. The catch-up merge uses the same worktree path and gets the same fix.
