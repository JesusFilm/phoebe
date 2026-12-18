---
"phoebe-agent": minor
---

Agent children no longer get a GitHub token. `GH_TOKEN` and `GITHUB_TOKEN` stay out of the agent's environment, even when a kind's `agentEnv` names them. The agent works GitHub through the unit tools on the engine's MCP server, and the engine pushes for it. The `` !`…` `` expansions in a prompt template still get `GH_TOKEN`, because the engine runs them before the agent starts.

The hub clone no longer holds a credential. Its remote URL is the bare `https://github.com/<owner>/<repo>.git`. The engine hands its own `git fetch`, `git push` and `git ls-remote` the token one command at a time, as an `http.extraheader` passed through `GIT_CONFIG_*` variables. On its next start, the engine rewrites any remote URL in an existing clone that embeds a token and logs the config keys it changed. A pipeline whose kinds all use `workspace: "scratch"` never touches the clone, so it does not run this rewrite. A `repoUrl` that embeds a token is cloned and compared without it.

If a prompt override still tells the agent to run `gh` or `git push`, those commands now fail. Move the override to the unit tools the shipped prompt names, or set `legacyAgentGitHubToken: true` in the tenant's `phoebe.config.ts` to give every agent `GH_TOKEN` again. `phoebe doctor` warns on every tenant that sets it. A work-kind definition can set the same field to give only its own agents the token. The `dependencies`, `sentry` and `observer` catalog kinds set it until their prompts move to unit tools.

Before a conflict fix starts, the engine fetches every ref the merge order needs: each merged blocker PR's head into `refs/phoebe/blockers/<n>`, and the base into `origin/<base>`. The shipped conflict prompt merges those refs and no longer fetches. A conflict-prompt override that runs `git fetch origin pull/<n>/head` or `git fetch origin <base>` fails on a private repository. Change it to `git merge refs/phoebe/blockers/<n>` and `git merge origin/<base>`.
