---
"phoebe-agent": minor
---

Phoebe's Claude models move to Opus 5.6 and Sonnet 5.6. The shipped `defaultModels.claude` is now `claude-sonnet-5-6` (was `claude-sonnet-5-5`), and the `sentry` kind's default is `claude-opus-5-6` (was `claude-opus-5-5`), still at `high` effort. A consumer that sets its own `defaultModels.claude` or a kind `model` is unaffected. The engine repo's own configs move to `claude-opus-5-6` and `claude-sonnet-5-6` with every effort setting unchanged. Claude Code 2.1.280 or newer runs both models, so the pinned version stays where it is.
