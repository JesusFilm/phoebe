---
"phoebe-agent": minor
---

Phoebe no longer refuses the `flaky-tests` kind for a tenant with a `container` block, and `phoebe doctor` no longer reports it under `container-kinds`. Units of such a tenant still do not start. The kind now reads and writes its unit's files, and lists the files of the checkout, through the execution backend. A tenant without the block gets the same results as before.
