---
"phoebe-agent": minor
---

`phoebe start` and `phoebe stop` now start and stop a container for each tenant that sets `container`, and that tenant's units run in it. A deployment where no tenant sets it works as before. The block is still not ready for general use, and `phoebe doctor` warns about it.

- **Versions.** These containers need Docker Engine 28.0 and Docker Compose 5.6.0. `phoebe start` refuses an older one before it starts anything.
- **The first tenant.** A deployment that is running has to restart once, with `phoebe stop` and then `phoebe start`. Phoebe says so. To add a later tenant, run `phoebe start` again. Nothing else restarts.
- **Isolation.** Each tenant's container has its own volume and its own two networks. Tenants cannot reach each other. An engine gets only the key to its own tenant's container.
- **Removing the block.** The next `phoebe start` removes the container, with any unit still in it, and keeps the volume.
- **New files.** `phoebe start` writes `container/compose.tenants.yml`, which holds no secret values, and adds `PHOEBE_CONTAINER_SECRET` to the deployment's `.env`. It adds both files to `.gitignore` and leaves `compose.yml` alone.

Start these deployments with `phoebe start`, not `docker compose up -d`. The companion cannot start these containers yet.

The provider CLIs that Phoebe adds to a tenant's image are now on the `PATH` of the units in it.
