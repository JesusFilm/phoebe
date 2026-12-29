---
"phoebe-agent": minor
---

Phoebe can run units on Grok, xAI's agent CLI, on a Grok subscription. Set `defaultProvider`, a kind's `provider` or `PHOEBE_AGENT` to `grok`, and install its CLI with `phoebe init --providers grok` or the companion's **Add** button. The default model is `grok-4.7`. A person signs in once with `grok login --device-code`, and a named volume at `/home/phoebe/.grok` keeps the sign-in when the container is recreated. [Configuration](https://github.com/JesusFilm/phoebe/blob/main/docs/configuration.md#grok) has the steps.

Grok has not yet run a full unit in a container, and nobody has tested a real `XAI_API_KEY`. The agent can read the login file, refresh token included.

If your `container/compose.yml` is older than this release and you want to use a key, add `XAI_API_KEY` to its `environment:`.

One change affects deployments that do not use Grok. `XAI_API_KEY` is now a provider key, so the repository's install and prompt commands no longer see it, and a custom kind that declares it can fail at boot. Give an xAI key that a kind or a command needs another name.
