---
"phoebe-agent": patch
---

Codex agents can sign in with an API key again. `providerEnv.codex` now defaults to `CODEX_API_KEY`, which is the only key variable Codex reads; it never read the old default, `OPENAI_KEY`. A Codex agent now gets its key as `CODEX_API_KEY` whichever variable `providerEnv.codex` names. A deployment that only sets `OPENAI_KEY` keeps working: when `CODEX_API_KEY` is unset, Phoebe reads `OPENAI_KEY` instead, and `phoebe doctor`'s `provider-key` check asks you to rename it. New scaffolds write `CODEX_API_KEY=` into `.env.example`, and the compose file passes both names through.
