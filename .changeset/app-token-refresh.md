---
"phoebe-agent": patch
---

A new GitHub App token no longer relaunches pipelines. In a workspace, the bootstrapper used to drain and relaunch every pipeline of every App tenant about every 50 minutes, each time it minted new installation tokens. A running pipeline now gets the new token through its credential lease, at the top of each poll and again before each unit, once the unit has its slot. It used to ask before it waited for the slot, so a long wait could outlast the token.

The token lasts at least as long as the run timeout plus a margin when the timeout is 48 minutes or less, so it no longer expires before a run pushes. All pipelines of a tenant share one token. When a mint fails, the pipeline starts no unit that cycle and asks again on the next one.

Tenants with their own `GH_TOKEN` are unaffected. To get this change, update both the installed `phoebe-agent` package, because the bootstrapper mints the tokens, and `engine.ref`, because the engine asks for the lease after the slot wait. `phoebe upgrade <version> --both` moves both ([Upgrading](https://github.com/JesusFilm/phoebe/blob/main/docs/upgrading.md#upgrading)).

App tenants need an engine at `v0.7.0` or later. Older engines have no credential lease, and nothing relaunches them for a new token any more, so their GitHub calls fail once the first token expires. Move `engine.ref` forward before taking this package.
