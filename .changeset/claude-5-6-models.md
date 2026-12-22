---
"phoebe-agent": minor
---

Phoebe's Claude models move to Opus 5.6 and Sonnet 5.6. The shipped `defaultModels.claude` is now `claude-sonnet-5-6` (was `claude-sonnet-5-5`), and the `sentry` kind's default is `claude-opus-5-6` (was `claude-opus-5-5`), still at `high` effort. A consumer that names a model for a kind (on its block, or with `PHOEBE_<KIND>_MODEL` or `PHOEBE_MODEL`) keeps that model. Setting only `defaultModels.claude` does not hold `sentry` back: the kind's own default outranks it, so `sentry` moves to `claude-opus-5-6` unless its block or the environment names another model. The engine repo's own configs move to `claude-opus-5-6` and `claude-sonnet-5-6` with every effort setting unchanged.

Both models need Claude Code 2.1.354 or newer, so the container template `phoebe init` scaffolds now pins `2.1.355`, up from `2.1.337`, and so does the engine repo's own image. An existing `container/Dockerfile` is left alone: to run the 5.6 models there, change `ARG CLAUDE_CODE_VERSION` to `2.1.355` (or any version from `2.1.354` on) and rebuild the image.
