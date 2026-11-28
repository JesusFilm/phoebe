---
"phoebe-agent": patch
---

The hub clone's fetch now runs `git fetch --prune origin`, so it drops the remote-tracking ref of every branch origin deleted. Before, a merged PR's branch kept its old ref in the clone. A skill update or observer proposal that reused the branch name built its push lease from that SHA, and git rejected every push as `stale info`. The lease now names the SHA origin holds, or is empty when the branch is gone, and the push creates the branch again. Pruning removes only refs under `refs/remotes/origin/`. Local branches and worktrees stay. Reading the head of a branch that is not on origin now throws `BranchNotOnOriginError`. A PR workflow whose branch is gone from origin, before or after its agent runs, logs that the PR was merged or closed and stops without pushing.
