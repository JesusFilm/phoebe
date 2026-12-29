---
"phoebe-agent": minor
---

Phoebe can run units on OpenCode. Set `defaultProvider`, a kind's `provider` or `PHOEBE_AGENT` to `opencode`, and install its CLI with `phoebe init --providers opencode` or the companion's **Add** button. The default model is `anthropic/claude-sonnet-5-6` on `ANTHROPIC_API_KEY`. For another vendor's model, set `defaultModels.opencode` and name that vendor's key variable in `providerEnv.opencode`. OpenCode has not yet run a full unit in a container with a real key; [the docs](https://github.com/JesusFilm/phoebe/blob/main/docs/configuration.md#opencode) list what to know before you use it.

Phoebe talks to OpenCode over the Agent Client Protocol, through a client that adds no dependency and that later providers can share.

Two changes affect deployments that do not use OpenCode:

- OpenTelemetry's `gen_ai.provider.name` is read from a model named `vendor/model` before the provider's own name.
- `ANTHROPIC_API_KEY` is now held back even when `providerEnv.claude` names another variable, because `providerEnv.opencode` and `providerEnv.pi` default to it. The repository's install and prompt commands no longer see it. A custom kind that declares it in `requiredEnv` or `agentEnv` stops the pipeline from booting. Point both at another name to get the old behaviour back.
