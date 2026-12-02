---
"phoebe-agent": patch
---

`phoebe-agent/contracts/alerts` and `phoebe-agent/contracts/spend` are new package exports. They give a bundled reader the alert edge rule and the spend texts from the files that define them. In a fleet, the line `phoebe boot` logs before it relaunches a crash-looping engine now gives the wait the supervisor actually uses.
