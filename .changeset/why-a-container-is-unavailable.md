---
"phoebe-agent": minor
---

`phoebe status` and `phoebe doctor` now say why a tenant's own container cannot be used, and how to fix it. This applies only to a tenant that sets `container`, which is not ready for general use yet.

There are five reasons: not answering, keeps restarting, key does not match, runner is too old, and image is missing something. The deployment report has the same reason, the fix and the time the container went down, in `fleet.tenants[].container`.

- **On the host, both commands also ask Docker.** `phoebe status` says whether the container is missing, stopped, frozen, out of memory, restarting or not on its network. `phoebe doctor` tells a missing network link apart from a stopped container.
- **`phoebe status --check` exits 1** when such a container cannot be used. `phoebe doctor` fails on it in a new `container-state` check.
- **A container whose image lacks git, `bash`, CA certificates or the configured `group` stays up** and tells the engine what is missing. Before, it restarted over and over. `phoebe start` still reports it and exits with 1.

For every tenant, the `credential-isolation` check of `phoebe doctor` now names the providers that hold their key in the agent's environment.
