---
"phoebe-agent": minor
---

The root config can limit the memory and CPUs of tenants' own containers with `deployment.containers`. `memory` and `cpus` apply to every tenant, and `tenants` sets other limits for one tenant by its directory. There is no default. Swap is off for a container with a memory limit.

- **Only the root config counts.** In a workspace, a tenant's own config cannot set or raise its limits.
- **Limits in `phoebe doctor`.** A new `container-limits` check shows each tenant's limits beside the most units it can run at once. It warns when there is no memory limit. Run it on the host to see how much disk the tenant uses as well.
- **Renovate's memory in `phoebe doctor`.** A new `renovate-memory` check warns when a tenant uses the Renovate source and the deployment's container has less than 4 GiB. Renovate runs in that container, so `deployment.containers` does not limit it.

To change the limits of a container that is running, change the root config and run `phoebe start`. It replaces the container once its units have finished, or after an hour.
