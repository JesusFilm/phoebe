---
"phoebe-agent": patch
---

Engine children exit on their own again after a drain. Since 0.19.0 the manual-run inbox and the spend hold each left a `message` listener on the IPC channel, and that listener kept the child running after its loop returned. Boot then waited out its full drain grace and sent SIGKILL, so a container stop took an hour and ended in exit 137, and an in-process fleet relaunch could stall the same way. The engine now removes both listeners when its loop returns.

Boot's drain grace is now 55 minutes, 5 minutes under the 1h `stop_grace_period` in the scaffolded compose file. If a child still fails to exit, boot kills it and winds down before Docker kills the container.
