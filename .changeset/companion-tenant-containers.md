---
"phoebe-agent": minor
---

The companion now starts, stops and shows the containers of tenants that set `container`. The block is still not ready for general use.

- **Start and stop.** They run the same code as `phoebe start` and `phoebe stop`, so a start in the companion also builds those tenants' images. On an install in WSL the companion starts only the deployment. It names the tenants whose containers you have to start with `phoebe start` in a terminal of that distro.
- **An unavailable container.** The tenant's page and the deployment's Overview show the reason, the fix and how long the container has been down. On a local install, a button runs the start or restart that the fix needs.
- **One alert per tenant.** The new `container-down` alert appears once the container has been unavailable for 5 minutes, and clears when it is back. A failed `phoebe doctor` check does not add a second one.
- **No provider sign-in.** Units in such a container do not read a login file. When Claude Code there has no key it accepts, the companion says which key to set as a secret and offers no sign-in.
