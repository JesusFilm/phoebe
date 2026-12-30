---
"phoebe-agent": minor
---

A tenant's config now accepts a `container` block with `dockerfile`, `target` and `group`. It is not ready for use. Nothing can run units in a tenant's own container yet, so a tenant that sets the block starts no units. The engine logs that, and `phoebe doctor` warns about it. A tenant without the block runs as before.

Phoebe refuses the block beside `legacyAgentGitHubToken`, when the `deployment` block sets its own start and stop commands, and when a provider the tenant uses has no key or token. `phoebe boot` also refuses to start the tenant on an engine that does not support the setting, so its units never run in the shared container. Upgrade the installed Phoebe before you set `container`, because an older one does not check the engine. `phoebe bench select` and `phoebe bench run` refuse such a tenant too.
