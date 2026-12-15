---
"phoebe-agent": patch
---

A workspace deployment no longer reports a failed reconcile poll to Sentry as a launch error. When `git ls-remote` fails during a poll (DNS, a timeout, a 5xx), the supervisor now logs one warning that ends in "Ignoring." and checks again on the next poll, as solo deployments already did. A failed engine relaunch is still reported.
