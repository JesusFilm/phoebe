---
"phoebe-agent": minor
---

When a tenant's own container goes down, the engine now reconnects by itself and puts the units that were cut off back in the queue. Nothing starts such a container yet, and a tenant that sets `container` still starts no units.

While the container is down:

- The tenant starts no units and holds no slots, so other tenants can use them. Stale labels are still cleared.
- The engine tries to connect again at least every 30 seconds.
- A paused unit that gets its answer waits for the container.

A unit that was cut off loses its processing label right away. It starts from scratch when the container is back, and Phoebe deletes the clone that the cut-off run left. The first two losses in a row count toward nothing. The third quarantines the unit, with a comment that says the container went down each time. The count survives an engine restart.

Unit history has a new outcome for these runs, `lost`. `phoebe history --outcome lost` lists them, and OpenTelemetry export marks them as errors.
