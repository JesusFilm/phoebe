---
"phoebe-agent": minor
---

Phoebe can run a unit on Pi. Set `defaultProvider: "pi"`, `provider: "pi"` on a kind, or `PHOEBE_AGENT=pi`, and install the CLI with `phoebe init --providers pi` or the companion's **Add** button. The default model is `anthropic/claude-sonnet-5-6` on `ANTHROPIC_API_KEY`. For another vendor's model, name that vendor's key variable in `providerEnv.pi`.

A Pi run gets the unit tools, resumes a paused session, takes its effort as `--thinking`, and records tokens, cost and turns. A repository's `.pi/` folder is not loaded, and its `AGENTS.md` is. The real key sits in the agent's environment, as Cursor's does. Pi has not yet run a full unit in a container.

Telemetry now takes `gen_ai.provider.name` from the model when its name is `vendor/model`.
