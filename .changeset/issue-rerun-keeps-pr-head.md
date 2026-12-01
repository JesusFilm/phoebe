---
"phoebe-agent": patch
---

An issue kind (`issues`, `research`, `dependencies`) that picks up an issue whose PR is still open now starts from the PR branch's head on origin. Before, it reset the branch to the default branch, so the agent worked without the PR's commits. If the agent then committed, the force-with-lease push replaced the PR's commits. New commits are counted, and get the co-author trailer, from the PR head, so the PR's earlier commits are left as they are.
