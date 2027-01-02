---
"phoebe-agent": patch
---

A dependency scan no longer files an update again when its pull request merges while the scan runs. `dependency-updates` and `dependency-security` now drop each row that such a pull request applied, and the log names the row and the pull request. An update that merged before the scan started and was then reverted is still proposed.
