---
"phoebe-agent": patch
---

A pipeline's `lastError` in `status.json` now clears when the pipeline completes a unit. Until now it stayed until the next failure replaced it, so the console kept warning about failures the pipeline had recovered from days earlier. A failed or quarantined unit still sets `lastError`, and the snapshot now also records when it happened as `lastErrorAt`. The console warning shows how long ago that was. A snapshot written by an older engine still loads, with no time on its error. The unit log and `phoebe history` still keep every failure.
