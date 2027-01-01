# Unit work runs behind an execution backend, and a tenant's container runs a runner

Every work unit used to run as a child process of the engine, in one container that also
holds the secrets, the hub and every other tenant. Now the engine reaches unit work only
through an execution backend. The local backend keeps today's worktrees and child
processes and stays the default. A tenant that opts in gets a long-lived container of its
own, built from its own image, where a small Phoebe process, the runner, carries out unit
work for the engine (#1175, #1273).

A process crosses the interface, not an agent run. `Provider`, prompt rendering and output
parsing stay in the engine, so a provider fix reaches every tenant with the engine's ref
and needs no image rebuild.

The two containers share no volume. The runner keeps a copy of the repository and gives
each unit a clone that borrows from it. The engine pushes commits in and fetches the
unit's branch out over one connection that it opened, then pushes to GitHub from the hub.
The connection is HTTP/2 over TLS with a key per tenant. Only the engine opens streams on
it, and calls to the credential proxy and the MCP server travel back over it.

## Considered options

- **Give the orchestrator the Docker socket.** The engine could then start containers
  itself. Whoever controls the socket controls the host.
- **Mount the worktrees in both containers.** It needs the hub at the same path in both,
  matching user ids, and git run by the engine in a directory a unit can write. A unit
  could plant a hook that the engine then runs beside its secrets.
- **Send whole agent runs to the runner.** The messages would be fewer, but every provider
  fix would need a new image for every tenant.
- **Listen on the Compose network for model and MCP calls.** Every tenant's container could
  reach both listeners, and their traffic would need encryption of its own.
- **A fresh container per unit.** It isolates units better and needs something that can
  start containers. It belongs to remote sandboxes (#1176).

## Consequences

- A tenant's container does not isolate custom kinds. Their code still runs in the engine
  process, beside its secrets. Phoebe refuses a custom kind there until the kind declares
  that it runs its commands and file access through the backend.
- One set of tests has to pass on both backends, because one uses worktrees and the other
  uses clones.
- The protocol only grows. The engine names the oldest runner it accepts and starts no
  units on an older one.
- The runner is root in the tenant's container, with five privileges. Four let it give each
  open unit its own user, and killing that user's processes is how a run is stopped. The fifth
  locks the order in which processes are killed when memory runs out. A bug in the runner is a
  root bug inside that container.
- A run does not survive the loss of the connection. The unit starts again from scratch.
- An opted-in tenant never falls back to the shared container. If its container is down,
  it waits.
- Login files do not work there, so Codex and Grok need an API key.
- Such a tenant needs glibc 2.28 in its image, and Docker Engine 28.0 and Compose 5.6.0 on
  the host.
