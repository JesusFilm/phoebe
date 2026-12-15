---
"phoebe-agent": patch
---

A PR unit whose run fails after its agent ran now counts toward `maxUnproductiveRuns`, as a timeout does. Before, a `checks`, `conflicts` or `reviews` run whose push was rejected wrote no watermark and was picked again on every pass. Each repeat cost a full install and agent run and could add another agent comment to the PR. Each failure now posts a counter comment on the PR. At the limit the engine labels the PR `phoebe:quarantined` and logs that it will not be retried until a new commit moves its head or someone removes the label. A unit with no GitHub target is counted in memory. A claimed issue is still counted once, as an unproductive run, and a failure before any agent ran is still not counted.
