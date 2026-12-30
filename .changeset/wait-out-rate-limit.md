---
"phoebe-agent": patch
---

A pipeline that uses up GitHub's rate limit now waits instead of exiting. It tries again just after the limit resets, or after one poll interval if that is sooner, and units already running carry on. Before, the pipeline exited and was restarted over and over until the reset. The `dependency-updates` scan also stops reading issue comments at the first rate-limit error. It used to try every remaining issue.
