---
"phoebe-agent": patch
---

`dependency-updates`, `dependency-security` and `skill-updates` no longer scan again each time their pipeline restarts. Each kind now saves the time of its last scan in the pipeline's state directory, in `state/<pipeline>/<kind>.json`, and waits out the rest of `every` after a restart. A failed scan still counts. A scan that a restart stopped partway runs again.

`skill-updates` also saves the updates it has found and not finished. After a restart it drops a saved update if the lock has moved off the version it was planned from, or if a closed PR has vetoed its ref. And `dependency-security` saves the issues it will close if the next scan agrees.

After a restart, a changed `every` applies at once, measured from the saved time. Other changed options on these kinds now wait for the next scan, because the restart no longer starts one. To scan at once, delete the kind's file and restart the pipeline.
