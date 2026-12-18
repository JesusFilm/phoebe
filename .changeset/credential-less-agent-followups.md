---
"phoebe-agent": patch
---

Three gaps left by the credential-free agent (#1140) are closed.

- A provider key that names a GitHub token variable, such as `providerEnv.codex: "GITHUB_TOKEN"`, no longer hands that token to the agent. Before, it reached the agent under the configured name and, for Codex, as `CODEX_API_KEY` too. Setting `legacyAgentGitHubToken` still gives the agent `GH_TOKEN` and nothing else.
- At startup, a clone whose remote URLs can't be read now stops the engine with an error. Before, the engine took an unreadable config for a clean one and went on with whatever credential the URL might still hold. A clone with no remotes is still fine.
- `phoebe bench select` and `phoebe bench run` now give the tenant's GitHub token to the hub clone and to the fetches they run in it. An App deployment mints one first. Without this, a private repo's hub could not be cloned or fetched once its remote URL lost the embedded token. A tenant with no credential still reads a public repo anonymously.
