---
"phoebe-agent": patch
---

Stopping a run now also stops the processes it started. Before, a timeout or a pause signalled only the agent, and an install that ran out of time left its children behind. The agent still gets SIGTERM and five seconds to save its session, then everything it started is killed. When a unit ends, Phoebe also kills anything its install, prompt blocks or agents left running, so a background process no longer survives into the next unit. A process that starts its own session, for example through `setsid`, still escapes.
