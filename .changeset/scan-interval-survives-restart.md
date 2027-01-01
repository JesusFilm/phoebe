---
"phoebe-agent": patch
---

`dependency-updates`, `dependency-security` and `skill-updates` no longer scan again each time their pipeline restarts. Each kind now saves the time of its last scan in the pipeline's state directory, in `state/<pipeline>/<kind>.json`, and waits out the rest of `every` after a restart. A failed scan still counts. A scan that a restart stopped partway runs again.

`skill-updates` also saves the updates it has found and not finished, and `dependency-security` saves the issues it will close if the next scan agrees.

A changed option on one of these kinds now takes effect at the next scan, because the restart no longer starts one. To scan at once, delete the kind's file and restart the pipeline.
