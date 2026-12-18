---
"phoebe-agent": patch
---

Two fixes for paused units. A unit whose `ask_human` question was accepted just before its run deadline used to be recorded as `timed-out`, with a quarantine strike, and its question and uncommitted work were thrown away. Now the deadline waits up to 45 seconds for the agent to exit and the checkpoint to be written, and the unit is recorded as `paused`. An agent that is stopped but never closes its output is given up on 10 seconds after the stop.

A resumed unit no longer runs twice when its paused-state file can't be deleted after the run. The engine marks the answered state as taken before the resumed run starts, never resumes a state with that mark, and retries the delete on each later pass until it succeeds.
