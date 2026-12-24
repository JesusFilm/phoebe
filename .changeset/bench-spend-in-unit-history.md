---
"phoebe-agent": minor
---

A bench the `bench` kind runs now counts in unit history and spend limits. Its unit record holds every agent run its trials and its judge made, so `phoebe history`, the console, the 24-hour and 7-day summaries and the spend ceilings include its tokens and cost. Limits are weighed when the record is written, so a bench in flight finishes and can take the spend past a ceiling. A held bench pipeline leaves the `phoebe:bench` label on, and the bench runs once the hold lifts. A bench that fails or outruns its budget is recorded with the runs of the trials that had finished. If the engine process ends mid-bench, that spend is not counted. `phoebe bench run` from the shell stays uncounted.

A bench that fails after a trial with an agent run in it is recorded now counts toward `maxUnproductiveRuns`. At the limit the PR is labelled `phoebe:quarantined`, and the `bench` kind leaves PRs with that label out of its listing, so they never use up its 100-PR limit.

A custom kind that starts an agent itself can add the run to its unit's record with `ctx.agent.recordRun(run)`.
