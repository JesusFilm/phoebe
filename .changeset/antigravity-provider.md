---
"phoebe-agent": minor
---

Phoebe can run units on Antigravity, Google's agent CLI. Set `defaultProvider`, a kind's `provider` or `PHOEBE_AGENT` to `antigravity`, and install its CLI with `phoebe init --providers antigravity` or the companion's **Add** button. The default model is `gemini-3.1-pro`, and the key is a Gemini API key in `GEMINI_API_KEY`.

Antigravity has not yet run a full unit in a container with a real key. It signs in with a Gemini API key only, and it does not check the key at sign-in, so a bad key shows as a failed first run. Its units cannot pause to ask a person a question. [Configuration](https://github.com/JesusFilm/phoebe/blob/main/docs/configuration.md#antigravity) covers the rest.

If your `container/compose.yml` is older than this release, add `GEMINI_API_KEY` to its `environment:` before you switch.

One change affects deployments that do not use Antigravity. `GEMINI_API_KEY` is now a provider key, so the repository's install and prompt commands no longer see it, and a custom kind that declares it in `requiredEnv` fails at boot. Give a Gemini key that a kind or a command needs another name.
