---
"phoebe-agent": minor
---

Claude and Codex agents no longer hold their provider key. The bootstrapper now runs a credential proxy on `127.0.0.1` and keeps the key in memory. Before each run, the engine asks it for a token that works for that one run, and the agent gets that token in place of its key, with its base URL pointed at the proxy. The proxy accepts a call only when the token is live, the path is `/v1/messages`, `/v1/responses` or `/v1/models`, and no spend hold covers the pipeline. It then sends the call upstream with the real key, through `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` when the tenant sets one. The token stops working when the run exits or is killed.

These cases run as before, with the credential in the agent's reach: a Claude `~/.claude/.credentials.json` login, a Codex `~/.codex/auth.json` login, Cursor, and an engine with no bootstrapper. The engine and `phoebe doctor` now also accept `~/.codex/auth.json` as a Codex sign-in. A new `credential-isolation` doctor check reports each provider as `proxied`, `direct-file-login` or `direct-env`, and warns on the direct ones. `docs/trust.md` describes the proxy and the same-uid boundary that it does not close.
