---
"phoebe-agent": minor
---

The engine can now work a whole unit in a tenant's own container, from picking an issue to opening its pull request. Nothing starts such a container yet, and a tenant that sets `container` still starts no units.

**Custom kinds that use `ctx.agent.prWorkflow`: write `await push()`.** The `push` that `onResult` gets now returns a promise. In the engine's own container a failed push still throws at once, so a kind that does not await it works as before. In a tenant's own container only an awaited push can fail the unit.

For a tenant with a `container` block, the engine at startup and `phoebe doctor` now refuse a Claude key that the credential proxy cannot carry, and say how to fix it. `providerEnv.claude` has to name `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`. A gateway that only `~/.claude/settings.json` names has to be in the tenant's `.env` as `ANTHROPIC_BASE_URL`.

What a unit gets in a tenant's own container:

- No command gets a GitHub token. A prompt shell block that calls `gh` fails, and the message names the prompt variable to use, such as `{{ISSUE_JSON}}`.
- `PATH`, `HOME` and the temporary folder come from that container.
- Agents are not offered `ask_human`, because units cannot pause there yet.
- `ctx.agent.withCheckout`, `ctx.execution.openCheckout` and the `ctx.workspace.dir` of a `worktree` kind throw an error that says they do not work there yet.
