---
"phoebe-agent": patch
---

A unit that fails before its agent starts no longer counts toward quarantine, and a pipeline whose units fail three times in a row across at least two tickets or PRs admits no new unit for 5 minutes, doubling up to 60 minutes until a unit completes. A fault every ticket shares, such as DNS failing in the container, no longer quarantines the whole queue.
